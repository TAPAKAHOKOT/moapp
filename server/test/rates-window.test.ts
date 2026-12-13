import assert from "node:assert/strict";
import { after, test } from "node:test";
import { ensureRates, RATE_RETRY_MS } from "../src/rates.js";
import { buildTestApp, testConfig } from "./test-app.js";

const app = await buildTestApp({ config: testConfig(), plugins: [] });
after(async () => app.close());

const asked: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  asked.push(`${url.searchParams.get("from")}..${url.searchParams.get("to")}`);
  return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;
after(() => { globalThis.fetch = realFetch; });

const insert = app.db.prepare(`INSERT INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at) VALUES (?,'EUR',?,?,?)`);
for (const date of ["2026-06-01", "2026-12-03"]) insert.run(date, "RSD", 117, "2026-12-03T16:00:00.000Z");

test("only the days after the last known rate are downloaded, and the same window at most once per half hour", async () => {
  const start = Date.parse("2026-12-05T10:00:00.000Z");
  // Суббота: свежего курса ещё нет. Полгода курсов в базе есть — качается только хвост.
  await ensureRates(app, "2026-07-01", "2026-12-05", start);
  assert.deepEqual(asked, ["2026-12-04..2026-12-05"]);
  await ensureRates(app, "2026-07-01", "2026-12-05", start + 60_000);
  await ensureRates(app, "2026-11-01", "2026-12-05", start + 120_000);
  assert.deepEqual(asked, ["2026-12-04..2026-12-05"], "the same missing tail is not asked again right away");
  await ensureRates(app, "2026-07-01", "2026-12-05", start + RATE_RETRY_MS + 1);
  assert.deepEqual(asked, ["2026-12-04..2026-12-05", "2026-12-04..2026-12-05"], "after half an hour the tail is asked again");
  // Период внутри известных курсов в сеть не ходит; период раньше всех курсов качается целиком.
  await ensureRates(app, "2026-07-01", "2026-12-01", start + RATE_RETRY_MS + 2);
  assert.equal(asked.length, 2);
  await ensureRates(app, "2026-01-01", "2026-03-31", start + RATE_RETRY_MS + 3);
  assert.deepEqual(asked.at(-1), "2026-01-01..2026-03-31");
});
