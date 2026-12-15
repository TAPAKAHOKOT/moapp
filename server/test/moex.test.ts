import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { createSession, sessionCookieName } from "../src/auth.js";
import { localDateKey } from "../src/calendar.js";
import { refreshMoexPrices, startMoexScheduler } from "../src/moex-scheduler.js";
import { registerTenantDomainRoutes } from "../src/tenant-domain.js";
import { createUser } from "../src/users.js";
import { buildTestApp, coverRates } from "./test-app.js";

const paper = { secid: "SBER", board: "TQBR" };
const today = localDateKey(new Date());
function shift(offset: number) {
  const date = new Date(today);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

async function fixture(t: TestContext) {
  const app = await buildTestApp({ plugins: [registerTenantDomainRoutes] });
  t.after(() => app.close());
  coverRates(app, shift(-500), shift(3));
  const now = new Date().toISOString();
  const workspace = randomUUID(), other = randomUUID();
  const user = createUser(app.db, "A", now);
  const session = createSession(app.db, app.config, { userId: user.id });
  const headers = {
    cookie: `${sessionCookieName(app.config)}=${app.signCookie(session.token)}`, origin: app.config.appOrigin,
    "x-moapp-expected-user-id": user.id, "x-moapp-expected-session-id": session.id
  };
  for (const id of [workspace, other]) app.db.transaction(() => {
    app.db.prepare("INSERT INTO workspaces(id,name,owner_user_id,version,created_at,updated_at) VALUES (?,'W',?,1,?,?)").run(id, user.id, now, now);
    app.db.prepare("INSERT INTO memberships(workspace_id,user_id,joined_at) VALUES (?,?,?)").run(id, user.id, now);
  })();
  const api = (method: "GET" | "POST" | "PUT" | "DELETE", path: string, payload?: object, space = workspace) =>
    app.inject({ method, url: `/api/workspaces/${space}${path}`, headers, ...(payload ? { payload } : {}) });
  const wallet = async (space = workspace, id = randomUUID(), shares = 3, currency = "RUB", day = shift(-3)) => {
    const place = randomUUID();
    const answer = await api("POST", "/places", { id: place, name: "Брокер", kind: "shares", day,
      positions: [{ id, name: "А", shares, price: 9, currency }] }, space);
    assert.equal(answer.statusCode, 201, answer.body);
    assert.equal(answer.json().positions[0].moex, null);
    return { place, id, path: `/positions/${id}/moex` };
  };
  const state = { mode: "ok", tradeTime: "00:00:00", previous: shift(-2), history: [] as unknown[][], historyCalls: [] as number[],
    boardCalls: [] as number[], board: [["SBER", 1], ["TMOS", 1], ["SBERP", 1]] };
  const fetch = t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.ok(url.startsWith(app.config.moexIssUrl + "/"), url);
    if (state.mode === "down") throw new Error("offline");
    if (state.mode === "5xx") return new Response(null, { status: 503 });
    const path = new URL(url).pathname;
    if (path.startsWith("/iss/history/")) {
      state.historyCalls.push(performance.now());
      return Response.json({ history: { columns: ["TRADEDATE", "CLOSE", "LEGALCLOSEPRICE"], data: state.history } });
    }
    if (path.endsWith("/boards/TQBR/securities.json")) {
      state.boardCalls.push(performance.now());
      return Response.json({ securities: { columns: ["SECID", "IS_TRADED"], data: state.board } });
    }
    if (path === "/iss/securities.json") return Response.json({ securities: {
      columns: ["secid", "shortname", "isin", "is_traded", "primary_boardid"], data: [["SBER", "Акция A", null, 1, "TQBR"]]
    } });
    const code = path.split("/").at(-1)!.split(".")[0];
    return Response.json({
      securities: { columns: ["SECID", "PREVPRICE", "PREVDATE", "CURRENCYID", "LOTSIZE"],
        data: state.mode === "lost" ? [] : [[code, 12, state.previous, "SUR", 10]] },
      marketdata: { columns: ["SECID", "LAST", "MARKETPRICE", "NUMTRADES", "VALTODAY", "TIME", "SYSTIME"],
        data: [[code, 12.34, 13, state.mode === "weekend" ? 0 : 4, 0, state.tradeTime,
          localDateKey(new Date(), "Europe/Moscow") + " 00:30:00"]] }
    });
  });
  const days = (id: string, space = workspace) => app.db.prepare(`SELECT day,price_e4,shares_e6,moex_price_day FROM position_days
    WHERE workspace_id=? AND position_id=? ORDER BY day`).all(space, id) as { day: string; price_e4: number; shares_e6: number; moex_price_day: string }[];
  return { app, fetch, api, wallet, state, days, workspace, other };
}

