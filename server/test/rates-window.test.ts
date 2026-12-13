import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { createSession, sessionCookieName } from "../src/auth.js";
import { ensureRates } from "../src/rates.js";
import { registerTenantDomainRoutes } from "../src/tenant-domain.js";
import { createUser } from "../src/users.js";
import { createWorkspace } from "../src/workspaces.js";
import { buildTestApp, testConfig } from "./test-app.js";

/*
 * Курсы и их загрузка. Источник курсов здесь свой: на любой период отвечает тем, что лежит в `source`, помнит,
 * какие периоды у него спрашивали, и умеет придержать ответ, пока тест его не отпустит.
 */

const created = "2026-09-01T10:00:00.000Z";
let source = new Map<string, Record<string, number>>();
let asked: string[] = [];
let gate: Promise<void> | null = null;
let onAsk: (() => void) | null = null;

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  const from = url.searchParams.get("from")!, to = url.searchParams.get("to")!;
  asked.push(`${from}..${to}`);
  onAsk?.();
  onAsk = null;
  if (gate) await gate;
  const rows = [...source].filter(([date]) => date >= from && date <= to)
    .flatMap(([date, quotes]) => Object.entries(quotes).map(([quote, rate]) => ({ date, base: "EUR", quote, rate })));
  return new Response(JSON.stringify(rows), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;
after(() => { globalThis.fetch = realFetch; });

/* Придержать ответы источника: `asked` наступает с первым запросом к нему, `release` отпускает всех ждущих. */
function holdSource() {
  let open!: () => void;
  gate = new Promise<void>((resolve) => { open = resolve; });
  const askedOnce = new Promise<void>((resolve) => { onAsk = resolve; });
  return { asked: askedOnce, release: () => { gate = null; open(); } };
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

type Member = { userId: string; headers: Record<string, string> };

/* Свежее приложение на каждый тест: своя база курсов и своя память попыток. В «Доме» двое: Саша и Женя. */
async function stand() {
  source = new Map();
  asked = [];
  gate = null;
  onAsk = null;
  const config = testConfig();
  const app: FastifyInstance = await buildTestApp({ config, plugins: [registerTenantDomainRoutes] });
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
  /* Курсы, уже лежащие в базе, как их записала бы загрузка: с курсом евро к самому себе на каждый день. */
  const known = (dates: string[], quotes: Record<string, number>) => {
    const insert = app.db.prepare(`INSERT INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at) VALUES (?,'EUR',?,?,?)
      ON CONFLICT(rate_date,base_currency,quote_currency) DO UPDATE SET rate=excluded.rate`);
    for (const date of dates) {
      for (const [quote, rate] of Object.entries(quotes)) insert.run(date, quote, rate, created);
      insert.run(date, "EUR", 1, created);
    }
  };
  const call = (who: Member, method: "GET" | "POST", path: string, payload?: unknown) =>
    app.inject({ method, url: `/api/workspaces/${workspaceId}${path}`, headers: who.headers, ...(payload === undefined ? {} : { payload }) });
  const income = async (who: Member, occurredAt: string, amountMinor: number) => {
    const answer = await call(who, "POST", "/incomes", { id: randomUUID(), amountMinor, currency: "EUR", categoryId: "salary", occurredAt });
    assert.equal(answer.statusCode, 201, answer.body);
  };
  const expense = async (who: Member, occurredAt: string, amountMinor: number) => {
    const answer = await call(who, "POST", "/expenses", { id: randomUUID(), amountMinor, currency: "EUR", categoryId: "products", occurredAt });
    assert.equal(answer.statusCode, 201, answer.body);
  };
  return { app, workspaceId, sasha, zhenya, known, call, income, expense, close: () => app.close() };
}

test("a hole inside the period is downloaded, not only what is missing at its ends", async () => {
  const { known, call, income, expense, sasha, close } = await stand();
  try {
    // Два куска курсов, скачанных в разное время: начало сентября и конец ноября. Октябрь не качал никто.
    known(days("2026-09-01", "2026-09-05"), { RSD: 111 });
    known(days("2026-11-20", "2026-11-30"), { RSD: 120 });
    for (const date of days("2026-09-01", "2026-11-30")) source.set(date, { RSD: date < "2026-09-06" ? 111 : date < "2026-11-20" ? 115 : 120 });
    await income(sasha, "2026-10-15T10:00:00.000Z", 10_000);
    await expense(sasha, "2026-10-20T10:00:00.000Z", 1_000);
    const balance = await call(sasha, "GET", "/analytics/balance?from=2026-09-01&to=2026-11-30&currency=RSD&tz=Europe/Belgrade");
    assert.equal(balance.statusCode, 200, balance.body);
    assert.deepEqual(asked, ["2026-09-06..2026-11-19"], "only the hole is asked");
    assert.equal(balance.json().incomeMinor, 1_150_000, "100 EUR by the rate of 15 October, 115");
    assert.equal(balance.json().expenseMinor, 115_000);
    assert.deepEqual(balance.json().missingCurrencies, []);
  } finally { await close(); }
});

test("the days before the first known rate of the period are downloaded too", async () => {
  const { known, call, income, sasha, close } = await stand();
  try {
    known(["2026-09-01"], { RSD: 111 });
    known(["2026-11-20"], { RSD: 120 });
    for (const date of days("2026-10-20", "2026-11-30")) source.set(date, { RSD: date === "2026-11-18" ? 117 : 118 });
    await income(sasha, "2026-11-18T10:00:00.000Z", 10_000);
    const balance = await call(sasha, "GET", "/analytics/balance?from=2026-11-01&to=2026-11-30&currency=RSD&tz=Europe/Belgrade");
    assert.equal(balance.statusCode, 200, balance.body);
    assert.deepEqual(asked, ["2026-10-25..2026-11-19", "2026-11-21..2026-11-30"]);
    assert.equal(balance.json().incomeMinor, 1_170_000, "not 11 100 by the September rate");
  } finally { await close(); }
});

test("weekends and holidays between known rates are not holes", async () => {
  const { app, known, close } = await stand();
  try {
    // Только рабочие дни, и пять дней без курса вокруг Пасхи 2026: со 2 по 7 апреля.
    const working = days("2026-03-16", "2026-04-30").filter((date) => {
      const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
      return weekday !== 0 && weekday !== 6 && date !== "2026-04-03" && date !== "2026-04-06";
    });
    known(working, { RSD: 117 });
    const now = Date.parse("2026-05-04T10:00:00.000Z");
    await ensureRates(app, "2026-03-23", "2026-04-30", now);
    assert.deepEqual(asked, []);
    // Суббота в конце периода — хвост: курса за неё ещё нет, и его спрашивают.
    await ensureRates(app, "2026-03-23", "2026-05-02", now);
    assert.deepEqual(asked, ["2026-05-01..2026-05-02"]);
  } finally { await close(); }
});

test("parallel requests of one period wait for the same download", async () => {
  const { call, income, sasha, zhenya, close } = await stand();
  try {
    // Курсов в базе нет совсем. Пока источник отвечает первому, второй участник спрашивает тот же период.
    for (const date of days("2026-10-20", "2026-11-30")) source.set(date, { RSD: 117 });
    await income(sasha, "2026-11-18T10:00:00.000Z", 10_000);
    const held = holdSource();
    const first = call(sasha, "GET", "/analytics/balance?from=2026-11-01&to=2026-11-30&currency=RSD&tz=Europe/Belgrade");
    await held.asked;
    const second = call(zhenya, "GET", "/analytics/balance?from=2026-11-01&to=2026-11-30&currency=RSD&tz=Europe/Belgrade");
    await pause(50);
    held.release();
    const answers = await Promise.all([first, second]);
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

test("access removed while rates load leaves the period unread", async () => {
  const { app, workspaceId, call, income, zhenya, close } = await stand();
  try {
    for (const date of days("2026-09-20", "2026-11-30")) source.set(date, { RSD: 117 });
    await income(zhenya, "2026-11-18T10:00:00.000Z", 10_000);
    // Разные периоды — разные куски курсов: каждому запросу есть что скачивать.
    for (const path of ["/analytics/balance?from=2026-11-01&to=2026-11-30", "/analytics?from=2026-10-01&to=2026-10-31"]) {
      app.db.prepare("INSERT OR IGNORE INTO memberships(workspace_id,user_id,joined_at,added_by_user_id) VALUES (?,?,?,NULL)").run(workspaceId, zhenya.userId, created);
      const held = holdSource();
      const answer = call(zhenya, "GET", `${path}&currency=RSD&tz=Europe/Belgrade`);
      await held.asked;
      app.db.prepare("DELETE FROM memberships WHERE workspace_id=? AND user_id=?").run(workspaceId, zhenya.userId);
      held.release();
      const settled = await answer;
      assert.equal(settled.statusCode, 404, `${path}: ${settled.body}`);
      assert.doesNotMatch(settled.body, /incomeMinor|totalMinor/);
    }
  } finally { await close(); }
});
