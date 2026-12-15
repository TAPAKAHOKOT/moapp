import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { createSession, sessionCookieName } from "../src/auth.js";
import { registerCardQueueRoutes } from "../src/card-queue.js";
import { seedWorkspaceCategories, seedWorkspaceIncomeCategories } from "../src/db.js";
import { registerTenantDomainRoutes } from "../src/tenant-domain.js";
import { createUser } from "../src/users.js";
import { createWorkspace } from "../src/workspaces.js";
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

const owner = member("Саша");
const partner = member("Женя", owner.workspaceId, owner);
const stranger = member("Чужой");
after(async () => app.close());

const call = (who: Member, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, payload?: unknown) =>
  app.inject({ method, url: `/api/workspaces/${who.workspaceId}${path}`, headers: who.headers, ...(payload === undefined ? {} : { payload }) });
const api = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, payload?: unknown) => call(owner, method, path, payload);

const days = (from: string, to: string) => {
  const list: string[] = [];
  for (let day = Date.parse(`${from}T12:00:00Z`); day <= Date.parse(`${to}T12:00:00Z`); day += 86_400_000) list.push(new Date(day).toISOString().slice(0, 10));
  return list;
};

/*
 * Курсы на каждый день с запасом вокруг всех дат теста, записанные и уже скачанными: расчёты к источнику не ходят.
 * Евро везде по 117 динаров, кроме июня 2026: там курс меняется посреди месяца.
 */
function seedRates(dates: string[], quotes: Record<string, number>): void {
  const insert = app.db.prepare(`INSERT INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at)
    VALUES (?, 'EUR', ?, ?, ?) ON CONFLICT(rate_date,base_currency,quote_currency) DO UPDATE SET rate=excluded.rate`);
  app.db.transaction(() => {
    for (const date of dates) {
      for (const [quote, rate] of Object.entries(quotes)) insert.run(date, quote, rate, now);
      insert.run(date, "EUR", 1, now);
    }
  })();
}
seedRates(days("2024-12-01", "2027-12-31"), { RSD: 117, USD: 1.1 });
seedRates(days("2026-06-01", "2026-06-14"), { RSD: 116, USD: 1.1 });
seedRates(days("2026-06-15", "2026-06-30"), { RSD: 119, USD: 1.1 });
coverRates(app, "2024-12-01", "2027-12-31");

const income = (fields: Record<string, unknown> = {}) => ({
  id: randomUUID(), amountMinor: 25_000_000, currency: "RSD", categoryId: "salary", occurredAt: "2026-11-05T09:00:00.000Z", note: "Аванс", ...fields
});

test("a new workspace starts with its own five income categories next to the spending ones", () => {
  const ownerId = createUser(app.db, "Новичок", now).id;
  const workspaceId = randomUUID();
  const created = createWorkspace(app.db, { id: workspaceId, name: "Дом", currency: "RSD", ownerUserId: ownerId, now });
  assert.ok("workspace" in created);
  assert.deepEqual(app.db.prepare("SELECT name FROM income_categories WHERE workspace_id=? ORDER BY sort_order").pluck().all(workspaceId),
    ["Зарплата", "Подработка", "Кэшбэк и проценты", "Подарки", "Другое"]);
  assert.equal(app.db.prepare("SELECT count(*) FROM categories WHERE workspace_id=?").pluck().get(workspaceId), 6, "spending categories are unchanged");
});

test("an income is saved once, edited and deleted by version, and remembers who wrote it", async () => {
  const body = income();
  const created = await api("POST", "/incomes", body);
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().createdByUserId, owner.userId);
  assert.equal(created.json().note, "Аванс");
  assert.equal(created.json().version, 1);

  const again = await api("POST", "/incomes", body);
  assert.equal(again.statusCode, 200, "a retry of the same income is not a second income");
  const changed = await api("POST", "/incomes", { ...body, amountMinor: 1 });
  assert.equal(changed.statusCode, 409, changed.body);
  assert.equal(changed.json().error.code, "IDEMPOTENCY_CONFLICT");

  const stale = await call(partner, "PATCH", `/incomes/${body.id}`, { amountMinor: 26_000_000, version: 7 });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal(stale.json().error.code, "VERSION_CONFLICT");
  assert.equal(stale.json().error.details.current.amountMinor, 25_000_000);
  const edited = await call(partner, "PATCH", `/incomes/${body.id}`, { amountMinor: 26_000_000, note: "  ", version: 1 });
  assert.equal(edited.statusCode, 200, edited.body);
  assert.equal(edited.json().amountMinor, 26_000_000);
  assert.equal(edited.json().note, null);
  assert.equal(edited.json().createdByUserId, owner.userId, "an edit by another member keeps the author");

  const removed = await api("DELETE", `/incomes/${body.id}`, { version: 2 });
  assert.equal(removed.statusCode, 204, removed.body);
  const listed = await api("GET", "/incomes");
  assert.ok(!listed.json().incomes.some((item: { id: string }) => item.id === body.id));
  const withDeleted = await api("GET", "/incomes?includeDeleted=true");
  assert.ok(withDeleted.json().incomes.find((item: { id: string; deletedAt: string | null }) => item.id === body.id)?.deletedAt);
});

test("an income takes only an active income category, never a spending one", async () => {
  const spending = await api("POST", "/incomes", income({ categoryId: "products" }));
  assert.equal(spending.statusCode, 400, spending.body);
  assert.equal(spending.json().error.code, "CATEGORY_INVALID");
  const invalid = await api("POST", "/incomes", income({ amountMinor: 0 }));
  assert.equal(invalid.statusCode, 400, invalid.body);

  const kept = income({ categoryId: "cashback" });
  assert.equal((await api("POST", "/incomes", kept)).statusCode, 201);
  const hidden = await api("DELETE", "/income-categories/cashback", { version: 1 });
  assert.equal(hidden.statusCode, 204, hidden.body);
  const fresh = await api("POST", "/incomes", income({ categoryId: "cashback" }));
  assert.equal(fresh.json().error.code, "CATEGORY_INVALID", "a hidden category cannot be chosen again");
  const edited = await api("PATCH", `/incomes/${kept.id}`, { amountMinor: 120_000, version: 1 });
  assert.equal(edited.statusCode, 200, "an existing income keeps its hidden category and stays editable");
  const restored = await api("PATCH", "/income-categories/cashback", { archivedAt: null, version: 2 });
  assert.equal(restored.statusCode, 200, restored.body);
});

