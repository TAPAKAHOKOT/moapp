import type { FastifyInstance } from "fastify";
import { noStore, requireMutationOrigin } from "./tenant-domain-guard.js";
import { isCalendarDate, isCurrency, jsonError } from "./validation.js";

type Span = { from: string; to: string };

const shiftDate = (date: string, days: number) => {
  const shifted = new Date(`${date}T12:00:00Z`);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted.toISOString().slice(0, 10);
};

const isoDay = (at: number) => new Date(at).toISOString().slice(0, 10);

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

/*
 * Какие дни источник уже отдал. После удачной загрузки [a, b] покрыто [a, последний день в ответе]: дни после него
 * ещё могут опубликовать (сегодня, длинные выходные). Сегодняшний день не покрывается никогда: курс дня источник
 * уточняет до его конца («rates update throughout the day»), поэтому сегодня спрашивается снова, пока не кончится.
 * Отрезки покрытия не пересекаются и не стыкуются: новый сливается с соседями.
 */
function cover(db: FastifyInstance["db"], from: string, to: string): void {
  const touching = db.prepare(`SELECT from_date AS "from", to_date AS "to" FROM exchange_rate_coverage
    WHERE to_date>=? AND from_date<=?`).all(shiftDate(from, -1), shiftDate(to, 1)) as Span[];
  const start = [from, ...touching.map((span) => span.from)].sort()[0]!;
  const end = [to, ...touching.map((span) => span.to)].sort().at(-1)!;
  const remove = db.prepare("DELETE FROM exchange_rate_coverage WHERE from_date=?");
  for (const span of touching) remove.run(span.from);
  db.prepare("INSERT INTO exchange_rate_coverage(from_date,to_date) VALUES (?,?)").run(start, end);
}

/* Курсы за период или, без него, последние опубликованные. Загрузка периода записывает и его покрытие — вместе с курсами. */
export async function refreshRates(app: FastifyInstance, from?: string, to?: string, today = isoDay(Date.now())): Promise<{ fetched: number; dates: string[] }> {
  const query = new URLSearchParams({ base: "EUR" });
  if (from) query.set("from", from);
  if (to) query.set("to", to);
  const response = await fetch(`${app.config.frankfurterUrl}/rates?${query}`, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Frankfurter returned ${response.status}`);
  const rates = parseRates(await response.json());
  const dates = [...new Set(rates.map((r) => r.date))];
  const now = new Date().toISOString();
  const save = app.db.transaction(() => {
    const stmt = app.db.prepare(`INSERT INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at)
      VALUES (?,?,?,?,?) ON CONFLICT(rate_date,base_currency,quote_currency) DO UPDATE SET rate=excluded.rate,fetched_at=excluded.fetched_at`);
    for (const rate of rates) stmt.run(rate.date, rate.base.toUpperCase(), rate.quote.toUpperCase(), rate.rate, now);
    for (const date of dates) stmt.run(date, "EUR", "EUR", 1, now);
    const last = dates.filter(isCalendarDate).sort().at(-1);
    if (from && to && last) {
      const end = [to, last, shiftDate(today, -1)].sort()[0]!;
      if (end >= from) cover(app.db, from, end);
    }
  });
  save();
  return { fetched: rates.length, dates };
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

/* Одни и те же дни спрашиваем не чаще раза в полчаса. */
export const RATE_RETRY_MS = 30 * 60_000;
/* Больше кусков — одно окно от первого до последнего: запросов к источнику не больше четырёх на один запрос. */
const MAX_RATE_WINDOWS = 4;

/* Попытка загрузки: какие дни, когда начата и, пока идёт, её обещание. */
type Attempt = Span & { at: number; download?: Promise<void> };
const rateAttempts = new WeakMap<FastifyInstance, Attempt[]>();

const overlaps = (a: Span, b: Span) => a.from <= b.to && b.from <= a.to;

/* Куски `pieces` без дней отрезка `cut`. */
function without(pieces: Span[], cut: Span): Span[] {
  return pieces.flatMap((piece) => {
    if (!overlaps(piece, cut)) return [piece];
    return [
      ...(piece.from < cut.from ? [{ from: piece.from, to: shiftDate(cut.from, -1) }] : []),
      ...(piece.to > cut.to ? [{ from: shiftDate(cut.to, 1), to: piece.to }] : [])
    ];
  });
}

/* Куски [from, to], которых ещё не отдавала ни одна загрузка. В старой базе покрытия нет: там это весь период. */
function uncoveredRates(app: FastifyInstance, from: string, to: string): Span[] {
  const covered = app.db.prepare(`SELECT from_date AS "from", to_date AS "to" FROM exchange_rate_coverage
    WHERE to_date>=? AND from_date<=? ORDER BY from_date`).all(from, to) as Span[];
  return covered.reduce(without, [{ from, to }]);
}

/*
 * Курсы за [from, to] — из базы, а непокрытые дни докачиваются. Дню нужен курс этого дня или ближайшего перед ним,
 * поэтому смотрим и неделю до from. Попытка засчитывается на полчаса всем дням своего окна, и объединённого, и
 * отвеченного частично: эти дни до конца получаса не спрашиваются снова. Дни, которые уже качаются, не качаются
 * второй раз — запрос ждёт ту загрузку, и параллельные запросы считают по одним курсам.
 */
export async function ensureRates(app: FastifyInstance, from: string, to: string, now = Date.now()): Promise<void> {
  const attempts = (rateAttempts.get(app) ?? []).filter((attempt) => attempt.download || now - attempt.at < RATE_RETRY_MS);
  rateAttempts.set(app, attempts);
  let pieces = uncoveredRates(app, shiftDate(from, -7), to);
  const waits = new Set<Promise<void>>();
  for (const attempt of attempts) {
    if (attempt.download && pieces.some((piece) => overlaps(piece, attempt))) waits.add(attempt.download);
    pieces = without(pieces, attempt);
  }
  const windows = pieces.length > MAX_RATE_WINDOWS ? [{ from: pieces[0]!.from, to: pieces.at(-1)!.to }] : pieces;
  for (const window of windows) {
    const attempt: Attempt = { ...window, at: now };
    const download = refreshRates(app, window.from, window.to, isoDay(now))
      .then(() => undefined, (error: unknown) => { app.log.warn({ err: error }, "Could not refresh rates; using cache"); })
      .finally(() => { delete attempt.download; });
    attempt.download = download;
    attempts.push(attempt);
    waits.add(download);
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