test("search and link are scoped, price comes from ISS, both PUT paths protect it until unlink", async (t) => {
  const { api, fetch, wallet, days, other } = await fixture(t);
  const { id, path, place } = await wallet(undefined, undefined, 3, "EUR");
  t.mock.timers.enable({ apis: ["Date"], now: new Date(today + "T10:00Z") });
  assert.equal((await api("GET", "/moex/search?q=a")).statusCode, 400);
  assert.equal((await api("GET", "/moex/search?q=sb", undefined, randomUUID())).statusCode, 404);
  assert.equal((await api("POST", path, paper, other)).statusCode, 404);
  assert.equal((await api("POST", path, { ...paper, board: "TQCB" })).statusCode, 400);
  assert.equal((await api("POST", path, { ...paper, workspaceId: other })).statusCode, 400);
  assert.equal(fetch.mock.callCount(), 0);
  const found = await api("GET", "/moex/search?q=sb");
  assert.equal(found.json().securities[0].secid, paper.secid);
  const before = days(id);
  const link = await api("POST", path, { ...paper, price: 99 });
  assert.equal(link.statusCode, 200, link.body);
  assert.deepEqual(link.json().position.moex, { ...paper, lost: false });
  assert.equal(link.json().position.currency, "RUB");
  assert.deepEqual(link.json().day, { positionId: id, currency: "RUB", day: today, priceDay: today, priceE4: 123400, sharesE6: 3_000_000 });
  assert.deepEqual(days(id).slice(0, -1), before);
  assert.deepEqual((await api("GET", "/bootstrap")).json().positions[0], link.json().position);
  const update = `/positions/${id}/days/${today}`;
  assert.equal((await api("PUT", update, { shares: 4, price: 99 })).json().error.code, "MOEX_PRICE");
  assert.equal((await api("PUT", `/places/${place}`, { day: today, positions: [{ id, shares: 4, price: 99 }] })).json().error.code, "MOEX_PRICE");
  assert.equal((await api("PUT", update, { shares: "4.5", price: 12.34 })).json().sharesE6, 4500000);
  assert.equal((await api("PUT", `/places/${place}`, { day: today, positions: [{ id, shares: 5 }] })).statusCode, 200);
  assert.equal((await api("POST", path, { refresh: true })).json().day.sharesE6, 5000000);
  assert.equal(days(id).length, 2);
  assert.equal((await api("DELETE", path, {}, other)).statusCode, 404);
  const removed = (await api("DELETE", path, {})).json();
  assert.equal(removed.position.moex, null);
  assert.equal(removed.day.priceE4, 123400);
  assert.equal((await api("PUT", update, { shares: 5, price: 99 })).json().priceE4, 990000);
});

