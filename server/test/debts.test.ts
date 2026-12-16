import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { createSession, sessionCookieName } from "../src/auth.js";
import { registerCardQueueRoutes } from "../src/card-queue.js";
import { seedWorkspaceCategories, seedWorkspaceIncomeCategories } from "../src/db.js";
import { DEBT_CATEGORY } from "../src/shared/debts.js";
import { registerTenantDomainRoutes } from "../src/tenant-domain.js";
import { createUser } from "../src/users.js";
import { buildTestApp, coverRates, testConfig } from "./test-app.js";

const config = testConfig();
const app = await buildTestApp({ config, plugins: [registerTenantDomainRoutes, registerCardQueueRoutes] });
const now = "2026-09-01T10:00:00.000Z";

type Member = { userId: string; workspaceId: string; headers: Record<string, string> };

function member(name: string, workspaceId = randomUUID(), owner?: Member): Member {
  const user = createUser(app.db, name, now);
  // Сессия живёт 30 дней от реального времени: с фиксированной датой тесты падали бы в CI через месяц.
  const session = createSession(app.db, config, { userId: user.id });
  app.db.transaction(() => {
    if (!owner) {
      app.db.prepare("INSERT INTO workspaces(id,name,owner_user_id,version,created_at,updated_at) VALUES (?,?,?,1,?,?)").run(workspaceId, name, user.id, now, now);
      seedWorkspaceCategories(app.db, workspaceId);
      seedWorkspaceIncomeCategories(app.db, workspaceId, now);
    }
    app.db.prepare("INSERT INTO memberships(workspace_id,user_id,joined_at,added_by_user_id) VALUES (?,?,?,?)").run(workspaceId, user.id, now, owner?.userId ?? null);
  })();
  return {
    userId: user.id,
    workspaceId,
    headers: {
      cookie: `${sessionCookieName(config)}=${app.signCookie(session.token)}`,
      origin: config.appOrigin,
      "x-moapp-expected-user-id": user.id,
      "x-moapp-expected-session-id": session.id
    }
  };
}

const owner = member("Участник 1");
const partner = member("Участник 2", owner.workspaceId, owner);
const stranger = member("Участник 3");
after(async () => app.close());

const call = (who: Member, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, payload?: unknown) =>
  app.inject({ method, url: `/api/workspaces/${who.workspaceId}${path}`, headers: who.headers, ...(payload === undefined ? {} : { payload }) });
const api = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, payload?: unknown) => call(owner, method, path, payload);

coverRates(app, "2000-01-01", "2099-12-31");
const loanRecord = (amountMinor: number, occurredAt = now) => ({
  id: randomUUID(), categoryId: DEBT_CATEGORY.id, amountMinor, currency: "RSD", occurredAt
});
const boot = async (who = partner) => (await call(who, "GET", "/bootstrap")).json();
const reports = async () => Promise.all(["", "&tagId=none", "&categoryId=products", "&sources=6&split=1"].map(async (filter) =>
  (await call(partner, "GET", `/analytics${filter.includes("sources") ? "/balance" : ""}?from=2026-09-01&to=2026-09-30&currency=RSD${filter}`)).json()));