test("income category names are unique inside their own list only", async () => {
  // «Продукты» уже есть среди трат — у доходов список свой, имя свободно.
  const same = await api("POST", "/income-categories", { name: "Продукты", color: "#7cb98b" });
  assert.equal(same.statusCode, 201, same.body);
  assert.equal(same.json().sortOrder, 5, "a new category goes to the end of the list");

  const duplicate = await api("POST", "/income-categories", { name: "  зарплата ", color: "#7cb98b" });
  assert.equal(duplicate.statusCode, 409, duplicate.body);
  assert.equal(duplicate.json().error.code, "DUPLICATE");
  assert.equal(duplicate.json().error.details.current.id, "salary");
  const renamed = await api("PATCH", "/income-categories/side-job", { name: "ЗАРПЛАТА", version: 1 });
  assert.equal(renamed.statusCode, 409, renamed.body);

  const hidden = await api("DELETE", `/income-categories/${same.json().id}`, { version: 1 });
  assert.equal(hidden.statusCode, 204, hidden.body);
  const back = await api("POST", "/income-categories", { name: "продукты", color: "#79a9d1", emoji: "🍎" });
  assert.equal(back.statusCode, 200, back.body);
  assert.equal(back.json().id, same.json().id, "a hidden category comes back instead of a second one");
  assert.equal(back.json().emoji, "🍎");
  assert.equal(back.json().archivedAt, null);

  const list = await api("GET", "/income-categories");
  const ids = list.json().categories.map((item: { id: string }) => item.id);
  const bad = await api("PUT", "/income-categories/order", { ids: ids.slice(1) });
  assert.equal(bad.statusCode, 400, "the order names every active category");
  const reordered = await api("PUT", "/income-categories/order", { ids: [...ids].reverse() });
  assert.equal(reordered.statusCode, 200, reordered.body);
  assert.deepEqual(reordered.json().categories.map((item: { id: string }) => item.id), [...ids].reverse());
  await api("PUT", "/income-categories/order", { ids });
});

test("the offline queue carries incomes next to expenses and replays them once", async () => {
  const incomeId = randomUUID();
  const expenseId = randomUUID();
  const operations = [
    { operationId: randomUUID(), type: "createIncome", payload: income({ id: incomeId, currency: "eur", amountMinor: 50_000, categoryId: "side-job" }) },
    { operationId: randomUUID(), type: "createExpense", payload: { id: expenseId, amountMinor: 1_500_00, currency: "RSD", categoryId: "products", occurredAt: "2026-11-05T12:00:00.000Z" } },
    { operationId: randomUUID(), type: "updateIncome", payload: { id: incomeId, amountMinor: 60_000, version: 1 } },
    { operationId: randomUUID(), type: "deleteIncome", payload: { id: incomeId } }
  ];
  const synced = await app.inject({ method: "POST", url: `/api/workspaces/${partner.workspaceId}/sync`, headers: partner.headers, payload: { operations } });
  assert.equal(synced.statusCode, 200, synced.body);
  const results = synced.json().results;
  assert.deepEqual(results.map((item: { status: string }) => item.status), ["applied", "applied", "applied", "error"]);
  assert.equal(results[0].income.currency, "EUR");
  assert.equal(results[0].income.createdByUserId, partner.userId);
  assert.equal(results[1].expense.createdByUserId, partner.userId, "an expense now remembers its author too");
  assert.equal(results[2].income.amountMinor, 60_000);
  assert.equal(results[3].error.code, "VALIDATION", "a delete needs a version");

  const replay = await app.inject({ method: "POST", url: `/api/workspaces/${partner.workspaceId}/sync`, headers: partner.headers, payload: { operations: operations.slice(0, 3) } });
  assert.ok(replay.json().results.every((item: { replayed?: boolean }) => item.replayed));
  assert.equal(app.db.prepare("SELECT count(*) FROM incomes WHERE workspace_id=? AND id=?").pluck().get(owner.workspaceId, incomeId), 1);
  const deleted = await app.inject({ method: "POST", url: `/api/workspaces/${partner.workspaceId}/sync`, headers: partner.headers,
    payload: { operations: [{ operationId: randomUUID(), type: "deleteIncome", payload: { id: incomeId, version: 2 } }] } });
  assert.equal(deleted.json().results[0].income.deletedAt !== null, true);
});

test("an expense written over the API keeps its author", async () => {
  const spent = await call(partner, "POST", "/expenses", { id: randomUUID(), amountMinor: 900, currency: "RSD", categoryId: "products", occurredAt: now });
  assert.equal(spent.statusCode, 201, spent.body);
  assert.equal(spent.json().createdByUserId, partner.userId);
});

test("bootstrap brings every income, the income categories and the rates of income days", async () => {
  const old = income({ occurredAt: "2025-02-03T10:00:00.000Z", currency: "USD", amountMinor: 120_000 });
  assert.equal((await api("POST", "/incomes", old)).statusCode, 201);
  const bootstrap = await api("GET", "/bootstrap?tz=Europe/Belgrade");
  assert.equal(bootstrap.statusCode, 200, bootstrap.body);
  const data = bootstrap.json();
  assert.ok(data.incomes.some((item: { id: string }) => item.id === old.id), "incomes come without the twelve-month window");
  assert.ok(data.incomes.every((item: { deletedAt: string | null }) => item.deletedAt === null));
  assert.deepEqual(data.incomeCategories.slice(0, 2).map((item: { id: string }) => item.id), ["salary", "side-job"]);
  assert.ok(data.incomeCategories.every((item: { name: string; sortOrder: number }) => typeof item.name === "string" && Number.isInteger(item.sortOrder)));
  assert.ok(data.rates.daily["2025-02-03"]?.USD, "the day of an income has its rate");
});

test("incomes stay inside their workspace", async () => {
  const mine = income();
  assert.equal((await api("POST", "/incomes", mine)).statusCode, 201);
  const foreign = await app.inject({ method: "GET", url: `/api/workspaces/${owner.workspaceId}/incomes`, headers: stranger.headers });
  assert.equal(foreign.statusCode, 404, foreign.body);
  const patched = await app.inject({ method: "PATCH", url: `/api/workspaces/${owner.workspaceId}/incomes/${mine.id}`, headers: stranger.headers, payload: { amountMinor: 1, version: 1 } });
  assert.equal(patched.statusCode, 404, patched.body);
  // Тот же id в своём пространстве — другая запись.
  const twin = await call(stranger, "POST", "/incomes", { ...mine, amountMinor: 5 });
  assert.equal(twin.statusCode, 201, twin.body);
  const own = await call(stranger, "GET", "/incomes");
  assert.deepEqual(own.json().incomes.map((item: { amountMinor: number }) => item.amountMinor), [5]);
  const balance = await call(stranger, "GET", "/analytics/balance?from=2026-11-01&to=2026-11-30&tz=Europe/Belgrade");
  assert.equal(balance.json().incomeMinor, 5);
});

