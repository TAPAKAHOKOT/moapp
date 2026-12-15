import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, mock, test } from "node:test";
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
    places: Array<{ id: string; name: string; currency: string; kind: "sum" | "shares"; version: number; sortOrder: number }>
    positions: Array<{ id: string; placeId: string; name: string; currency: string; archivedDay: string | null }>
    positionDays: Array<{ positionId: string; day: string; sharesE6: number; priceE4: number }>
    placeAmounts: Array<{ placeId: string; day: string; amountMinor: number; scale: number }>
    rates: { daily?: Record<string, Record<string, number>> }
  };
};
/*
 * Расчётный календарь некоторых тестов — фиксированный: часы подменены только на время запросов. Сессии созданы по
 * настоящим часам и живут 30 дней от них, поэтому подменный момент берётся в прошлом — для сессии он внутри её срока.
 */
async function at(moment: string, run: (move: (next: string) => void) => Promise<void>) {
  mock.timers.enable({ apis: ["Date"], now: new Date(moment) });
  try {
    await run((next) => mock.timers.setTime(new Date(next).getTime()));
  } finally {
    mock.timers.reset();
  }
}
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
    [{ name: "Карта", currency: "TON", amountMinor: 1, day: today }, "currency"],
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

test("bootstrap follows the device calendar for the window, carry-in amounts, month ends and comparison day", async () => {
  // Один и тот же момент: на Киритимати (UTC+14) уже 1 марта, на Паго-Паго (UTC−11) ещё 28 февраля.
  const [ahead, behind] = ["Pacific/Kiritimati", "Pacific/Pago_Pago"];
  const [account, stash] = [randomUUID(), randomUUID()];
  const load = async (tz: string) => {
    const response = await api("GET", `/bootstrap?tz=${encodeURIComponent(tz)}`);
    assert.equal(response.statusCode, 200, response.body);
    return response.json() as Awaited<ReturnType<typeof bootstrap>>;
  };
  const amountsIn = (data: Awaited<ReturnType<typeof bootstrap>>, placeId: string) => data.placeAmounts
    .filter((amount) => amount.placeId === placeId).map((amount) => [amount.day, amount.amountMinor]);
  await at("2026-02-28T12:00:00Z", async () => {
    // Франки и кроны есть только у мест: ни расходов, ни валюты пространства в них нет, курсы приходят ради мест.
    assert.equal((await api("POST", "/places", { id: account, name: "Старый счёт", currency: "CHF", amountMinor: 10_000, day: "2024-06-10" })).statusCode, 201);
    for (const [day, amountMinor] of [["2025-01-20", 20_000], ["2025-02-01", 30_000], ["2025-03-01", 40_000], ["2026-02-27", 50_000]] as const) {
      assert.equal((await api("PUT", `/places/${account}/amounts/${day}`, { amountMinor })).statusCode, 200);
    }
    // У заначки одна запись, и та до окна обоих устройств.
    assert.equal((await api("POST", "/places", { id: stash, name: "Заначка", currency: "SEK", amountMinor: 70_000, day: "2024-12-15" })).statusCode, 201);
    const insertRate = app.db.prepare(`INSERT OR REPLACE INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at)
      VALUES (?,'EUR',?,?,?)`);
    for (const [day, rsd, chf, sek] of [["2026-01-30", 117, 0.93, 11.2], ["2026-02-27", 117.2, 0.94, 11.3], ["2026-03-01", 117.4, 0.95, 11.4]] as const) {
      insertRate.run(day, "RSD", rsd, now);
      insertRate.run(day, "CHF", chf, now);
      insertRate.run(day, "SEK", sek, now);
    }

    // Киритимати: сегодня 1 марта, оно же 1-е число; окно — с 1 марта прошлого года.
    const early = await load(ahead);
    assert.deepEqual(amountsIn(early, account), [["2025-02-01", 30_000], ["2025-03-01", 40_000], ["2026-02-27", 50_000]],
      "the window starts on the 1st, twelve months back, and only the last amount before it comes along");
    assert.deepEqual(amountsIn(early, stash), [["2024-12-15", 70_000]], "a place with only an old amount still has it");
    const ends = ["2025-02-28", "2025-03-31", "2025-04-30", "2025-05-31", "2025-06-30", "2025-07-31",
      "2025-08-31", "2025-09-30", "2025-10-31", "2025-11-30", "2025-12-31", "2026-01-31"];
    assert.deepEqual(Object.keys(early.rates.daily ?? {}).sort(), [...ends, "2025-03-01", "2026-02-28", "2026-03-01"].sort());
    assert.equal(early.rates.daily?.["2025-03-01"]?.CHF, 117 / 0.93, "same day a year ago, before the first quote");
    assert.equal(early.rates.daily?.["2026-02-28"]?.CHF, 117.2 / 0.94, "month end with no quote takes the previous one");
    assert.equal(early.rates.daily?.["2026-03-01"]?.CHF, 117.4 / 0.95);
    assert.equal(early.rates.daily?.["2026-03-01"]?.SEK, 117.4 / 11.4);

    // Паго-Паго: сегодня 28 февраля, 1-е — 1 февраля; окно на месяц раньше.
    const late = await load(behind);
    assert.deepEqual(amountsIn(late, account), [["2025-01-20", 20_000], ["2025-02-01", 30_000], ["2025-03-01", 40_000], ["2026-02-27", 50_000]]);
    assert.deepEqual(amountsIn(late, stash), [["2024-12-15", 70_000]]);
    assert.deepEqual(Object.keys(late.rates.daily ?? {}).sort(), ["2025-01-31", ...ends, "2026-02-01", "2026-02-28"]);
    for (const day of ends) assert.equal(late.rates.daily?.[day]?.SEK, 117 / 11.2);
    assert.equal(late.rates.daily?.["2026-02-28"]?.CHF, 117.2 / 0.94, "today: the last rate on or before it");
    assert.equal(late.rates.daily?.["2026-02-01"]?.CHF, 117 / 0.93, "the 1st: the last rate on or before it");
    assert.equal(late.rates.daily?.["2026-02-01"]?.SEK, 117 / 11.2);
    assert.equal(late.rates.daily?.["2026-02-28"]?.RSD, 1);

    const partnerView = await bootstrap(partner);
    assert.ok(partnerView.places.some((item) => item.id === account), "the other member sees the same place on the next load");
  });
});

