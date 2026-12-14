import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { createSession, sessionCookieName } from "../src/auth.js";
import { registerTenantDomainRoutes } from "../src/tenant-domain.js";
import { createUser } from "../src/users.js";
import { createWorkspace } from "../src/workspaces.js";
import { buildTestApp, testConfig } from "./test-app.js";

const config = testConfig();
const app = await buildTestApp({ config, plugins: [registerTenantDomainRoutes] });
after(() => app.close());
const tz = "Europe/Belgrade";

function member(name: string) {
  const user = createUser(app.db, name, new Date().toISOString());
  const session = createSession(app.db, config, { userId: user.id });
  const headers = {
    cookie: `${sessionCookieName(config)}=${app.signCookie(session.token)}`,
    origin: config.appOrigin,
    "x-moapp-expected-user-id": user.id,
    "x-moapp-expected-session-id": session.id
  };
  return { id: user.id, headers };
}
const owner = member("Owner"), partner = member("Partner"), other = member("Other");

function home(currency = "RSD") {
  const id = randomUUID();
  createWorkspace(app.db, { id, name: "Дом", currency, ownerUserId: owner.id });
  app.db.prepare("INSERT INTO memberships(workspace_id,user_id,joined_at) VALUES (?,?,?)").run(id, partner.id, new Date().toISOString());
  const base = `/api/workspaces/${id}`;
  const put = (amountMinor: number, who = owner, zone = tz) => app.inject({
    method: "PUT", url: base + "/goal", headers: who.headers, payload: { amountMinor, tz: zone }
  });
  const putMonth = (month: string, amountMinor: number | null, who = owner, zone = tz) => app.inject({
    method: "PUT", url: base + "/goal", headers: who.headers, payload: { months: [{ month, amountMinor }], tz: zone }
  });
  const remove = () => app.inject({ method: "DELETE", url: base + "/goal?tz=Europe%2FBelgrade", headers: partner.headers });
  const bootstrap = async (who = owner) => {
    const answer = await app.inject({ method: "GET", url: base + "/bootstrap?tz=Europe%2FBelgrade", headers: who.headers });
    assert.equal(answer.statusCode, 200, answer.body);
    return answer.json();
  };
  return { id, base, put, putMonth, remove, bootstrap };
}

test("members share one goal, changes use the phone month and the last save wins", async (t) => {
  const { put, remove, bootstrap } = home();
  const separate = home();
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2025-01-31T23:15:00Z") });
  const first = { fromMonth: "0000-01", amountMinor: 40000_00, currency: "RSD" };
  assert.deepEqual((await remove()).json(), { months: [], plans: [] });
  assert.deepEqual((await put(40000_00)).json(), { months: [], plans: [first] });
  assert.deepEqual((await put(40000_00)).json(), { months: [], plans: [first] });
  assert.deepEqual((await bootstrap(partner)).goal, { months: [], plans: [first] });
  assert.deepEqual((await separate.bootstrap()).goal, { months: [], plans: [] });
  const january = { ...first, fromMonth: "2025-01", amountMinor: 35000_00 };
  assert.deepEqual((await put(35000_00, partner, "UTC")).json(), { months: [], plans: [first, january] });
  const february = { ...first, fromMonth: "2025-02", amountMinor: 30000_00 };
  assert.deepEqual((await put(30000_00)).json(), { months: [], plans: [first, january, february] });
  const updated = { months: [], plans: [first, january, { ...february, amountMinor: 32000_00 }] };
  assert.deepEqual((await put(32000_00, partner)).json(), updated);
  assert.deepEqual((await bootstrap()).goal, updated);
  const removed = { months: [], plans: [first, january, { ...february, amountMinor: null }] };
  assert.deepEqual((await remove()).json(), removed);
  assert.deepEqual((await remove()).json(), removed);
  assert.deepEqual((await bootstrap()).goal, removed);
  t.mock.timers.setTime(Date.parse("2025-03-12T09:00:00Z"));
  assert.deepEqual((await put(40000_00)).json().plans, [...removed.plans, { ...first, fromMonth: "2025-03" }]);
});