test("the balance counts income and spending of the period and month by month", async () => {
  const workspace = member("Итоги");
  const post = (path: string, payload: unknown) => call(workspace, "POST", path, payload);
  const spend = (amountMinor: number, occurredAt: string, currency = "RSD") =>
    post("/expenses", { id: randomUUID(), amountMinor, currency, categoryId: "products", occurredAt });
  await post("/incomes", income({ amountMinor: 20_000_000, occurredAt: "2026-09-05T09:00:00.000Z" }));
  await post("/incomes", income({ amountMinor: 20_000_000, occurredAt: "2026-11-05T09:00:00.000Z" }));
  await post("/incomes", income({ amountMinor: 100_000, currency: "EUR", categoryId: "side-job", occurredAt: "2026-11-20T09:00:00.000Z" }));
  const gone = income({ amountMinor: 999, occurredAt: "2026-11-21T09:00:00.000Z" });
  await post("/incomes", gone);
  await call(workspace, "DELETE", `/incomes/${gone.id}`, { version: 1 });
  await spend(5_000_000, "2026-09-10T12:00:00.000Z");
  await spend(3_000_000, "2026-11-10T12:00:00.000Z");
  await spend(10_000, "2026-11-11T12:00:00.000Z", "EUR");
  const declined = await spend(7_777, "2026-11-12T12:00:00.000Z");
  app.db.prepare("UPDATE expenses SET voided_at=? WHERE workspace_id=? AND id=?").run(now, workspace.workspaceId, declined.json().id);

  const response = await call(workspace, "GET", "/analytics/balance?from=2026-11-01&to=2026-11-30&seriesFrom=2026-09-01&currency=RSD&tz=Europe/Belgrade");
  assert.equal(response.statusCode, 200, response.body);
  const balance = response.json();
  assert.equal(balance.currency, "RSD");
  assert.equal(balance.incomeMinor, 20_000_000 + 11_700_000, "1 000 EUR at 117");
  assert.equal(balance.incomeCount, 2, "a deleted income is not counted");
  assert.equal(balance.expenseMinor, 3_000_000 + 1_170_000, "a declined payment is not counted");
  assert.equal(balance.expenseCount, 2);
  assert.deepEqual(balance.months, [
    { month: "2026-09", incomeMinor: 20_000_000, expenseMinor: 5_000_000 },
    { month: "2026-10", incomeMinor: 0, expenseMinor: 0 },
    { month: "2026-11", incomeMinor: 31_700_000, expenseMinor: 4_170_000 }
  ]);
  assert.deepEqual(balance.incomeCategories.map((item: { categoryId: string; name: string; amountMinor: number; count: number }) =>
    [item.categoryId, item.name, item.amountMinor, item.count]), [["salary", "Зарплата", 20_000_000, 1], ["side-job", "Подработка", 11_700_000, 1]]);
  assert.deepEqual(balance.missingCurrencies, []);

  const inEuro = await call(workspace, "GET", "/analytics/balance?from=2026-11-01&to=2026-11-30&currency=EUR&tz=Europe/Belgrade");
  assert.equal(inEuro.json().incomeMinor, Math.round(20_000_000 / 100 / 117 * 100) + 100_000);
  assert.deepEqual(inEuro.json().months.map((item: { month: string }) => item.month), ["2026-11"], "without seriesFrom the series is the period");
});

test("the last twelve closed months include both members up to local midnight, with empty months left in the series", async () => {
  const id = randomUUID();
  const first = member("Год", id);
  const second = member("Участник", id, first);
  const add = async (who: Member, occurredAt: string, amountMinor: number, expense = false) => {
    const row = income({ occurredAt, amountMinor, categoryId: expense ? "products" : "salary" });
    const result = await call(who, "POST", expense ? "/expenses" : "/incomes", row);
    assert.equal(result.statusCode, 201, result.body);
  };
  await add(first, "2026-01-31T22:59:59Z", 1_00);
  await add(second, "2026-01-31T23:00:00Z", 38_000_00);
  await add(first, "2026-03-10T10:00:00Z", 100_00, true);
  await add(stranger, "2026-03-10T10:00:00Z", 200_00);
  await add(first, "2027-01-05T10:00:00Z", 245_000_00);
  await add(second, "2027-01-31T22:59:59Z", 224_000_00, true);
  await add(first, "2027-01-31T23:00:00Z", 1_00, true);

  const response = await call(second, "GET", "/analytics/balance?from=2026-02-01&seriesFrom=2026-02-01&to=2027-01-31&currency=RSD&tz=Europe/Belgrade");
  assert.equal(response.statusCode, 200, response.body);
  const { months } = response.json();
  assert.equal(months.length, 12);
  assert.deepEqual(months[0], { month: "2026-02", incomeMinor: 38_000_00, expenseMinor: 0 });
  assert.deepEqual(months[1], { month: "2026-03", incomeMinor: 0, expenseMinor: 100_00 });
  assert.deepEqual(months[2], { month: "2026-04", incomeMinor: 0, expenseMinor: 0 });
  assert.deepEqual(months.at(-1), { month: "2027-01", incomeMinor: 245_000_00, expenseMinor: 224_000_00 });
});

test("sources=6 covers six local months for both members without extending the balance period", async () => {
  const id = randomUUID();
  const workspace = member("Источники", id);
  const second = member("Участник", id, workspace);
  const add = async (who: Member, date: string, amountMinor: number, categoryId = "salary", currency = "RSD") => {
    const row = income({ amountMinor, categoryId, currency, occurredAt: date });
    const result = await call(who, "POST", "/incomes", row);
    assert.equal(result.statusCode, 201, result.body);
    return row.id;
  };
  await add(workspace, "2026-08-31T21:59:00Z", 1);
  await add(workspace, "2026-08-31T22:01:00Z", 210_000_00);
  await add(second, "2027-01-20T09:00:00Z", 35_000_00, "side-job");
  await add(workspace, "2027-01-05T09:00:00Z", 210_000_00);
  await add(workspace, "2027-02-04T23:15:00Z", 1_00, "salary", "EUR");
  await add(second, "2027-02-01T09:00:00Z", 3_00);
  await add(workspace, "2027-02-15T23:05:00Z", 9_00);
  const removed = await add(workspace, "2027-02-06T09:00:00Z", 10_00);
  await call(workspace, "DELETE", `/incomes/${removed}`, { version: 1 });
  await add(stranger, "2027-02-12T09:00:00Z", 99_00);
  const path = "/analytics/balance?from=2027-02-03&to=2027-02-15&currency=RSD&tz=Europe/Belgrade";
  const plain = (await call(workspace, "GET", path)).json();
  assert.equal(plain.incomeMinor, 117_00);
  assert.equal(plain.sourcesByMonth, undefined);
  assert.equal(plain.complete, undefined);
  const { sourcesByMonth, complete, ...totals } = (await call(second, "GET", path + "&sources=6")).json();
  assert.deepEqual(totals, plain);
  assert.equal(complete, true);
  assert.deepEqual(sourcesByMonth, [
    { month: "2026-09", sources: [{ categoryId: "salary", amountMinor: 210_000_00, lastDay: 1 }] },
    { month: "2026-10", sources: [] },
    { month: "2026-11", sources: [] },
    { month: "2026-12", sources: [] },
    { month: "2027-01", sources: [{ categoryId: "salary", amountMinor: 210_000_00, lastDay: 5 }, { categoryId: "side-job", amountMinor: 35_000_00, lastDay: 20 }] },
    { month: "2027-02", sources: [{ categoryId: "salary", amountMinor: 120_00, lastDay: 5 }] }
  ]);
  for (const invalid of ["", "0", "7", "6&sources=6"]) {
    const result = await call(workspace, "GET", path + "&sources=" + invalid);
    assert.equal(result.statusCode, 400);
    assert.equal(result.json().error.code, "VALIDATION");
  }
});