test("a retry of the same create gets 200 after midnight and after newer amounts; another request with that id gets 409", async () => {
  const id = randomUUID();
  const create = { id, name: "Карта", currency: "RSD", amountMinor: 10_000, tz: "UTC" };
  await at("2026-03-01T23:59:59Z", async (move) => {
    const created = await api("POST", "/places", create);
    assert.equal(created.statusCode, 201, created.body);
    assert.equal(created.json().amount.day, "2026-03-01");

    // Ответ потерялся, и телефон повторил тот же запрос уже после полуночи: это повтор, а не сумма на новый день.
    move("2026-03-02T00:00:04Z");
    const retry = await api("POST", "/places", create);
    assert.equal(retry.statusCode, 200, retry.body);
    assert.deepEqual(retry.json(), created.json());
    assert.deepEqual(amountsOf(id), [{ day: "2026-03-01", amount_minor: 10_000 }]);

    // Второй участник записал новую сумму на другой день. Другой запрос с тем же id, случайно совпавший с ней, — не повтор.
    assert.equal((await call(partner, "PUT", `/places/${id}/amounts/2026-03-02`, { amountMinor: 25_000 })).statusCode, 200);
    const lookalike = await api("POST", "/places", { id, name: "Карта", currency: "RSD", amountMinor: 25_000, day: "2026-03-02" });
    assert.equal(lookalike.statusCode, 409, lookalike.body);
    assert.equal(lookalike.json().error.code, "IDEMPOTENCY_CONFLICT");
    assert.deepEqual(lookalike.json().error.details.current.amount, { placeId: id, day: "2026-03-02", amountMinor: 25_000, scale: 2 },
      "the conflict shows the place as it is now");

    // А тот самый первый запрос остаётся повтором и после чужих сумм; ответ — место как оно есть сейчас.
    const late = await api("POST", "/places", create);
    assert.equal(late.statusCode, 200, late.body);
    assert.deepEqual(late.json().amount, { placeId: id, day: "2026-03-02", amountMinor: 25_000, scale: 2 });
    assert.deepEqual(amountsOf(id), [{ day: "2026-03-01", amount_minor: 10_000 }, { day: "2026-03-02", amount_minor: 25_000 }]);
  });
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

test("only places take the five fallback coins, always at scale eight, also on replacement by the other member", async () => {
  for (const currency of ["BTC", "ETH", "USDT", "USDC", "SOL"]) {
    const id = randomUUID();
    const result = await api("POST", "/places", { id, name: "Кошелёк", currency: currency.toLowerCase(), amountMinor: 1, day: today });
    assert.equal(result.statusCode, 201, result.body);
    assert.equal(result.json().place.currency, currency);
    assert.deepEqual(result.json().amount, { placeId: id, day: today, amountMinor: 1, scale: 8 });
    const updated = await call(partner, "PUT", `/places/${id}/amounts/${today}`, { amountMinor: 12_000_000 });
    assert.deepEqual(updated.json(), { placeId: id, day: today, amountMinor: 12_000_000, scale: 8 });
    assert.deepEqual(amountsOf(id), [{ day: today, amount_minor: 12_000_000 }]);

    for (const [path, categoryId] of [["/expenses", "products"], ["/incomes", "salary"]]) {
      const response = await api("POST", path, { id: randomUUID(), amountMinor: 100, categoryId, occurredAt: now, currency });
      assert.equal(response.statusCode, 400, response.body);
      assert.match(response.json().error.message, /currency/);
    }
    const conversion = await app.inject({ method: "GET", url: `/api/rates/convert?amount=1&from=${currency}&to=RSD`, headers: owner.headers });
    assert.equal(conversion.statusCode, 400);
  }
});

test("coin places accept ten million coins as a number and reject even one more minor unit on POST and PUT", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("[]"));
  const id = randomUUID();
  const limit = 1_000_000_000_000_000;
  const request = { id, name: "Биржа", currency: "USDT", day: today };
  const expected = { placeId: id, day: today, amountMinor: limit, scale: 8 };
  const path = `/places/${id}/amounts/${today}`;
  const invalid = [limit + 1, limit + 100_000_000, String(limit)];
  for (const amountMinor of invalid) {
    const result = await api("POST", "/places", { ...request, amountMinor });
    assert.equal(result.statusCode, 400, result.body);
  }
  const added = await api("POST", "/places", { ...request, amountMinor: limit });
  assert.equal(added.statusCode, 201, added.body);
  assert.deepEqual(added.json().amount, expected);
  assert.equal((await api("PUT", path, { amountMinor: limit - 1 })).json().amountMinor, limit - 1);
  const updated = await call(partner, "PUT", path, { amountMinor: limit });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.deepEqual(updated.json(), expected);
  for (const amountMinor of invalid) {
    const result = await api("PUT", path, { amountMinor });
    assert.equal(result.statusCode, 400, result.body);
  }
  assert.deepEqual((await bootstrap()).placeAmounts.find((row) => row.placeId === id), expected);
});