test("the workspace supplies the currency and bootstrap keeps end-of-month rates for old goals", async (t) => {
  const { id, put, bootstrap } = home("JPY");
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2025-02-15T09:00:00Z") });
  assert.equal((await put(101)).statusCode, 200);
  app.db.prepare("UPDATE workspaces SET currency='EUR' WHERE id=?").run(id);
  assert.equal((await put(101)).statusCode, 400);
  assert.deepEqual((await put(500_00)).json().plans, [
    { fromMonth: "0000-01", currency: "JPY", amountMinor: 101 },
    { fromMonth: "2025-02", currency: "EUR", amountMinor: 500_00 }
  ]);
  const add = app.db.prepare("INSERT OR IGNORE INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at) VALUES (?,'EUR',?,?,?)");
  for (const date of ["2025-01-30", "2025-02-01"]) {
    add.run(date, "RSD", 120, date);
    add.run(date, "JPY", date.endsWith("30") ? 150 : 160, date);
  }
  const { daily } = (await bootstrap(partner)).rates;
  assert.equal(daily["2025-01-31"].JPY, 120 / 150);
  assert.equal(daily["2025-02-15"].JPY, 120 / 160);
  assert.equal(daily["2024-02-29"].JPY, 120 / 150);
  assert.equal(daily["2024-01-31"], undefined);
});

test("bad amounts, wrong workspace and cross-origin changes are refused", async () => {
  const { base, put, bootstrap } = home();
  for (const amountMinor of [0, -100, 1.5, 99, 101, null, undefined, "40000", 1e18]) {
    const answer = await app.inject({ method: "PUT", url: base + "/goal", headers: owner.headers, payload: { amountMinor, tz } });
    assert.equal(answer.statusCode, 400, answer.body);
  }
  assert.equal((await put(200, other)).statusCode, 404);
  for (const method of ["PUT", "DELETE"] as const) {
    const call = (origin: string, payload: object) => app.inject({ method, url: base + "/goal", headers: { ...owner.headers, origin }, payload });
    assert.equal((await call("https://invalid.example", { amountMinor: 200, tz })).statusCode, 403);
    assert.equal((await call(config.appOrigin, { amountMinor: 200, tz, workspaceId: randomUUID() })).statusCode, 400);
  }
  assert.deepEqual((await bootstrap()).goal, { months: [], plans: [] });
});

test("both members can set and reset individual months without changing the shared plan", async (t) => {
  const { put, putMonth, bootstrap } = home();
  const separate = home();
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2025-02-15T09:00:00Z") });
  assert.equal((await putMonth("2025-03", 60000_00)).statusCode, 400);
  const { plans } = (await put(40000_00)).json();
  const march = { month: "2025-03", amountMinor: 60000_00, currency: "RSD" };
  const june = { month: "2025-06", amountMinor: 20000_00, currency: "RSD" };
  await putMonth(june.month, june.amountMinor);
  const saved = { plans, months: [march, june] };
  assert.deepEqual((await putMonth(march.month, march.amountMinor, partner)).json(), saved);
  assert.deepEqual((await putMonth(march.month, march.amountMinor, partner)).json(), saved);
  assert.deepEqual((await bootstrap()).goal, saved);
  assert.deepEqual((await separate.bootstrap()).goal.months, []);
  const changed = (await put(45000_00)).json();
  assert.deepEqual(changed.months, [march, june]);
  assert.deepEqual((await bootstrap(partner)).goal, changed);
  assert.deepEqual((await putMonth(march.month, 45000_00)).json().months, [{ ...march, amountMinor: 45000_00 }, june]);
  for (let retry = 0; retry < 2; retry++) {
    assert.deepEqual((await putMonth(march.month, null, partner)).json(), { plans: changed.plans, months: [june] });
  }
  assert.equal((await putMonth("2028-12", 100_00)).statusCode, 200);
});