test("preview leaves the EUR position untouched, wallet save commits shares, currency, link and price together", async (t) => {
  const { api, wallet, state } = await fixture(t);
  const { id, place } = await wallet(undefined, undefined, 3, "EUR");
  t.mock.timers.enable({ apis: ["Date"], now: new Date(today + "T10:00Z") });
  const read = async () => {
    const { positions, positionDays } = (await api("GET", "/bootstrap")).json();
    return { positions, positionDays };
  };
  const save = (...positions: object[]) => api("PUT", `/places/${place}`, { day: today, positions });
  const before = await read();
  const bind = { id, shares: "4.5", moex: paper };
  state.mode = "down";
  assert.equal((await save(bind)).statusCode, 502);
  state.mode = "ok";
  const preview = await api("GET", "/moex/quote?secid=SBER&board=TQBR");
  assert.deepEqual(preview.json(), { currency: "RUB", priceE4: 123400, priceDay: today });
  assert.deepEqual(await read(), before);
  assert.equal((await save(bind, { id: randomUUID(), shares: 2 })).statusCode, 400);
  assert.deepEqual(await read(), before);
  assert.equal((await save({ ...bind, price: "15" })).json().error.code, "MOEX_PRICE");
  const saved = await save(bind);
  assert.equal(saved.statusCode, 200, saved.body);
  const linked = await read();
  assert.deepEqual(linked.positions[0].moex, { ...paper, lost: false });
  assert.equal(linked.positions[0].currency, "RUB");
  assert.equal(linked.positionDays[0].currency, "EUR");
  assert.deepEqual(linked.positionDays, [...before.positionDays,
    { positionId: id, day: today, priceDay: today, sharesE6: 4500000, currency: "RUB", priceE4: 123400 }]);
  assert.deepEqual(saved.json().positionDays, linked.positionDays);
  const unlink = { id, shares: 5, price: "13.5", moex: null };
  assert.equal((await save(unlink, { id: randomUUID() })).statusCode, 400);
  assert.deepEqual(await read(), linked);
  assert.equal((await save(unlink)).statusCode, 200);
  const manual = await read();
  assert.equal(manual.positions[0].moex, null);
  assert.equal(manual.positions[0].currency, "RUB");
  assert.deepEqual(manual.positionDays, [...before.positionDays,
    { positionId: id, day: today, sharesE6: 5000000, currency: "RUB", priceE4: 135000 }]);
});

test("manual writes keep the currency in effect on the edited day after linking and unlinking", async (t) => {
  const { wallet, api } = await fixture(t);
  const { id, path } = await wallet(undefined, undefined, 3, "EUR");
  const put = (day: string) => api("PUT", `/positions/${id}/days/${day}`, { shares: 2, price: "4.5" });
  assert.equal((await put(today)).json().currency, "EUR");
  assert.equal((await api("POST", path, paper)).json().day.currency, "RUB");
  assert.equal((await api("DELETE", path, {})).statusCode, 200);
  assert.equal((await put(shift(-3))).json().currency, "EUR");
  assert.equal((await put(shift(-1))).json().currency, "EUR");
  assert.equal((await put(today)).json().currency, "RUB");
  const days = (await api("GET", "/bootstrap")).json().positionDays;
  assert.deepEqual(days.map((day: { currency: string }) => day.currency), ["EUR", "EUR", "RUB"]);
});

test("network failure and missing security do not replace a manual price or another link", async (t) => {
  const { api, wallet, state, days } = await fixture(t);
  const { id, path } = await wallet();
  const before = days(id);
  for (const mode of ["down", "5xx"]) {
    state.mode = mode;
    assert.equal((await api("POST", path, paper)).statusCode, 502);
    assert.equal((await api("GET", "/moex/search?q=sb")).json().error.code, "MOEX_UNAVAILABLE");
  }
  assert.deepEqual(days(id), before);
  assert.equal((await api("GET", "/bootstrap")).json().positions[0].moex, null);
  state.mode = "ok";
  const linked = (await api("POST", path, paper)).json();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.timers.tick(901_000);
  state.mode = "lost";
  const lost = (await api("POST", path, { refresh: true })).json();
  assert.deepEqual(lost.position.moex, { ...paper, lost: true });
  assert.deepEqual(lost.day, linked.day);
  assert.equal((await api("POST", path, { ...paper, secid: "TMOS" })).statusCode, 409);
  state.mode = "ok";
  const again = (await api("POST", path, { ...paper, secid: "SBERP" })).json();
  assert.equal(again.position.moex.lost, false);
});

