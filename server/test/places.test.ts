import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { createSession, sessionCookieName } from "../src/auth.js";
import { localDateKey } from "../src/calendar.js";
import { seedWorkspaceCategories } from "../src/db.js";
import { isPlaceDay } from "../src/places.js";
import { registerTenantDomainRoutes } from "../src/tenant-domain.js";
import { createUser } from "../src/users.js";
import { buildTestApp, testConfig } from "./test-app.js";

const config = testConfig();
const app = await buildTestApp({ config, plugins: [registerTenantDomainRoutes] });
const now = "2026-09-01T10:00:00.000Z";
const timeZone = "Europe/Belgrade";
const workspaceId = randomUUID();
const otherWorkspaceId = randomUUID();

// Дни мест считаются от настоящего «сегодня»: история и окно bootstrap идут от него, как и сессии.
const today = localDateKey(new Date(), timeZone);
const shift = (day: string, days: number) => {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};
const monthStart = (day: string, months = 0) => {
  const date = new Date(`${day.slice(0, 7)}-01T12:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + months);
  return date.toISOString().slice(0, 10);
};

function member(name: string, workspaces: string[]) {
  const user = createUser(app.db, name, now);
  // Сессия живёт 30 дней от реального времени: с фиксированной датой она протухает, и тесты падают в CI ровно через месяц.
  const session = createSession(app.db, config, { userId: user.id });
  const headers = {
    cookie: `${sessionCookieName(config)}=${app.signCookie(session.token)}`,
    origin: config.appOrigin,
    "x-moapp-expected-user-id": user.id,
    "x-moapp-expected-session-id": session.id
  };
  return { user, headers, workspaces };
}

const owner = member("Owner", [workspaceId]);
const partner = member("Partner", [workspaceId]);
const stranger = member("Stranger", [otherWorkspaceId]);
app.db.transaction(() => {
  for (const [id, ownerId] of [[workspaceId, owner.user.id], [otherWorkspaceId, stranger.user.id]] as const) {
    app.db.prepare("INSERT INTO workspaces(id,name,owner_user_id,version,created_at,updated_at) VALUES (?,?,?,1,?,?)").run(id, "W", ownerId, now, now);
    seedWorkspaceCategories(app.db, id);
  }
  for (const person of [owner, partner, stranger]) {
    for (const id of person.workspaces) {
      app.db.prepare("INSERT INTO memberships(workspace_id,user_id,joined_at,added_by_user_id) VALUES (?,?,?,NULL)").run(id, person.user.id, now);
    }
  }
})();
after(async () => app.close());

type Person = typeof owner;
const call = (person: Person, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, payload?: unknown, workspace = workspaceId) =>
  app.inject({ method, url: `/api/workspaces/${workspace}${path}`, headers: person.headers, ...(payload === undefined ? {} : { payload }) });
const api = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, payload?: unknown) => call(owner, method, path, payload);
const bootstrap = async (person: Person = owner, workspace = workspaceId) => {
  const response = await call(person, "GET", `/bootstrap?tz=${encodeURIComponent(timeZone)}`, undefined, workspace);
  assert.equal(response.statusCode, 200, response.body);
  return response.json() as {
    places: Array<{ id: string; name: string; currency: string; version: number; sortOrder: number }>
    placeAmounts: Array<{ placeId: string; day: string; amountMinor: number; scale: number }>
    rates: { daily?: Record<string, Record<string, number>> }
  };
};
const amountsOf = (placeId: string) => app.db.prepare("SELECT day,amount_minor FROM place_amounts WHERE workspace_id=? AND place_id=? ORDER BY day")
  .all(workspaceId, placeId) as Array<{ day: string; amount_minor: number }>;

test("a place is created together with its first amount, and a retry with the same id is harmless", async () => {
  const id = randomUUID();
  const created = await api("POST", "/places", { id, name: "  Наличные ", currency: "eur", amountMinor: 80_000, day: today });
  assert.equal(created.statusCode, 201, created.body);
  const body = created.json();
  assert.equal(body.place.name, "Наличные");
  assert.equal(body.place.currency, "EUR");
  assert.equal(body.place.kind, "sum");
  assert.equal(body.place.version, 1);
  assert.equal(body.place.createdByUserId, owner.user.id);
  assert.equal(body.place.archivedAt, null);
  assert.deepEqual(body.amount, { placeId: id, day: today, amountMinor: 80_000, scale: 2 });

  const retry = await api("POST", "/places", { id, name: "Наличные", currency: "EUR", amountMinor: 80_000, day: today });
  assert.equal(retry.statusCode, 200, retry.body);
  assert.deepEqual(retry.json(), body);

  const changed = await api("POST", "/places", { id, name: "Наличные", currency: "EUR", amountMinor: 90_000, day: today });
  assert.equal(changed.statusCode, 409, changed.body);
  assert.equal(changed.json().error.code, "IDEMPOTENCY_CONFLICT");
  assert.deepEqual(changed.json().error.details.current, body);
  assert.deepEqual(amountsOf(id), [{ day: today, amount_minor: 80_000 }], "neither retry writes a second amount");
});

test("new places go to the end, the scale follows the currency, and a missing day means today", async () => {
  const first = await api("POST", "/places", { id: randomUUID(), name: "Карта", currency: "RSD", amountMinor: 0, tz: timeZone });
  assert.equal(first.statusCode, 201, first.body);
  assert.equal(first.json().amount.day, today, "the first amount lands on today in the given time zone");
  assert.equal(first.json().amount.scale, 2, "the scale is the number of minor digits of the currency, like its expenses");
  assert.equal(first.json().amount.amountMinor, 0, "an empty card is still a place");
  const second = await api("POST", "/places", { name: "Карта в иенах", currency: "JPY", amountMinor: 120_000, day: today });
  assert.equal(second.statusCode, 201, second.body);
  assert.equal(second.json().amount.scale, 0, "yen have no minor digits");
  assert.ok(second.json().place.sortOrder > first.json().place.sortOrder);
});

test("bad places are refused before anything is written", async () => {
  const before = app.db.prepare("SELECT count(*) FROM places WHERE workspace_id=?").pluck().get(workspaceId);
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ id: "not-a-uuid", name: "Карта", currency: "RSD", amountMinor: 1, day: today }, "id"],
    [{ name: " ", currency: "RSD", amountMinor: 1, day: today }, "name"],
    [{ name: "Карта", currency: "BTC", amountMinor: 1, day: today }, "currency"],
    [{ name: "Карта", currency: "RSD", amountMinor: -1, day: today }, "amountMinor"],
    [{ name: "Карта", currency: "RSD", amountMinor: 1.5, day: today }, "amountMinor"],
    [{ name: "Карта", currency: "RSD", amountMinor: 1, day: shift(today, 3) }, "day"],
    [{ name: "Карта", currency: "RSD", amountMinor: 1, day: "2026-02-30" }, "day"],
    [{ name: "Карта", currency: "RSD", amountMinor: 1, day: today, workspaceId: otherWorkspaceId }, "workspaceId"]
  ];
  for (const [payload, field] of cases) {
    const response = await api("POST", "/places", payload);
    assert.equal(response.statusCode, 400, `${field}: ${response.body}`);
    assert.equal(response.json().error.code, "VALIDATION");
  }
  assert.equal(app.db.prepare("SELECT count(*) FROM places WHERE workspace_id=?").pluck().get(workspaceId), before);
});

test("the day boundary is the earliest time zone on Earth, not the server clock", () => {
  const moment = new Date("2027-02-15T09:40:00Z");
  assert.equal(isPlaceDay("2027-02-15", moment), true);
  assert.equal(isPlaceDay("2027-02-15", new Date("2027-02-14T10:00:00Z")), true, "it is already the 15th in UTC+14");
  assert.equal(isPlaceDay("2027-02-16", new Date("2027-02-14T10:00:00Z")), false);
  assert.equal(isPlaceDay("2025-02-15", moment), true, "past days are fine: the demo writes history");
});

test("any member renames a place by version, and a stale version gets the current place", async () => {
  const id = randomUUID();
  assert.equal((await api("POST", "/places", { id, name: "Брокер", currency: "RUB", amountMinor: 32_870_000, day: today })).statusCode, 201);
  const renamed = await call(partner, "PATCH", `/places/${id}`, { version: 1, name: "Брокерский счёт" });
  assert.equal(renamed.statusCode, 200, renamed.body);
  assert.equal(renamed.json().name, "Брокерский счёт");
  assert.equal(renamed.json().version, 2);

  const stale = await api("PATCH", `/places/${id}`, { version: 1, name: "Брокер" });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal(stale.json().error.code, "VERSION_CONFLICT");
  assert.equal(stale.json().error.details.current.name, "Брокерский счёт");

  assert.equal((await api("PATCH", `/places/${id}`, { name: "Брокер" })).statusCode, 400, "version is required");
  assert.equal((await api("PATCH", `/places/${id}`, { version: 2, currency: "USD" })).statusCode, 400, "the currency stays");
  assert.equal((await api("PATCH", `/places/${id}`, { version: 2, name: "" })).statusCode, 400);
  assert.equal((await api("PATCH", `/places/${randomUUID()}`, { version: 1, name: "Брокер" })).statusCode, 404);
});

test("the amount of a day is replaced by the last one who saved, past days are accepted and the future is not", async () => {
  const id = randomUUID();
  const lastWeek = shift(today, -7);
  assert.equal((await api("POST", "/places", { id, name: "Т-Банк", currency: "RUB", amountMinor: 4_250_000, day: lastWeek })).statusCode, 201);

  const morning = await api("PUT", `/places/${id}/amounts/${today}`, { amountMinor: 5_100_000 });
  assert.equal(morning.statusCode, 200, morning.body);
  assert.deepEqual(morning.json(), { placeId: id, day: today, amountMinor: 5_100_000, scale: 2 });
  const evening = await call(partner, "PUT", `/places/${id}/amounts/${today}`, { amountMinor: 4_496_000 });
  assert.equal(evening.statusCode, 200, evening.body);

  const history = await api("PUT", `/places/${id}/amounts/${shift(today, -3)}`, { amountMinor: 4_800_000 });
  assert.equal(history.statusCode, 200, history.body);
  assert.deepEqual(amountsOf(id), [
    { day: lastWeek, amount_minor: 4_250_000 },
    { day: shift(today, -3), amount_minor: 4_800_000 },
    { day: today, amount_minor: 4_496_000 }
  ], "one row per day; the second save of a day wins");

  assert.equal((await api("PUT", `/places/${id}/amounts/${shift(today, 2)}`, { amountMinor: 1 })).statusCode, 400);
  assert.equal((await api("PUT", `/places/${id}/amounts/yesterday`, { amountMinor: 1 })).statusCode, 400);
  assert.equal((await api("PUT", `/places/${id}/amounts/${today}`, { amountMinor: -5 })).statusCode, 400);
  assert.equal((await api("PUT", `/places/${randomUUID()}/amounts/${today}`, { amountMinor: 1 })).statusCode, 404);
});

test("deleting archives the place for everyone, and deleting it again is harmless", async () => {
  const id = randomUUID();
  assert.equal((await api("POST", "/places", { id, name: "Копилка", currency: "EUR", amountMinor: 1_000, day: today })).statusCode, 201);
  const removed = await call(partner, "DELETE", `/places/${id}`, {});
  assert.equal(removed.statusCode, 200, removed.body);
  assert.ok(removed.json().archivedAt);
  const again = await api("DELETE", `/places/${id}`, {});
  assert.equal(again.statusCode, 200, again.body);
  assert.deepEqual(again.json(), removed.json(), "the repeat changes nothing");

  assert.equal(amountsOf(id).length, 1, "amounts stay in the database for history");
  assert.ok(!(await bootstrap()).places.some((place) => place.id === id), "a deleted place is gone from the start data");
  assert.equal((await api("PUT", `/places/${id}/amounts/${today}`, { amountMinor: 5 })).statusCode, 404);
  assert.equal((await api("PATCH", `/places/${id}`, { version: 2, name: "Копилка" })).statusCode, 404);
  const reused = await api("POST", "/places", { id, name: "Копилка", currency: "EUR", amountMinor: 1_000, day: today });
  assert.equal(reused.statusCode, 409, "a retry cannot bring a deleted place back");
  assert.equal((await api("DELETE", `/places/${randomUUID()}`, {})).statusCode, 404);
});

test("bootstrap gives places, 13 months of amounts with the last one before them, and rates for today and the 1st", async () => {
  const id = randomUUID();
  const windowStart = monthStart(today, -12);
  const old = shift(windowStart, -400);
  const beforeWindow = shift(windowStart, -20);
  assert.equal((await api("POST", "/places", { id, name: "Старый счёт", currency: "USD", amountMinor: 10_000, day: old })).statusCode, 201);
  for (const [day, amountMinor] of [[beforeWindow, 20_000], [windowStart, 30_000], [shift(today, -1), 40_000]] as const) {
    assert.equal((await api("PUT", `/places/${id}/amounts/${day}`, { amountMinor })).statusCode, 200);
  }
  const insertRate = app.db.prepare(`INSERT OR REPLACE INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at)
    VALUES (?,'EUR',?,?,?)`);
  const firstOfMonth = `${today.slice(0, 8)}01`;
  const rateDayBeforeFirst = shift(firstOfMonth, -1);
  for (const [day, rsd, usd] of [[shift(rateDayBeforeFirst, -10), 117, 1.1], [rateDayBeforeFirst, 117.2, 1.08], [today, 117.6, 1.05]] as const) {
    insertRate.run(day, "RSD", rsd, now);
    insertRate.run(day, "USD", usd, now);
  }

  const data = await bootstrap();
  const place = data.places.find((item) => item.id === id);
  assert.ok(place, "the live place is there");
  assert.deepEqual(data.placeAmounts.filter((amount) => amount.placeId === id).map((amount) => [amount.day, amount.amountMinor]), [
    [beforeWindow, 20_000],
    [windowStart, 30_000],
    [shift(today, -1), 40_000]
  ], "only the last amount before the window comes along — an older one is not needed for any day on screen");

  const daily = data.rates.daily ?? {};
  assert.equal(daily[today]?.USD, 117.6 / 1.05, "today: the rate of today");
  if (firstOfMonth !== today) assert.equal(daily[firstOfMonth]?.USD, 117.2 / 1.08, "the 1st: the last rate on or before it");
  assert.equal(daily[today]?.RSD, 1);

  const partnerView = await bootstrap(partner);
  assert.ok(partnerView.places.some((item) => item.id === id), "the other member sees the same place on the next load");
});

test("places stay inside their workspace", async () => {
  const id = randomUUID();
  assert.equal((await api("POST", "/places", { id, name: "Карта", currency: "RSD", amountMinor: 100, day: today })).statusCode, 201);
  assert.equal((await call(stranger, "PATCH", `/places/${id}`, { version: 1, name: "Чужое" }, otherWorkspaceId)).statusCode, 404);
  assert.equal((await call(stranger, "PUT", `/places/${id}/amounts/${today}`, { amountMinor: 1 }, otherWorkspaceId)).statusCode, 404);
  assert.equal((await call(stranger, "DELETE", `/places/${id}`, {}, otherWorkspaceId)).statusCode, 404);
  assert.notEqual((await call(stranger, "POST", "/places", { id, name: "Карта", currency: "RSD", amountMinor: 1, day: today })).statusCode, 201,
    "a stranger cannot write into someone else's workspace");
  assert.equal((await bootstrap(stranger, otherWorkspaceId)).places.length, 0);

  const sameId = await call(stranger, "POST", "/places", { id, name: "Своя карта", currency: "RSD", amountMinor: 5, day: today }, otherWorkspaceId);
  assert.equal(sameId.statusCode, 201, "the same id is a different place in another workspace");
  assert.equal(app.db.prepare("SELECT name FROM places WHERE workspace_id=? AND id=?").pluck().get(workspaceId, id), "Карта");
});

test("writes need the app origin and a JSON body", async () => {
  const id = randomUUID();
  const foreign = await app.inject({
    method: "POST",
    url: `/api/workspaces/${workspaceId}/places`,
    headers: { ...owner.headers, origin: "https://evil.example" },
    payload: { id, name: "Карта", currency: "RSD", amountMinor: 1, day: today }
  });
  assert.equal(foreign.statusCode, 403, foreign.body);
  assert.equal(app.db.prepare("SELECT count(*) FROM places WHERE workspace_id=? AND id=?").pluck().get(workspaceId, id), 0);
});