test("split=1 groups the card month by local day and the preceding year by month, independently of the balance", async () => {
  const id = randomUUID();
  const first = member("Разбивка", id);
  const second = member("Участник", id, first);
  const spend = async (who: Member, occurredAt: string, amountMinor: number, currency = "RSD", categoryId = "products") => {
    const result = await call(who, "POST", "/expenses", { id: randomUUID(), amountMinor, currency, categoryId, occurredAt });
    assert.equal(result.statusCode, 201, result.body);
    return result.json().id;
  };
  await spend(first, "2025-12-31T22:59:00Z", 1);
  await spend(first, "2025-12-31T23:00:00Z", 10);
  await spend(second, "2026-01-20T09:00:00Z", 20);
  await spend(second, "2026-06-10T12:00:00Z", 1_00, "EUR");
  await spend(first, "2026-06-15T12:00:00Z", 1_00, "EUR");
  await spend(first, "2026-07-15T12:00:00Z", 1_00, "GBP");
  await spend(first, "2026-12-31T23:05:00Z", 100);
  await spend(second, "2027-01-01T12:00:00Z", 200);
  await spend(second, "2027-01-01T13:00:00Z", 500, "RSD", "home");
  await spend(second, "2027-01-31T22:59:00Z", 400);
  await spend(first, "2027-01-31T23:00:00Z", 1);
  await spend(stranger, "2027-01-01T09:00:00Z", 1);
  const gone = await spend(first, "2027-01-01T09:00:00Z", 1);
  await call(first, "DELETE", `/expenses/${gone}`, { version: 1 });
  const voided = await spend(first, "2027-01-02T09:00:00Z", 1);
  app.db.prepare("UPDATE expenses SET voided_at=? WHERE workspace_id=? AND id=?").run(now, first.workspaceId, voided);
  await call(first, "POST", "/incomes", income({ occurredAt: "2027-01-01T09:00:00Z", amountMinor: 245_000_00 }));
  const path = "/analytics/balance?from=2027-01-15&to=2027-01-31&currency=RSD&tz=Europe/Belgrade&sources=6";
  const plain = (await call(first, "GET", path)).json();
  assert.equal(plain.split, undefined);
  const { split, rateDate, ...totals } = (await call(second, "GET", path + "&split=1")).json();
  assert.equal(rateDate, "2026-06-10", "the breakdown includes the prior year’s foreign expenses");
  assert.deepEqual(totals, plain);
  assert.equal(totals.expenseMinor, 400);
  assert.equal(split.incomeMinor, 245_000_00);
  assert.equal(split.ratesToRsd.EUR, 117);
  assert.deepEqual(split.expenses.sort((a: { date: string; categoryId: string }, b: typeof a) =>
    a.date.localeCompare(b.date) || a.categoryId.localeCompare(b.categoryId)), [
    { date: "2026-01", categoryId: "products", amountMinor: 30 },
    { date: "2026-06", categoryId: "products", amountMinor: 235_00 },
    { date: "2026-07", categoryId: "products", amountMinor: null },
    { date: "2027-01-01", categoryId: "home", amountMinor: 500 },
    { date: "2027-01-01", categoryId: "products", amountMinor: 300 },
    { date: "2027-01-31", categoryId: "products", amountMinor: 400 }
  ]);
  for (const value of ["", "0", "2", "1&split=1"]) {
    assert.equal((await call(first, "GET", path + "&split=" + value)).statusCode, 400);
  }
});

test("the balance follows the client's calendar at the edge of a month", async () => {
  const workspace = member("Полночь");
  // 23:30 UTC 31 октября — это уже 1 ноября в Белграде.
  await call(workspace, "POST", "/incomes", income({ amountMinor: 700, occurredAt: "2026-10-31T23:30:00.000Z" }));
  const belgrade = await call(workspace, "GET", "/analytics/balance?from=2026-11-01&to=2026-11-30&tz=Europe/Belgrade");
  assert.equal(belgrade.json().incomeMinor, 700);
  const utc = await call(workspace, "GET", "/analytics/balance?from=2026-11-01&to=2026-11-30&tz=UTC");
  assert.equal(utc.json().incomeMinor, 0);
});

test("the balance refuses impossible periods", async () => {
  for (const query of ["from=2026-11-01&to=2026-10-01", "from=2026-02-30&to=2026-03-01", "from=2026-11-01&to=2026-11-30&seriesFrom=2026-12-01",
    "from=2026-11-01&to=2026-11-30&seriesFrom=1990-01-01", "from=2026-11-01&to=2026-11-30&currency=XXXX"]) {
    const response = await api("GET", `/analytics/balance?${query}`);
    assert.equal(response.statusCode, 400, `${query}: ${response.body}`);
  }
});

test("the balance counts a record without a rate but leaves it out of the sums", async () => {
  const workspace = member("Без курса");
  await call(workspace, "POST", "/incomes", income({ amountMinor: 50_000, currency: "GBP", categoryId: "side-job", occurredAt: "2026-11-06T09:00:00.000Z" }));
  await call(workspace, "POST", "/incomes", income({ amountMinor: 1_000_000, occurredAt: "2026-11-05T09:00:00.000Z" }));
  const balance = (await call(workspace, "GET", "/analytics/balance?from=2026-11-01&to=2026-11-30&currency=RSD&tz=Europe/Belgrade")).json();
  assert.equal(balance.incomeCount, 2, "both incomes of the period are counted, as expenseCount is in the spending analytics");
  assert.equal(balance.incomeMinor, 1_000_000);
  assert.deepEqual(balance.missingCurrencies, ["GBP"]);
  assert.deepEqual(balance.incomeCategories.map((item: { categoryId: string; amountMinor: number; count: number }) => [item.categoryId, item.amountMinor, item.count]),
    [["salary", 1_000_000, 1], ["side-job", 0, 1]]);
  const extended = (await call(workspace, "GET", "/analytics/balance?from=2026-12-01&to=2026-12-31&sources=6&currency=RSD&tz=UTC")).json();
  assert.deepEqual(extended.missingCurrencies, []);
  assert.deepEqual(extended.sourcesByMonth.at(-2).sources[1], { categoryId: "side-job", lastDay: 6, amountMinor: 0, missingRate: true });
});