test("one save changes the plan, months and obligatory categories atomically, including on SQL failure", async (t) => {
  const { id, base, put, putMonth, remove, bootstrap } = home();
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2025-02-15T09:00:00Z") });
  const { plans } = (await put(40000_00)).json();
  const before = (await putMonth("2025-06", 20000_00)).json();
  const march = { month: "2025-03", amountMinor: 60000_00 };
  const reset = { month: "2025-06", amountMinor: null };
  const original = (await bootstrap()).categories;
  const save = (months: unknown, obligatoryCategoryIds = ["home"]) => app.inject({
    method: "PUT", url: base + "/goal", headers: partner.headers, payload: { amountMinor: 45000_00, months, obligatoryCategoryIds, tz }
  });
  assert.equal((await save([reset, march], ["home", "salary"])).statusCode, 400);
  assert.deepEqual((await bootstrap()).goal, before);
  assert.deepEqual((await bootstrap()).categories, original);
  for (const months of [null, {}, [null], [march, march], [reset, { ...march, amountMinor: 1 }]]) {
    assert.equal((await save(months)).statusCode, 400);
  }
  for (const amountMinor of [null, 7000_00]) {
    const closed = await save([reset, march, { month: "2025-01", amountMinor }]);
    assert.equal(closed.statusCode, 409);
    assert.equal(closed.json().error.code, "GOAL_MONTH_CLOSED");
    assert.deepEqual(closed.json().error.details, { month: "2025-01" });
    assert.deepEqual((await bootstrap()).goal, before);
    assert.deepEqual((await bootstrap()).categories, original);
  }
  app.db.exec(`CREATE TEMP TRIGGER refuse_month BEFORE INSERT ON goal_months
    WHEN NEW.workspace_id='${id}' AND NEW.month='2025-03' BEGIN SELECT RAISE(ABORT, 'failed'); END`);
  try {
    assert.equal((await save([reset, march])).statusCode, 500);
    assert.deepEqual((await bootstrap()).goal, before);
    assert.deepEqual((await bootstrap()).categories, original);
  } finally {
    app.db.exec("DROP TRIGGER refuse_month");
  }
  const saved = {
    plans: [...plans, { fromMonth: "2025-02", amountMinor: 45000_00, currency: "RSD" }],
    months: [{ ...march, currency: "RSD" }]
  };
  const { categories, ...goal } = (await save([reset, march])).json();
  assert.deepEqual(goal, saved);
  assert.equal(categories.find((row: { id: string }) => row.id === "home").obligatory, true);
  const shared = await bootstrap();
  assert.deepEqual(shared.goal, saved);
  assert.deepEqual(shared.categories, categories);
  await put(35000_00);
  assert.deepEqual((await bootstrap()).categories, categories);
  await remove();
  assert.deepEqual((await bootstrap()).categories, categories);
  const invalid = await app.inject({
    method: "PUT", url: base + "/goal", headers: owner.headers, payload: { months: [march], obligatoryCategoryIds: [], tz }
  });
  assert.equal(invalid.statusCode, 400, "a selection alone cannot enable monthly overrides");
  assert.deepEqual((await bootstrap()).categories, categories);
});

test("the device calendar closes a month for both saving and resetting", async (t) => {
  const { put, putMonth, bootstrap } = home();
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2025-01-31T23:15:00Z") });
  await put(40000_00);
  const saved = await putMonth("2025-01", 35000_00, partner, "UTC");
  assert.equal(saved.statusCode, 200);
  for (const amount of [100_00, null]) {
    const closed = await putMonth("2025-01", amount);
    assert.equal(closed.statusCode, 409);
    assert.equal(closed.json().error.code, "GOAL_MONTH_CLOSED");
  }
  assert.deepEqual((await bootstrap()).goal, saved.json());
  assert.equal((await putMonth("2025-02", 12000_00)).statusCode, 200);
});