test("fiat places still accept safe integers above the coin limit", async () => {
  const id = randomUUID();
  const amountMinor = 1_000_000_000_000_001;
  const added = await api("POST", "/places", { id, name: "Карта", currency: "RSD", day: today, amountMinor });
  assert.equal(added.statusCode, 201, added.body);
  assert.equal(added.json().amount.amountMinor, amountMinor);
  const updated = await api("PUT", `/places/${id}/amounts/${today}`, { amountMinor: amountMinor + 1 });
  assert.deepEqual(updated.json(), { placeId: id, day: today, amountMinor: amountMinor + 1, scale: 2 });
});

test("a wallet type is chosen only on creation, even with no positions", async () => {
  const request = { id: randomUUID(), name: "Карта", currency: "RUB", amountMinor: 0 };
  const created = await api("POST", "/places", request);
  assert.equal(created.json().place.kind, "sum");
  assert.equal((await api("POST", "/places", { ...request, kind: "sum" })).statusCode, 200);
  assert.equal((await api("POST", "/places", { ...request, kind: "shares" })).statusCode, 409);
  assert.equal((await api("POST", "/places", { ...request, id: randomUUID(), kind: "crypto" })).statusCode, 400);
  const path = `/places/${request.id}`;
  assert.equal((await call(partner, "PATCH", path, { version: 1, kind: "shares", name: "Брокер" })).statusCode, 400);
  assert.equal((await api("POST", `${path}/positions`, { id: randomUUID(), name: "Фонд", shares: 1, price: 10, day: today })).statusCode, 400);
  const unchanged = (await bootstrap()).places.find((item) => item.id === request.id);
  assert.deepEqual(unchanged, created.json().place);
});