test("независимые займы любой суммы, отметка и все суммы аналитики", async () => {
  const before = await reports();
  const first = { ...loanRecord(115000), currency: "EUR", note: "Проба" };
  const added = await api("POST", "/expenses", first);
  assert.equal(added.statusCode, 201, added.body);
  assert.equal(added.json().categoryId, DEBT_CATEGORY.id);
  assert.equal(added.json().returnedOn, null);
  assert.equal((await api("POST", "/expenses", first)).statusCode, 200);
  assert.equal((await api("POST", "/expenses", { ...first, note: "Новый" })).statusCode, 409);
  assert.equal(added.json().createdByUserId, owner.userId);
  const opposite = { ...loanRecord(200000), currency: "EUR" };
  const operation = { operationId: randomUUID(), type: "createIncome", payload: opposite };
  for (const repeat of [false, true]) {
    const [result] = (await call(partner, "POST", "/sync", { operations: [operation] })).json().results;
    assert.equal(Boolean(result.replayed), repeat);
    assert.equal(result.income.createdByUserId, partner.userId);
  }
  for (const [path, amount] of [["/incomes", 300000], ["/expenses", 500000]] as const) {
    assert.equal((await api("POST", path, { ...loanRecord(amount), currency: "RUB" })).statusCode, 201);
  }
  assert.equal((await api("PATCH", "/incomes/" + opposite.id, { version: 1, amountMinor: 1 })).statusCode, 200);
  const path = "/expenses/" + first.id;
  const returnedOn = "2026-09-03";
  assert.equal((await call(stranger, "PATCH", path, { version: 1, returnedOn })).statusCode, 404);
  assert.equal((await api("PATCH", path, { version: 1, returnedOn: "2026-02-30" })).statusCode, 400);
  assert.equal((await call(partner, "PATCH", path, { version: 1, returnedOn })).json().returnedOn, returnedOn);
  assert.equal((await api("PATCH", path, { version: 1, returnedOn: null })).statusCode, 409);
  assert.equal((await api("PATCH", path, { version: 2, amountMinor: 15000 })).json().returnedOn, returnedOn);
  const data = await boot();
  assert.equal(data.incomes.length, 2);
  assert.equal(data.expenses.length, 2);
  assert.equal(data.expenses.filter((item: { returnedOn: string }) => item.returnedOn === returnedOn).length, 1);
  assert.deepEqual(await reports(), before);
  assert.equal((await api("PATCH", path, { version: 3, returnedOn: null })).json().returnedOn, null);
  assert.equal((await api("PATCH", path, { version: 4, returnedOn })).statusCode, 200);
  const regular = await api("PATCH", path, { version: 5, categoryId: "products" });
  assert.equal(regular.statusCode, 200);
  assert.ok(!("returnedOn" in regular.json()));
  assert.equal((await api("PATCH", path, { version: 6, returnedOn })).statusCode, 400);
  const [spending, , focused, balance] = await reports();
  assert.equal(spending.expenseCount, 1);
  assert.equal(focused.expenseCount, 1);
  assert.equal(balance.expenseMinor, spending.totalMinor);
  assert.equal((await api("PATCH", path, { version: 6, categoryId: DEBT_CATEGORY.id })).json().returnedOn, null);
  assert.deepEqual(await reports(), before);
});

test("фильтр займа в обоих списках и перевод возвращённого займа в доход", async () => {
  const who = member("Фильтр");
  const record = loanRecord(125);
  for (const table of ["expenses", "incomes"]) {
    assert.equal((await call(who, "POST", "/" + table, record)).statusCode, 201);
  }
  const loans = async (table: string) => (await call(who, "GET", "/" + table + "?categoryId=builtin%3Adebt")).json()[table];
  const path = "/incomes/" + record.id;
  const returnedOn = "2026-09-02";
  const operation = { operationId: randomUUID(), type: "updateIncome", payload: { id: record.id, version: 1, returnedOn } };
  const sync = await call(who, "POST", "/sync", { operations: [operation] });
  assert.equal(sync.json().results[0].income.returnedOn, returnedOn);
  assert.equal((await loans("expenses"))[0].returnedOn, null);
  assert.equal((await loans("incomes"))[0].returnedOn, returnedOn);
  const changed = await call(who, "PATCH", path, { version: 2, categoryId: "salary" });
  assert.equal(changed.statusCode, 200);
  assert.ok(!("returnedOn" in changed.json()));
  assert.deepEqual(await loans("incomes"), []);
  const report = await call(who, "GET", "/analytics/balance?from=2026-09-01&to=2026-09-30&currency=RSD");
  assert.equal(report.json().incomeMinor, record.amountMinor);
  assert.equal(report.json().expenseMinor, 0);
});

test("entry before the window, edit to category and back, remove last and undo", async () => {
  const first = { ...loanRecord(71, "2001-04-03T12:00:00Z"), note: "Архив" };
  assert.equal((await api("POST", "/expenses", first)).statusCode, 201);
  const path = "/expenses/" + first.id;
  const has = async () => (await boot()).expenses.some((d: { id: string }) => d.id === first.id);
  assert.ok((await boot()).expenses.some((e: { id: string }) => e.id === first.id));
  assert.equal((await call(partner, "PATCH", path, { version: 1, categoryId: "other" })).statusCode, 200);
  assert.equal(await has(), false);
  assert.equal((await api("PATCH", path, { version: 1, categoryId: "other" })).statusCode, 409);
  assert.equal((await api("PATCH", path, { version: 2, categoryId: DEBT_CATEGORY.id })).statusCode, 200);
  assert.equal(await has(), true);
  assert.equal((await api("DELETE", path, { version: 3 })).statusCode, 204);
  assert.equal(await has(), false);
  assert.equal((await api("PATCH", path, { version: 4 })).statusCode, 200);
  assert.equal(await has(), true);
});