test("preview and new rows use the server quote inside one wallet save, with the previous trading date on a weekend", async (t) => {
  const { app, api, state, days } = await fixture(t);
  state.mode = "weekend";
  const preview = await api("GET", "/moex/quote?secid=SBER&board=TQBR");
  assert.deepEqual(preview.json(), { priceE4: 120000, currency: "RUB", priceDay: shift(-2) });
  const place = randomUUID(), id = randomUUID();
  const first = { id, name: "А", currency: "EUR", shares: "10000.000001", price: 999, moex: paper };
  const create = { id: place, day: today, kind: "shares", name: "Брокер", positions: [first] };
  const added = await api("POST", "/places", create);
  assert.equal(added.statusCode, 201, added.body);
  assert.equal(added.json().positionDays[0].priceE4, 120000);
  assert.equal(added.json().positions[0].moex.secid, "SBER");
  assert.equal(added.json().positions[0].currency, "RUB");
  assert.equal((await api("POST", "/places", create)).statusCode, 200);
  const second = { ...first, id: randomUUID(), moex: { ...paper, secid: "TMOS" } };
  const put = () => api("PUT", `/places/${place}`, { day: today, positions: [{ id, shares: 4 }, second] });
  state.mode = "down";
  assert.equal((await put()).json().error.code, "MOEX_UNAVAILABLE");
  assert.equal(days(id)[0]!.shares_e6, 10_000_000_001);
  state.mode = "weekend";
  assert.equal((await put()).statusCode, 200);
  assert.equal(days(second.id)[0]!.price_e4, 120000);
  assert.equal(days(id)[0]!.moex_price_day, shift(-2));
  await api("DELETE", `/positions/${second.id}`, {});
  await refreshMoexPrices(app, shift(1));
  assert.equal(days(id).length, 1);
  assert.equal((await api("GET", "/bootstrap")).json().positionDays.find((row: { positionId: string }) => row.positionId === id).priceDay, shift(-2));
});

test("one close per board and code across workspaces, paced, archived entries skipped, outages keep the last price", async (t) => {
  const { app, api, wallet, state, days, other } = await fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: new Date(today + "T10:00Z") });
  const a = await wallet(), b = await wallet(other, a.id, 5), c = await wallet();
  const d = await wallet(), e = await wallet();
  await api("POST", a.path, paper);
  await api("POST", b.path, paper, other);
  await api("POST", c.path, { ...paper, secid: "TMOS" });
  await api("POST", d.path, { ...paper, secid: "SBERP" });
  await api("POST", e.path, { ...paper, secid: "SBERP" });
  await api("DELETE", `/places/${d.place}`, {});
  await api("DELETE", `/positions/${e.id}`, {});
  state.history = [[shift(-1), 10, 11], [today, 13, 14]];
  await refreshMoexPrices(app, shift(1));
  assert.equal(state.boardCalls.length, 1);
  assert.equal(state.historyCalls.length, 2);
  assert.ok(state.historyCalls[0]! - state.boardCalls[0]! >= 1_000);
  assert.ok(state.historyCalls[1]! - state.historyCalls[0]! >= 1_000);
  assert.equal(days(a.id).at(-1)!.price_e4, 140000);
  assert.equal(days(a.id).at(-1)!.shares_e6, 3000000);
  assert.equal(days(b.id, other).at(-1)!.shares_e6, 5000000);
  assert.equal(days(b.id, other).at(-1)!.price_e4, 140000);
  assert.equal(days(c.id).at(-1)!.price_e4, 140000);
  assert.equal(days(d.id).at(-1)!.price_e4, 123400);
  assert.equal(days(e.id).at(-1)!.price_e4, 123400);
  assert.equal((await api("POST", a.path, { refresh: true })).json().day.priceE4, 140000);
  await api("DELETE", c.path, {});
  for (const mode of ["down", "5xx"]) {
    state.mode = mode;
    await refreshMoexPrices(app, shift(1));
    assert.equal(days(a.id).at(-1)!.price_e4, 140000);
  }
  state.mode = "ok";
  state.history = [[today, 13, 14], [shift(1), 15, null]];
  await refreshMoexPrices(app, shift(4));
  assert.equal(days(a.id).at(-1)?.day, shift(1));
  assert.equal(days(a.id).at(-1)!.price_e4, 150000);
  assert.equal(days(a.id).length, 3);
});

