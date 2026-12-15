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

const isEur = (base: unknown) => typeof base === "string" && base.toUpperCase() === "EUR";

/*
 * Ответ источника — массив v2 или, у совместимого зеркала, объект v1 на один день. Отказ всему ответу — если в любой
 * строке чужая или пустая база или форма сломана: не массив и не объект v1, строка не объект, у строки или объекта v1
 * негодная дата. Тогда ни курсов, ни покрытия, прежние курсы остаются, попытка неудачна. База проверяется у каждой
 * строки, и у той, чей курс негоден. Строка с негодным курсом (не конечное положительное число) или пустым кодом
 * валюты, как и раньше, пропускается одна: она не пишется, а её день попадает в `spoiled` и не покрывается.
 */
function parseRates(data: unknown): { rates: FrankfurterRate[]; spoiled: string[] } {
  const rows: unknown[] = Array.isArray(data) ? data : v1Rows(data);
  const rates: FrankfurterRate[] = [];
  const spoiled = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== "object") throw new Error("Unexpected Frankfurter response");
    const x = row as Partial<Record<keyof FrankfurterRate, unknown>>;
    if (!isEur(x.base)) throw new Error("Frankfurter answered in another base currency");
    if (!isCalendarDate(x.date)) throw new Error("Unexpected Frankfurter response");
    if (typeof x.quote === "string" && x.quote.trim() && typeof x.rate === "number" && Number.isFinite(x.rate) && x.rate > 0) rates.push(x as FrankfurterRate);
    else spoiled.add(x.date);
  }
  return { rates, spoiled: [...spoiled] };
}

/* Tolerate the v1-shaped response if a compatible mirror is configured: `{date, base, rates: {code: rate}}`. */
function v1Rows(data: unknown): unknown[] {
  const x = (data ?? {}) as { date?: unknown; base?: unknown; rates?: unknown };
  if (!isCalendarDate(x.date) || typeof x.base !== "string" || !x.rates || typeof x.rates !== "object" || Array.isArray(x.rates)) {
    throw new Error("Unexpected Frankfurter response");
  }
  if (!isEur(x.base)) throw new Error("Frankfurter answered in another base currency");
  return Object.entries(x.rates).map(([quote, rate]) => ({ date: x.date, base: x.base, quote, rate }));
}

/*
 * Вид источника — по настроенному адресу: Frankfurter v2 (`…/v2`, по умолчанию) публикует курс на каждый календарный
 * день, совместимое зеркало v1 (любой другой адрес) — только на рабочие дни.
 */
export type RateSource = "daily" | "workdays";
export const rateSource = (url: string): RateSource => (/\/v2\/?$/i.test(url) ? "daily" : "workdays");

type Coin = { code: string; name: string };
type CoinCatalogue = { at: number; current?: Coin[]; loading?: Promise<void> };
const catalogues = new WeakMap<FastifyInstance, CoinCatalogue>();

async function fetchCoins(app: FastifyInstance): Promise<Coin[]> {
  const response = await fetch(`${app.config.frankfurterUrl}/currencies`, { signal: AbortSignal.timeout(3_000) });
  if (!response.ok) throw new Error(`Frankfurter returned ${response.status}`);
  const rows = await response.json();
  if (!Array.isArray(rows)) throw new Error("Unexpected Frankfurter currency list");
  const coins = new Map<string, string>();
  for (const row of rows) {
    if (row?.type !== "crypto") continue;
    const code = typeof row.iso_code === "string" ? row.iso_code.trim().toUpperCase() : "";
    if (/^[A-Z0-9]+$/.test(code) && !isCurrency(code) && typeof row.name === "string" && row.name.trim()) {
      coins.set(code, row.name.trim());
    }
  }
  return Array.from(coins, ([code, name]) => ({ code, name }));
}

