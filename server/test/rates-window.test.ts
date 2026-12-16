import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import { createSession, sessionCookieName } from "../src/auth.js";
import { openDatabase } from "../src/db.js";
import { ensureRates, refreshRates, waitForRates } from "../src/rates.js";
import { registerSettingsRoutes } from "../src/settings.js";
import { registerTenantDomainRoutes } from "../src/tenant-domain.js";
import type { AppConfig } from "../src/types.js";
import { createUser } from "../src/users.js";
import { createWorkspace } from "../src/workspaces.js";
import { buildTestApp, testConfig } from "./test-app.js";

/*
 * Курсы и их загрузка. Источник курсов здесь свой: на любой период отвечает тем, что лежит в `source`, без периода —
 * последним своим днём. Он помнит, о чём его спрашивали и сколько запросов шло одновременно, умеет придержать ответ,
 * пока тест его не отпустит, отказать (`failing`) или ответить чем-то своим (`answer`).
 */

const created = "2026-09-01T10:00:00.000Z";
let source = new Map<string, Record<string, number>>();
let asked: string[] = [];
let currencies: unknown[] | null = null;
let catalogueRequests = 0;
let running = 0;
let peak = 0;
let holds: Array<{ match: (span: string) => boolean; gate: Promise<void>; open: () => void }> = [];
let failing: (span: string) => boolean = () => false;
let answer: ((from: string, to: string) => unknown) | null = null;

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (url.pathname === "/v2/currencies") {
    catalogueRequests++;
    if (!currencies) throw new Error("Currency list unavailable");
    const hold = holds.find((item) => item.match("currencies"));
    if (hold) await hold.gate;
    return Response.json(currencies);
  }
  const from = url.searchParams.get("from"), to = url.searchParams.get("to");
  const span = from && to ? `${from}..${to}` : "latest";
  asked.push(span);
  running += 1;
  peak = Math.max(peak, running);
  try {
    const hold = holds.find((item) => item.match(span));
    if (hold) await hold.gate;
    if (failing(span)) return new Response("unavailable", { status: 503 });
    const latest = [...source.keys()].sort().at(-1);
    const body = answer && from && to ? answer(from, to) : [...source]
      .filter(([date]) => (from && to ? date >= from && date <= to : date === latest))
      .flatMap(([date, quotes]) => Object.entries(quotes).map(([quote, rate]) => ({ date, base: "EUR", quote, rate })));
    // Строку `answer` источник отдаёт как есть: так приходит то, чего нет в JSON.stringify, например 1e999.
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  } finally { running -= 1; }
}) as typeof fetch;
after(() => { globalThis.fetch = realFetch; });

/* Придержать ответы источника на подходящие запросы (без условия — на все), пока тест не вызовет `release`. */
function holdSource(match: (span: string) => boolean = () => true) {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const hold = { match, gate, open };
  holds.push(hold);
  return { release: () => { holds = holds.filter((item) => item !== hold); open(); } };
}