test("after Moscow midnight a Belgrade refresh keeps the trading date and permits saving shares", async (t) => {
  const { api, wallet, state, days } = await fixture(t);
  const { id, path, place } = await wallet();
  const tz = "Europe/Belgrade";
  const evening = shift(-1);
  t.mock.timers.enable({ apis: ["Date"], now: new Date(evening + "T20:00Z") });
  const save = (change: object) => api("PUT", `/places/${place}`, { day: evening, positions: [{ id, ...change }] });
  assert.equal((await save({ shares: 3, moex: paper })).statusCode, 200);
  const before = days(id);
  assert.equal(before.at(-1)?.moex_price_day, evening);
  t.mock.timers.setTime(Date.parse(evening + "T21:10Z"));
  state.previous = evening;
  state.mode = "weekend";
  const refresh = () => api("POST", path, { refresh: true, tz });
  assert.equal((await refresh()).json().day.priceDay, evening);
  assert.deepEqual(days(id), before);
  // Даже с оставшимся счётчиком время 23:00 не может быть сделкой сегодняшней сессии в 00:25.
  state.mode = "ok";
  state.tradeTime = "23:00:00";
  t.mock.timers.tick(901_000);
  assert.equal((await api("GET", "/moex/quote?secid=SBER&board=TQBR")).json().priceDay, evening);
  // Даже если ISS сообщает о новых сделках, день телефона ещё не сменился.
  state.tradeTime = "00:01:00";
  t.mock.timers.tick(901_000);
  assert.equal((await refresh()).json().day.day, evening);
  assert.deepEqual(days(id), before);
  assert.equal((await save({ shares: 5 })).statusCode, 200);
  assert.equal(days(id).at(-1)?.shares_e6, 5_000_000);
  assert.equal((await save({ shares: 5, price: 12, moex: null })).statusCode, 200);
});

test("Saturday retains Friday's price date even if LAST and MARKETPRICE are still present", async (t) => {
  const { api, wallet, state, days } = await fixture(t);
  const friday = shift(-((new Date(today).getUTCDay() + 2) % 7) - 7);
  t.mock.timers.enable({ apis: ["Date"], now: new Date(friday + "T10:00Z") });
  const { id, path } = await wallet(undefined, undefined, 3, "RUB", friday);
  const link = await api("POST", path, paper);
  assert.equal(link.json().day.priceDay, friday);
  const before = days(id);
  t.mock.timers.tick(86_400_000);
  state.mode = "weekend";
  state.previous = friday;
  const quote = await api("GET", "/moex/quote?secid=SBER&board=TQBR");
  assert.deepEqual(quote.json(), { priceDay: friday, priceE4: 120000, currency: "RUB" });
  const opened = await api("POST", path, { refresh: true, tz: "Europe/Belgrade" });
  assert.equal(opened.json().day.priceDay, friday);
  assert.deepEqual(days(id), before);
});

test("opening on a day without trades never backfills PREVDATE, and live trading resumes with the same quantity", async (t) => {
  const { api, wallet, state, days } = await fixture(t);
  const { id, path } = await wallet();
  // Время сессии настоящее. Для цены известны и дата выдачи, и более ранняя дата торгов.
  t.mock.timers.enable({ apis: ["Date"], now: new Date(shift(-3) + "T10:00Z") });
  state.mode = "weekend";
  state.previous = shift(-4);
  const link = await api("POST", path, paper);
  assert.equal(link.statusCode, 200);
  const before = days(id);
  t.mock.timers.setTime(Date.parse(today + "T10:00Z"));
  state.previous = shift(-2);
  const weekend = await api("POST", path, { refresh: true });
  assert.equal(weekend.statusCode, 200);
  assert.deepEqual(days(id), before);
  t.mock.timers.tick(901_000);
  state.mode = "ok";
  const live = await api("POST", path, { refresh: true });
  assert.equal(live.json().day.priceDay, today);
  assert.equal(live.json().day.sharesE6, 3000000);
  assert.equal(days(id).length, before.length + 1);
});

