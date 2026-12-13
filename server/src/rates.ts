import type { FastifyInstance } from "fastify";
import { noStore, requireMutationOrigin } from "./tenant-domain-guard.js";
import { isCalendarDate, isCurrency, jsonError } from "./validation.js";

type FrankfurterRate = { date: string; base: string; quote: string; rate: number };

function parseRates(data: unknown): FrankfurterRate[] {
  if (Array.isArray(data)) return data.filter((r): r is FrankfurterRate => {
    const x = r as Partial<FrankfurterRate>;
    return typeof x.date === "string" && typeof x.base === "string" && typeof x.quote === "string" && typeof x.rate === "number" && x.rate > 0;
  });
  // Tolerate the v1-shaped response if a compatible mirror is configured.
  const x = data as { date?: string; base?: string; rates?: Record<string, number> };
  if (x.date && x.base && x.rates) return Object.entries(x.rates).map(([quote, rate]) => ({ date: x.date!, base: x.base!, quote, rate }));
  throw new Error("Unexpected Frankfurter response");
}

export async function refreshRates(app: FastifyInstance, from?: string, to?: string): Promise<{ fetched: number; dates: string[] }> {
  const query = new URLSearchParams({ base: "EUR" });
  if (from) query.set("from", from);
  if (to) query.set("to", to);
  const response = await fetch(`${app.config.frankfurterUrl}/rates?${query}`, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Frankfurter returned ${response.status}`);
  const rates = parseRates(await response.json());
  const now = new Date().toISOString();
  const save = app.db.transaction(() => {
    const stmt = app.db.prepare(`INSERT INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at)
      VALUES (?,?,?,?,?) ON CONFLICT(rate_date,base_currency,quote_currency) DO UPDATE SET rate=excluded.rate,fetched_at=excluded.fetched_at`);
    for (const rate of rates) stmt.run(rate.date, rate.base.toUpperCase(), rate.quote.toUpperCase(), rate.rate, now);
    for (const date of new Set(rates.map((r) => r.date))) stmt.run(date, "EUR", "EUR", 1, now);
  });
  save();
  return { fetched: rates.length, dates: [...new Set(rates.map((r) => r.date))] };
}

type StoredRate = { rate: number; rate_date: string };

/*
 * Курс дня — последний известный на этот день или раньше. Дню раньше самого первого известного курса достаётся
 * ближайший более поздний, а не самый свежий вообще (00-architecture.md): так у bootstrap, аналитики, «Итога» и
 * /rates/convert одно правило.
 */
function rateFor(app: FastifyInstance, currency: string, date: string): StoredRate | undefined {
  if (currency === "EUR") return { rate: 1, rate_date: date };
  return app.db.prepare(`SELECT rate,rate_date FROM exchange_rates WHERE base_currency='EUR' AND quote_currency=? AND rate_date<=?
    ORDER BY rate_date DESC LIMIT 1`).get(currency, date) as StoredRate | undefined
    ?? app.db.prepare(`SELECT rate,rate_date FROM exchange_rates WHERE base_currency='EUR' AND quote_currency=? AND rate_date>?
      ORDER BY rate_date ASC LIMIT 1`).get(currency, date) as StoredRate | undefined;
}

/*
 * Per-day rates for the client: the same "latest rate on or before the day, else the nearest later one" rule as
 * convertMajor, computed in memory for many (day, currency) pairs at once instead of one query per pair.
 */
export function buildRateLookup(app: FastifyInstance, codes: Iterable<string>): (currency: string, date: string) => number | undefined {
  const wanted = [...new Set([...codes].filter((code) => code !== "EUR"))];
  const byCode = new Map<string, Array<{ date: string; rate: number }>>();
  if (wanted.length) {
    const rows = app.db.prepare(`SELECT quote_currency AS code, rate_date AS date, rate FROM exchange_rates
      WHERE base_currency='EUR' AND quote_currency IN (${wanted.map(() => "?").join(",")}) ORDER BY quote_currency, rate_date`)
      .all(...wanted) as Array<{ code: string; date: string; rate: number }>;
    for (const row of rows) {
      const list = byCode.get(row.code) ?? [];
      list.push({ date: row.date, rate: row.rate });
      byCode.set(row.code, list);
    }
  }
  return (currency, date) => {
    if (currency === "EUR") return 1;
    const list = byCode.get(currency);
    if (!list?.length) return undefined;
    let low = 0, high = list.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (list[middle]!.date <= date) low = middle + 1; else high = middle;
    }
    return (low > 0 ? list[low - 1] : list[0])!.rate;
  };
}

export function convertMajor(app: FastifyInstance, amount: number, source: string, target: string, date: string): { amount: number; rateDate: string } | undefined {
  if (source === target) return { amount, rateDate: date };
  const sourceRate = rateFor(app, source, date);
  const targetRate = rateFor(app, target, date);
  if (!sourceRate || !targetRate) return undefined;
  return { amount: amount / sourceRate.rate * targetRate.rate, rateDate: sourceRate.rate_date < targetRate.rate_date ? sourceRate.rate_date : targetRate.rate_date };
}

/* Одно и то же окно курсов спрашиваем не чаще раза в полчаса. */
export const RATE_RETRY_MS = 30 * 60_000;

/*
 * Курсы публикуются по рабочим дням, поэтому между соседними известными датами бывают пропуски: выходные, у ECB с
 * праздниками до пяти дней (четверг перед Страстной пятницей → вторник после Пасхи), у отдельных банков до недели.
 * Пропуск длиннее недели — уже дыра: эти дни никто не скачивал.
 */
export const RATE_GAP_DAYS = 7;
/* Больше кусков — одно окно от первого до последнего: запросов к источнику не больше, чем частей у периода. */
const MAX_RATE_WINDOWS = 4;
/* Сколько попыток помнить, прежде чем вычистить истёкшие. Неистёкшие не вычищаются никогда. */
const RATE_ATTEMPTS_SOFT_LIMIT = 200;

type RateWindow = { from: string; to: string };
type RateState = { attempts: Map<string, number>; running: Map<string, Promise<void>> };
const rateStates = new WeakMap<FastifyInstance, RateState>();

function rateState(app: FastifyInstance): RateState {
  let state = rateStates.get(app);
  if (!state) rateStates.set(app, state = { attempts: new Map(), running: new Map() });
  return state;
}

const shiftDate = (date: string, days: number) => {
  const shifted = new Date(`${date}T12:00:00Z`);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted.toISOString().slice(0, 10);
};

const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);

/*
 * Каких курсов не хватает для [from, to]. Дню нужен курс этого дня или ближайшего рабочего перед ним, поэтому
 * смотрим и неделю до from. Не хватает головы (за неделю до from и до первого известного дня нет ни одного курса),
 * дыр внутри (соседние известные дни дальше недели друг от друга) и хвоста (после последнего известного дня).
 * Даты берутся по строкам EUR→EUR: refreshRates пишет такую строку на каждый день, который вернул источник.
 */
export function missingRateWindows(app: FastifyInstance, from: string, to: string): RateWindow[] {
  const start = shiftDate(from, -RATE_GAP_DAYS);
  const known = app.db.prepare(`SELECT rate_date FROM exchange_rates WHERE base_currency='EUR' AND quote_currency='EUR'
    AND rate_date>=? AND rate_date<=? ORDER BY rate_date`).pluck().all(start, to) as string[];
  if (!known.length) return [{ from: start, to }];
  const windows: RateWindow[] = [];
  if (known[0]! > from) windows.push({ from: start, to: shiftDate(known[0]!, -1) });
  for (let index = 1; index < known.length; index += 1) {
    if (daysBetween(known[index - 1]!, known[index]!) > RATE_GAP_DAYS) {
      windows.push({ from: shiftDate(known[index - 1]!, 1), to: shiftDate(known[index]!, -1) });
    }
  }
  if (known.at(-1)! < to) windows.push({ from: shiftDate(known.at(-1)!, 1), to });
  return windows.length > MAX_RATE_WINDOWS ? [{ from: windows[0]!.from, to: windows.at(-1)!.to }] : windows;
}

function forgetExpiredAttempts(attempts: Map<string, number>, now: number): void {
  if (attempts.size <= RATE_ATTEMPTS_SOFT_LIMIT) return;
  for (const [key, at] of attempts) if (now - at >= RATE_RETRY_MS) attempts.delete(key);
}

/*
 * Курсы за [from, to] — из базы, а недостающие куски (голова, дыры, хвост) докачиваются. Курса на выходные и на
 * сегодня до публикации просто нет, поэтому каждый кусок спрашивается не чаще раза в полчаса — иначе каждый запрос
 * аналитики заново скачивал бы те же дни. Пока кусок качается, параллельные запросы ждут ту же загрузку, а не
 * считают по старому кэшу.
 */
export async function ensureRates(app: FastifyInstance, from: string, to: string, now = Date.now()): Promise<void> {
  const { attempts, running } = rateState(app);
  const waits: Promise<void>[] = [];
  for (const window of missingRateWindows(app, from, to)) {
    const key = `${window.from}:${window.to}`;
    const download = running.get(key);
    if (download) { waits.push(download); continue; }
    const last = attempts.get(key);
    if (last !== undefined && now - last < RATE_RETRY_MS) continue;
    attempts.set(key, now);
    forgetExpiredAttempts(attempts, now);
    const started = refreshRates(app, window.from, window.to)
      .then(() => undefined, (error: unknown) => { app.log.warn({ err: error }, "Could not refresh rates; using cache"); })
      .finally(() => { running.delete(key); });
    running.set(key, started);
    waits.push(started);
  }
  await Promise.all(waits);
}

export async function registerRateRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/rates/status", { preHandler: app.requireAuth, onSend: noStore }, async () => {
    const state = app.db.prepare("SELECT MAX(rate_date) rateDate,MAX(fetched_at) fetchedAt,COUNT(*) count FROM exchange_rates").get();
    return state;
  });
  app.post("/api/rates/refresh", {
    preHandler: [app.requireAuth, (request, reply) => requireMutationOrigin(app, request, reply)],
    onSend: noStore
  }, async (_request, reply) => {
    try { return await refreshRates(app); }
    catch (error) { return reply.code(502).send(jsonError("RATES_UNAVAILABLE", "Could not update exchange rates", String(error))); }
  });
  app.get("/api/rates/convert", { preHandler: app.requireAuth, onSend: noStore }, async (request, reply) => {
    const q = request.query as { amount?: string; from?: string; to?: string; date?: string };
    const from = q.from?.toUpperCase(), to = q.to?.toUpperCase(), amount = Number(q.amount);
    const date = q.date ?? new Date().toISOString().slice(0, 10);
    if (!from || !to || !isCurrency(from) || !isCurrency(to) || !Number.isFinite(amount) || !isCalendarDate(date)) {
      return reply.code(400).send(jsonError("VALIDATION", "Valid amount, from, to and date are required"));
    }
    await ensureRates(app, date, date);
    const converted = convertMajor(app, amount, from, to, date);
    return converted ? { ...converted, currency: to } : reply.code(503).send(jsonError("RATE_MISSING", "No cached rate is available"));
  });
}

export function startRateScheduler(app: FastifyInstance): () => void {
  let timer: NodeJS.Timeout | undefined;
  const run = async () => {
    try { await refreshRates(app); } catch (error) { app.log.warn({ err: error }, "Scheduled exchange rate refresh failed"); }
    timer = setTimeout(run, 24 * 60 * 60 * 1000);
    timer.unref();
  };
  void run();
  return () => { if (timer) clearTimeout(timer); };
}
