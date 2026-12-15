import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import https from "node:https";
import tls from "node:tls";
import { test } from "node:test";
import { moexDailyRequests, moexQuote, searchMoex } from "../src/moex.js";
import { refreshRates } from "../src/rates.js";
import { buildTestApp, testConfig } from "./test-app.js";

const paper = { secid: "SBER", board: "TQBR" };
const pem = readFileSync(new URL("../certs/russian-trusted-root-ca.pem", import.meta.url), "utf8");

test("the verified root is local to the ISS HTTPS agent, including when Frankfurter runs alongside it", async (t) => {
  assert.equal(createHash("sha256").update(pem).digest("hex"), "936a43fea6e8e525bcc0f81acd9c3d21b4fc4b9b68acea7906d698005afc6504");
  assert.equal(new X509Certificate(pem).fingerprint256, "D2:6D:2D:02:31:B7:C3:9F:92:CC:73:85:12:BA:54:10:35:19:E4:40:5D:68:B5:BD:70:3E:97:88:CA:8E:CF:31");
  const app = await buildTestApp({ config: testConfig({ moexIssUrl: "https://iss.moex.com/iss" }) });
  t.after(() => app.close());
  const extra = process.env.NODE_EXTRA_CA_CERTS;
  const globalAgent = https.globalAgent;
  const intercepted = t.mock.method(https, "get", (url: URL, options: https.RequestOptions) => {
    assert.equal(url.hostname, "iss.moex.com");
    assert.notEqual(options.agent, globalAgent);
    const ca = (options.agent as https.Agent).options.ca as string[];
    assert.ok(ca.includes(pem));
    assert.ok(ca.includes((tls.getCACertificates?.("default") ?? tls.rootCertificates)[0]!));
    throw new Error("intercepted before connecting");
  });
  await assert.rejects(moexQuote(app, paper), /intercepted before connecting/);
  const other = t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.deepEqual(Object.keys(options).filter((key) => key !== "redirect"), ["signal"]);
    return url.includes("/rates?") ? Response.json([]) : Response.json({ securities: { columns: [], data: [] } });
  });
  await refreshRates(app);
  app.config.moexIssUrl = "https://iss.moex.com.invalid/iss";
  assert.equal(await moexQuote(app, paper), null);
  assert.equal(other.mock.callCount(), 2);
  assert.equal(intercepted.mock.callCount(), 1);
  assert.equal(https.globalAgent, globalAgent);
  assert.equal(https.globalAgent.options.ca, undefined);
  assert.equal(process.env.NODE_EXTRA_CA_CERTS, extra);
});

test("three stock groups, only traded securities on supported boards, at most 20 results for ten minutes", async (t) => {
  const app = await buildTestApp();
  t.after(() => app.close());
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-02-12T10:00Z") });
  const fetch = t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(input);
    assert.equal(url.origin + url.pathname, app.config.moexIssUrl + "/securities.json");
    const query = url.searchParams;
    assert.equal(query.get("group_by"), "group");
    assert.equal(query.get("is_trading"), "1");
    const group = query.get("group_by_filter");
    const data = group === "stock_shares" ? [
      ["SBER", "Акция A", "RU0009029540", 1, "TQBR"],
      ["SBERP", "Акция Б", null, 0, "TQBR"],
      ["OTHER", "Акция В", null, 1, "EQBR"]
    ] : group === "stock_ppif" ? [
      ["TMOS", "Фонд C", null, 1, "TQBR"], ["PIF", "Пай", null, 1, "TQIF"], ["OLD", "Пай", null, 0, "TQIF"]
    ]
      : group === "stock_etf" ? [["ETF", "Фонд D", null, 1, "TQTF"]] : [];
    if (query.get("q") === "все") for (let i = 0; i < 25; i++) data.push(["A" + i, "A", null, 1, "TQBR"]);
    return Response.json({ securities: { columns: ["secid", "shortname", "isin", "is_traded", "primary_boardid"], data } });
  });
  const found = await searchMoex(app, "сбер");
  assert.deepEqual(found.map((item) => item.secid), ["SBER", "TMOS", "PIF", "ETF"]);
  assert.equal(found[2]?.board, "TQIF");
  assert.deepEqual(found[0], { ...paper, shortname: "Акция A", isin: "RU0009029540" });
  t.mock.timers.tick(599_999);
  assert.deepEqual(await searchMoex(app, "Сбер"), found);
  assert.equal(fetch.mock.callCount(), 3);
  t.mock.timers.tick(1);
  await searchMoex(app, "сбер");
  assert.equal(fetch.mock.callCount(), 6);
  assert.equal((await searchMoex(app, "все")).length, 20);
});

test("live price, market, previous trading date, cache per paper and the last trading day of the close", async (t) => {
  const app = await buildTestApp();
  t.after(() => app.close());
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-02-12T10:00Z") });
  let trades = 1, turnover = 0;
  let last: number | null = 12.3456, market: number | null = 12, traded = 1;
  const fetch = t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(input);
    assert.ok(url.pathname.endsWith("/engines/stock/markets/shares/boards/TQBR/securities/SBER.json"));
    if (url.pathname.includes("/history/")) {
      const start = Number(url.searchParams.get("start"));
      const history = [["2026-02-11", 14, 15], ["2026-02-12", 16, null], ["2026-02-13", 17, 18]];
      return Response.json({
        history: { columns: ["TRADEDATE", "CLOSE", "LEGALCLOSEPRICE"], data: history.slice(start, start + 2) },
        "history.cursor": { columns: ["INDEX", "TOTAL", "PAGESIZE"], data: [[start, 3, 2]] }
      });
    }
    assert.ok(url.searchParams.get("marketdata.columns")?.includes("NUMTRADES"));
    assert.ok(url.searchParams.get("marketdata.columns")?.includes("VALTODAY"));
    return Response.json({
      securities: { columns: ["SECID", "PREVPRICE", "PREVDATE", "CURRENCYID", "LOTSIZE", "IS_TRADED"],
        data: [["SBER", 11, "2026-02-11", "SUR", 100, traded]] },
      marketdata: { columns: ["SECID", "LAST", "MARKETPRICE", "NUMTRADES", "VALTODAY", "SYSTIME"],
        data: [["SBER", last, market, trades, turnover, "2026-02-13 00:01:00"]] }
    });
  });
  const quote = () => moexQuote(app, paper);
  assert.deepEqual(await quote(), { price: 123456, priceDay: "2026-02-12", currency: "RUB" });
  last = null;
  trades = 0;
  turnover = 50;
  t.mock.timers.tick(899_999);
  assert.equal((await quote())?.price, 123456);
  assert.equal(fetch.mock.callCount(), 1);
  t.mock.timers.tick(1);
  assert.equal((await quote())?.price, 120000);
  last = 19;
  turnover = 0;
  t.mock.timers.tick(900_000);
  assert.deepEqual(await quote(), { price: 110000, priceDay: "2026-02-11", currency: "RUB" });
  traded = 0;
  t.mock.timers.tick(900_000);
  assert.equal(await quote(), null);
  const close = await moexDailyRequests(app).closingPrice(paper, "2026-02-11", "2026-02-15");
  assert.deepEqual(close, { day: "2026-02-13", price: 180000 });
});