test("the morning run marks missing and untraded securities without touching prices or archived positions", async (t) => {
  const { app, api, wallet, state, days, other } = await fixture(t);
  const a = await wallet(), b = await wallet(other, a.id), c = await wallet(), archived = await wallet();
  await api("POST", a.path, paper);
  await api("POST", b.path, paper, other);
  await api("POST", c.path, { ...paper, secid: "TMOS" });
  await api("POST", archived.path, paper);
  await api("DELETE", `/positions/${archived.id}`, {});
  const before = days(a.id);
  state.board = [["TMOS", 0]];
  state.history = [[today, 50, 60]];
  await refreshMoexPrices(app, shift(1));
  const lost = async (id: string, space?: string) => (await api("GET", "/bootstrap", undefined, space))
    .json().positions.find((item: { id: string }) => item.id === id).moex.lost;
  assert.equal(await lost(a.id), true);
  assert.equal(await lost(b.id, other), true);
  assert.equal(await lost(c.id), true);
  assert.equal(await lost(archived.id), false);
  assert.deepEqual(days(a.id), before);
  assert.equal(state.historyCalls.length, 0);
  await refreshMoexPrices(app, shift(2));
  assert.equal(state.boardCalls.length, 1);
});

test("a later quantity change protects that position when two holders share an older closing price", async (t) => {
  const { app, api, wallet, state, days } = await fixture(t);
  const a = await wallet(), b = await wallet();
  t.mock.timers.enable({ apis: ["Date"], now: new Date(shift(-3) + "T10:00Z") });
  await api("POST", a.path, paper);
  await api("POST", b.path, paper);
  t.mock.timers.setTime(Date.parse(today + "T10:00Z"));
  const updated = await api("PUT", `/positions/${a.id}/days/${today}`, { shares: 6 });
  assert.equal(updated.statusCode, 200);
  const before = days(a.id);
  state.history = [[shift(-3), 11, 12], [shift(-1), 13, 14]];
  await refreshMoexPrices(app, shift(1));
  assert.deepEqual(days(a.id), before);
  assert.equal(days(b.id).at(-1)?.day, shift(-1));
  assert.equal(days(b.id).at(-1)?.price_e4, 140000);
  assert.equal(days(b.id).at(-1)?.moex_price_day, shift(-1));
});

test("scheduler runs once after 03:00 Moscow, persists the day through restarts and skips daytime startup", async (t) => {
  const { app, api, wallet, state } = await fixture(t);
  const { path } = await wallet();
  await api("POST", path, paper);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date(today + "T00:04:59Z") });
  const stop = startMoexScheduler(app);
  t.mock.timers.tick(999);
  assert.equal(state.boardCalls.length, 0);
  t.mock.timers.tick(1);
  assert.equal(state.boardCalls.length, 1);
  stop();
  const restart = startMoexScheduler(app);
  assert.equal(state.boardCalls.length, 1);
  t.mock.timers.tick(86_400_000);
  assert.equal(state.boardCalls.length, 2);
  restart();
  t.mock.timers.tick(86_400_000 + 12 * 3_600_000);
  const daytime = startMoexScheduler(app);
  assert.equal(state.boardCalls.length, 2);
  daytime();
  t.mock.timers.setTime(Date.parse(shift(3) + "T01:00Z"));
  const early = startMoexScheduler(app);
  assert.equal(state.boardCalls.length, 3);
  early();
});