test("month amounts use workspace currency and bootstrap includes its rates after a currency change", async (t) => {
  const { id, put, putMonth, bootstrap } = home();
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2025-02-15T09:00:00Z") });
  await put(40000_00);
  const changeCurrency = app.db.prepare("UPDATE workspaces SET currency=? WHERE id=?");
  changeCurrency.run("JPY", id);
  const march = { month: "2025-03", amountMinor: 101, currency: "JPY" };
  assert.deepEqual((await putMonth(march.month, march.amountMinor, partner)).json().months, [march]);
  changeCurrency.run("EUR", id);
  assert.equal((await putMonth(march.month, 101)).statusCode, 400);
  const add = app.db.prepare("INSERT OR REPLACE INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at) VALUES (?,'EUR',?,?,?)");
  const today = "2025-02-15";
  add.run(today, "RSD", 120, today);
  add.run(today, "JPY", 160, today);
  const result = await bootstrap();
  assert.deepEqual(result.goal.months, [march]);
  assert.equal(result.rates.daily[today].JPY, 120 / 160);
});

test("individual months reject invalid input, non-members and cross-origin changes", async (t) => {
  const { base, put, putMonth, bootstrap } = home();
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2025-02-15T09:00:00Z") });
  const saved = (await put(40000_00)).json();
  for (const month of ["2025-00", "2025-13", "2025-2", "2025-02-01", "wrong"]) {
    assert.equal((await putMonth(month, 100_00)).statusCode, 400);
  }
  const call = (payload: object, origin = config.appOrigin) => app.inject({
    method: "PUT", url: base + "/goal", headers: { ...owner.headers, origin }, payload: { months: [{ month: "2025-03", ...payload }], tz }
  });
  for (const amountMinor of [0, -100, 1.5, 101, undefined, "40000", 1e18]) {
    assert.equal((await call({ amountMinor, tz })).statusCode, 400);
  }
  assert.equal((await call({ amountMinor: 100, workspaceId: randomUUID(), tz })).statusCode, 400);
  assert.equal((await call({ amountMinor: 100, tz }, "https://invalid.example")).statusCode, 403);
  assert.equal((await putMonth("2025-03", 100, other)).statusCode, 404);
  assert.deepEqual((await bootstrap()).goal, saved);
});

test("removal clears only this workspace's open months and rolls back both changes on failure", async (t) => {
  const space = home(), separate = home();
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2025-01-15T09:00:00Z") });
  for (const { put, putMonth } of [space, separate]) {
    await put(40000_00);
    for (const month of ["2025-01", "2025-02", "2025-03"]) {
      assert.equal((await putMonth(month, 60000_00)).statusCode, 200);
    }
  }
  t.mock.timers.setTime(Date.parse("2025-01-31T23:15:00Z"));
  const saved = (await space.bootstrap()).goal;
  app.db.exec(`CREATE TEMP TRIGGER refuse BEFORE DELETE ON goal_months
    WHEN OLD.month='2025-03' BEGIN SELECT RAISE(ABORT, 'failed'); END`);
  assert.equal((await space.remove()).statusCode, 500);
  assert.deepEqual((await space.bootstrap()).goal, saved);
  app.db.exec("DROP TRIGGER refuse");
  const removed = (await space.remove()).json();
  assert.deepEqual(removed.months, [{ month: "2025-01", amountMinor: 60000_00, currency: "RSD" }]);
  assert.equal(removed.plans.at(-1).amountMinor, null);
  assert.equal((await space.putMonth("2025-03", 100_00)).statusCode, 400);
  assert.deepEqual((await space.bootstrap()).goal, removed);
  assert.deepEqual((await separate.bootstrap()).goal, saved);
});