test("a shares wallet starts at zero, ignores a supplied amount and cannot accumulate a hidden balance", async () => {
  const input = { id: randomUUID(), name: "Брокер", currency: "RUB", kind: "shares", day: today };
  const created = await api("POST", "/places", { ...input, amountMinor: 800_00 });
  assert.equal(created.statusCode, 201);
  assert.deepEqual(created.json().amount, { placeId: input.id, day: today, amountMinor: 0, scale: 2 });
  const retry = await api("POST", "/places", input);
  assert.equal(retry.statusCode, 200);
  assert.deepEqual(retry.json(), created.json());
  const write = await call(partner, "PUT", `/places/${input.id}/amounts/${today}`, { amountMinor: 1 });
  assert.equal(write.statusCode, 400);
  assert.equal(write.json().error.code, "VALIDATION");
  assert.deepEqual(amountsOf(input.id), [{ day: today, amount_minor: 0 }]);
  assert.equal((await api("POST", "/places", { ...input, id: randomUUID(), kind: "sum" })).statusCode, 400);
});

test("creating a shares wallet writes its positions and prices once, visible to both members", async () => {
  const first = { id: randomUUID(), name: " Фонд ", currency: "rub", shares: "10", price: "500" };
  const second = { id: randomUUID(), name: "Пай", currency: "USD", shares: "0.123456", price: "1.2345" };
  const input = { id: randomUUID(), name: "Портфель", kind: "shares", day: today, positions: [first, second] };
  const created = await api("POST", "/places", input);
  assert.equal(created.statusCode, 201, created.body);
  const saved = created.json();
  assert.equal(saved.place.currency, "RSD");
  assert.deepEqual(saved.amount, { placeId: input.id, day: today, amountMinor: 0, scale: 2 });
  assert.deepEqual(saved.positions.map((item: { name: string }) => item.name), ["Фонд", "Пай"]);
  const retry = await call(partner, "POST", "/places", { ...input, positions: [{ ...first, shares: 10, price: "500.00" }, second] });
  assert.equal(retry.statusCode, 200, retry.body);
  assert.deepEqual(retry.json(), saved);
  const changed = await api("POST", "/places", { ...input, positions: [first, { ...second, price: "2" }] });
  assert.equal(changed.statusCode, 409);
  assert.deepEqual(changed.json().error.details.current, saved);
  const data = await bootstrap(partner);
  assert.deepEqual(data.places.filter((item) => item.id === input.id), [saved.place]);
  const positions = data.positions.filter((item) => item.placeId === input.id);
  assert.deepEqual(positions, saved.positions);
  assert.deepEqual(positions.map((item) => item.currency), ["RUB", "USD"]);
  assert.equal((await api("POST", "/places", { ...input, positions: [first, { ...second, currency: "EUR" }] })).statusCode, 409);
  assert.deepEqual(positions.map((item) => item.id), [first.id, second.id]);
  const days = data.positionDays.filter((day) => day.positionId === first.id || day.positionId === second.id);
  assert.deepEqual(days, saved.positionDays);
  assert.equal(days.length, 2);
  assert.deepEqual(days.find((day) => day.positionId === first.id), { positionId: first.id, day: today, sharesE6: 10_000_000, priceE4: 500_0000, currency: "RUB" });
  assert.deepEqual(days.find((day) => day.positionId === second.id), { positionId: second.id, day: today, sharesE6: 123456, priceE4: 12345, currency: "USD" });
  const updated = await call(partner, "PUT", `/positions/${first.id}/days/${today}`, { shares: 11, price: 500 });
  assert.equal(updated.statusCode, 200);
  const again = await api("POST", "/places", input);
  assert.equal(again.statusCode, 200);
  assert.deepEqual(again.json().positionDays, (await bootstrap()).positionDays.filter((day) => day.positionId === first.id || day.positionId === second.id));
  assert.ok(again.json().positionDays.some((day: { sharesE6: number }) => day.sharesE6 === 11_000_000));
});

