import { readFileSync } from "node:fs";
import https from "node:https";
import tls from "node:tls";
import type { FastifyInstance } from "fastify";
import { isCalendarDate, jsonError, normalizeCurrencyCode } from "./validation.js";

export type Paper = { secid: string; board: string };
export type Quote = { price: number; priceDay: string; currency: string };
type Match = Paper & { shortname: string; isin: string | null };

export function paperOf(input: unknown): Paper | undefined {
  if (!input || typeof input !== "object") return;
  const { secid, board } = input as Partial<Paper>;
  if (typeof secid === "string" && /^[A-Z0-9][A-Z0-9._-]{0,31}$/.test(secid) && (board === "TQBR" || board === "TQTF")) {
    return { secid, board };
  }
}

// Только этот агент доверяет дополнительному корню. https.get не следует перенаправлениям.
let agent: https.Agent | undefined;
function getIss(url: URL, signal: AbortSignal): Promise<unknown> {
  if (url.origin !== "https://iss.moex.com") {
    return fetch(url.href, { signal, redirect: "error" }).then((response) => {
      if (!response.ok) throw new Error(`ISS returned ${response.status}`);
      return response.json();
    });
  }
  agent ??= new https.Agent({ ca: [
    ...(tls.getCACertificates?.("default") ?? tls.rootCertificates),
    ...(tls.getCACertificates?.("system") ?? []),
    readFileSync(new URL("../certs/russian-trusted-root-ca.pem", import.meta.url), "utf8")
  ] });
  return new Promise((resolve, reject) => {
    https.get(url, { agent, signal }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`ISS returned ${response.statusCode}`));
        return;
      }
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (part) => { body += part; });
      response.on("error", reject);
      response.on("end", () => {
        try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
      });
    }).on("error", reject);
  });
}

async function iss(app: FastifyInstance, path: string, params: Record<string, string>) {
  const url = new URL(`${app.config.moexIssUrl}/${path}.json`);
  url.search = new URLSearchParams({ "iss.meta": "off", ...params }).toString();
  const data = await getIss(url, AbortSignal.timeout(6_000));
  if (!data || typeof data !== "object") throw new Error("Invalid ISS response");
  return data as Record<string, unknown>;
}

// В разных таблицах ISS названия столбцов приходят в разном регистре.
function rows(block: unknown): Record<string, unknown>[] {
  const { columns, data } = (block ?? {}) as { columns?: string[]; data?: unknown[][] };
  if (!Array.isArray(columns) || !Array.isArray(data)) throw new Error("Invalid ISS table");
  return data.map((row) => {
    if (!Array.isArray(row)) throw new Error("Invalid ISS row");
    return Object.fromEntries(columns.map((key, i) => [key.toLowerCase(), row[i]]));
  });
}

function cached<T>(ttl: number) {
  const caches = new WeakMap<FastifyInstance, Map<string, { until: number; value: Promise<T> }>>();
  return (app: FastifyInstance, key: string, load: () => Promise<T>) => {
    let cache = caches.get(app);
    if (!cache) caches.set(app, cache = new Map());
    const now = Date.now();
    for (const [id, item] of cache) if (item.until <= now) cache.delete(id);
    const hit = cache.get(key);
    if (hit) return hit.value;
    const value = load().catch((error) => { cache.delete(key); throw error; });
    cache.set(key, { until: now + ttl, value });
    return value;
  };
}

const searches = cached<Match[]>(10 * 60_000);
const quotes = cached<Quote | null>(15 * 60_000);

export function searchMoex(app: FastifyInstance, q: string) {
  return searches(app, q.toLowerCase(), async () => {
    const groups = ["stock_shares", "stock_ppif", "stock_etf"];
    const results = await Promise.all(groups.map((group) => iss(app, "securities", {
      q, is_trading: "1", group_by: "group", group_by_filter: group,
      "securities.columns": "secid,shortname,isin,is_traded,primary_boardid"
    })));
    const matches = new Map<string, Match>();
    for (const result of results) {
      for (const row of rows(result.securities)) {
        const paper = paperOf({ secid: row.secid, board: row.primary_boardid });
        if (!paper || Number(row.is_traded) !== 1 || typeof row.shortname !== "string" || !row.shortname.trim()) continue;
        matches.set(paper.secid, { ...paper, shortname: row.shortname.trim(), isin: typeof row.isin === "string" ? row.isin : null });
      }
    }
    return [...matches.values()].slice(0, 20);
  });
}

function priceE4(value: unknown) {
  if (typeof value !== "number") return;
  const price = Math.round(value * 10_000);
  return Number.isSafeInteger(price) && price > 0 ? price : undefined;
}

const pathOf = ({ board, secid }: Paper) => `engines/stock/markets/shares/boards/${board}/securities/${secid}`;

// null — биржа явно больше не торгует этой бумагой. Сломанный ответ так не трактуем.
export function moexQuote(app: FastifyInstance, paper: Paper) {
  return quotes(app, pathOf(paper), async () => {
    const data = await iss(app, pathOf(paper), {
      "iss.only": "marketdata,securities",
      "marketdata.columns": "SECID,LAST,MARKETPRICE,UPDATETIME,SYSTIME",
      "securities.columns": "SECID,PREVPRICE,PREVDATE,CURRENCYID,LOTSIZE,IS_TRADED"
    });
    const securities = rows(data.securities);
    if (!securities.length) return null;
    const security = securities.find((row) => row.secid === paper.secid);
    if (!security) throw new Error("Wrong ISS security");
    if (security.is_traded === 0 || security.is_traded === "0") return null;
    const currency = normalizeCurrencyCode(security.currencyid === "SUR" ? "RUB" : security.currencyid);
    const market = rows(data.marketdata).find((row) => row.secid === paper.secid);
    const live = priceE4(market?.last) ?? priceE4(market?.marketprice);
    const price = live ?? priceE4(security.prevprice);
    const priceDay = live ? String(market?.systime).slice(0, 10) : security.prevdate;
    if (!price || !isCalendarDate(priceDay) || !currency) throw new Error("Invalid ISS quote");
    return { price, priceDay, currency };
  });
}

export async function moexClosingPrice(app: FastifyInstance, paper: Paper, day: string) {
  const data = await iss(app, `history/${pathOf(paper)}`, {
    "history.columns": "TRADEDATE,CLOSE,LEGALCLOSEPRICE", from: day, till: day
  });
  const row = rows(data.history).find((item) => item.tradedate === day);
  return priceE4(row?.legalcloseprice) ?? priceE4(row?.close);
}

export function moexUnavailable(app: FastifyInstance, error: unknown) {
  app.log.warn({ err: error }, "MOEX ISS request failed");
  return { status: 502, body: jsonError("MOEX_UNAVAILABLE", "Мосбиржа не отвечает. Цену можно вписать руками.") };
}

export function checkQuote(quote: Quote | null, currency: string): { quote: Quote } | { status: number; body: ReturnType<typeof jsonError> } {
  if (!quote) return { status: 409, body: jsonError("MOEX_LOST", "Бумага больше не торгуется. Выберите другую.") };
  if (quote.currency !== currency) {
    const unit = currency === "RUB" ? "₽" : currency;
    const traded = quote.currency === "RUB" ? "₽" : quote.currency;
    return { status: 400, body: jsonError("MOEX_CURRENCY", `Эта бумага торгуется в ${traded}, а место — в ${unit}`) };
  }
  return { quote };
}