test("a malformed operation gets its own error and does not take the rest of the batch down", async () => {
  const good = income();
  const response = await api("POST", "/sync", { operations: [
    { operationId: randomUUID(), type: "createIncome", payload: { ...income(), id: { nested: true } } },
    { operationId: randomUUID(), type: "createIncome", payload: { ...income(), currency: 5 } },
    { operationId: randomUUID(), type: "createExpense", payload: { id: randomUUID(), amountMinor: 100, currency: 7, categoryId: "products", occurredAt: now } },
    { operationId: randomUUID(), type: "createIncome", payload: good }
  ] });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json().results.map((item: { status: string; error?: { code: string } }) => item.error?.code ?? item.status), ["VALIDATION", "VALIDATION", "VALIDATION", "applied"]);
  assert.equal(app.db.prepare("SELECT count(*) FROM incomes WHERE workspace_id=? AND id=?").pluck().get(owner.workspaceId, good.id), 1);
});

test("a deleted workspace leaves no incomes and no income categories behind", async () => {
  const leaving = member("Уходит");
  const kept = app.db.prepare("SELECT count(*) FROM incomes WHERE workspace_id=?").pluck().get(owner.workspaceId) as number;
  const category = await call(leaving, "POST", "/income-categories", { name: "Премия", color: "#7cb98b" });
  assert.equal(category.statusCode, 201, category.body);
  await call(leaving, "POST", "/incomes", income({ categoryId: category.json().id }));
  const gone = income();
  await call(leaving, "POST", "/incomes", gone);
  await call(leaving, "DELETE", `/incomes/${gone.id}`, { version: 1 });
  await call(leaving, "POST", "/sync", { operations: [{ operationId: randomUUID(), type: "createIncome", payload: income({ categoryId: "gifts" }) }] });
  await call(leaving, "DELETE", "/income-categories/cashback", { version: 1 });
  await call(leaving, "POST", "/expenses", { id: randomUUID(), amountMinor: 900, currency: "RSD", categoryId: "products", occurredAt: now });
  const count = (table: string) => app.db.prepare(`SELECT count(*) FROM ${table} WHERE workspace_id=?`).pluck().get(leaving.workspaceId);
  assert.deepEqual([count("incomes"), count("income_categories")], [3, 6]);

  app.db.transaction(() => {
    // Прежние таблицы держатся за пространство без каскада — их строки убираются руками, как это сделал бы будущий
    // маршрут удаления. Доходы и их категории — нет: они уходят вместе с пространством.
    for (const table of ["sync_operations", "expenses", "categories", "memberships"]) {
      app.db.prepare(`DELETE FROM ${table} WHERE workspace_id=?`).run(leaving.workspaceId);
    }
    app.db.prepare("DELETE FROM workspaces WHERE id=?").run(leaving.workspaceId);
  })();
  assert.deepEqual([count("incomes"), count("income_categories")], [0, 0]);
  assert.deepEqual(app.db.pragma("foreign_key_check"), []);
  assert.equal(app.db.prepare("SELECT count(*) FROM incomes WHERE workspace_id=?").pluck().get(owner.workspaceId), kept, "other workspaces keep theirs");
});