test("a failed second price write rolls back the wallet, zero amount and both positions", async () => {
  const positions = ["Фонд", "Пай"].map((name) => ({ id: randomUUID(), name, currency: "RUB", shares: 10, price: 500 }));
  const input = { id: randomUUID(), name: "Портфель", currency: "RUB", kind: "shares", day: today, positions };
  app.db.exec(`CREATE TEMP TRIGGER fail_second_price BEFORE INSERT ON position_days
    WHEN NEW.workspace_id='${workspaceId}' AND NEW.position_id='${positions[1]!.id}'
    BEGIN SELECT RAISE(ABORT, 'test write failure'); END`);
  try {
    const failed = await api("POST", "/places", input);
    assert.equal(failed.statusCode, 500);
  } finally {
    app.db.exec("DROP TRIGGER fail_second_price");
  }
  assert.deepEqual(amountsOf(input.id), []);
  assert.ok(!(await bootstrap()).places.some((item) => item.id === input.id));
  // После отката все три id свободны, а повтор создаёт кошелёк с нуля.
  const retry = await api("POST", "/places", input);
  assert.equal(retry.statusCode, 201, retry.body);
  assert.equal(retry.json().positionDays.length, 2);
});

test("an invalid or occupied position id leaves no part of the new wallet behind", async () => {
  const first = { id: randomUUID(), name: "Фонд", currency: "RUB", shares: "10", price: "500" };
  const second = { ...first, id: randomUUID(), name: "Пай" };
  const input = { id: randomUUID(), name: "Брокер", currency: "RUB", kind: "shares", amountMinor: 0, day: today };
  for (const positions of [null, {}, [first, null], [first, first], [first, { ...second, id: "bad" }],
    [first, { ...second, currency: "BTC" }], [first, { ...second, currency: undefined }],
    [first, { ...second, name: " " }], [first, { ...second, shares: -1 }], [first, { ...second, price: "1.12345" }],
    [first, { ...second, shares: "0.0000001" }], [first, { ...second, workspaceId: otherWorkspaceId }]]) {
    const result = await api("POST", "/places", { ...input, positions });
    assert.equal(result.statusCode, 400, result.body);
  }
  assert.equal((await api("POST", "/places", { ...input, kind: "sum", positions: [first] })).statusCode, 400);
  const other = await api("POST", "/places", { ...input, id: randomUUID(), positions: [second] });
  assert.equal(other.statusCode, 201);
  const occupied = await api("POST", "/places", { ...input, positions: [first, second] });
  assert.equal(occupied.statusCode, 409);
  const data = await bootstrap(partner);
  assert.ok(!data.places.some((item) => item.id === input.id));
  assert.deepEqual(amountsOf(input.id), []);
  assert.ok(!data.positions.some((item) => item.id === first.id));
  assert.ok(!data.positionDays.some((item) => item.positionId === first.id));
  const fixed = await api("POST", "/places", { ...input, positions: [first] });
  assert.equal(fixed.statusCode, 201, fixed.body);
  assert.equal((await call(stranger, "POST", "/places", { ...input, positions: [first] }, otherWorkspaceId)).statusCode, 201);
  await call(stranger, "DELETE", `/places/${input.id}`, {}, otherWorkspaceId);
});