// Bootstrap берёт готовый список, а создание места ждёт общей для всех пространств загрузки.
// После сбоя сохраняем последний список. До первого ответа запасной список у каждого пространства свой.
export function coinCatalogue(app: FastifyInstance) {
  if (rateSource(app.config.frankfurterUrl) !== "daily") return undefined;
  const cached = catalogues.get(app);
  const at = Date.now();
  if (cached && (cached.loading || at - cached.at < 86_400_000)) return cached;
  const catalogue: CoinCatalogue = { ...cached, at };
  catalogue.loading = fetchCoins(app)
    .then((coins) => { catalogue.current = coins; })
    .catch((error) => { app.log.warn({ err: error }, "Could not refresh the coin catalogue"); })
    .finally(() => { delete catalogue.loading; });
  catalogues.set(app, catalogue);
  return catalogue;
}

/* Последний поддерживаемый день. Следующий — уже 10000 год: его дата пишется с «+» и сравнивается со строками неверно. */
const LAST_DAY = "9999-12-31";

/* Дни с `first` по `last` включительно. На последнем поддерживаемом дне перебор останавливается: следующий не вычисляется. */
export function daysFrom(first: string, last: string): string[] {
  const list: string[] = [];
  for (let date = first; date <= last; date = shiftDate(date, 1)) {
    list.push(date);
    if (date >= LAST_DAY) break;
  }
  return list;
}

const isCovered = (db: FastifyInstance["db"], date: string) =>
  Boolean(db.prepare("SELECT 1 FROM exchange_rate_coverage WHERE from_date<=? AND to_date>=?").get(date, date));

/*
 * Какие дни загрузка куска [from, to] покрыла — то есть что источник действительно отдал (`dates` — пришедшие даты
 * куска по возрастанию). У ежедневного источника это ровно пришедшие даты. У источника рабочих дней — все дни между
 * первой и последней известной датой, его выходные и праздники. Известные даты — пришедшие и, если их уже покрыла
 * прежняя загрузка, дни сразу до и после куска: иначе выходные на стыке двух загрузок не покрылись бы никогда. Ответ без
 * единой годной даты куска не покрывает ничего ни у какого источника, даже между двумя покрытыми соседями: такие дни
 * спрашиваются снова, не чаще раза в полчаса. Дни после последней известной даты остаются непокрытыми: их ещё могут
 * опубликовать. Сегодняшний и следующие дни не покрываются никогда: курс дня источник уточняет до его конца («rates
 * update throughout the day»).
 */
function coveredDays(db: FastifyInstance["db"], from: string, to: string, dates: string[], today: string, source: RateSource): string[] {
  // Конец ограничен вчерашним днём ещё до перебора: сегодняшний и следующие дни всё равно не покрываются.
  const yesterday = shiftDate(today, -1);
  if (source === "daily" || !dates.length) return dates.filter((date) => date <= yesterday);
  const first = isCovered(db, shiftDate(from, -1)) ? from : dates[0]!;
  const last = to < LAST_DAY && isCovered(db, shiftDate(to, 1)) ? to : dates.at(-1)!;
  return daysFrom(first, last < yesterday ? last : yesterday);
}

/* Отрезки покрытия не пересекаются и не стыкуются: новый сливается с соседями. */
function coverSpan(db: FastifyInstance["db"], from: string, to: string): void {
  const touching = db.prepare(`SELECT from_date AS "from", to_date AS "to" FROM exchange_rate_coverage
    WHERE to_date>=? AND from_date<=?`).all(shiftDate(from, -1), to < LAST_DAY ? shiftDate(to, 1) : to) as Span[];
  const start = [from, ...touching.map((span) => span.from)].sort()[0]!;
  const end = [to, ...touching.map((span) => span.to)].sort().at(-1)!;
  const remove = db.prepare("DELETE FROM exchange_rate_coverage WHERE from_date=?");
  for (const span of touching) remove.run(span.from);
  db.prepare("INSERT INTO exchange_rate_coverage(from_date,to_date) VALUES (?,?)").run(start, end);
}