test("the database itself keeps income category names unique, whatever the letter case", () => {
  const insert = app.db.prepare(`INSERT INTO income_categories(workspace_id,id,name,name_key,sort_order,created_at,updated_at) VALUES (?,?,?,?,9,?,?)`);
  assert.throws(() => insert.run(owner.workspaceId, randomUUID(), "ЗАРПЛАТА", "зарплата", now, now), /UNIQUE/);
  assert.equal(app.db.prepare("SELECT name_key FROM income_categories WHERE workspace_id=? AND id='salary'").pluck().get(owner.workspaceId), "зарплата");
  // Удаление профиля находит его записи поиском по индексу, а не просмотром всех трат и доходов.
  for (const table of ["expenses", "incomes"]) {
    const plan = app.db.prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM ${table} WHERE created_by_user_id=?`).all("someone") as Array<{ detail: string }>;
    assert.ok(plan.some((step) => /^SEARCH \w+ USING (COVERING )?INDEX \w+ \(created_by_user_id=\?\)/.test(step.detail)), `${table}: ${JSON.stringify(plan)}`);
  }
});

const sync = (who: Member, operations: unknown[]) =>
  app.inject({ method: "POST", url: `/api/workspaces/${who.workspaceId}/sync`, headers: who.headers, payload: { operations } });
const operation = (type: string, payload: Record<string, unknown>) => ({ operationId: randomUUID(), type, payload });
const outcomes = (response: { json(): { results: Array<{ status: string; error?: { code: string } }> } }) =>
  response.json().results.map((item) => item.error?.code ?? item.status);

test("an impossible moment is refused for incomes and expenses alike, one operation at a time in the queue", async () => {
  for (const occurredAt of ["2026-11-31T10:00:00Z", "0", "2026-02-29T10:00:00.000Z", "2026-11-05T24:00:00Z", "2026-11-05T10:60:00Z",
    "2026-11-05T10:00:00", "2026-11-05", "2026-11-05 10:00:00Z", "2026-11-05T10:00:00+25:00", "Thu, 05 Nov 2026 10:00:00 GMT",
    // По UTC это уже 10000 и 99 год, а поддерживаются 1970–9999.
    "9999-12-31T23:30:00-01:00", "0100-01-01T00:00:00+01:00", "1970-01-01T00:30:00+01:00"]) {
    const asIncome = await api("POST", "/incomes", income({ occurredAt }));
    assert.equal(asIncome.statusCode, 400, `${occurredAt}: ${asIncome.body}`);
    assert.equal(asIncome.json().error.code, "VALIDATION");
    const asExpense = await api("POST", "/expenses", { id: randomUUID(), amountMinor: 100, currency: "RSD", categoryId: "products", occurredAt });
    assert.equal(asExpense.statusCode, 400, `${occurredAt}: ${asExpense.body}`);
    assert.equal(asExpense.json().error.code, "VALIDATION");
  }
  // Смещение — тоже момент: хранится в UTC.
  const shifted = await api("POST", "/incomes", income({ occurredAt: "2026-11-05T09:00:00+02:00" }));
  assert.equal(shifted.statusCode, 201, shifted.body);
  assert.equal(shifted.json().occurredAt, "2026-11-05T07:00:00.000Z");
  const moved = await api("PATCH", `/incomes/${shifted.json().id}`, { occurredAt: "2026-11-31T10:00:00Z", version: 1 });
  assert.equal(moved.statusCode, 400, moved.body);
  assert.equal((await api("GET", `/incomes/${shifted.json().id}`)).json().occurredAt, "2026-11-05T07:00:00.000Z");
  for (const path of ["/incomes", "/expenses"]) {
    const page = await api("GET", `${path}?cursor=${encodeURIComponent(`2026-11-31T10:00:00.000Z|${randomUUID()}`)}`);
    assert.equal(page.statusCode, 400, `${path}: ${page.body}`);
  }

  const good = income();
  const synced = await api("POST", "/sync", { operations: [
    operation("createIncome", income({ occurredAt: "2026-11-31T10:00:00Z" })),
    operation("createExpense", { id: randomUUID(), amountMinor: 100, currency: "RSD", categoryId: "products", occurredAt: "2026-02-30T10:00:00Z" }),
    operation("updateIncome", { id: shifted.json().id, occurredAt: "2026-11-05T25:00:00Z", version: 1 }),
    operation("createIncome", good)
  ] });
  assert.equal(synced.statusCode, 200, synced.body);
  assert.deepEqual(outcomes(synced), ["VALIDATION", "VALIDATION", "VALIDATION", "applied"]);
  assert.equal((await api("GET", `/incomes/${good.id}`)).statusCode, 200, "the next correct operation is saved");
});

test("the server takes back its own moments and cursors at the edges of the supported years", async () => {
  const workspace = member("Края");
  const edges = ["1970-01-01T00:30:00+00:30", "9999-12-31T22:30:00-01:00"];
  const stored = ["1970-01-01T00:00:00.000Z", "9999-12-31T23:30:00.000Z"];
  for (const [path, list, body] of [
    ["/incomes", "incomes", (occurredAt: string) => income({ occurredAt })],
    ["/expenses", "expenses", (occurredAt: string) => ({ id: randomUUID(), amountMinor: 100, currency: "RSD", categoryId: "products", occurredAt, note: "Край", tagIds: [] })]
  ] as const) {
    const ids: string[] = [];
    for (const [index, occurredAt] of edges.entries()) {
      const created = await call(workspace, "POST", path, body(occurredAt));
      assert.equal(created.statusCode, 201, `${path} ${occurredAt}: ${created.body}`);
      assert.equal(created.json().occurredAt, stored[index]);
      ids.push(created.json().id);
      // Правка присылает запись целиком, с моментом из ответа сервера; удаление и «Отменить» — тоже.
      const record = created.json();
      const kind = path === "/incomes" ? "Income" : "Expense";
      const fields = { amountMinor: record.amountMinor, currency: record.currency, categoryId: record.categoryId, occurredAt: record.occurredAt };
      const edited = await sync(workspace, [operation(`update${kind}`, { id: record.id, ...fields, note: "Поправлено", version: 1 })]);
      assert.deepEqual(outcomes(edited), ["applied"], `${path} ${occurredAt}`);
      assert.equal((await call(workspace, "DELETE", `${path}/${record.id}`, { version: 2 })).statusCode, 204);
      const back = await sync(workspace, [operation(`update${kind}`, { id: record.id, ...fields, note: "Поправлено", version: 3 })]);
      assert.deepEqual(outcomes(back), ["applied"], `${path} ${occurredAt}: brought back`);
    }
    const first = await call(workspace, "GET", `${path}?limit=1`);
    assert.equal(first.statusCode, 200, first.body);
    assert.deepEqual(first.json()[list].map((item: { id: string }) => item.id), [ids[1]]);
    const second = await call(workspace, "GET", `${path}?limit=1&cursor=${encodeURIComponent(first.json().nextCursor)}`);
    assert.equal(second.statusCode, 200, second.body);
    assert.deepEqual(second.json()[list].map((item: { id: string }) => item.id), [ids[0]]);
  }
});

test("both analytics agree on the last two days of the supported years", async () => {
  const edge = member("Край");
  // Записи в динарах, курсы не нужны; покрытие — чтобы расчёт не ходил к источнику.
  coverRates(app, "9999-12-01", "9999-12-31");
  for (const [occurredAt, amountMinor] of [["9999-12-29T12:00:00.000Z", 15_000], ["9999-12-31T23:59:59.999Z", 10_000]] as const) {
    assert.equal((await call(edge, "POST", "/incomes", income({ amountMinor, occurredAt }))).statusCode, 201);
    const expense = await call(edge, "POST", "/expenses", { id: randomUUID(), amountMinor, currency: "RSD", categoryId: "products", occurredAt });
    assert.equal(expense.statusCode, 201, expense.body);
  }
  for (const [to, total, count] of [["9999-12-29", 15_000, 1], ["9999-12-30", 15_000, 1], ["9999-12-31", 25_000, 2]] as const) {
    const spending = await call(edge, "GET", `/analytics?from=9999-12-29&to=${to}&currency=RSD&tz=UTC`);
    const balance = await call(edge, "GET", `/analytics/balance?from=9999-12-29&to=${to}&currency=RSD&tz=UTC`);
    assert.equal(balance.statusCode, 200, balance.body);
    const { incomeMinor, incomeCount, expenseMinor, expenseCount } = balance.json();
    assert.deepEqual([spending.json().totalMinor, expenseMinor, expenseCount, incomeMinor, incomeCount], [total, total, count, total, count], `to ${to}`);
  }
});

test("null in a required field of an edit is refused and does not bring a deleted income back", async () => {
  const body = income({ categoryId: "gifts", note: "Премия" });
  assert.equal((await call(partner, "POST", "/incomes", body)).statusCode, 201);
  assert.equal((await api("DELETE", `/incomes/${body.id}`, { version: 1 })).statusCode, 204);
  const stored = () => app.db.prepare("SELECT version,deleted_at FROM incomes WHERE workspace_id=? AND id=?").get(owner.workspaceId, body.id) as { version: number; deleted_at: string | null };
  for (const field of ["amountMinor", "currency", "categoryId", "occurredAt"]) {
    const response = await api("PATCH", `/incomes/${body.id}`, { [field]: null, version: 2 });
    assert.equal(response.statusCode, 400, `${field}: ${response.body}`);
    assert.equal(response.json().error.code, "VALIDATION");
    const queued = await sync(owner, [operation("updateIncome", { id: body.id, [field]: null, version: 2 })]);
    assert.deepEqual(outcomes(queued), ["VALIDATION"], field);
    assert.equal(stored().version, 2, `${field}: the version stays`);
    assert.ok(stored().deleted_at, `${field}: the income stays deleted`);
  }
  // «Отменить» после удаления присылает запись целиком — она возвращается, и заметку можно стереть.
  const back = await api("PATCH", `/incomes/${body.id}`, { amountMinor: body.amountMinor, currency: "RSD", categoryId: "gifts", occurredAt: body.occurredAt, note: "Премия", version: 2 });
  assert.equal(back.statusCode, 200, back.body);
  assert.equal(back.json().deletedAt, null);
  assert.equal(back.json().version, 3);
  const cleared = await api("PATCH", `/incomes/${body.id}`, { note: null, version: 3 });
  assert.equal(cleared.statusCode, 200, cleared.body);
  assert.equal(cleared.json().note, null);
});

test("null in a required field of an expense edit is refused and does not bring a deleted expense back", async () => {
  const body = { id: randomUUID(), amountMinor: 120_000, currency: "RSD", categoryId: "eating-out", occurredAt: "2026-11-06T12:00:00.000Z", note: "Ужин", tagIds: [] };
  assert.equal((await call(partner, "POST", "/expenses", body)).statusCode, 201);
  assert.equal((await api("DELETE", `/expenses/${body.id}`, { version: 1 })).statusCode, 204);
  const stored = () => app.db.prepare("SELECT version,deleted_at FROM expenses WHERE workspace_id=? AND id=?").get(owner.workspaceId, body.id) as { version: number; deleted_at: string | null };
  for (const field of ["amountMinor", "currency", "categoryId", "occurredAt"]) {
    const response = await api("PATCH", `/expenses/${body.id}`, { [field]: null, version: 2 });
    assert.equal(response.statusCode, 400, `${field}: ${response.body}`);
    assert.equal(response.json().error.code, "VALIDATION");
    const queued = await sync(owner, [operation("updateExpense", { id: body.id, [field]: null, version: 2 })]);
    assert.deepEqual(outcomes(queued), ["VALIDATION"], field);
    assert.equal(stored().version, 2, `${field}: the version stays`);
    assert.ok(stored().deleted_at, `${field}: the expense stays deleted`);
  }
  // «Отменить» после удаления присылает запись целиком, как клиентская очередь: расход возвращается с автором.
  const back = await sync(owner, [operation("updateExpense", { ...body, version: 2 })]);
  assert.deepEqual(outcomes(back), ["applied"]);
  const restored = back.json().results[0].expense;
  assert.deepEqual([restored.amountMinor, restored.categoryId, restored.note, restored.deletedAt, restored.version, restored.createdByUserId],
    [120_000, "eating-out", "Ужин", null, 3, partner.userId]);
  const cleared = await api("PATCH", `/expenses/${body.id}`, { note: null, version: 3 });
  assert.equal(cleared.statusCode, 200, cleared.body);
  assert.equal(cleared.json().note, null);
});

test("an income deleted and brought back through the queue keeps what it was and who wrote it", async () => {
  const body = income({ amountMinor: 50_000, currency: "EUR", categoryId: "gifts", note: "Премия", occurredAt: "2026-11-06T09:00:00.000Z" });
  const written = await sync(partner, [operation("createIncome", body), operation("deleteIncome", { id: body.id, version: 1 })]);
  assert.deepEqual(outcomes(written), ["applied", "applied"]);
  const restored = await sync(owner, [operation("updateIncome", {
    id: body.id, amountMinor: 50_000, currency: "EUR", categoryId: "gifts", occurredAt: body.occurredAt, note: "Премия", version: 2
  })]);
  assert.deepEqual(outcomes(restored), ["applied"]);
  const back = restored.json().results[0].income;
  assert.deepEqual([back.amountMinor, back.currency, back.categoryId, back.note, back.occurredAt, back.deletedAt, back.version],
    [50_000, "EUR", "gifts", "Премия", "2026-11-06T09:00:00.000Z", null, 3]);
  assert.equal(back.createdByUserId, partner.userId, "the one who brought it back does not become its author");
  const seen = (await call(partner, "GET", "/bootstrap?tz=Europe/Belgrade")).json().incomes.find((item: { id: string }) => item.id === body.id);
  assert.equal(seen?.version, 3);
});

test("two members see each other's incomes: one writes offline, the other edits", async () => {
  const body = income({ amountMinor: 3_000_000, categoryId: "side-job", note: "Перевод", occurredAt: "2026-11-07T09:00:00.000Z" });
  assert.deepEqual(outcomes(await sync(partner, [operation("createIncome", body)])), ["applied"]);
  const seenByOwner = (await api("GET", "/bootstrap?tz=Europe/Belgrade")).json().incomes.find((item: { id: string }) => item.id === body.id);
  assert.deepEqual([seenByOwner?.amountMinor, seenByOwner?.createdByUserId, seenByOwner?.version], [3_000_000, partner.userId, 1]);
  const edited = await api("PATCH", `/incomes/${body.id}`, { amountMinor: 3_200_000, note: "Перевод и чаевые", version: 1 });
  assert.equal(edited.statusCode, 200, edited.body);
  const seenByPartner = (await call(partner, "GET", "/bootstrap?tz=Europe/Belgrade")).json().incomes.find((item: { id: string }) => item.id === body.id);
  assert.deepEqual([seenByPartner?.amountMinor, seenByPartner?.note, seenByPartner?.version, seenByPartner?.createdByUserId],
    [3_200_000, "Перевод и чаевые", 2, partner.userId]);
  const stale = await sync(partner, [operation("updateIncome", { id: body.id, amountMinor: 1, version: 1 })]);
  assert.deepEqual(outcomes(stale), ["VERSION_CONFLICT"]);
  assert.equal(stale.json().results[0].current.amountMinor, 3_200_000, "the conflict brings the other member's edit");
});

test("pages of incomes with the same moment neither repeat nor skip one", async () => {
  const workspace = member("Курсор");
  const sameMoment = "2026-11-08T09:00:00.000Z";
  const written = [
    ...Array.from({ length: 5 }, () => income({ amountMinor: 100, occurredAt: sameMoment })),
    income({ amountMinor: 100, occurredAt: "2026-11-09T09:00:00.000Z" }),
    income({ amountMinor: 100, occurredAt: "2026-11-07T09:00:00.000Z" })
  ];
  for (const body of written) assert.equal((await call(workspace, "POST", "/incomes", body)).statusCode, 201);
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const page = await call(workspace, "GET", `/incomes?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    assert.equal(page.statusCode, 200, page.body);
    assert.ok(page.json().incomes.length <= 2);
    seen.push(...page.json().incomes.map((item: { id: string }) => item.id));
    cursor = page.json().nextCursor;
  } while (cursor);
  const expected = [...written].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt) || b.id.localeCompare(a.id)).map((item) => item.id);
  assert.deepEqual(seen, expected);
});