test("both members can edit positions, removing the last one leaves a shares wallet worth zero", async () => {
  await at("2026-02-14T23:40:00Z", async () => {
    const placeId = randomUUID();
    const id = randomUUID();
    const path = `/places/${placeId}`;
    const position = `/positions/${id}`;
    const create = { id, name: " Акция A ", currency: "RUB", shares: 100, price: 1802, day: "2026-02-12" };
    const wallet = await api("POST", "/places", { id: placeId, name: "Брокер", currency: "RUB", kind: "shares", day: "2026-02-01" });
    assert.equal(wallet.statusCode, 201);
    assert.equal(wallet.json().place.kind, "shares");
    assert.equal(wallet.json().place.currency, "RSD");
    assert.equal((await api("PATCH", path, { version: 1, kind: "sum" })).statusCode, 400);
    assert.deepEqual(amountsOf(placeId), [{ day: "2026-02-01", amount_minor: 0 }]);
    const added = await api("POST", `${path}/positions`, create);
    assert.equal(added.statusCode, 201, added.body);
    assert.equal(added.json().position.name, "Акция A");
    assert.equal(added.json().position.currency, "RUB");
    assert.equal((await api("POST", `${path}/positions`, { ...create, currency: "USD" })).statusCode, 409);
    assert.equal((await api("PATCH", position, { version: 1, currency: "USD" })).statusCode, 400);
    assert.equal(added.json().position.createdDay, "2026-02-12");
    assert.deepEqual(added.json().day, { positionId: id, day: "2026-02-12", sharesE6: 100_000_000, priceE4: 18_020_000, currency: "RUB" });
    assert.equal((await api("PATCH", path, { version: 1, kind: "sum" })).statusCode, 400);
    const renamed = await call(partner, "PATCH", position, { version: 1, name: "Фонд", sortOrder: 3 });
    assert.equal(renamed.json().version, 2);
    assert.equal(renamed.json().sortOrder, 3);
    const stale = await api("PATCH", position, { version: 1, name: "A" });
    assert.equal(stale.statusCode, 409);
    assert.deepEqual(stale.json().error.details.current, renamed.json());
    const put = `${position}/days/2026-02-15`;
    assert.equal((await api("PUT", put, { shares: 100, price: 1840, currency: "BTC" })).statusCode, 400);
    assert.equal((await api("PUT", put, { shares: 100, price: 1840 })).statusCode, 200);
    const update = await call(partner, "PUT", put, { shares: "110.123456", price: "1840.0001" });
    assert.deepEqual(update.json(), { positionId: id, day: "2026-02-15", sharesE6: 110_123_456, priceE4: 18_400_001, currency: "RUB" });
    const retry = await api("POST", `${path}/positions`, create);
    assert.equal(retry.statusCode, 200);
    assert.deepEqual(retry.json(), { position: renamed.json(), day: update.json() });
    assert.equal((await api("POST", `${path}/positions`, { ...create, price: 1840 })).statusCode, 409);
    const days = (await bootstrap()).positionDays.filter((day) => day.positionId === id);
    assert.deepEqual(days, [added.json().day, update.json()]);
    const removed = await call(partner, "DELETE", position, { tz: timeZone });
    assert.equal(removed.json().archivedDay, "2026-02-15", "the 15th on the phone, still the 14th in UTC");
    assert.deepEqual((await api("DELETE", position, {})).json(), removed.json());
    assert.equal((await api("PUT", put, { shares: 0, price: 10 })).statusCode, 404);
    assert.equal((await api("PATCH", position, { version: 3, name: "C" })).statusCode, 404);
    assert.equal((await api("PATCH", path, { version: 1, kind: "sum" })).statusCode, 400);
    const data = await bootstrap(partner);
    assert.equal(data.places.find((item) => item.id === placeId)?.kind, "shares");
    assert.deepEqual(data.positions.find((item) => item.id === id), removed.json());
    assert.deepEqual(data.positionDays.filter((day) => day.positionId === id), days);
    assert.deepEqual(amountsOf(placeId), [{ day: "2026-02-01", amount_minor: 0 }]);
    await api("DELETE", path, {});
    const after = await bootstrap();
    assert.ok(!after.positions.some((item) => item.id === id));
    assert.ok(!after.positionDays.some((day) => day.positionId === id));
  });
});

test("only fiat places take shares, quantities and prices keep up to six and four decimals", async () => {
  const name = "Фонд";
  const id = randomUUID();
  const coin = await api("POST", "/places", { name, currency: "BTC", amountMinor: 1, kind: "sum" });
  assert.equal(coin.json().place.kind, "sum");
  assert.equal((await api("PATCH", `/places/${coin.json().place.id}`, { version: 1, kind: "shares" })).statusCode, 400);
  assert.equal((await api("POST", "/places", { name, currency: "BTC", amountMinor: 1, kind: "shares" })).statusCode, 400);
  const broker = await api("POST", "/places", { id, name, currency: "EUR", amountMinor: 0, kind: "shares" });
  assert.equal(broker.json().place.kind, "shares");
  const path = `/places/${id}/positions`;
  const create = { id: randomUUID(), name, currency: "USD", shares: 0, price: 0.0001, day: today };
  for (const bad of [{ currency: "BTC" }, { currency: "USDT" }, { currency: undefined },
    { shares: -1 }, { price: -1 }, { shares: 0.0000001 }, { price: "0.00001" }, { shares: "9007199255" },
    { price: null }, { day: shift(today, 3) }, { name: "" }, { workspaceId }]) {
    assert.equal((await api("POST", path, { ...create, ...bad })).statusCode, 400, JSON.stringify(bad));
  }
  const result = await api("POST", path, create);
  assert.equal(result.statusCode, 201);
  assert.deepEqual(result.json().day, { positionId: create.id, day: today, sharesE6: 0, priceE4: 1, currency: "USD" });
  const put = `/positions/${create.id}/days/${today}`;
  const big = { shares: 10_000.000001, price: 10_000.0001 };
  assert.equal((await api("PUT", put, { ...big, price: "1.12345" })).statusCode, 400);
  assert.deepEqual((await api("PUT", put, big)).json(), { positionId: create.id, day: today, sharesE6: 10_000_000_001, priceE4: 100_000_001, currency: "USD" });
  assert.equal((await call(stranger, "PUT", put, big, otherWorkspaceId)).statusCode, 404);
  assert.equal((await call(stranger, "POST", path, create, otherWorkspaceId)).statusCode, 404);
  assert.equal((await call(stranger, "DELETE", `/positions/${create.id}`, {}, otherWorkspaceId)).statusCode, 404);
  assert.deepEqual((await bootstrap(stranger, otherWorkspaceId)).positions, []);
  assert.notEqual((await call(stranger, "POST", path, create)).statusCode, 201);
});