/* Дни по возрастанию собираем в отрезки подряд идущих дней. */
function spans(days: string[]): Span[] {
  const pieces: Span[] = [];
  for (const day of days) {
    const last = pieces.at(-1);
    if (last && day === shiftDate(last.to, 1)) last.to = day;
    else pieces.push({ from: day, to: day });
  }
  return pieces;
}

function cover(db: FastifyInstance["db"], days: string[]): void {
  for (const run of spans(days)) coverSpan(db, run.from, run.to);
}

/*
 * Курсы за период или, без него, последние опубликованные. Ответ, которому parseRates отказал, — неудача: не
 * записывается ничего. Даты вне запрошенного периода отбрасываются — ни в курсы, ни в покрытие. Загрузка периода записывает и его
 * покрытие, в одной транзакции с курсами: не записалось покрытие — не записались и курсы.
 */
export async function refreshRates(app: FastifyInstance, from?: string, to?: string, today = isoDay(Date.now())): Promise<{ fetched: number; dates: string[] }> {
  const query = new URLSearchParams({ base: "EUR" });
  if (from) query.set("from", from);
  if (to) query.set("to", to);
  const response = await fetch(`${app.config.frankfurterUrl}/rates?${query}`, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Frankfurter returned ${response.status}`);
  const answer = parseRates(await response.json());
  const inPiece = (date: string) => (!from || date >= from) && (!to || date <= to);
  const rates = answer.rates.filter((rate) => inPiece(rate.date));
  const dates = [...new Set(rates.map((rate) => rate.date))].sort();
  const spoiled = new Set(answer.spoiled.filter(inPiece));
  const now = new Date().toISOString();
  const save = app.db.transaction(() => {
    const stmt = app.db.prepare(`INSERT INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at)
      VALUES (?,?,?,?,?) ON CONFLICT(rate_date,base_currency,quote_currency) DO UPDATE SET rate=excluded.rate,fetched_at=excluded.fetched_at`);
    for (const rate of rates) stmt.run(rate.date, "EUR", rate.quote.toUpperCase(), rate.rate, now);
    for (const date of dates) stmt.run(date, "EUR", "EUR", 1, now);
    // Дни с пропущенной строкой вычитаются уже после правила промежутка — иначе источник рабочих дней принял бы такой
    // день за праздник.
    if (from && to) cover(app.db, coveredDays(app.db, from, to, dates, today, rateSource(app.config.frankfurterUrl)).filter((day) => !spoiled.has(day)));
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
export function buildQuoteLookup(app: FastifyInstance, codes: Iterable<string>) {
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
  return (currency: string, date: string) => {
    if (currency === "EUR") return { rate: 1, date };
    const list = byCode.get(currency);
    if (!list?.length) return undefined;
    let low = 0, high = list.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (list[middle]!.date <= date) low = middle + 1; else high = middle;
    }
    return low > 0 ? list[low - 1] : list[0];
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
/* Одновременно к источнику идут не больше четырёх загрузок, остальные ждут своей очереди. */
const MAX_DOWNLOADS = 4;

/* Попытка загрузки: какие дни, когда пошла к источнику и, пока ждёт очереди или идёт, её обещание. */
type Attempt = Span & { at: number; download?: Promise<void> };
type Downloads = { attempts: Attempt[]; running: number; queue: Array<() => void> };
const downloadsOf = new WeakMap<FastifyInstance, Downloads>();

function downloads(app: FastifyInstance): Downloads {
  let state = downloadsOf.get(app);
  if (!state) downloadsOf.set(app, state = { attempts: [], running: 0, queue: [] });
  return state;
}

/* Место среди одновременных загрузок; освободившееся сразу переходит к первой в очереди. */
async function take(state: Downloads): Promise<void> {
  if (state.running < MAX_DOWNLOADS) { state.running += 1; return; }
  await new Promise<void>((resolve) => state.queue.push(resolve));
}

function release(state: Downloads): void {
  const next = state.queue.shift();
  if (next) next(); else state.running -= 1;
}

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
function uncoveredRates(app: FastifyInstance, from: string, to: string, coins?: ReadonlyMap<string, string>): Span[] {
  const covered = app.db.prepare(`SELECT from_date AS "from", to_date AS "to" FROM exchange_rate_coverage
    WHERE to_date>=? AND from_date<=? ORDER BY from_date`).all(from, to) as Span[];
  const missing = covered.reduce(without, [{ from, to }]);
  if (!coins?.size) return missing;

  // Старое покрытие могло прийти без монет. Проверяем дни в пределах истории каждого кошелька,
  // включая пропуски между двумя известными ценами. Один запрос к источнику приносит все валюты.
  const needed = new Set(missing.flatMap((piece) => daysFrom(piece.from, piece.to)));
  const stored = app.db.prepare(`SELECT rate_date FROM exchange_rates
    WHERE base_currency='EUR' AND quote_currency=? AND rate_date BETWEEN ? AND ?`).pluck();
  for (const [code, start] of coins) {
    const known = new Set(stored.all(code, start, to));
    for (const day of daysFrom(start, to)) if (!known.has(day)) needed.add(day);
  }
  return spans([...needed].sort());
}

/*
 * Курсы за [from, to] — из базы, а дни, которых ещё не отдавала ни одна загрузка, докачиваются. Дню нужен курс этого
 * дня или ближайшего перед ним, поэтому период запроса — [from − 7, to]. Каждый недостающий кусок качается отдельно.
 * Дни, которые пробовали в последние полчаса или качают сейчас, заново не спрашиваются ни при каких условиях. Запрос
 * может взять готовые цены сразу или дождаться уже запущенных загрузок. Полчаса попытки отсчитываются
 * от её обращения к источнику: пока кусок ждёт места в очереди,
 * его защищает сама загрузка, а время ставится, когда место получено. `now` — момент вызова или часы.
 */
function startDownloads(app: FastifyInstance, from: string, to: string, now: number | (() => number),
  coins?: ReadonlyMap<string, string>) {
  const clock = typeof now === "number" ? () => now : now;
  const state = downloads(app);
  const time = clock();
  state.attempts = state.attempts.filter((attempt) => attempt.download || time - attempt.at < RATE_RETRY_MS);
  const period = { from: shiftDate(from, -7), to };
  const waits = state.attempts.flatMap((attempt) => (attempt.download && overlaps(attempt, period) ? [attempt.download] : []));
  const missing = state.attempts.reduce(without, uncoveredRates(app, period.from, period.to, coins));
  for (const piece of missing) {
    const attempt: Attempt = { ...piece, at: time };
    attempt.download = (async () => {
      await take(state);
      attempt.at = clock();
      try { await refreshRates(app, piece.from, piece.to, isoDay(attempt.at)); }
      catch (error) { app.log.warn({ err: error }, "Could not refresh rates; using cache"); }
      finally { release(state); }
    })().finally(() => { delete attempt.download; });
    state.attempts.push(attempt);
    waits.push(attempt.download);
  }
  return waits;
}

export async function ensureRates(app: FastifyInstance, from: string, to: string, now: number | (() => number) = Date.now,
  coins?: ReadonlyMap<string, string>): Promise<void> {
  await Promise.all(startDownloads(app, from, to, now, coins));
}

// Обычный ответ не ждёт сети. Уточнение с телефона ждёт только уже начатые куски,
// не запускает новых попыток и заново проверяет доступ перед чтением данных.
export function requestRates(app: FastifyInstance, from: string, to: string, coins?: ReadonlyMap<string, string>): boolean {
  return startDownloads(app, from, to, Date.now, coins).length > 0;
}

export async function waitForRates(app: FastifyInstance, from: string, to: string) {
  const period = { from: shiftDate(from, -7), to };
  await Promise.all(downloads(app).attempts.filter((item) => item.download && overlaps(item, period)).map((item) => item.download));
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