test("a card payment keeps the author who sorted it, even after another member splits it", async () => {
  const transactionId = randomUUID();
  app.db.prepare(`INSERT INTO card_transactions
    (id,workspace_id,source,connection_id,external_key,side,trade_status,provider_status,amount_minor,currency,merchant_name,occurred_at,review_status,raw_json,created_at,updated_at)
    VALUES (?,?,'tbank',NULL,?,'debit','1','1',300000,'RSD','Магазин','2026-11-10T10:00:00.000Z','pending','{}',?,?)`)
    .run(transactionId, owner.workspaceId, `author-test#${transactionId}`, now, now);
  const sorted = await call(partner, "POST", `/integrations/card-queue/transactions/${transactionId}/classify`, { categoryId: "products" });
  assert.equal(sorted.statusCode, 200, sorted.body);
  const expenseId = app.db.prepare("SELECT expense_id FROM card_transactions WHERE workspace_id=? AND id=?").pluck().get(owner.workspaceId, transactionId) as string;
  const split = await api("POST", `/expenses/${expenseId}/split`, { version: 1, parts: [{ amountMinor: 100_000 }, { amountMinor: 200_000, categoryId: "other" }] });
  assert.equal(split.statusCode, 200, split.body);
  const parts = split.json().expenses as Array<{ id: string; createdByUserId: string | null }>;
  assert.deepEqual(parts.map((part) => part.createdByUserId), [partner.userId, partner.userId], "not the member who split it");
  const links = app.db.prepare(`SELECT source_transaction_id FROM expenses WHERE workspace_id=? AND id IN (${parts.map(() => "?").join(",")})`)
    .pluck().all(owner.workspaceId, ...parts.map((part) => part.id));
  assert.deepEqual(links, [transactionId, transactionId], "both parts stay tied to the card payment");
});