test("bootstrap keeps the last day before the 13 months for each position, including one left untouched", async () => {
  await at("2026-02-15T08:40:00Z", async () => {
    const placeId = randomUUID();
    const first = randomUUID();
    const second = randomUUID();
    const day = "2024-10-01";
    await api("POST", "/places", { id: placeId, name: "Брокер", currency: "RUB", amountMinor: 0, kind: "shares", day });
    for (const id of [first, second]) {
      const result = await api("POST", `/places/${placeId}/positions`, { id, name: "Фонд", currency: "RUB", shares: 10, price: 500, day });
      assert.equal(result.statusCode, 201, result.body);
    }
    for (const date of ["2025-01-31", "2025-02-01", "2026-02-12"]) {
      assert.equal((await api("PUT", `/positions/${first}/days/${date}`, { shares: 10, price: 501 })).statusCode, 200);
    }
    const data = await bootstrap(partner);
    const dates = (id: string) => data.positionDays.filter((item) => item.positionId === id).map((item) => item.day);
    assert.deepEqual(dates(first), ["2025-01-31", "2025-02-01", "2026-02-12"]);
    assert.deepEqual(dates(second), [day]);
  });
});

test("foreign positions get day rates and keep their currency when the workspace currency changes", async () => {
  await at("2026-02-15T08:40:00Z", async () => {
    const day = "2026-02-12";
    const insert = app.db.prepare(`INSERT OR REPLACE INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at)
      VALUES (?,'EUR',?,?,?)`);
    insert.run(day, "RSD", 120, now);
    insert.run(day, "CAD", 1.5, now);
    insert.run("2026-02-15", "CAD", 1.6, now);
    const id = randomUUID();
    const input = { id, name: "Фонд", kind: "shares", day, positions: [
      { id: randomUUID(), name: "Пай", currency: "CAD", shares: 5, price: 20 }
    ] };
    const request = (method: "POST" | "PATCH", path: string, payload: unknown) => call(stranger, method, path, payload, otherWorkspaceId);
    assert.equal((await request("POST", "/places", input)).statusCode, 201);
    const before = await bootstrap(stranger, otherWorkspaceId);
    assert.equal(before.rates.daily?.["2026-02-13"]?.CAD, 80);
    assert.equal(before.rates.daily?.["2026-02-15"]?.CAD, 75);
    assert.equal((await request("PATCH", "", { currency: "JPY", version: 1 })).statusCode, 200);
    const after = await bootstrap(stranger, otherWorkspaceId);
    assert.equal(after.places.find((item) => item.id === id)?.currency, "JPY");
    assert.equal(after.placeAmounts.find((item) => item.placeId === id)?.scale, 0);
    assert.equal(after.positions.find((item) => item.placeId === id)?.currency, "CAD");
    assert.equal((await request("POST", "/places", input)).statusCode, 200);
  });
});

