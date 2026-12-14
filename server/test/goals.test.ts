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
  const remove = () => app.inject({ method: "DELETE", url: base + "/goal?tz=Europe%2FBelgrade", headers: partner.headers });
  const bootstrap = async (who = owner) => {
    const answer = await app.inject({ method: "GET", url: base + "/bootstrap?tz=Europe%2FBelgrade", headers: who.headers });
    assert.equal(answer.statusCode, 200, answer.body);
    return answer.json();
  };
  return { id, base, put, remove, bootstrap };
}

test("members share one goal, changes use the phone month and the last save wins", async (t) => {
  const { put, remove, bootstrap } = home();
  const separate = home();
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2025-01-31T23:15:00Z") });
  const first = { fromMonth: "0000-01", amountMinor: 40000_00, currency: "RSD" };
  assert.deepEqual((await remove()).json(), { plans: [] });
  assert.deepEqual((await put(40000_00)).json(), { plans: [first] });
  assert.deepEqual((await put(40000_00)).json(), { plans: [first] });
  assert.deepEqual((await bootstrap(partner)).goal, { plans: [first] });
  assert.deepEqual((await separate.bootstrap()).goal, { plans: [] });
  const january = { ...first, fromMonth: "2025-01", amountMinor: 35000_00 };
  assert.deepEqual((await put(35000_00, partner, "UTC")).json(), { plans: [first, january] });
  const february = { ...first, fromMonth: "2025-02", amountMinor: 30000_00 };
  assert.deepEqual((await put(30000_00)).json(), { plans: [first, january, february] });
  const updated = { plans: [first, january, { ...february, amountMinor: 32000_00 }] };
  assert.deepEqual((await put(32000_00, partner)).json(), updated);
  assert.deepEqual((await bootstrap()).goal, updated);
  const removed = { plans: [first, january, { ...february, amountMinor: null }] };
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
  assert.deepEqual((await bootstrap()).goal, { plans: [] });
});

test("removal clears only this workspace's open months and rolls back both changes on failure", async (t) => {
  const { id, put, remove, bootstrap } = home();
  const otherId = home().id;
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2025-01-31T23:15:00Z") });
  const saved = (await put(40000_00)).json();
  app.db.exec("CREATE TABLE goal_months(workspace_id TEXT, month TEXT)");
  const months = (workspace: string) => app.db.prepare("SELECT month FROM goal_months WHERE workspace_id=? ORDER BY month").pluck().all(workspace);
  const all = ["2025-01", "2025-02", "2025-03"];
  for (const workspace of [id, otherId]) for (const month of all) {
    app.db.prepare("INSERT INTO goal_months(workspace_id,month) VALUES (?,?)").run(workspace, month);
  }
  app.db.exec(`CREATE TEMP TRIGGER refuse BEFORE DELETE ON goal_months
    WHEN OLD.month='2025-03' BEGIN SELECT RAISE(ABORT, 'failed'); END`);
  assert.equal((await remove()).statusCode, 500);
  assert.deepEqual((await bootstrap()).goal, saved);
  assert.deepEqual(months(id), all);
  app.db.exec("DROP TRIGGER refuse");
  assert.equal((await remove()).statusCode, 200);
  assert.deepEqual(months(id), ["2025-01"]);
  assert.deepEqual(months(otherId), all);
  app.db.exec("DROP TABLE goal_months");
});