test("bringing a hidden category back by name and retrying after a lost answer ends as for spending categories", async () => {
  const workspace = member("Подарки");
  assert.equal((await call(workspace, "DELETE", "/income-categories/gifts", { version: 1 })).statusCode, 204);
  const request = { id: randomUUID(), name: "Подарки", color: "#79a9d1" };
  const first = await call(workspace, "POST", "/income-categories", request);
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().id, "gifts");
  // Ответ потерялся, и тот же запрос ушёл ещё раз: имя уже занято вернувшейся категорией, она и приходит в ответе.
  const retry = await call(workspace, "POST", "/income-categories", request);
  assert.equal(retry.statusCode, 409, retry.body);
  assert.equal(retry.json().error.code, "DUPLICATE");
  assert.deepEqual([retry.json().error.details.current.id, retry.json().error.details.current.archivedAt], ["gifts", null]);
  const spendingHidden = await call(workspace, "DELETE", "/categories/entertainment", { version: 1 });
  assert.equal(spendingHidden.statusCode, 204, spendingHidden.body);
  const spending = { id: randomUUID(), name: "Развлечения", placement: "additional", sortOrder: 1, color: "#79a9d1" };
  assert.equal((await call(workspace, "POST", "/categories", spending)).statusCode, 200);
  const spendingRetry = await call(workspace, "POST", "/categories", spending);
  assert.deepEqual([spendingRetry.statusCode, spendingRetry.json().error.code], [409, "DUPLICATE"], "spending categories answer the same");
});

test("repeated query parameters are a validation error, not a server error", async () => {
  for (const query of ["/incomes?currency=USD&currency=EUR", "/incomes?categoryId=salary&categoryId=gifts", "/incomes?limit=1&limit=2",
    "/incomes?cursor=a&cursor=b", "/incomes?from=2026-11-01&from=2026-11-02", "/analytics/balance?currency=RSD&currency=EUR",
    "/analytics/balance?from=2026-11-01&from=2026-11-02&to=2026-11-30", "/analytics/balance?tz=UTC&tz=Europe/Belgrade",
    "/analytics/balance?seriesFrom=2026-10-01&seriesFrom=2026-09-01",
    // Пустое имя, повторённое перед известным параметром, — тоже повтор.
    "/incomes?=a&=b&currency=RSD&currency=EUR", "/expenses?=a&=b&currency=RSD&currency=EUR",
    "/analytics?=a&=b&currency=RSD&currency=EUR", "/analytics/balance?=a&=b&currency=RSD&currency=EUR"]) {
    const response = await api("GET", query);
    assert.equal(response.statusCode, 400, `${query}: ${response.body}`);
    assert.equal(response.json().error.code, "VALIDATION");
  }
});

test("each record is converted by the rate of its own day", async () => {
  const workspace = member("Курс по дням");
  const post = (path: string, payload: unknown) => call(workspace, "POST", path, payload);
  // В июне 2026 евро стоит 116 динаров до 14-го и 119 с 15-го.
  await post("/incomes", income({ amountMinor: 10_000, currency: "EUR", occurredAt: "2026-06-05T09:00:00.000Z" }));
  await post("/incomes", income({ amountMinor: 10_000, currency: "EUR", occurredAt: "2026-06-20T09:00:00.000Z" }));
  await post("/expenses", { id: randomUUID(), amountMinor: 1_000, currency: "EUR", categoryId: "products", occurredAt: "2026-06-06T09:00:00.000Z" });
  await post("/expenses", { id: randomUUID(), amountMinor: 1_000, currency: "EUR", categoryId: "products", occurredAt: "2026-06-21T09:00:00.000Z" });
  const balance = (await call(workspace, "GET", "/analytics/balance?from=2026-06-01&to=2026-06-30&currency=RSD&tz=Europe/Belgrade")).json();
  assert.equal(balance.incomeMinor, 1_160_000 + 1_190_000);
  assert.equal(balance.expenseMinor, 116_000 + 119_000);
  const analytics = (await call(workspace, "GET", "/analytics?from=2026-06-01&to=2026-06-30&currency=RSD&tz=Europe/Belgrade")).json();
  assert.deepEqual(analytics.daily.map((item: { date: string; amountMinor: number }) => [item.date, item.amountMinor]),
    [["2026-06-06", 116_000], ["2026-06-21", 119_000]]);
  const daily = (await call(workspace, "GET", "/bootstrap?tz=Europe/Belgrade")).json().rates.daily;
  assert.deepEqual([daily["2026-06-05"]?.EUR, daily["2026-06-20"]?.EUR], [116, 119]);
});