test("one wallet save changes selected positions and the name together, repeats keep one price per day", async () => {
  const yesterday = shift(today, -1);
  const wallet = randomUUID();
  const path = `/places/${wallet}`;
  const [a, b, c, d] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()] as const;
  const created = await api("POST", "/places", { id: wallet, name: "Брокер", kind: "shares", day: yesterday,
    positions: [a, b, c].map((id, i) => ({ id, name: ["А", "Б", "В"][i], currency: "RUB", shares: 100, price: 1802 })) });
  assert.equal(created.statusCode, 201);
  const added = { id: d, name: "Фонд", currency: "USD", shares: "0.123456", price: "12.3456" };
  const input = { version: 1, name: "Портфель", day: today, positions: [
    { id: a, version: 1, name: "Акция", shares: 110, price: 1840 }, { id: c, removed: true }, added,
  ] };
  const saved = await call(partner, "PUT", path, input);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().place.name, "Портфель");
  assert.equal(saved.json().place.version, 2);
  assert.deepEqual(saved.json().positions.map((row: { name: string }) => row.name), ["Акция", "Б", "В", "Фонд"]);
  assert.equal(saved.json().positions[0].version, 2);
  assert.equal(saved.json().positions[2].archivedDay, today);
  assert.equal(saved.json().positions[3].currency, "USD");
  const retry = await api("PUT", path, input);
  assert.equal(retry.statusCode, 200);
  assert.deepEqual(retry.json(), saved.json());
  const replaced = await api("PUT", path, { day: today, positions: [{ id: a, shares: 120, price: 1850 }] });
  assert.equal(replaced.statusCode, 200);
  const data = await bootstrap(partner);
  assert.deepEqual(data.positions.filter((row) => row.placeId === wallet), saved.json().positions);
  const days = data.positionDays.filter((day) => [a, b, c, d].some((id) => day.positionId === id));
  assert.deepEqual(days, replaced.json().positionDays);
  assert.deepEqual(days.filter((day) => day.day === yesterday), created.json().positionDays);
  assert.equal(days.length, 5);
  assert.ok(days.some((row) => row.positionId === a && row.day === today && row.sharesE6 === 120_000_000 && row.priceE4 === 1850_0000));
  assert.ok(days.some((row) => row.positionId === d && row.sharesE6 === 123456 && row.priceE4 === 123456));
});

test("wallet save rolls back renames, prices, additions and removal when the last price fails", async () => {
  const wallet = randomUUID();
  const path = `/places/${wallet}`;
  const initial = ["А", "Б"].map((name) => ({ id: randomUUID(), name, currency: "RUB", shares: 1, price: 2 }));
  const input = { id: wallet, name: "Брокер", kind: "shares", day: shift(today, -1), positions: initial };
  assert.equal((await api("POST", "/places", input)).statusCode, 201);
  const last = { ...initial[0], id: randomUUID(), name: "Фонд" };
  const edits = { day: today, name: "Новый", version: 1, positions: [
    { id: initial[0]!.id, name: "Другое", version: 1, shares: 3, price: 4 }, { id: initial[1]!.id, removed: true }, last,
  ] };
  const state = async () => {
    const data = await bootstrap(partner);
    return [data.places, data.positions, data.positionDays];
  };
  const before = await state();
  app.db.exec(`CREATE TEMP TRIGGER fail_wallet_price BEFORE INSERT ON position_days
    WHEN NEW.workspace_id='${workspaceId}' AND NEW.position_id='${last.id}'
    BEGIN SELECT RAISE(ABORT, 'test write failure'); END`);
  try {
    assert.equal((await api("PUT", path, edits)).statusCode, 500);
  } finally {
    app.db.exec("DROP TRIGGER fail_wallet_price");
  }
  assert.deepEqual(await state(), before);
  const other = await api("POST", "/places", { name: "Другой", kind: "shares", day: today });
  const otherPath = `/places/${other.json().place.id}`;
  assert.equal((await api("PUT", otherPath, edits)).statusCode, 400);
  assert.equal((await api("PUT", path, { ...edits, version: 2 })).statusCode, 409);
  const stale = await api("PUT", path, { ...edits, positions: [{ id: initial[0]!.id, name: "АА", version: 2 }] });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().error.details.position.name, "А");
  for (const change of [{ ...last, currency: "BTC" }, { ...last, workspaceId }, { ...last, price: -1 }, { ...last, shares: "0.0000001" },
    { id: initial[0]!.id, removed: true }]) {
    assert.equal((await api("PUT", path, { ...edits, positions: [...edits.positions.slice(0, 2), change] })).statusCode, 400);
  }
  assert.equal((await api("PUT", path, { ...edits, positions: [{ ...initial[0], currency: "USD" }] })).statusCode, 409);
  assert.equal((await call(stranger, "PUT", path, edits, otherWorkspaceId)).statusCode, 404);
  assert.deepEqual((await state()).slice(1), before.slice(1));
  assert.equal((await bootstrap()).places.find((place) => place.id === wallet)?.name, "Брокер");
  assert.equal((await api("PUT", path, edits)).statusCode, 200);
});
