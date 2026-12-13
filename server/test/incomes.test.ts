import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { createSession, sessionCookieName } from "../src/auth.js";
import { seedWorkspaceCategories, seedWorkspaceIncomeCategories } from "../src/db.js";
import { registerTenantDomainRoutes } from "../src/tenant-domain.js";
import { createUser } from "../src/users.js";
import { createWorkspace } from "../src/workspaces.js";
import { buildTestApp, testConfig } from "./test-app.js";

const config = testConfig();
const app = await buildTestApp({ config, plugins: [registerTenantDomainRoutes] });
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

/* Курсы с запасом вокруг всех дат теста: аналитика не ходит в сеть, когда кэш покрывает период. */
function seedRates(rates: Record<string, Record<string, number>>): void {
  const insert = app.db.prepare(`INSERT INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at)
    VALUES (?, 'EUR', ?, ?, ?) ON CONFLICT(rate_date,base_currency,quote_currency) DO UPDATE SET rate=excluded.rate`);
  for (const [date, quotes] of Object.entries(rates)) {
    for (const [quote, rate] of Object.entries(quotes)) insert.run(date, quote, rate, now);
    insert.run(date, "EUR", 1, now);
  }
}
seedRates({ "2025-01-01": { RSD: 117, USD: 1.1 }, "2026-10-15": { RSD: 117, USD: 1.1 }, "2027-12-31": { RSD: 117, USD: 1.1 } });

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
  // Удаление профиля находит его записи по индексу, а не просмотром всех трат и доходов.
  for (const table of ["expenses", "incomes"]) {
    const plan = app.db.prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM ${table} WHERE created_by_user_id=?`).all("someone") as Array<{ detail: string }>;
    assert.ok(plan.some((step) => step.detail.includes(`${table}_author_idx`)), `${table}: ${JSON.stringify(plan)}`);
  }
});

const sync = (who: Member, operations: unknown[]) =>
  app.inject({ method: "POST", url: `/api/workspaces/${who.workspaceId}/sync`, headers: who.headers, payload: { operations } });
const operation = (type: string, payload: Record<string, unknown>) => ({ operationId: randomUUID(), type, payload });
const outcomes = (response: { json(): { results: Array<{ status: string; error?: { code: string } }> } }) =>
  response.json().results.map((item) => item.error?.code ?? item.status);

test("an impossible moment is refused for incomes and expenses alike, one operation at a time in the queue", async () => {
  for (const occurredAt of ["2026-11-31T10:00:00Z", "0", "2026-02-29T10:00:00.000Z", "2026-11-05T24:00:00Z", "2026-11-05T10:60:00Z",
    "2026-11-05T10:00:00", "2026-11-05", "2026-11-05 10:00:00Z", "2026-11-05T10:00:00+25:00", "Thu, 05 Nov 2026 10:00:00 GMT"]) {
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

test("repeated query parameters are a validation error, not a server error", async () => {
  for (const query of ["/incomes?currency=USD&currency=EUR", "/incomes?categoryId=salary&categoryId=gifts", "/incomes?limit=1&limit=2",
    "/incomes?cursor=a&cursor=b", "/incomes?from=2026-11-01&from=2026-11-02", "/analytics/balance?currency=RSD&currency=EUR",
    "/analytics/balance?from=2026-11-01&from=2026-11-02&to=2026-11-30", "/analytics/balance?tz=UTC&tz=Europe/Belgrade",
    "/analytics/balance?seriesFrom=2026-10-01&seriesFrom=2026-09-01"]) {
    const response = await api("GET", query);
    assert.equal(response.statusCode, 400, `${query}: ${response.body}`);
    assert.equal(response.json().error.code, "VALIDATION");
  }
});