const day = (date: string, shift: number) => {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + shift);
  return value.toISOString().slice(0, 10);
};
const days = (from: string, to: string) => {
  const list: string[] = [];
  for (let date = from; date <= to; date = day(date, 1)) list.push(date);
  return list;
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/* Дождаться условия, но не дольше двух секунд: тест, который не дождался, падает, а не висит. */
async function until(check: () => boolean) {
  for (let tries = 0; tries < 400 && !check(); tries += 1) await pause(5);
  assert.ok(check(), `the source was asked ${JSON.stringify(asked)}`);
}

/* Обещание и то, исполнилось ли оно уже. */
function watch<T>(promise: Promise<T>) {
  const state = { done: false, promise };
  promise.then(() => { state.done = true; }, () => { state.done = true; });
  return state;
}

type Member = { userId: string; headers: Record<string, string> };

/* Свежее приложение на каждый тест: своя база курсов и своя память попыток. В «Доме» двое: Саша и Женя. */
async function stand(overrides: Partial<AppConfig> = {}) {
  source = new Map();
  asked = [];
  running = 0;
  peak = 0;
  holds = [];
  failing = () => false;
  answer = null;
  currencies = null;
  catalogueRequests = 0;
  const config = testConfig({ frankfurterUrl: "https://example.invalid/v2", ...overrides });
  const app: FastifyInstance = await buildTestApp({ config, plugins: [registerTenantDomainRoutes, registerSettingsRoutes] });
  const workspaceId = randomUUID();
  const enter = (name: string, owner: boolean): Member => {
    const user = createUser(app.db, name, created);
    if (owner) assert.ok("workspace" in createWorkspace(app.db, { id: workspaceId, name: "Дом", currency: "RSD", ownerUserId: user.id, now: created }));
    else app.db.prepare("INSERT INTO memberships(workspace_id,user_id,joined_at,added_by_user_id) VALUES (?,?,?,NULL)").run(workspaceId, user.id, created);
    // Сессия живёт 30 дней от настоящего времени: с выдуманной датой тест упал бы через месяц.
    const session = createSession(app.db, config, { userId: user.id });
    return {
      userId: user.id,
      headers: {
        cookie: `${sessionCookieName(config)}=${app.signCookie(session.token)}`,
        origin: config.appOrigin,
        "x-moapp-expected-user-id": user.id,
        "x-moapp-expected-session-id": session.id
      }
    };
  };
  const sasha = enter("Саша", true);
  const zhenya = enter("Женя", false);
  /*
   * Курсы, уже лежащие в базе, с курсом евро к самому себе на каждый день — но без покрытия: так их оставляют посев,
   * старая база и ежедневная загрузка последнего дня.
   */
  const known = (dates: string[], quotes: Record<string, number>) => {
    const insert = app.db.prepare(`INSERT INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at) VALUES (?,'EUR',?,?,?)
      ON CONFLICT(rate_date,base_currency,quote_currency) DO UPDATE SET rate=excluded.rate`);
    for (const date of dates) {
      for (const [quote, rate] of Object.entries(quotes)) insert.run(date, quote, rate, created);
      insert.run(date, "EUR", 1, created);
    }
  };
  /* Дни, которые прежние загрузки уже получили от источника. Отрезки — без пересечений и стыков, как их хранит сервер. */
  const covered = (from: string, to: string) => {
    app.db.prepare("INSERT INTO exchange_rate_coverage(from_date,to_date) VALUES (?,?)").run(from, to);
  };
  const call = (who: Member, method: "GET" | "POST" | "PATCH" | "PUT", path: string, payload?: unknown) =>
    app.inject({ method, url: `/api/workspaces/${workspaceId}${path}`, headers: who.headers, ...(payload === undefined ? {} : { payload }) });
  const income = async (who: Member, occurredAt: string, amountMinor: number, currency = "EUR") => {
    const answer = await call(who, "POST", "/incomes", { id: randomUUID(), amountMinor, currency, categoryId: "salary", occurredAt });
    assert.equal(answer.statusCode, 201, answer.body);
  };
  const expense = async (who: Member, occurredAt: string, amountMinor: number, currency = "EUR") => {
    const answer = await call(who, "POST", "/expenses", { id: randomUUID(), amountMinor, currency, categoryId: "products", occurredAt });
    assert.equal(answer.statusCode, 201, answer.body);
  };
  // Упавший тест не должен зависнуть на придержанном ответе: перед закрытием источник отпускает всех.
  const close = async () => { for (const hold of holds) hold.open(); holds = []; await app.close(); };
  return { app, workspaceId, sasha, zhenya, known, covered, call, income, expense, close };
}

const balanceOf = (from: string, to: string, extra = "") =>
  `/analytics/balance?from=${from}&to=${to}${extra}&currency=RSD&tz=Europe/Belgrade`;
const spendingOf = (from: string, to: string) => `/analytics?from=${from}&to=${to}&currency=RSD&tz=Europe/Belgrade`;
const MINUTE = 60_000;

test("reports in the target currency skip the source, even with a foreign expense outside the filter", async () => {
  const { call, income, expense, sasha, close } = await stand();
  try {
    const path = spendingOf("2026-11-01", "2026-11-30");
    assert.equal((await call(sasha, "GET", path)).json().totalMinor, 0);
    await income(sasha, "2026-11-10T10:00:00.000Z", 20_000, "RSD");
    await expense(sasha, "2026-11-10T11:00:00.000Z", 10_000, "RSD");
    assert.equal((await call(sasha, "GET", path)).json().totalMinor, 10_000);
    const balance = (await call(sasha, "GET", balanceOf("2026-11-01", "2026-11-30", "&sources=6&split=1"))).json();
    assert.deepEqual([balance.incomeMinor, balance.expenseMinor, balance.ratesPending], [20_000, 10_000, undefined]);
    await expense(sasha, "2026-11-11T11:00:00.000Z", 100);
    assert.equal((await call(sasha, "GET", path + "&categoryId=home")).json().expenseCount, 0);
    assert.deepEqual(asked, []);
  } finally { await close(); }
});

test("spending uses the last real quote, and a domestic report never waits for a concurrent download", async () => {
  const { known, call, expense, sasha, close } = await stand();
  try {
    known(["2026-11-02"], { RSD: 110 });
    source.set("2026-11-05", { RSD: 120 });
    await expense(sasha, "2026-11-01T10:00:00.000Z", 100, "RSD");
    await expense(sasha, "2026-11-05T10:00:00.000Z", 100);
    const path = spendingOf("2026-11-01", "2026-11-30");
    const held = holdSource();
    const estimate = watch(call(sasha, "GET", path));
    await until(() => estimate.done && running > 0);
    const first = (await estimate.promise).json();
    assert.deepEqual([first.totalMinor, first.rateDate, first.ratesPending], [11_100, "2026-11-02", true]);
    const domestic = watch(call(sasha, "GET", balanceOf("2026-11-01", "2026-11-01")));
    await until(() => domestic.done);
    assert.equal((await domestic.promise).json().expenseMinor, 100);
    held.release();
    const next = (await call(sasha, "GET", path + "&afterRates=1")).json();
    assert.deepEqual([next.totalMinor, next.rateDate, next.ratesPending], [12_100, "2026-11-05", undefined]);
    assert.deepEqual(asked, ["2026-10-25..2026-11-30"]);
  } finally { await close(); }
});

test("days between two separately loaded days are filled after the initial estimate", async () => {
  const { app, call, income, expense, sasha, close } = await stand();
  try {
    // Ежедневная загрузка последнего дня застала 2 и 9 ноября. Курс 5-го у источника есть, но его никто не скачивал.
    source.set("2026-11-02", { RSD: 111 });
    await refreshRates(app);
    source.set("2026-11-05", { RSD: 117 });
    source.set("2026-11-09", { RSD: 120 });
    await refreshRates(app);
    assert.deepEqual(asked, ["latest", "latest"]);
    await income(sasha, "2026-11-05T10:00:00.000Z", 10_000);
    await expense(sasha, "2026-11-05T11:00:00.000Z", 10_000);
    const path = balanceOf("2026-11-01", "2026-11-30");
    const estimate = (await call(sasha, "GET", path)).json();
    assert.deepEqual([estimate.incomeMinor, estimate.rateDate, estimate.ratesPending], [1_110_000, "2026-11-02", true]);
    const balance = await call(sasha, "GET", path + "&afterRates=1");
    assert.equal(balance.json().ratesPending, undefined);
    assert.equal(balance.statusCode, 200, balance.body);
    assert.deepEqual(asked.slice(2), ["2026-10-25..2026-11-30"], "the month with the week before it: no download has brought it");
    assert.equal(balance.json().incomeMinor, 1_170_000, "100 EUR by the rate of 5 November, 117");
    assert.equal(balance.json().expenseMinor, 1_170_000);
    // Конвертация того же дня и повтор месяца уже ничего не качают и считают так же.
    const converted = await app.inject({ method: "GET", url: "/api/rates/convert?amount=100&from=EUR&to=RSD&date=2026-11-05", headers: sasha.headers });
    assert.equal(converted.json().amount, 11_700);
    assert.equal((await call(sasha, "GET", balanceOf("2026-11-01", "2026-11-30"))).json().incomeMinor, 1_170_000);
    assert.equal((await call(sasha, "GET", spendingOf("2026-11-01", "2026-11-30"))).json().totalMinor, 1_170_000);
    assert.equal(asked.length, 3);
  } finally { await close(); }
});

test("only the days no download has brought are asked", async () => {
  const { known, covered, call, income, expense, sasha, close } = await stand();
  try {
    // Два куска, скачанных в разное время: начало сентября и конец ноября. Октябрь не качал никто.
    known(days("2026-09-01", "2026-09-05"), { RSD: 111 });
    covered("2026-08-25", "2026-09-05");
    known(days("2026-11-20", "2026-11-30"), { RSD: 120 });
    covered("2026-11-13", "2026-11-30");
    for (const date of days("2026-09-01", "2026-11-30")) source.set(date, { RSD: date < "2026-09-06" ? 111 : date < "2026-11-20" ? 115 : 120 });
    await income(sasha, "2026-10-15T10:00:00.000Z", 10_000);
    await expense(sasha, "2026-10-20T10:00:00.000Z", 1_000);
    const path = balanceOf("2026-09-01", "2026-11-30");
    const estimate = (await call(sasha, "GET", path)).json();
    assert.deepEqual([estimate.incomeMinor, estimate.rateDate, estimate.ratesPending], [1_110_000, "2026-09-05", true]);
    const balance = await call(sasha, "GET", path + "&afterRates=1");
    assert.equal(balance.json().ratesPending, undefined);
    assert.equal(balance.statusCode, 200, balance.body);
    assert.deepEqual(asked, ["2026-09-06..2026-11-12"]);
    assert.equal(balance.json().incomeMinor, 1_150_000, "100 EUR by the rate of 15 October, 115");
    assert.equal(balance.json().expenseMinor, 115_000);
    assert.deepEqual(balance.json().missingCurrencies, []);
  } finally { await close(); }
});

/*
 * Шесть дней, скачанных по одному. С неделей перед `seriesFrom` в периоде [25 августа, 30 ноября] между ними шесть
 * дыр: 25–31 августа, 2–14 и 16–30 сентября, 2–14 и 16–31 октября, 2–29 ноября.
 */
const SINGLE_DAYS = ["2026-09-01", "2026-09-15", "2026-10-01", "2026-10-15", "2026-11-01", "2026-11-30"];
const SIX_GAPS = ["2026-08-25..2026-08-31", "2026-09-02..2026-09-14", "2026-09-16..2026-09-30", "2026-10-02..2026-10-14",
  "2026-10-16..2026-10-31", "2026-11-02..2026-11-29"];

test("each missing piece is its own download, and no more than four go at once", async () => {
  const { known, covered, call, income, expense, sasha, close } = await stand();
  try {
    known(SINGLE_DAYS, { RSD: 111 });
    for (const date of SINGLE_DAYS) covered(date, date);
    source.set("2026-11-18", { RSD: 117 });
    await income(sasha, "2026-11-18T10:00:00.000Z", 10_000);
    await expense(sasha, "2026-11-18T11:00:00.000Z", 10_000);
    const held = holdSource();
    const path = balanceOf("2026-11-01", "2026-11-30", "&seriesFrom=2026-09-01");
    const request = watch(call(sasha, "GET", path));
    await until(() => asked.length >= 4);
    await pause(50);
    assert.deepEqual(asked, SIX_GAPS.slice(0, 4), "four pieces go at once, each on its own; the other two wait their turn");
    assert.equal(request.done, true);
    assert.equal((await request.promise).json().incomeMinor, 1_110_000);
    held.release();
    const balance = await call(sasha, "GET", path + "&afterRates=1");
    assert.deepEqual(asked, SIX_GAPS, "six pieces, six downloads, none merged with another");
    assert.equal(peak, 4);
    assert.equal(balance.json().incomeMinor, 1_170_000, "100 EUR by the rate of 18 November, 117");
    assert.equal(balance.json().expenseMinor, 1_170_000);
  } finally { await close(); }
});

test("a piece that waited its turn counts its half hour from its own call to the source", async () => {
  const { app, known, covered, close } = await stand();
  try {
    known(SINGLE_DAYS, { RSD: 111 });
    for (const date of SINGLE_DAYS) covered(date, date);
    for (const date of days("2026-08-25", "2026-10-14")) source.set(date, { RSD: 117 });
    // Пять кусков: четыре придержаны у источника, пятый ждёт места. На пятый источник отвечает пусто.
    const fifth = "2026-10-16..2026-10-31";
    const start = Date.now();
    let time = start;
    const held = holdSource((span) => span !== fifth);
    const request = ensureRates(app, "2026-09-01", "2026-10-31", () => time);
    await until(() => asked.length >= 4);
    await pause(50);
    assert.deepEqual(asked, SIX_GAPS.slice(0, 4));
    // Место освободилось через десять минут: только тогда пятый кусок идёт к источнику.
    time = start + 10 * MINUTE;
    held.release();
    await request;
    assert.deepEqual(asked.slice(4), [fifth]);
    for (const at of [30 * MINUTE, 40 * MINUTE - 1]) await ensureRates(app, "2026-09-01", "2026-10-31", start + at);
    assert.equal(asked.length, 5, "its half hour started when it reached the source, not when it was queued");
    await ensureRates(app, "2026-09-01", "2026-10-31", start + 40 * MINUTE);
    assert.deepEqual(asked.slice(5), [fifth], "exactly thirty minutes after its own call");
  } finally { await close(); }
});

test("four missing pieces all go at once, each on its own", async () => {
  const { app, covered, close } = await stand();
  try {
    covered("2026-08-25", "2026-09-01");
    for (const date of ["2026-09-15", "2026-10-01", "2026-10-15", "2026-10-31"]) covered(date, date);
    const held = holdSource();
    const loading = ensureRates(app, "2026-09-01", "2026-10-31");
    await until(() => asked.length >= 4);
    await pause(50);
    assert.deepEqual(asked, ["2026-09-02..2026-09-14", "2026-09-16..2026-09-30", "2026-10-02..2026-10-14", "2026-10-16..2026-10-30"]);
    assert.equal(peak, 4);
    held.release();
    await loading;
    assert.equal(asked.length, 4);
  } finally { await close(); }
});

test("a narrow download already running inside a wide request is waited for, and its days are not asked again", async () => {
  const { known, covered, call, income, expense, sasha, zhenya, close } = await stand();
  try {
    known(SINGLE_DAYS, { RSD: 111 });
    for (const date of SINGLE_DAYS) covered(date, date);
    source.set("2026-11-18", { RSD: 117 });
    await income(sasha, "2026-11-18T10:00:00.000Z", 10_000);
    await expense(sasha, "2026-11-18T11:00:00.000Z", 10_000);
    // Саша смотрит «Итог» за 18 ноября: качается неделя до него, и источник с этим ответом медлит.
    const narrow = holdSource((span) => span === "2026-11-11..2026-11-18");
    const daily = call(sasha, "GET", balanceOf("2026-11-18", "2026-11-18"));
    await until(() => asked.includes("2026-11-11..2026-11-18"));
    // Женя открывает ноябрь с рядом с 1 сентября: дыры вокруг идущей загрузки качаются, её дни — нет.
    const wide = watch(call(zhenya, "GET", balanceOf("2026-11-01", "2026-11-30", "&seriesFrom=2026-09-01")));
    await until(() => asked.length >= 8);
    await pause(50);
    assert.deepEqual(asked, ["2026-11-11..2026-11-18", ...SIX_GAPS.slice(0, 5), "2026-11-02..2026-11-10", "2026-11-19..2026-11-29"]);
    assert.equal(wide.done, true);
    assert.equal((await daily).json().incomeMinor, 1_110_000);
    assert.equal((await wide.promise).json().incomeMinor, 1_110_000);
    const updated = watch(call(zhenya, "GET", balanceOf("2026-11-01", "2026-11-30", "&seriesFrom=2026-09-01&afterRates=1")));
    await setImmediate();
    assert.equal(updated.done, false, "only the follow-up waits for the narrow download");
    narrow.release();
    const answers = await Promise.all([call(sasha, "GET", balanceOf("2026-11-18", "2026-11-18", "&afterRates=1")), updated.promise]);
    assert.deepEqual(answers.map((balance) => [balance.json().incomeMinor, balance.json().expenseMinor]),
      [[1_170_000, 1_170_000], [1_170_000, 1_170_000]]);
    assert.equal(asked.length, 8);
  } finally { await close(); }
});

test("days tried in the last half hour are not asked inside a wider request, and every member counts alike", async () => {
  const { app, call, income, expense, sasha, zhenya, close } = await stand();
  try {
    for (const date of days("2026-08-25", "2026-11-30")) source.set(date, { RSD: 111 });
    // Три конвертации скачали по восемь дней, загрузка 11–18 ноября не удалась.
    for (const date of ["2026-09-10", "2026-09-25", "2026-10-10"]) {
      const converted = await app.inject({ method: "GET", url: `/api/rates/convert?amount=100&from=EUR&to=RSD&date=${date}`, headers: sasha.headers });
      assert.equal(converted.json().amount, 11_100);
    }
    failing = (span) => span === "2026-11-11..2026-11-18";
    await ensureRates(app, "2026-11-18", "2026-11-18");
    failing = () => false;
    source.set("2026-11-18", { RSD: 117 });
    await income(sasha, "2026-11-18T10:00:00.000Z", 10_000);
    await expense(sasha, "2026-11-18T11:00:00.000Z", 10_000);
    assert.equal(asked.length, 4);
    // Саша открывает ноябрь с рядом с 1 сентября; источник с ответом медлит. Тем временем Женя смотрит 18 ноября.
    const held = holdSource();
    const month = call(sasha, "GET", balanceOf("2026-11-01", "2026-11-30", "&seriesFrom=2026-09-01"));
    await until(() => asked.length >= 8);
    const quick = watch(call(zhenya, "GET", balanceOf("2026-11-18", "2026-11-18")));
    await until(() => quick.done);
    held.release();
    const [daily, wide] = await Promise.all([quick.promise, month]);
    await waitForRates(app, "2026-09-01", "2026-11-30");
    assert.deepEqual(asked.slice(4), ["2026-08-25..2026-09-02", "2026-09-11..2026-09-17", "2026-09-26..2026-10-02", "2026-10-11..2026-11-10",
      "2026-11-19..2026-11-30"], "neither the three loaded pieces nor the failed one are asked again");
    assert.deepEqual([daily, wide].map((balance) => balance.json().incomeMinor), [1_110_000, 1_110_000],
      "both count 18 November by the rate before the failed days");
    await ensureRates(app, "2026-11-18", "2026-11-18", Date.now() + 31 * MINUTE);
    assert.deepEqual(asked.slice(9), ["2026-11-11..2026-11-18"], "after half an hour the failed days are asked again");
    const later = await Promise.all([
      call(zhenya, "GET", balanceOf("2026-11-18", "2026-11-18")),
      call(sasha, "GET", balanceOf("2026-11-01", "2026-11-30", "&seriesFrom=2026-09-01"))
    ]);
    assert.deepEqual(later.map((balance) => balance.json().incomeMinor), [1_170_000, 1_170_000]);
    assert.equal(asked.length, 10);
  } finally { await close(); }
});

test("days a partial answer did not bring wait half an hour, not a second", async () => {
  const { app, known, covered, call, income, sasha, close } = await stand();
  try {
    known(SINGLE_DAYS, { RSD: 111 });
    for (const date of SINGLE_DAYS) covered(date, date);
    // Источник знает только один день второй дыры.
    source.set("2026-09-08", { RSD: 112 });
    await income(sasha, "2026-11-18T10:00:00.000Z", 10_000);
    const start = Date.now();
    await ensureRates(app, "2026-09-01", "2026-11-30", start);
    assert.deepEqual(asked, SIX_GAPS);
    await ensureRates(app, "2026-09-01", "2026-11-30", start + 1_000);
    const balance = await call(sasha, "GET", balanceOf("2026-11-01", "2026-11-30", "&seriesFrom=2026-09-01"));
    assert.equal(balance.json().incomeMinor, 1_110_000, "meanwhile the cached rate of 1 November counts");
    assert.equal(asked.length, 6, "nothing is asked again within the half hour");
    await ensureRates(app, "2026-09-01", "2026-11-30", start + 30 * MINUTE);
    assert.deepEqual(asked.slice(6), ["2026-08-25..2026-08-31", "2026-09-02..2026-09-07", "2026-09-09..2026-09-14", ...SIX_GAPS.slice(2)],
      "after half an hour exactly the days no answer has brought");
  } finally { await close(); }
});

test("a day a daily source left out of its answer is not covered and is asked again after half an hour", async () => {
  const { app, call, income, expense, sasha, close } = await stand();
  try {
    for (const date of days("2026-10-25", "2026-11-30")) if (date !== "2026-11-05") source.set(date, { RSD: date < "2026-11-05" ? 111 : 120 });
    await income(sasha, "2026-11-05T10:00:00.000Z", 10_000);
    await expense(sasha, "2026-11-05T11:00:00.000Z", 10_000);
    const start = Date.now();
    const path = balanceOf("2026-11-01", "2026-11-30");
    assert.deepEqual((await call(sasha, "GET", path)).json().missingCurrencies, ["EUR"]);
    const first = await call(sasha, "GET", path + "&afterRates=1");
    assert.deepEqual(asked, ["2026-10-25..2026-11-30"]);
    assert.equal(first.json().incomeMinor, 1_110_000, "meanwhile 5 November takes the rate of the 4th");
    source.set("2026-11-05", { RSD: 117 });
    await ensureRates(app, "2026-11-01", "2026-11-30", start + 31 * MINUTE);
    assert.deepEqual(asked.slice(1), ["2026-11-05..2026-11-05"], "only the missing day is asked again");
    const later = await call(sasha, "GET", balanceOf("2026-11-01", "2026-11-30"));
    assert.deepEqual([later.json().incomeMinor, later.json().expenseMinor, later.json().missingCurrencies], [1_170_000, 1_170_000, []]);
    assert.equal(asked.length, 2);
  } finally { await close(); }
});

test("an answer without a day of the period, or in another base currency, brings nothing and covers nothing", async () => {
  const { app, call, income, expense, sasha, close } = await stand();
  try {
    await income(sasha, "2026-11-18T10:00:00.000Z", 10_000);
    await expense(sasha, "2026-11-18T11:00:00.000Z", 10_000);
    // Совместимое зеркало отвечает на ноябрь одним днём, 10 декабря.
    answer = () => ({ date: "2026-12-10", base: "EUR", rates: { RSD: 130 } });
    const start = Date.now();
    const first = await call(sasha, "GET", balanceOf("2026-11-01", "2026-11-30"));
    assert.deepEqual(asked, ["2026-10-25..2026-11-30"]);
    assert.deepEqual([first.json().incomeMinor, first.json().missingCurrencies], [0, ["EUR"]], "the day after the period is not kept");
    // Покрыто ничего не было: через полчаса те же дни спрашиваются снова. Теперь источник отвечает в долларах.
    answer = (from, to) => days(from, to).map((date) => ({ date, base: "USD", quote: "RSD", rate: 100 }));
    await ensureRates(app, "2026-11-01", "2026-11-30", start + 31 * MINUTE);
    assert.deepEqual(asked.slice(1), ["2026-10-25..2026-11-30"]);
    const second = await call(sasha, "GET", balanceOf("2026-11-01", "2026-11-30"));
    assert.deepEqual([second.json().incomeMinor, second.json().missingCurrencies], [0, ["EUR"]], "rates in another base are not kept");
    assert.equal(asked.length, 2, "such an answer is a failed attempt: its days wait half an hour");
    answer = null;
    for (const date of days("2026-10-25", "2026-11-30")) source.set(date, { RSD: 117 });
    await ensureRates(app, "2026-11-01", "2026-11-30", start + 62 * MINUTE);
    assert.deepEqual(asked.slice(2), ["2026-10-25..2026-11-30"]);
    assert.equal((await call(sasha, "GET", balanceOf("2026-11-01", "2026-11-30"))).json().incomeMinor, 1_170_000);
    assert.equal(asked.length, 3);
  } finally { await close(); }
});

test("a v1 rate that is not a number is skipped alone: the other currencies are kept, its day stays uncovered and is asked again", async () => {
  const { app, known, covered, call, income, expense, sasha, close } = await stand();
  try {
    known(["2026-11-17"], { RSD: 111 });
    covered("2026-11-11", "2026-11-17");
    await income(sasha, "2026-11-18T10:00:00.000Z", 10_000);
    await expense(sasha, "2026-11-18T11:00:00.000Z", 10_000);
    const start = Date.now();
    // Совместимое зеркало отвечает объектом v1: у динара вместо курса строка, доллар годен.
    answer = () => ({ date: "2026-11-18", base: "EUR", rates: { RSD: "N/A", USD: 1.05 } });
    const first = await call(sasha, "GET", balanceOf("2026-11-18", "2026-11-18"));
    assert.deepEqual(asked, ["2026-11-18..2026-11-18"]);
    assert.deepEqual(app.db.prepare("SELECT quote_currency,rate FROM exchange_rates WHERE rate_date='2026-11-18' ORDER BY quote_currency").raw().all(),
      [["EUR", 1], ["USD", 1.05]], "the dollar is kept, the dinar is not");
    assert.deepEqual(app.db.prepare("SELECT from_date,to_date FROM exchange_rate_coverage").raw().all(), [["2026-11-11", "2026-11-17"]],
      "18 November is not covered");
    assert.deepEqual([first.json().incomeMinor, first.json().expenseMinor, first.json().missingCurrencies], [1_110_000, 1_110_000, []],
      "numbers by the dinar rate of 17 November, not null");
    answer = null;
    source.set("2026-11-18", { RSD: 117, USD: 1.05 });
    await ensureRates(app, "2026-11-18", "2026-11-18", start + 31 * MINUTE);
    assert.deepEqual(asked.slice(1), ["2026-11-18..2026-11-18"], "the day is asked again after half an hour");
    assert.equal((await call(sasha, "GET", balanceOf("2026-11-18", "2026-11-18"))).json().incomeMinor, 1_170_000);
  } finally { await close(); }
});

test("a v2 row with a zero rate is skipped alone: its day stays uncovered, the good rows of that day and the days around it are kept", async () => {
  const { app, covered, close } = await stand();
  try {
    covered("2026-11-08", "2026-11-14");
    const start = Date.now();
    answer = (from, to) => days(from, to).flatMap((date) => [
      { date, base: "EUR", quote: "RSD", rate: 117 },
      { date, base: "EUR", quote: "USD", rate: date === "2026-11-16" ? 0 : 1.05 }
    ]);
    await ensureRates(app, "2026-11-15", "2026-11-17", start);
    assert.deepEqual(asked, ["2026-11-15..2026-11-17"]);
    assert.deepEqual(app.db.prepare("SELECT from_date,to_date FROM exchange_rate_coverage ORDER BY from_date").raw().all(),
      [["2026-11-08", "2026-11-15"], ["2026-11-17", "2026-11-17"]], "the outer days are covered, the middle one is not");
    assert.deepEqual(app.db.prepare("SELECT quote_currency,rate FROM exchange_rates WHERE rate_date='2026-11-16' ORDER BY quote_currency").raw().all(),
      [["EUR", 1], ["RSD", 117]], "the good rows of the middle day are kept, the zero one is not");
    await ensureRates(app, "2026-11-15", "2026-11-17", start + 31 * MINUTE);
    assert.deepEqual(asked.slice(1), ["2026-11-16..2026-11-16"]);
  } finally { await close(); }
});

test("with a workday source a day of skipped rows is not taken for a holiday, and an answer without a good date covers nothing", async () => {
  const { app, covered, close } = await stand({ frankfurterUrl: "https://example.invalid/v1" });
  try {
    const coverage = () => app.db.prepare("SELECT from_date,to_date FROM exchange_rate_coverage ORDER BY from_date").raw().all();
    covered("2026-11-09", "2026-11-15");
    covered("2026-11-23", "2026-11-27");
    covered("2026-12-01", "2026-12-04");
    const rows = [{ date: "2026-11-16", rate: 117 }, { date: "2026-11-17", rate: "N/A" }, { date: "2026-11-18", rate: 117 }, { date: "2026-11-30", rate: 0 }]
      .map((row) => ({ base: "EUR", quote: "RSD", ...row }));
    answer = (from, to) => rows.filter((row) => row.date >= from && row.date <= to);
    const later = Date.parse("2026-12-07T09:00:00.000Z");
    // Понедельник и среда годны, у вторника одна строка, и та испорчена: вторник — не праздник.
    await ensureRates(app, "2026-11-16", "2026-11-18", later);
    assert.deepEqual(asked, ["2026-11-16..2026-11-18"]);
    const afterWeek = [["2026-11-09", "2026-11-16"], ["2026-11-18", "2026-11-18"], ["2026-11-23", "2026-11-27"], ["2026-12-01", "2026-12-04"]];
    assert.deepEqual(coverage(), afterWeek, "Tuesday is not covered between Monday and Wednesday");
    // Выходные и понедельник между покрытыми пятницей и вторником; ответ — одна испорченная строка понедельника. Годной
    // даты в нём нет, поэтому не покрыто ничего, и через полчаса спрашивается весь кусок.
    await ensureRates(app, "2026-11-30", "2026-11-30", later);
    assert.deepEqual(asked.slice(1), ["2026-11-28..2026-11-30"]);
    assert.deepEqual(coverage(), afterWeek);
    await ensureRates(app, "2026-11-30", "2026-11-30", later + 31 * MINUTE);
    assert.deepEqual(asked.slice(2), ["2026-11-28..2026-11-30"]);
  } finally { await close(); }
});

test("a skipped row keeps the stored rate of its own day, not the rate of a day before or after it", async () => {
  const { app, known, covered, call, income, expense, sasha, close } = await stand();
  try {
    // Динар лежит на каждый из трёх дней свой: 111, 117 и 122. 18-е ещё не скачано.
    known(["2026-11-17"], { RSD: 111 });
    known(["2026-11-18"], { RSD: 117 });
    known(["2026-11-19"], { RSD: 122 });
    covered("2026-11-11", "2026-11-17");
    await income(sasha, "2026-11-18T10:00:00.000Z", 10_000);
    await expense(sasha, "2026-11-18T11:00:00.000Z", 10_000);
    answer = () => ({ date: "2026-11-18", base: "EUR", rates: { RSD: "N/A", USD: 1.05 } });
    const balance = (await call(sasha, "GET", balanceOf("2026-11-18", "2026-11-18"))).json();
    assert.deepEqual(asked, ["2026-11-18..2026-11-18"]);
    assert.deepEqual([balance.incomeMinor, balance.expenseMinor], [1_170_000, 1_170_000], "the stored 117 of 18 November counts");
    assert.deepEqual(app.db.prepare("SELECT quote_currency,rate FROM exchange_rates WHERE rate_date='2026-11-18' ORDER BY quote_currency").raw().all(),
      [["EUR", 1], ["RSD", 117], ["USD", 1.05]]);
  } finally { await close(); }
});

test("a broken answer is refused whole: a row that is not an object, a row without a base, a row with an impossible date", async () => {
  const { app, known, covered, call, income, sasha, close } = await stand();
  try {
    known(["2026-11-17"], { RSD: 111 });
    covered("2026-11-11", "2026-11-17");
    await income(sasha, "2026-11-18T10:00:00.000Z", 10_000);
    // В каждом ответе рядом с поломкой лежит годный курс 18 ноября: он не пишется, раз ответу отказано.
    const good = { date: "2026-11-18", base: "EUR", quote: "RSD", rate: 117 };
    const broken = [
      [good, "not a row"],
      [good, { date: "2026-11-18", quote: "USD", rate: 1.05 }],
      [good, { date: "2026-11-31", base: "EUR", quote: "USD", rate: 1.05 }]
    ];
    const start = Date.now();
    for (const [index, body] of broken.entries()) {
      answer = () => body;
      await ensureRates(app, "2026-11-18", "2026-11-18", start + index * 31 * MINUTE);
      assert.equal(asked.length, index + 1, "nothing was covered, so the day is asked again after half an hour");
      assert.equal(app.db.prepare("SELECT count(*) FROM exchange_rates WHERE rate_date='2026-11-18'").pluck().get(), 0, `answer ${index + 1} keeps nothing`);
    }
    assert.equal((await call(sasha, "GET", balanceOf("2026-11-18", "2026-11-18"))).json().incomeMinor, 1_110_000);
  } finally { await close(); }
});

test("a row with an empty currency code or an infinite rate is skipped alone", async () => {
  const { app, covered, close } = await stand();
  try {
    covered("2026-11-11", "2026-11-17");
    answer = () => '[{"date":"2026-11-18","base":"EUR","quote":"RSD","rate":117},'
      + '{"date":"2026-11-18","base":"EUR","quote":"","rate":1.05},{"date":"2026-11-18","base":"EUR","quote":"USD","rate":1e999}]';
    const start = Date.now();
    await ensureRates(app, "2026-11-18", "2026-11-18", start);
    assert.deepEqual(app.db.prepare("SELECT quote_currency,rate FROM exchange_rates WHERE rate_date='2026-11-18' ORDER BY quote_currency").raw().all(),
      [["EUR", 1], ["RSD", 117]], "the good row is kept, the other two are not");
    assert.deepEqual(app.db.prepare("SELECT from_date,to_date FROM exchange_rate_coverage").raw().all(), [["2026-11-11", "2026-11-17"]],
      "their day is not covered");
    await ensureRates(app, "2026-11-18", "2026-11-18", start + 31 * MINUTE);
    assert.deepEqual(asked, ["2026-11-18..2026-11-18", "2026-11-18..2026-11-18"]);
  } finally { await close(); }
});

test("a row in another base next to good rows refuses the whole answer: nothing is kept and the day is asked again", async () => {
  const { app, known, covered, call, income, expense, sasha, close } = await stand();
  try {
    // 17 и 18 ноября лежат по 111 из старой базы; 18-е ещё не скачано.
    known(["2026-11-17", "2026-11-18"], { RSD: 111 });
    covered("2026-11-11", "2026-11-17");
    await income(sasha, "2026-11-18T10:00:00.000Z", 10_000);
    await expense(sasha, "2026-11-18T11:00:00.000Z", 10_000);
    const start = Date.now();
    // Массив v2: годная строка в евро и строка в долларах с нулевым курсом. Негодный курс не прячет чужую базу.
    answer = (from) => [{ date: from, base: "EUR", quote: "RSD", rate: 109 }, { date: from, base: "USD", quote: "RSD", rate: 0 }];
    const first = await call(sasha, "GET", balanceOf("2026-11-18", "2026-11-18"));
    assert.deepEqual(asked, ["2026-11-18..2026-11-18"]);
    assert.equal(first.json().incomeMinor, 1_110_000, "109 of the refused answer is not kept, the stored 111 stays");
    await ensureRates(app, "2026-11-18", "2026-11-18", start + 29 * MINUTE);
    assert.equal(asked.length, 1, "a refused answer is a failed attempt: its day waits half an hour");
    answer = null;
    source.set("2026-11-18", { RSD: 117 });
    await ensureRates(app, "2026-11-18", "2026-11-18", start + 31 * MINUTE);
    assert.deepEqual(asked.slice(1), ["2026-11-18..2026-11-18"]);
    assert.equal((await call(sasha, "GET", balanceOf("2026-11-18", "2026-11-18"))).json().incomeMinor, 1_170_000);
  } finally { await close(); }
});

test("a rate the old server stored as text is dropped by migration 18, and its day counts by the nearest good rate", async () => {
  const directory = mkdtempSync(join(tmpdir(), "moapp-rates-"));
  const path = join(directory, "moapp.sqlite");
  try {
    // База схемы 17. Курсы пишутся тем же запросом, что у прежнего сервера, без проверки: у динара 18 ноября строка.
    const old = openDatabase(path);
    old.exec(`DROP TABLE incomes; DROP TABLE income_categories; DROP INDEX expenses_author_idx; ALTER TABLE expenses DROP COLUMN created_by_user_id;
      DROP TABLE exchange_rate_coverage; DELETE FROM schema_migrations WHERE version IN (18,27);`);
    const write = old.prepare(`INSERT INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at)
      VALUES (?,?,?,?,?) ON CONFLICT(rate_date,base_currency,quote_currency) DO UPDATE SET rate=excluded.rate,fetched_at=excluded.fetched_at`);
    const rows: Array<[string, string, number | string]> = [["2026-11-17", "RSD", 111], ["2026-11-18", "RSD", "N/A"], ["2026-11-18", "USD", 1.05], ["2026-11-19", "RSD", 122]];
    for (const [date, quote, rate] of rows) write.run(date, "EUR", quote, rate, created);
    for (const date of ["2026-11-17", "2026-11-18", "2026-11-19"]) write.run(date, "EUR", "EUR", 1, created);
    assert.equal(old.prepare("SELECT typeof(rate) FROM exchange_rates WHERE rate_date='2026-11-18' AND quote_currency='RSD'").pluck().get(), "text");
    old.close();
    const { app, covered, call, income, expense, sasha, close } = await stand({ databasePath: path });
    try {
      assert.deepEqual(app.db.prepare("SELECT rate_date,quote_currency,rate FROM exchange_rates ORDER BY rate_date,quote_currency").raw().all(), [
        ["2026-11-17", "EUR", 1], ["2026-11-17", "RSD", 111], ["2026-11-18", "EUR", 1], ["2026-11-18", "USD", 1.05], ["2026-11-19", "EUR", 1], ["2026-11-19", "RSD", 122]
      ], "the good rates stay, the integer 1 of euro to euro too, the text one is gone");
      covered("2026-11-11", "2026-11-19");
      await income(sasha, "2026-11-18T10:00:00.000Z", 10_000);
      await expense(sasha, "2026-11-18T11:00:00.000Z", 10_000);
      const balance = (await call(sasha, "GET", balanceOf("2026-11-18", "2026-11-18"))).json();
      assert.deepEqual([balance.incomeMinor, balance.expenseMinor, balance.missingCurrencies], [1_110_000, 1_110_000, []], "by the dinar rate of 17 November, not null");
      assert.equal((await call(sasha, "GET", spendingOf("2026-11-18", "2026-11-18"))).json().totalMinor, 1_110_000);
      assert.equal((await call(sasha, "GET", "/bootstrap?tz=Europe/Belgrade")).json().rates.daily["2026-11-18"].EUR, 111);
      assert.deepEqual(asked, []);
    } finally { await close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("an infinite rate the old server stored is dropped by migration 18 too, so its day counts by the nearest good rate", async () => {
  const directory = mkdtempSync(join(tmpdir(), "moapp-rates-"));
  const path = join(directory, "moapp.sqlite");
  try {
    // База схемы 17. Прежний сервер писал ответ источника как есть: за 18 ноября у динара строка, у доллара 1e999 —
    // JSON читает его как бесконечность, и SQLite хранит её как REAL.
    const old = openDatabase(path);
    old.exec(`DROP TABLE incomes; DROP TABLE income_categories; DROP INDEX expenses_author_idx; ALTER TABLE expenses DROP COLUMN created_by_user_id;
      DROP TABLE exchange_rate_coverage; DELETE FROM schema_migrations WHERE version IN (18,27);`);
    const write = old.prepare(`INSERT INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at)
      VALUES (?,?,?,?,?) ON CONFLICT(rate_date,base_currency,quote_currency) DO UPDATE SET rate=excluded.rate,fetched_at=excluded.fetched_at`);
    const answers = [
      '{"date":"2026-11-17","base":"EUR","rates":{"RSD":117,"USD":1.25}}',
      '{"date":"2026-11-18","base":"EUR","rates":{"RSD":"N/A","USD":1e999}}',
      '{"date":"2026-11-19","base":"EUR","rates":{"RSD":120,"USD":1.5}}'
    ];
    for (const text of answers) {
      const { date, base, rates } = JSON.parse(text) as { date: string; base: string; rates: Record<string, number | string> };
      for (const [quote, rate] of Object.entries(rates)) write.run(date, base, quote, rate, created);
      write.run(date, base, base, 1, created);
    }
    assert.deepEqual(old.prepare("SELECT quote_currency,typeof(rate),rate FROM exchange_rates WHERE rate_date='2026-11-18' ORDER BY quote_currency").raw().all(),
      [["EUR", "real", 1], ["RSD", "text", "N/A"], ["USD", "real", Infinity]]);
    old.close();
    const { app, covered, call, income, expense, sasha, close } = await stand({ databasePath: path });
    try {
      covered("2026-11-11", "2026-11-19");
      await income(sasha, "2026-11-18T10:00:00.000Z", 10_000, "USD");
      await expense(sasha, "2026-11-18T11:00:00.000Z", 10_000, "USD");
      // 100 USD по курсам 17 ноября: 100 / 1,25 × 117 = 9 360 RSD. С оставшейся бесконечностью выходил ноль.
      const balance = (await call(sasha, "GET", balanceOf("2026-11-18", "2026-11-18"))).json();
      assert.deepEqual([balance.incomeMinor, balance.expenseMinor, balance.missingCurrencies], [936_000, 936_000, []], "by the rates of 17 November, not zero");
      assert.equal((await call(sasha, "GET", spendingOf("2026-11-18", "2026-11-18"))).json().totalMinor, 936_000);
      const converted = await app.inject({ method: "GET", url: "/api/rates/convert?amount=100&from=USD&to=RSD&date=2026-11-18", headers: sasha.headers });
      assert.equal(converted.json().amount, 9_360);
      assert.equal((await call(sasha, "GET", "/bootstrap?tz=Europe/Belgrade")).json().rates.daily["2026-11-18"].USD, 93.6);
      assert.deepEqual(asked, []);
      assert.deepEqual(app.db.prepare("SELECT rate_date,quote_currency,rate FROM exchange_rates ORDER BY rate_date,quote_currency").raw().all(), [
        ["2026-11-17", "EUR", 1], ["2026-11-17", "RSD", 117], ["2026-11-17", "USD", 1.25], ["2026-11-18", "EUR", 1],
        ["2026-11-19", "EUR", 1], ["2026-11-19", "RSD", 120], ["2026-11-19", "USD", 1.5]
      ], "the good rates stay, the text and the infinite ones are gone");
    } finally { await close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("rates of a download are not kept when its coverage cannot be written", async () => {
  const { app, known, call, income, sasha, close } = await stand();
  try {
    known(["2026-10-20"], { RSD: 111 });
    for (const date of days("2026-10-25", "2026-11-30")) source.set(date, { RSD: 117 });
    await income(sasha, "2026-11-18T10:00:00.000Z", 10_000);
    app.db.exec("CREATE TRIGGER coverage_fails BEFORE INSERT ON exchange_rate_coverage BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
    const start = Date.now();
    const first = await call(sasha, "GET", balanceOf("2026-11-01", "2026-11-30"));
    assert.deepEqual(asked, ["2026-10-25..2026-11-30"]);
    assert.equal(first.json().incomeMinor, 1_110_000, "the downloaded rates went away with their coverage: the old rate counts");
    app.db.exec("DROP TRIGGER coverage_fails");
    await ensureRates(app, "2026-11-01", "2026-11-30", start + 31 * MINUTE);
    assert.deepEqual(asked.slice(1), ["2026-10-25..2026-11-30"], "nothing was covered, so the days are asked again");
    assert.equal((await call(sasha, "GET", balanceOf("2026-11-01", "2026-11-30"))).json().incomeMinor, 1_170_000);
  } finally { await close(); }
});

test("two pieces asked a minute apart are asked again each after its own half hour", async () => {
  const { app, covered, close } = await stand();
  try {
    covered("2026-10-25", "2026-11-04");
    covered("2026-11-10", "2026-11-19");
    covered("2026-11-25", "2026-11-30");
    const start = Date.parse("2026-12-05T10:00:00.000Z");
    await ensureRates(app, "2026-11-09", "2026-11-09", start);
    await ensureRates(app, "2026-11-24", "2026-11-24", start + MINUTE);
    assert.deepEqual(asked, ["2026-11-05..2026-11-09", "2026-11-20..2026-11-24"]);
    const month = (at: number) => ensureRates(app, "2026-11-01", "2026-11-30", at);
    await month(start + 30 * MINUTE - 1);
    assert.equal(asked.length, 2, "neither half hour is over");
    await month(start + 30 * MINUTE);
    assert.deepEqual(asked.slice(2), ["2026-11-05..2026-11-09"], "the first piece is asked again, the second still waits");
    await month(start + 31 * MINUTE - 1);
    assert.equal(asked.length, 3);
    await month(start + 31 * MINUTE);
    assert.deepEqual(asked.slice(3), ["2026-11-20..2026-11-24"]);
  } finally { await close(); }
});

test("an ordinary history is downloaded once and then read from the base", async () => {
  const { app, known, call, income, sasha, close } = await stand();
  try {
    // Как в посеве и в рабочей базе: курс на каждый день, но покрытия нет.
    const history = days("2025-11-01", "2026-11-30");
    known(history, { RSD: 117 });
    for (const date of history) source.set(date, { RSD: 117 });
    await income(sasha, "2026-11-18T10:00:00.000Z", 10_000);
    const screens = [
      balanceOf("2026-11-01", "2026-11-30", "&seriesFrom=2025-12-01"),
      spendingOf("2026-11-01", "2026-11-30"),
      balanceOf("2026-10-01", "2026-10-31"),
      spendingOf("2026-06-01", "2026-06-30")
    ];
    for (const path of screens) assert.equal((await call(sasha, "GET", path)).statusCode, 200);
    assert.deepEqual(asked, ["2025-11-24..2026-11-30"], "the first request downloads its period once, the others lie inside it");
    for (const path of screens) await call(sasha, "GET", path);
    const later = Date.now() + 31 * MINUTE;
    for (const [from, to] of [["2025-12-01", "2026-11-30"], ["2026-10-01", "2026-10-31"], ["2026-06-01", "2026-06-30"]] as const) {
      await ensureRates(app, from, to, later);
    }
    assert.equal(asked.length, 1, "nothing is asked again, neither at once nor after half an hour");
  } finally { await close(); }
});

/* Источник рабочих дней: курсы с 16 марта по 30 апреля 2026, кроме выходных и Пасхи (3 и 6 апреля). */
function workdaysAroundEaster() {
  for (const date of days("2026-03-16", "2026-04-30")) {
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    if (weekday !== 0 && weekday !== 6 && date !== "2026-04-03" && date !== "2026-04-06") source.set(date, { RSD: 117 });
  }
}

test("a workday source covers the weekends and holidays inside its answer, a daily source does not", async () => {
  const now = Date.parse("2026-05-04T10:00:00.000Z");
  const mirror = await stand({ frankfurterUrl: "https://example.invalid/v1" });
  try {
    workdaysAroundEaster();
    await ensureRates(mirror.app, "2026-03-23", "2026-04-30", now);
    assert.deepEqual(asked, ["2026-03-16..2026-04-30"]);
    await ensureRates(mirror.app, "2026-03-23", "2026-04-30", now + 31 * MINUTE);
    await ensureRates(mirror.app, "2026-04-02", "2026-04-07", now + 62 * MINUTE);
    assert.equal(asked.length, 1, "weekends and Easter lie between two days of the answer");
  } finally { await mirror.close(); }
  const daily = await stand();
  try {
    workdaysAroundEaster();
    await ensureRates(daily.app, "2026-03-23", "2026-04-30", now);
    await ensureRates(daily.app, "2026-03-23", "2026-04-30", now + 31 * MINUTE);
    assert.deepEqual(asked, ["2026-03-16..2026-04-30", "2026-03-21..2026-03-22", "2026-03-28..2026-03-29", "2026-04-03..2026-04-06",
      "2026-04-11..2026-04-12", "2026-04-18..2026-04-19", "2026-04-25..2026-04-26"], "a daily source has every day: what it left out is asked again");
  } finally { await daily.close(); }
});

test("a workday source leaves the days after its last answered day uncovered until the next workday comes", async () => {
  const { app, close } = await stand({ frankfurterUrl: "https://example.invalid/v1" });
  try {
    // Пятница, 11 декабря, — последний день с курсом: суббота и воскресенье ещё могут оказаться началом длинных выходных.
    for (const date of ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) source.set(date, { RSD: 117 });
    const monday = Date.parse("2026-12-14T09:00:00.000Z");
    await ensureRates(app, "2026-12-13", "2026-12-13", monday);
    assert.deepEqual(asked, ["2026-12-06..2026-12-13"]);
    // Через полчаса снова спрашиваются воскресенье перед первым днём ответа и хвост; в понедельник курс уже есть.
    source.set("2026-12-14", { RSD: 118 });
    await ensureRates(app, "2026-12-13", "2026-12-14", monday + 30 * MINUTE);
    assert.deepEqual(asked.slice(1), ["2026-12-06..2026-12-06", "2026-12-12..2026-12-14"]);
    // Выходные легли между покрытой пятницей и пришедшим понедельником. Понедельник — сегодня, его спросят и завтра.
    await ensureRates(app, "2026-12-13", "2026-12-14", monday + 25 * 60 * MINUTE);
    assert.deepEqual(asked.slice(3), ["2026-12-06..2026-12-06", "2026-12-14..2026-12-14"]);
  } finally { await close(); }
});

test("an empty workday answer covers nothing even between two covered days: the weekend is asked again, at most every half hour", async () => {
  const { app, close } = await stand({ frankfurterUrl: "https://example.invalid/v1" });
  try {
    for (const date of ["2026-12-02", "2026-12-03", "2026-12-04", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-14"]) {
      source.set(date, { RSD: 117 });
    }
    const coverage = () => app.db.prepare("SELECT from_date,to_date FROM exchange_rate_coverage ORDER BY from_date").raw().all();
    const later = Date.parse("2026-12-21T09:00:00.000Z");
    // Запрос по воскресенье, 13 декабря: курсы — по пятницу, выходные остались хвостом. Через пять минут период дорос до
    // понедельника; выходные ещё под прежней попыткой, поэтому качается только понедельник.
    await ensureRates(app, "2026-12-09", "2026-12-13", later);
    await ensureRates(app, "2026-12-09", "2026-12-14", later + 5 * MINUTE);
    assert.deepEqual(asked, ["2026-12-02..2026-12-13", "2026-12-14..2026-12-14"]);
    // Через полчаса выходные спрашиваются отдельно. Пустой ответ их не покрывает, хотя пятница и понедельник покрыты.
    await ensureRates(app, "2026-12-09", "2026-12-14", later + 36 * MINUTE);
    assert.deepEqual(asked.slice(2), ["2026-12-12..2026-12-13"]);
    assert.deepEqual(coverage(), [["2026-12-02", "2026-12-11"], ["2026-12-14", "2026-12-14"]]);
    await ensureRates(app, "2026-12-09", "2026-12-14", later + 60 * MINUTE);
    assert.equal(asked.length, 3, "not sooner than half an hour after the last try");
    await ensureRates(app, "2026-12-09", "2026-12-14", later + 67 * MINUTE);
    assert.deepEqual(asked.slice(3), ["2026-12-12..2026-12-13"]);
  } finally { await close(); }
});

test("nothing covers Easter between two covered days but its own rates: not an error, another base, a foreign date or an empty answer", async () => {
  const { app, close } = await stand({ frankfurterUrl: "https://example.invalid/v1" });
  try {
    // Пасха 2026: Страстная пятница 3 апреля, понедельник 6 апреля. До неё покрыто по четверг, после — со вторника.
    for (const date of ["2026-03-26", "2026-03-27", "2026-03-30", "2026-03-31", "2026-04-01", "2026-04-02",
      "2026-04-07", "2026-04-08", "2026-04-09", "2026-04-10", "2026-04-13", "2026-04-14"]) source.set(date, { RSD: 117 });
    const later = Date.parse("2026-05-04T10:00:00.000Z");
    await ensureRates(app, "2026-04-02", "2026-04-02", later);
    await ensureRates(app, "2026-04-14", "2026-04-14", later);
    assert.deepEqual(asked, ["2026-03-26..2026-04-02", "2026-04-07..2026-04-14"]);
    // Ни ошибка источника, ни ответ в чужой базе, ни ответ одним посторонним днём, ни пустой ответ праздников не
    // покрывают: каждый раз через полчаса они спрашиваются снова.
    const easter = "2026-04-03..2026-04-06";
    const answers: Array<() => void> = [
      () => { failing = (span) => span === easter; },
      () => { failing = () => false; answer = () => ({ date: "2026-04-03", base: "USD", rates: {} }); },
      () => { answer = () => [{ date: "2026-04-02", base: "EUR", quote: "RSD", rate: 117 }]; },
      () => { answer = () => []; }
    ];
    for (const [index, prepare] of answers.entries()) {
      prepare();
      await ensureRates(app, "2026-04-06", "2026-04-06", later + (index + 1) * 31 * MINUTE);
      assert.deepEqual(asked.slice(2), Array(index + 1).fill(easter));
    }
    await ensureRates(app, "2026-04-06", "2026-04-06", later + 5 * 31 * MINUTE);
    assert.deepEqual(asked.slice(2), Array(5).fill(easter), "after the empty answer Easter is still asked again");
  } finally { await close(); }
});

test("an empty v1 object dated a day outside the piece covers nothing, and the day gets its rate half an hour later", async () => {
  const { app, known, covered, call, income, expense, sasha, close } = await stand({ frankfurterUrl: "https://example.invalid/v1" });
  try {
    // Покрыты 11–17 и 19 ноября: 17-е по 111, 19-е по 122. Доход и расход — 18-го.
    known(["2026-11-17"], { RSD: 111 });
    known(["2026-11-19"], { RSD: 122 });
    covered("2026-11-11", "2026-11-17");
    covered("2026-11-19", "2026-11-19");
    await income(sasha, "2026-11-18T10:00:00.000Z", 10_000);
    await expense(sasha, "2026-11-18T11:00:00.000Z", 10_000);
    const start = Date.now();
    answer = () => ({ date: "2026-11-17", base: "EUR", rates: {} });
    await call(sasha, "GET", balanceOf("2026-11-18", "2026-11-20"));
    assert.deepEqual(asked, ["2026-11-18..2026-11-18", "2026-11-20..2026-11-20"]);
    assert.deepEqual(app.db.prepare("SELECT from_date,to_date FROM exchange_rate_coverage ORDER BY from_date").raw().all(),
      [["2026-11-11", "2026-11-17"], ["2026-11-19", "2026-11-19"]], "18 November is not covered between the two covered days");
    // Через 31 минуту источник отдаёт настоящие курсы, и 18 ноября спрашивается снова.
    answer = null;
    for (const [date, rate] of [["2026-11-18", 117], ["2026-11-20", 118]] as const) source.set(date, { RSD: rate });
    await ensureRates(app, "2026-11-18", "2026-11-20", start + 31 * MINUTE);
    assert.deepEqual(asked.slice(2), ["2026-11-18..2026-11-18", "2026-11-20..2026-11-20"]);
    const balance = (await call(sasha, "GET", balanceOf("2026-11-18", "2026-11-20"))).json();
    assert.deepEqual([balance.incomeMinor, balance.expenseMinor], [1_170_000, 1_170_000], "100 EUR by 117 is 11 700 RSD");
  } finally { await close(); }
});

test("a workday source answering for the last supported day is stored, and counting its days stops at that day", async () => {
  const { app, sasha, close } = await stand({ frankfurterUrl: "https://example.invalid/v1" });
  try {
    // Списком, а не через days(): день после 9999-12-31 пишется «+010000-01», и перебор до него не кончился бы.
    const lastDays = ["9999-12-27", "9999-12-28", "9999-12-29", "9999-12-30", "9999-12-31"];
    for (const date of lastDays) source.set(date, { RSD: 117 });
    const converted = await app.inject({ method: "GET", url: "/api/rates/convert?amount=100&from=EUR&to=RSD&date=9999-12-31", headers: sasha.headers });
    assert.equal(converted.statusCode, 200, converted.body);
    assert.equal(converted.json().amount, 11_700);
    assert.deepEqual(asked, ["9999-12-24..9999-12-31"]);
    // Настал и сам последний день: покрыты дни по вчерашний, а дня после последнего никто не вычисляет.
    await ensureRates(app, "9999-12-31", "9999-12-31", Date.parse("9999-12-31T12:00:00.000Z"));
    assert.deepEqual(asked.slice(1), ["9999-12-24..9999-12-31"]);
    assert.deepEqual(app.db.prepare("SELECT from_date,to_date FROM exchange_rate_coverage").raw().all(), [["9999-12-27", "9999-12-30"]]);
  } finally { await close(); }
});

test("today is asked again every half hour until it is over", async () => {
  const { app, close } = await stand();
  try {
    for (const date of days("2026-11-20", "2026-12-13")) source.set(date, { RSD: 117 });
    const noon = Date.parse("2026-12-13T12:00:00.000Z");
    const december = (at: number) => ensureRates(app, "2026-12-01", "2026-12-31", at);
    await december(noon);
    await december(noon + 1_000);
    assert.deepEqual(asked, ["2026-11-24..2026-12-31"]);
    // Курс сегодняшнего дня источник ещё уточняет: через полчаса спрашивают сегодня и дальше, вчерашние дни — нет.
    await december(noon + 30 * MINUTE);
    assert.deepEqual(asked.slice(1), ["2026-12-13..2026-12-31"]);
    // Назавтра 13-е покрывается ответом, полученным после его конца, и дальше спрашивается только 14-е.
    source.set("2026-12-14", { RSD: 118 });
    await december(noon + 24 * 60 * MINUTE);
    await december(noon + 24 * 60 * MINUTE + 30 * MINUTE);
    assert.deepEqual(asked.slice(2), ["2026-12-13..2026-12-31", "2026-12-14..2026-12-31"]);
  } finally { await close(); }
});

test("parallel reports show missing prices immediately and share one download", async () => {
  const { call, income, sasha, zhenya, close } = await stand();
  try {
    // Курсов в базе нет совсем. Пока источник отвечает первому, второй участник спрашивает тот же период.
    for (const date of days("2026-10-20", "2026-11-30")) source.set(date, { RSD: 117 });
    await income(sasha, "2026-11-18T10:00:00.000Z", 10_000);
    const held = holdSource();
    const path = balanceOf("2026-11-01", "2026-11-30");
    const initial = watch(Promise.all([call(sasha, "GET", path), call(zhenya, "GET", path)]));
    await until(() => initial.done);
    for (const response of await initial.promise) {
      assert.deepEqual(response.json().missingCurrencies, ["EUR"]);
      assert.equal(response.json().ratesPending, true);
    }
    held.release();
    const answers = await Promise.all([sasha, zhenya].map((who) => call(who, "GET", path + "&afterRates=1")));
    assert.deepEqual(answers.map((answer) => answer.statusCode), [200, 200]);
    assert.deepEqual(answers.map((answer) => answer.json().incomeMinor), [1_170_000, 1_170_000]);
    assert.deepEqual(answers.map((answer) => answer.json().missingCurrencies), [[], []]);
    assert.deepEqual(asked, ["2026-10-25..2026-11-30"], "one download for both");
  } finally { await close(); }
});

test("a day before the first known rate takes the nearest later one in every answer", async () => {
  const { app, known, call, income, expense, sasha, close } = await stand();
  try {
    known(["2026-11-02"], { RSD: 115 });
    known(["2026-11-30"], { RSD: 120 });
    await income(sasha, "2026-11-01T10:00:00.000Z", 10_000);
    await expense(sasha, "2026-11-01T11:00:00.000Z", 10_000);
    await expense(sasha, "2026-11-10T11:00:00.000Z", 1_000);
    const balance = await call(sasha, "GET", "/analytics/balance?from=2026-11-01&to=2026-11-01&currency=RSD&tz=Europe/Belgrade");
    assert.equal(balance.json().incomeMinor, 1_150_000, "the rate of 2 November, not of 30 November");
    assert.equal(balance.json().expenseMinor, 1_150_000);
    const analytics = await call(sasha, "GET", "/analytics?from=2026-11-01&to=2026-11-10&currency=RSD&tz=Europe/Belgrade");
    assert.deepEqual(analytics.json().daily, [
      { date: "2026-11-01", amountMinor: 1_150_000, count: 1 },
      { date: "2026-11-10", amountMinor: 115_000, count: 1 }
    ], "a later day keeps the last rate on or before it");
    const bootstrap = await call(sasha, "GET", "/bootstrap?tz=Europe/Belgrade");
    assert.equal(bootstrap.json().rates.daily["2026-11-01"].EUR, 115);
    const converted = await app.inject({ method: "GET", url: "/api/rates/convert?amount=100&from=EUR&to=RSD&date=2026-11-01", headers: sasha.headers });
    assert.equal(converted.statusCode, 200, converted.body);
    assert.equal(converted.json().amount, 11_500);
  } finally { await close(); }
});

test("bootstrap gives the day rates of the member's analytics currency with no records in it, and of no other currency", async () => {
  const { known, covered, call, income, expense, sasha, zhenya, close } = await stand();
  try {
    // История уже скачана. Фунт меняется 10 ноября, а последний известный курс, 1 декабря, — третий. Франк тоже лежит
    // в базе, но в этом пространстве им не пишут и итогов в нём не смотрят.
    const others = { USD: 1.05, CHF: 0.93 };
    known(days("2026-10-25", "2026-11-09"), { RSD: 117, GBP: 0.85, ...others });
    known(days("2026-11-10", "2026-11-30"), { RSD: 117, GBP: 0.87, ...others });
    known(["2026-12-01"], { RSD: 117, GBP: 0.9, ...others });
    covered("2026-10-25", "2026-12-01");
    await income(sasha, "2026-11-18T10:00:00.000Z", 10_000);
    await expense(sasha, "2026-11-18T11:00:00.000Z", 10_000);
    // Саша смотрит итоги в фунтах, Женя — в валюте пространства, динарах.
    const picked = await call(sasha, "PATCH", "/me/settings", { settings: { analyticsCurrency: "GBP" } });
    assert.equal(picked.statusCode, 200, picked.body);
    const rates = (await call(sasha, "GET", "/bootstrap?tz=Europe/Belgrade")).json().rates;
    assert.deepEqual(Object.keys(rates.daily["2026-11-18"]).sort(), ["EUR", "GBP", "RSD", "USD"],
      "dinars, euros and dollars as always, the record currency, the workspace currency and her analytics currency, nothing else");
    assert.equal(rates.daily["2026-11-18"].GBP, 117 / 0.87, "pounds have no records, yet their day rate is there");
    assert.equal(rates.ratesToRsd.GBP, 117 / 0.9);
    assert.equal(rates.ratesToRsd.CHF, 117 / 0.93, "the latest rates still carry every currency");
    const hers = (await call(zhenya, "GET", "/bootstrap?tz=Europe/Belgrade")).json().rates;
    assert.deepEqual(Object.keys(hers.daily["2026-11-18"]).sort(), ["EUR", "RSD", "USD"], "another member's analytics currency is not hers");
    const balance = await call(sasha, "GET", "/analytics/balance?from=2026-11-01&to=2026-11-30&currency=GBP&tz=Europe/Belgrade");
    assert.equal(balance.statusCode, 200, balance.body);
    // Так считает клиент без сети: по курсам дня из bootstrap.
    const offline = Math.round(10_000 * rates.daily["2026-11-18"].EUR / rates.daily["2026-11-18"].GBP);
    assert.deepEqual([balance.json().incomeMinor, balance.json().expenseMinor], [offline, offline]);
    assert.equal(offline, 8_700, "100 EUR by the pound rate of 18 November, 0.87");
    assert.deepEqual(asked, []);
  } finally { await close(); }
});

test("each day of bootstrap rates carries dinars, euros, dollars, the workspace, own analytics and loaded record currencies, nothing else", async () => {
  const { app, workspaceId, known, call, sasha, zhenya, close } = await stand();
  try {
    // Дни записей — от настоящей даты: окно bootstrap — двенадцать месяцев до сегодняшнего дня.
    const today = new Date().toISOString().slice(0, 10);
    const ago = (count: number) => day(today, -count);
    app.db.prepare("UPDATE workspaces SET currency='JPY' WHERE id=?").run(workspaceId);
    known([ago(430)], { RSD: 117, USD: 1.05, JPY: 160, GBP: 0.87, CHF: 0.93, CAD: 1.5, AUD: 1.6, NZD: 1.8, SEK: 11 });
    const record = async (path: string, currency: string, categoryId: string, date: string) => {
      const answer = await call(sasha, "POST", path, { id: randomUUID(), amountMinor: 1_000, currency, categoryId, occurredAt: `${date}T10:00:00.000Z` });
      assert.equal(answer.statusCode, 201, answer.body);
    };
    await record("/expenses", "CAD", "products", ago(3));
    await record("/incomes", "AUD", "salary", ago(5));
    // Расход в новозеландских долларах старше окна: в bootstrap его нет, нет и его валюты.
    await record("/expenses", "NZD", "products", ago(400));
    for (const [who, code] of [[sasha, "GBP"], [zhenya, "CHF"]] as const) {
      const picked = await call(who, "PATCH", "/me/settings", { settings: { analyticsCurrency: code } });
      assert.equal(picked.statusCode, 200, picked.body);
    }
    for (const [who, own] of [[sasha, "GBP"], [zhenya, "CHF"]] as const) {
      const data = (await call(who, "GET", "/bootstrap?tz=Europe/Belgrade")).json();
      assert.equal(data.olderExpenses, 1);
      // Для первой цели в другой валюте нужны ещё сегодня и 12 концов месяцев.
      const current = new Date().toLocaleDateString("en-CA", { timeZone: "Europe/Belgrade" });
      const ends = Array.from({ length: 12 }, (_, index) => {
        const end = new Date(current);
        end.setUTCMonth(end.getUTCMonth() - index, 0);
        return end.toISOString().slice(0, 10);
      });
      assert.deepEqual(Object.keys(data.rates.daily).sort(), [...new Set([ago(5), ago(3), current, ...ends])].sort());
      for (const table of Object.values(data.rates.daily) as Array<Record<string, number>>) {
        assert.deepEqual(Object.keys(table).sort(), ["AUD", "CAD", "EUR", "JPY", "RSD", "USD", own].sort(), `${own}: its own analytics currency, not the other one`);
      }
    }
    assert.deepEqual(asked, []);
  } finally { await close(); }
});

test("wallet comparison uses the first amount, or February 28 a year before a leap day", async (t) => {
  const { known, call, sasha, close } = await stand();
  try {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2024-02-29T08:40:00Z") });
    known(["2023-02-28"], { RSD: 110 });
    known(["2023-03-01"], { RSD: 112 });
    known(["2023-10-17"], { RSD: 115 });
    known(["2023-10-31"], { RSD: 117 });
    const id = randomUUID();
    const result = await call(sasha, "POST", "/places", { id, name: "EUR", currency: "EUR", day: "2023-10-17", amountMinor: 100 });
    assert.equal(result.statusCode, 201, result.body);
    const load = async () => (await call(sasha, "GET", "/bootstrap")).json().rates.daily;
    const recent = await load();
    assert.equal(recent["2023-10-17"].EUR, 115);
    assert.equal(recent["2023-10-31"].EUR, 117);
    assert.equal((await call(sasha, "PUT", `/places/${id}/amounts/2022-01-01`, { amountMinor: 50 })).statusCode, 200);
    assert.equal((await load())["2023-02-28"].EUR, 110);
  } finally { await close(); }
});

test("the same missing days are asked again only after exactly thirty minutes", async () => {
  const { app, close } = await stand();
  try {
    const start = Date.parse("2026-12-05T10:00:00.000Z");
    await ensureRates(app, "2026-12-05", "2026-12-05", start);
    assert.deepEqual(asked, ["2026-11-28..2026-12-05"]);
    await ensureRates(app, "2026-12-05", "2026-12-05", start + (29 * 60 + 59) * 1000 + 999);
    assert.equal(asked.length, 1, "at 29:59.999 the same days are not asked");
    await ensureRates(app, "2026-12-05", "2026-12-05", start + 30 * 60 * 1000);
    assert.equal(asked.length, 2, "at 30:00.000 they are");
  } finally { await close(); }
});

test("attempts are forgotten when they expire, not when there are many of them", async () => {
  const { app, close } = await stand();
  try {
    const start = Date.parse("2026-12-05T10:00:00.000Z");
    const windows = Array.from({ length: 201 }, (_, index) => day("2025-01-01", index * 10));
    for (const [index, date] of windows.entries()) await ensureRates(app, date, date, start + index * 5_000);
    assert.equal(asked.length, 201);
    await ensureRates(app, windows[0]!, windows[0]!, start + (16 * 60 + 45) * 1000);
    assert.equal(asked.length, 201, "the first window is still remembered after 200 others");
    await ensureRates(app, windows[0]!, windows[0]!, start + 30 * 60 * 1000);
    assert.equal(asked.length, 202, "and asked again once its half hour is over");
  } finally { await close(); }
});

test("access removed while rates load blocks both updated reports", async () => {
  const { app, workspaceId, call, income, expense, zhenya, close } = await stand();
  try {
    for (const date of days("2026-09-20", "2026-11-30")) source.set(date, { RSD: 117 });
    await income(zhenya, "2026-11-18T10:00:00.000Z", 10_000);
    await expense(zhenya, "2026-10-18T11:00:00.000Z", 10_000);
    // Разные периоды — разные куски курсов: каждому запросу есть что скачивать.
    for (const path of ["/analytics/balance?from=2026-11-01&to=2026-11-30", "/analytics?from=2026-10-01&to=2026-10-31"]) {
      app.db.prepare("INSERT OR IGNORE INTO memberships(workspace_id,user_id,joined_at,added_by_user_id) VALUES (?,?,?,NULL)").run(workspaceId, zhenya.userId, created);
      const held = holdSource();
      const seen = asked.length;
      const url = path + "&currency=RSD&tz=Europe/Belgrade";
      const first = watch(call(zhenya, "GET", url));
      await until(() => asked.length > seen && first.done);
      assert.equal((await first.promise).json().ratesPending, true);
      const answer = call(zhenya, "GET", url + "&afterRates=1");
      await setImmediate();
      app.db.prepare("DELETE FROM memberships WHERE workspace_id=? AND user_id=?").run(workspaceId, zhenya.userId);
      held.release();
      const settled = await answer;
      assert.equal(settled.statusCode, 404, `${path}: ${settled.body}`);
      assert.doesNotMatch(settled.body, /incomeMinor|totalMinor/);
    }
  } finally { await close(); }
});

test("bootstrap fills coin gaps inside covered dates and returns daily values since the first holding of each coin", async (t) => {
  const { app, sasha, zhenya, call, income, expense, covered, known, close } = await stand();
  try {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-02-15T08:40:00Z") });
    covered("2026-01-01", "2026-02-14");
    known(days("2026-02-01", "2026-02-15"), { RSD: 120 });
    known(["2026-02-11", "2026-02-14"], { BTC: 0.000024 });
    const boot = async () => (await call(zhenya, "GET", "/bootstrap?tz=Europe/Belgrade")).json();
    await boot();
    assert.deepEqual(asked, []);
    for (const [currency, day] of [["BTC", "2026-02-11"], ["USDT", "2026-02-13"]]) {
      const response = await call(sasha, "POST", "/places", { id: randomUUID(), name: "Кошелёк", currency, day, amountMinor: 12_000_000 });
      assert.equal(response.statusCode, 201, response.body);
    }
    await income(sasha, "2026-02-03T11:00:00.000Z", 100, "USD");
    await expense(sasha, "2026-02-05T11:00:00.000Z", 100, "GBP");
    known(["2026-02-02"], { GBP: 0.8, USD: 1.1 });
    source.set("2026-02-12", { BTC: 0.000025 });
    source.set("2026-02-14", { USDT: 1.1 });
    source.set("2026-02-15", { BTC: 0.000023, USDT: 1.08, USDC: 1.09 });
    const held = holdSource();
    const first = watch(boot());
    await until(() => first.done);
    const { rates: estimate, currencies, placeAmounts } = await first.promise;
    assert.equal(estimate.pending, true);
    assert.equal(estimate.daily["2026-02-15"].BTC, 120 / 0.000024);
    assert.equal(estimate.daily["2026-02-15"].USDT, undefined);
    assert.equal(estimate.quoteDates.BTC, "2026-02-14");
    assert.equal(estimate.quoteDates.RSD, "2026-02-15");
    const next = watch(call(zhenya, "GET", "/bootstrap?tz=Europe/Belgrade&afterRates=1"));
    await setImmediate();
    assert.equal(next.done, false);
    held.release();
    const updated = (await next.promise).json();
    assert.deepEqual(Object.keys(updated).sort(), ["rates", "workspaceId"]);
    const { rates } = updated;
    assert.equal(rates.pending, undefined);
    assert.equal(rates.quoteDates.BTC, "2026-02-15");
    assert.deepEqual(rates.daily["2026-02-03"], estimate.daily["2026-02-03"]);
    assert.equal(rates.daily["2026-02-05"].GBP, 150);
    assert.deepEqual(asked, ["2026-02-12..2026-02-15"]);
    assert.equal(currencies.some((item: {code: string}) => ["BTC", "USDT"].includes(item.code)), false);
    assert.deepEqual(placeAmounts.map((row: {scale: number}) => row.scale), [8, 8]);
    assert.equal(rates.daily["2026-02-01"].BTC, undefined);
    assert.equal(rates.daily["2026-02-11"].BTC, 120 / 0.000024);
    assert.equal(rates.daily["2026-02-12"].USDT, undefined);
    assert.equal(rates.daily["2026-02-13"].BTC, 120 / 0.000025, "the previous price on a missing day");
    assert.equal(rates.daily["2026-02-13"].USDT, 120 / 1.1, "before the first price use the closest later one");
    assert.equal(rates.daily["2026-02-15"].BTC, 120 / 0.000023);
    assert.equal(rates.ratesToRsd.USDC, 120 / 1.09, "a preview is available before choosing the coin");
    assert.equal(rates.daily["2026-02-15"].USDC, undefined);
    await boot();
    assert.equal(asked.length, 1, "a missing quote respects the half-hour retry interval");
  } finally { await close(); }
});

test("old coin histories are limited to the bootstrap window and a failed download keeps the cached quote", async (t) => {
  const { sasha, call, known, close } = await stand();
  try {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-02-15T08:40:00Z") });
    known(["2024-03-01"], { RSD: 120, USDC: 1.2 });
    known(["2025-01-01"], { RSD: 120, USDC: 1 });
    failing = () => true;
    const result = await call(sasha, "POST", "/places", { name: "Биржа", currency: "USDC", day: "2024-03-01", amountMinor: 100_000_000 });
    assert.equal(result.statusCode, 201, result.body);
    const first = (await call(sasha, "GET", "/bootstrap")).json();
    assert.deepEqual(first.placeAmounts[0].coinBase, { day: "2024-03-01", rate: 100, added: true });
    // Повтор той же суммы до начала окна не меняет начальную цену.
    await call(sasha, "PUT", `/places/${result.json().place.id}/amounts/2025-01-03`, { amountMinor: 100_000_000 });
    const { rates: { daily }, placeAmounts } = (await call(sasha, "GET", "/bootstrap")).json();
    assert.deepEqual(Object.keys(daily).sort(), days("2025-01-31", "2026-02-15"));
    assert.equal(daily["2025-01-31"].USDC, 120, "the coin was already held on the earliest of the 13 month ends");
    assert.equal(daily["2025-02-01"].USDC, 120);
    assert.equal(daily["2026-02-15"].USDC, 120);
    assert.equal(placeAmounts.length, 1);
    assert.equal(placeAmounts[0].day, "2025-01-03");
    assert.deepEqual(placeAmounts[0].coinBase, { day: "2024-03-01", rate: 100, added: false });
  } finally { await close(); }
});

test("bootstrap rechecks membership after fetching coin rates", async () => {
  const { app, workspaceId, sasha, zhenya, call, close } = await stand();
  try {
    const hold = holdSource();
    await call(sasha, "POST", "/places", { name: "Кошелёк", currency: "SOL", amountMinor: 1 });
    const initial = watch(call(zhenya, "GET", "/bootstrap"));
    await until(() => running > 0 && initial.done);
    assert.equal((await initial.promise).json().rates.pending, true);
    const pending = call(zhenya, "GET", "/bootstrap?afterRates=1").then((response) => response.statusCode);
    await setImmediate();
    app.db.prepare("DELETE FROM memberships WHERE workspace_id=? AND user_id=?").run(workspaceId, zhenya.userId);
    hold.release();
    assert.equal(await pending, 404);
  } finally { await close(); }
});

const ada = { type: "crypto", iso_code: "ADA", name: "Cardano", symbol: "₳" };
const btc = { type: "crypto", iso_code: "BTC", name: "Bitcoin" };
const fiat = { type: "fiat", iso_code: "USD", name: "US Dollar" };

test("concurrent bootstraps without coin places return fallback or cached coins while one download is pending", async (t) => {
  const { sasha, zhenya, call, close } = await stand();
  try {
    const start = Date.parse("2026-02-15T08:40:00Z");
    t.mock.timers.enable({ apis: ["Date"], now: start });
    const list = async (who: Member) => {
      const response = await call(who, "GET", "/bootstrap");
      assert.equal(response.statusCode, 200, response.body);
      return response.json().placeCoins;
    };
    const duringDownload = async (expected: { code: string; name: string }[]) => {
      const held = holdSource((span) => span === "currencies");
      try {
        const both = watch(Promise.all([list(sasha), list(zhenya)]));
        await until(() => both.done);
        assert.deepEqual(await both.promise, [expected, expected]);
      } finally { held.release(); }
      await setImmediate();
    };

    currencies = [fiat, ada, btc, { type: "metal", iso_code: "TEST", name: "Other" }];
    await duringDownload(["BTC", "ETH", "USDT", "USDC", "SOL"].map((code) => ({ code, name: code })));
    const full = [{ code: "ADA", name: "Cardano" }, { code: "BTC", name: "Bitcoin" }];
    assert.deepEqual(await list(sasha), full);
    assert.equal(catalogueRequests, 1);

    t.mock.timers.setTime(start + 86_400_000);
    currencies = [];
    await duringDownload(full);
    assert.deepEqual(await list(zhenya), []);
    assert.equal(catalogueRequests, 2);
  } finally { await close(); }
});

test("bootstrap and place creation share the crypto catalogue for 24 hours, including failed refreshes", async (t) => {
  const { sasha, zhenya, call, close } = await stand();
  try {
    const start = Date.parse("2026-02-15T08:40:00Z");
    t.mock.timers.enable({ apis: ["Date"], now: start });
    const list = async (who: Member) => (await call(who, "GET", "/bootstrap")).json().placeCoins;
    currencies = [ada, btc];
    const place = { name: "Кошелёк", currency: "DOT", amountMinor: 1 };
    assert.equal((await call(sasha, "POST", "/places", place)).statusCode, 400);
    assert.deepEqual(await list(zhenya), [{ code: "ADA", name: "Cardano" }, { code: "BTC", name: "Bitcoin" }]);
    assert.equal(catalogueRequests, 1);
    currencies = [btc, { type: "crypto", iso_code: "DOT", name: "Polkadot" }];
    t.mock.timers.setTime(start + 86_400_000 - 1);
    assert.equal((await call(sasha, "POST", "/places", place)).statusCode, 400);
    assert.equal(catalogueRequests, 1);
    t.mock.timers.setTime(start + 86_400_000);
    assert.equal((await call(sasha, "POST", "/places", place)).statusCode, 201);
    const updated = [{ code: "BTC", name: "Bitcoin" }, { code: "DOT", name: "Polkadot" }];
    assert.deepEqual(await list(zhenya), updated);
    assert.equal(catalogueRequests, 2);
    currencies = null;
    t.mock.timers.setTime(start + 2 * 86_400_000);
    assert.deepEqual(await list(sasha), updated);
    assert.deepEqual(await list(zhenya), updated);
    assert.equal(catalogueRequests, 3);
  } finally { await close(); }
});

test("a listed coin gets missing day prices, eight digits and the limit, then remains usable after delisting", async (t) => {
  const { app, sasha, zhenya, call, known, covered, close } = await stand();
  try {
    const start = Date.parse("2026-02-15T08:40:00Z");
    t.mock.timers.enable({ apis: ["Date"], now: start });
    currencies = [ada, btc, fiat];
    const id = randomUUID();
    const limit = 1_000_000_000_000_000;
    const data = { id, name: "Кошелёк", currency: " ada ", day: "2026-02-13", amountMinor: limit };
    const path = `/places/${id}/amounts/2026-02-15`;
    assert.equal((await call(sasha, "POST", "/places", { ...data, amountMinor: limit + 1 })).statusCode, 400);
    const added = await call(sasha, "POST", "/places", data);
    assert.equal(added.statusCode, 201, added.body);
    assert.equal(added.json().place.currency, "ADA");
    assert.deepEqual(added.json().amount, { placeId: id, day: data.day, amountMinor: limit, scale: 8 });
    assert.equal((await call(zhenya, "PUT", path, { amountMinor: limit + 1 })).statusCode, 400);
    assert.equal((await call(zhenya, "PUT", path, { amountMinor: limit })).statusCode, 200);
    for (const [route, categoryId] of [["/expenses", "products"], ["/incomes", "salary"]] as const) {
      const response = await call(sasha, "POST", route, { id: randomUUID(), amountMinor: 100, currency: "ADA", categoryId, occurredAt: new Date(start).toISOString() });
      assert.equal(response.statusCode, 400);
      assert.match(response.json().error.message, /currency/);
    }
    assert.equal((await app.inject({ method: "GET", url: "/api/rates/convert?amount=1&from=ADA&to=RSD", headers: sasha.headers })).statusCode, 400);
    covered("2026-02-01", "2026-02-14");
    known(["2026-02-13"], { RSD: 120, ADA: 3 });
    source.set("2026-02-14", { RSD: 120, ADA: 2 });
    const boot = async () => (await call(zhenya, "GET", "/bootstrap")).json();
    const first = await boot();
    assert.deepEqual(asked, ["2026-02-14..2026-02-15"]);
    assert.equal(first.rates.daily["2026-02-13"].ADA, 40);
    assert.equal(first.rates.daily["2026-02-14"].ADA, 40);
    const updated = (await call(zhenya, "GET", "/bootstrap?afterRates=1")).json().rates;
    assert.equal(updated.daily["2026-02-14"].ADA, 60);
    assert.equal(updated.quoteDates.ADA, "2026-02-14");
    assert.equal(first.currencies.some((item: { code: string }) => item.code === "ADA"), false);
    currencies = [btc, fiat];
    t.mock.timers.setTime(start + 86_400_000);
    assert.equal((await call(sasha, "POST", "/places", { ...data, id: randomUUID() })).statusCode, 400);
    const next = await boot();
    assert.deepEqual(next.placeCoins, [{ code: "BTC", name: "Bitcoin" }]);
    assert.equal(next.rates.daily["2026-02-16"].ADA, 60);
    assert.equal((await call(sasha, "POST", "/places", data)).statusCode, 200, "a retry creates no new place");
    const update = await call(zhenya, "PUT", path, { amountMinor: 1 });
    assert.deepEqual(update.json(), { placeId: id, day: "2026-02-15", amountMinor: 1, scale: 8 });
    assert.equal((await call(zhenya, "PUT", path, { amountMinor: limit + 1 })).statusCode, 400);
  } finally { await close(); }
});

test("without a catalogue only the five defaults and this workspace's existing coins are offered", async () => {
  const directory = mkdtempSync(join(tmpdir(), "moapp-coins-"));
  const { app, sasha, workspaceId, call, close } = await stand({ databasePath: join(directory, "coins.sqlite") });
  const config = app.config;
  const other = randomUUID();
  try {
    currencies = [ada];
    const request = { name: "Кошелёк", currency: "ADA", amountMinor: 1 };
    assert.equal((await call(sasha, "POST", "/places", request)).statusCode, 201);
    assert.ok("workspace" in createWorkspace(app.db, { id: other, name: "Другое", currency: "RSD", ownerUserId: sasha.userId, now: created }));
    await close();
    currencies = null;
    const restarted = await buildTestApp({ config, plugins: [registerTenantDomainRoutes] });
    try {
      const codes = async (id: string) => {
        const result = await restarted.inject({ method: "GET", url: `/api/workspaces/${id}/bootstrap`, headers: sasha.headers });
        return result.json().placeCoins.map((coin: { code: string }) => coin.code);
      };
      const fallback = ["BTC", "ETH", "USDT", "USDC", "SOL"];
      assert.deepEqual(await codes(workspaceId), [...fallback, "ADA"]);
      assert.deepEqual(await codes(other), fallback);
      const add = (id: string, currency: string) => restarted.inject({ method: "POST", url: `/api/workspaces/${id}/places`, headers: sasha.headers, payload: { ...request, currency } });
      assert.equal((await add(workspaceId, "ADA")).statusCode, 201);
      assert.equal((await add(other, "ADA")).statusCode, 400);
      assert.equal((await add(other, "BTC")).statusCode, 201);
      assert.equal(catalogueRequests, 2, "one request per server, even on failure");
    } finally { await restarted.close(); }
  } finally {
    if (app.db.open) await close();
    rmSync(directory, { recursive: true, force: true });
  }
});