test("review a card payment as a debt and undo classification", async () => {
  const transactionId = randomUUID();
  app.db.prepare(`INSERT INTO card_transactions
    (id,workspace_id,source,connection_id,external_key,side,trade_status,provider_status,amount_minor,currency,merchant_name,occurred_at,review_status,raw_json,created_at,updated_at)
    VALUES (?,?,'tbank',NULL,?,'debit','1','1',617,'RSD','Тест',?,'pending','{}',?,?)`)
    .run(transactionId, owner.workspaceId, transactionId, now, now, now);
  const path = "/integrations/card-queue/transactions/" + transactionId;
  const before = await reports();
  const sorted = await call(partner, "POST", path + "/classify", { categoryId: DEBT_CATEGORY.id });
  assert.equal(sorted.statusCode, 200, sorted.body);
  const expense = sorted.json().expense;
  assert.equal(expense.categoryId, DEBT_CATEGORY.id);
  assert.deepEqual(await reports(), before);
  const undo = await api("POST", path + "/undo", { expenses: [expense] });
  assert.equal(undo.statusCode, 200, undo.body);
  assert.ok(!(await boot()).expenses.some((d: { id: string }) => d.id === expense.id));
});

test("демо создаёт четыре отдельных займа, один с отметкой месяц назад", async () => {
  const { default: demo } = await import("../../client/e2e/perf/demo/17-debts.mjs");
  const { gwMonths } = await import("../../client/e2e/perf/gw-plan.mjs");
  const who = member("Пример");
  const keys = new Map<string, string>();
  const ctx = {
    today: "2024-03-31", months: gwMonths(new Date("2024-03-31T12:00:00Z")), tz: "UTC",
    uuid: (key: string) => {
      if (!keys.has(key)) keys.set(key, randomUUID());
      return keys.get(key);
    },
    at: (day: string, time: string) => day + "T" + time + ":00Z",
    log: () => {},
    sasha: async (method: "GET" | "POST", path: string, body?: unknown) => {
      const result = await call(who, method, path, body);
      assert.ok(result.statusCode < 300, result.body);
      return result.json();
    }
  };
  await demo(ctx);
  await demo(ctx);
  const { expenses, incomes } = await boot(who);
  assert.equal(expenses.length, 3);
  assert.equal(incomes.length, 1);
  assert.equal(expenses.find((e: { returnedOn: string }) => e.returnedOn).returnedOn, "2024-02-29");
  assert.equal(expenses.reduce((total: number, e: { amountMinor: number; returnedOn: string }) =>
    total + (e.returnedOn ? 0 : e.amountMinor), 0), 120000);
  assert.ok(expenses.every((e: { currency: string }) => e.currency === "EUR"));
  assert.equal(incomes[0].currency, "RUB");
  assert.equal(incomes[0].amountMinor, 300000);
  assert.equal(incomes[0].returnedOn, null);
});

for (const batch of [false, true]) {
  test(batch ? "пакетная отмена удаления сохраняет отметку" : "отмена удаления займа сохраняет отметку", async () => {
    const who = member(batch ? "Пакет" : "Одна запись");
    const loan = { ...loanRecord(20000), currency: "EUR", returnedOn: "2026-09-02", tagIds: [] };
    const paid = { ...loanRecord(5000, "2026-09-02T10:00:00.000Z"), currency: "EUR" };
    assert.equal((await call(who, "POST", "/expenses", { ...loan, note: "Проба" })).statusCode, 201);
    assert.equal((await call(who, "POST", "/incomes", paid)).statusCode, 201);
    const targets = batch ? [["Income", paid], ["Expense", loan]] as const : [["Expense", loan]] as const;
    const sync = async (action: "delete" | "update") => {
      const operations = targets.map(([kind, record]) => ({
        operationId: randomUUID(), type: action + kind,
        payload: action === "delete" ? { id: record.id, version: 1 } : { ...record, version: 2, deletedAt: null }
      }));
      const response = await call(who, "POST", "/sync", { operations });
      assert.equal(response.statusCode, 200, response.body);
      const { results } = response.json();
      assert.equal(results.length, targets.length);
      for (const result of results) assert.equal(result.status, "applied", response.body);
    };

    await sync("delete");
    assert.equal((await boot(who)).expenses.length, 0);
    await sync("update");

    const data = await boot(who);
    assert.equal(data.expenses[0].id, loan.id);
    assert.equal(data.expenses[0].version, 3);
    assert.equal(data.expenses[0].returnedOn, loan.returnedOn);
    assert.equal(data.incomes[0].id, paid.id);
    assert.equal(data.incomes[0].version, batch ? 3 : 1);
  });
}
