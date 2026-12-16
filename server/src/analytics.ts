import { countsInTotals } from "./shared/debts.js";
import type { FastifyInstance } from "fastify";
import { EXPENSE_TAG_IDS, parseTagIds, type ExpenseRow } from "./expenses.js";
import { buildQuoteLookup, requestRates, waitForRates } from "./rates.js";
import { hasWorkspaceMembership, noStore, sendWorkspaceNotFound, workspaceContext } from "./tenant-domain-guard.js";
import { isCalendarDate, isCurrency, jsonError, minorDigits, repeatedQueryError } from "./validation.js";
import { bootstrapWindowStart, localDateKey, requestTimeZone, utcBound } from "./calendar.js";
import { getWorkspaceCurrency } from "./workspaces.js";
import { injectedPrincipal } from "./workspace-injection.js";
import { goalEntry } from "./shared/savings.js";
import { readGoal } from "./goals.js";

type Point = { amountMinor: number; count: number };
type IncomeSource = { categoryId: string; amountMinor: number; lastDay: number; missingRate?: boolean };

const UNTAGGED = "none";

/* «Итог» строит ряд по месяцам; двадцати лет хватает любому периоду, который можно выбрать в календаре. */
const MAX_BALANCE_MONTHS = 240;

function dateWindow(from: string, to: string) {
  const lower = utcBound(from, -1);
  const after = utcBound(to, 2);
  // У самого конца 9999 года верхней границы нет: +010000 сортируется раньше любой записи.
  return after.startsWith("+")
    ? { window: "occurred_at >= ?", bounds: [lower] }
    : { window: "occurred_at >= ? AND occurred_at < ?", bounds: [lower, after] };
}

function monthsBetween(from: string, to: string): string[] {
  const months: string[] = [];
  let year = Number(from.slice(0, 4)), month = Number(from.slice(5, 7));
  const last = to.slice(0, 7);
  for (;;) {
    const key = `${year}-${String(month).padStart(2, "0")}`;
    months.push(key);
    if (key >= last || months.length > MAX_BALANCE_MONTHS) return months;
    month += 1;
    if (month > 12) { month = 1; year += 1; }
  }
}

// Один поиск в памяти на оба вида отчёта. До первого перевода валют нет ни чтения цен,
// ни обращения к источнику. Дата евро к самому себе не участвует в дате котировки.
function reportRates(app: FastifyInstance, target: string, codes: () => Iterable<string>) {
  let prices: ReturnType<typeof buildQuoteLookup> | undefined;
  const lookup = (code: string, date: string) => (prices ??= buildQuoteLookup(app, codes()))(code, date);
  let foreign = false, provisional = false;
  let rateDate: string | undefined;
  const targetUnit = 10 ** minorDigits(target);
  function pair(currency: string, date: string) {
    foreign = true;
    const source = lookup(currency, date);
    const dest = lookup(target, date);
    if (source?.date !== date || dest?.date !== date) provisional = true;
    if (!source || !dest) return undefined;
    const used = currency === "EUR" ? dest.date : target === "EUR" || source.date < dest.date ? source.date : dest.date;
    if (!rateDate || used < rateDate) rateDate = used;
    return { source, dest };
  }
  function convert(amountMinor: number, currency: string, date: string, share = 1) {
    // Сохраняем порядок округления доли тега в основной валюте.
    if (currency === target) return share === 1 ? amountMinor : Math.round(amountMinor / targetUnit * share * targetUnit);
    const prices = pair(currency, date);
    if (!prices) return undefined;
    return Math.round(amountMinor / 10 ** minorDigits(currency) / prices.source.rate * prices.dest.rate * share * targetUnit);
  }
  function status(from: string, to: string, afterRates?: string) {
    const pending = foreign && afterRates !== "1" && requestRates(app, from, to);
    return { ...(rateDate && { rateDate }), ...(pending && provisional && { ratesPending: true }) };
  }
  return { lookup, pair, convert, status };
}

export async function registerAnalyticsRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/workspaces/:workspaceId/analytics", {
    preHandler: app.requireWorkspaceMember,
    onSend: noStore
  }, async (request, reply) => {
    const { workspaceId, userId } = workspaceContext(request);
    const repeated = repeatedQueryError(request.query);
    if (repeated) return reply.code(400).send(jsonError("VALIDATION", repeated));
    const q = request.query as { from?: string; to?: string; currency?: string; categoryId?: string; tagId?: string; tz?: string; afterRates?: string };
    const timeZone = requestTimeZone(q.tz);
    const today = localDateKey(new Date(), timeZone);
    const defaultFrom = `${today.slice(0, 8)}01`;
    const from = q.from ?? defaultFrom;
    const to = q.to ?? today;
    const categoryId = q.categoryId?.trim();
    // tagId=none — записи без тегов.
    const tagId = q.tagId?.trim() || undefined;
    const target = (q.currency ?? getWorkspaceCurrency(app.db, workspaceId) ?? app.config.defaultAnalyticsCurrency).toUpperCase();
    if (!isCalendarDate(from) || !isCalendarDate(to) || from > to || !isCurrency(target)) {
      return reply.code(400).send(jsonError("VALIDATION", "Valid from, to and currency are required"));
    }

    if (q.afterRates === "1") await waitForRates(app, from, to);
    if (!hasWorkspaceMembership(app, workspaceId, userId)) return sendWorkspaceNotFound(reply);
    if (categoryId && !app.db.prepare("SELECT 1 FROM categories WHERE workspace_id=? AND id=?")
      .get(workspaceId, categoryId)) {
      return reply.code(400).send(jsonError("VALIDATION", "Category not found"));
    }
    if (tagId && tagId !== UNTAGGED && !app.db.prepare("SELECT 1 FROM tags WHERE workspace_id=? AND id=?")
      .get(workspaceId, tagId)) {
      return reply.code(400).send(jsonError("VALIDATION", "Tag not found"));
    }

    const { window, bounds } = dateWindow(from, to);
    const rows = (app.db.prepare(`SELECT e.amount_minor,e.currency,e.category_id AS categoryId,e.occurred_at,${EXPENSE_TAG_IDS}
      FROM expenses e WHERE e.workspace_id=? AND e.deleted_at IS NULL AND e.voided_at IS NULL
      AND ${window} ${categoryId ? "AND e.category_id=?" : ""} ORDER BY e.occurred_at`)
      .all(workspaceId, ...bounds, ...(categoryId ? [categoryId] : [])) as
      (Pick<ExpenseRow, "amount_minor" | "currency" | "occurred_at" | "tag_ids"> & { categoryId: string | null })[]).filter(countsInTotals);
    let expenseCount = 0;
    const tags = new Map<string, Point>();
    const categories = new Map<string, Point>();
    const daily = new Map<string, Point>();
    const weekdays = Array.from({ length: 7 }, () => ({ amountMinor: 0, count: 0 }));
    const missing = new Set<string>();
    let totalMinor = 0;
    let convertedCount = 0;
    const rates = reportRates(app, target, () => [target, ...rows.map((row) => row.currency)]);
    for (const row of rows) {
      const date = localDateKey(row.occurred_at, timeZone);
      if (date < from || date > to) continue;
      const ids = parseTagIds(row.tag_ids);
      if (tagId && (tagId === UNTAGGED ? ids.length : !ids.includes(tagId))) continue;
      expenseCount++;
      // В фокусе на теге берём только его долю. Без фокуса делим уже округлённую сумму.
      const share = tagId && tagId !== UNTAGGED ? 1 / ids.length : 1;
      const amountMinor = rates.convert(row.amount_minor, row.currency, date, share);
      if (amountMinor === undefined) { missing.add(row.currency); continue; }
      convertedCount++;
      totalMinor += amountMinor;
      const day = daily.get(date) ?? { amountMinor: 0, count: 0 };
      day.amountMinor += amountMinor;
      day.count++;
      daily.set(date, day);
      const category = categories.get(row.categoryId) ?? { amountMinor: 0, count: 0 };
      category.amountMinor += amountMinor;
      category.count++;
      categories.set(row.categoryId, category);
      const rowTags = tagId ? [tagId] : ids.length ? ids : [UNTAGGED];
      for (const id of rowTags) {
        const tag = tags.get(id) ?? { amountMinor: 0, count: 0 };
        tag.amountMinor += Math.round(amountMinor / rowTags.length);
        tag.count++;
        tags.set(id, tag);
      }
      const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
      weekdays[weekday]!.amountMinor += amountMinor;
      weekdays[weekday]!.count++;
    }
    // Только после календаря и обоих фильтров известно, нужен ли перевод хотя бы одной записи.
    const status = rates.status(from, to, q.afterRates);
    const names = new Map((app.db.prepare(`SELECT id,name,color FROM categories WHERE workspace_id=?`)
      .all(workspaceId) as Array<{ id: string; name: string; color: string | null }>).map((category) => [category.id, category]));
    const tagNames = new Map((app.db.prepare(`SELECT id,name,color FROM tags WHERE workspace_id=?`)
      .all(workspaceId) as Array<{ id: string; name: string; color: string | null }>).map((tag) => [tag.id, tag]));
    return {
      currency: target,
      timeZone,
      from,
      to,
      totalMinor,
      expenseCount,
      convertedCount,
      rateDate: null,
      ...status,
      missingCurrencies: [...missing],
      daily: [...daily].map(([date, point]) => ({ date, ...point })),
      categories: [...categories]
        .map(([id, point]) => ({ categoryId: id, name: names.get(id)?.name ?? "Unknown", color: names.get(id)?.color ?? null, ...point }))
        .sort((a, b) => b.amountMinor - a.amountMinor),
      tags: [...tags]
        .map(([id, point]) => ({ tagId: id === UNTAGGED ? null : id, name: id === UNTAGGED ? null : tagNames.get(id)?.name ?? "Unknown", color: id === UNTAGGED ? null : tagNames.get(id)?.color ?? null, ...point }))
        .sort((a, b) => b.amountMinor - a.amountMinor),
      weekdays: weekdays.map((point, weekday) => ({ weekday, ...point })),
      calendar: [...daily].map(([date, point]) => ({ date, ...point }))
    };
  });

  /*
   * «Итог»: сколько пришло и сколько ушло. Итоги и категории доходов считаются за [from, to], ряд по месяцам — за
   * [seriesFrom, to], чтобы блок одним запросом получил и период, и несколько месяцев до него. Траты берутся все,
   * без фокуса на категории или теге, и без отменённых банком; переводы курсом дня — те же, что у аналитики трат.
   * Даты — календарь клиента: SQL отбирает окно с запасом в сутки по краям, точная граница считается в памяти.
   */
  app.get("/api/workspaces/:workspaceId/analytics/balance", {
    preHandler: app.requireWorkspaceMember,
    onSend: noStore
  }, async (request, reply) => {
    const { workspaceId, userId } = workspaceContext(request);
    const repeated = repeatedQueryError(request.query);
    if (repeated) return reply.code(400).send(jsonError("VALIDATION", repeated));
    const q = request.query as { from?: string; to?: string; seriesFrom?: string; currency?: string; tz?: string; sources?: string; split?: string; afterRates?: string };
    if (q.sources !== undefined && q.sources !== "6") {
      return reply.code(400).send(jsonError("VALIDATION", "sources must be 6"));
    }
    if (q.split !== undefined && q.split !== "1") {
      return reply.code(400).send(jsonError("VALIDATION", "split must be 1"));
    }
    const timeZone = requestTimeZone(q.tz);
    const today = localDateKey(new Date(), timeZone);
    const from = q.from ?? `${today.slice(0, 8)}01`;
    const to = q.to ?? today;
    const seriesFrom = q.seriesFrom ?? from;
    const target = (q.currency ?? getWorkspaceCurrency(app.db, workspaceId) ?? app.config.defaultAnalyticsCurrency).toUpperCase();
    if (!isCalendarDate(from) || !isCalendarDate(to) || !isCalendarDate(seriesFrom) || from > to || seriesFrom > from || !isCurrency(target)) {
      return reply.code(400).send(jsonError("VALIDATION", "Valid from, to, seriesFrom and currency are required"));
    }
    const months = monthsBetween(seriesFrom, to);
    if (months.length > MAX_BALANCE_MONTHS) {
      return reply.code(400).send(jsonError("VALIDATION", `seriesFrom must be within ${MAX_BALANCE_MONTHS} months of to`));
    }

    // «Доходы» всегда охватывают шесть месяцев, даже если ряд «Итога» запросили короче.
    const sourcesFrom = q.sources ? bootstrapWindowStart(to, 5) : null;
    const sources = sourcesFrom ? new Map(monthsBetween(sourcesFrom, to).map((month) => [month, new Map<string, IncomeSource>()])) : null;
    // Для прошедшего месяца телефону могут понадобиться и траты за год до него.
    const splitFrom = q.split ? bootstrapWindowStart(to) : null;
    const splitMonth = to.slice(0, 7);
    const points = new Map<string, { categoryId: string; date: string; amountMinor: number | null }>();
    const expenseFrom = splitFrom && splitFrom < seriesFrom ? splitFrom : seriesFrom;
    const readFrom = sourcesFrom && sourcesFrom < expenseFrom ? sourcesFrom : expenseFrom;
    if (q.afterRates === "1") await waitForRates(app, readFrom, to);
    if (!hasWorkspaceMembership(app, workspaceId, userId)) return sendWorkspaceNotFound(reply);

    const { window, bounds } = dateWindow(readFrom, to);
    const expenses = (app.db.prepare(`SELECT amount_minor,currency,occurred_at,category_id AS categoryId FROM expenses
      WHERE workspace_id=? AND deleted_at IS NULL AND voided_at IS NULL AND ${window}`)
      .all(workspaceId, ...bounds) as Array<{ amount_minor: number; currency: string; occurred_at: string; categoryId: string | null }>).filter(countsInTotals);
    const incomes = (app.db.prepare(`SELECT amount_minor,currency,occurred_at,category_id AS categoryId FROM incomes
      WHERE workspace_id=? AND deleted_at IS NULL AND ${window}`)
      .all(workspaceId, ...bounds) as Array<{ amount_minor: number; currency: string; occurred_at: string; categoryId: string | null }>).filter(countsInTotals);
    const goal = splitFrom && readGoal(app, workspaceId);
    const codes = new Set(goal ? ["RSD", "EUR", target, ...[...goal.plans, ...goal.months].map((item) => item.currency)] : []);
    const rates = reportRates(app, target, () => [target, ...codes, ...expenses.map((row) => row.currency), ...incomes.map((row) => row.currency)]);
    const plan = goal && goalEntry(goal, splitMonth);
    if (plan && plan.amountMinor !== null && plan.currency !== target) rates.pair(plan.currency, to);
    const missing = new Set<string>();
    const convert = (amountMinor: number, currency: string, date: string) => {
      const amount = rates.convert(amountMinor, currency, date);
      if (amount === undefined && date >= seriesFrom) missing.add(currency);
      return amount;
    };

    // Для «Отложено» важен сам факт поступления до округления. У телефона он есть в bootstrap.
    const incomeMonths = injectedPrincipal(request) && new Set<string>();
    const series = new Map(months.map((month) => [month, { incomeMinor: 0, expenseMinor: 0 }]));
    let incomeMinor = 0, incomeCount = 0, expenseMinor = 0, expenseCount = 0;
    const byCategory = new Map<string, Point>();
    // Счётчики — все записи периода, как expenseCount у аналитики трат; в суммы идут только те, что удалось перевести.
    for (const row of expenses) {
      const date = localDateKey(row.occurred_at, timeZone);
      if (date < expenseFrom || date > to) continue;
      const amount = convert(row.amount_minor, row.currency, date);
      if (splitFrom && date >= splitFrom) {
        // Для недель нужен день, для средних по категориям достаточно месяца. Флаги применяет телефон.
        const keyDate = date.startsWith(splitMonth) ? date : date.slice(0, 7);
        const key = `${keyDate}:${row.categoryId}`;
        const point = points.get(key) ?? { categoryId: row.categoryId, date: keyDate, amountMinor: 0 };
        point.amountMinor = amount === undefined || point.amountMinor === null ? null : point.amountMinor + amount;
        points.set(key, point);
      }
      if (date < seriesFrom) continue;
      if (date >= from) expenseCount++;
      if (amount === undefined) continue;
      series.get(date.slice(0, 7))!.expenseMinor += amount;
      if (date >= from) expenseMinor += amount;
    }
    let splitIncome: number | null = 0;
    for (const row of incomes) {
      const date = localDateKey(row.occurred_at, timeZone);
      if (date < readFrom || date > to) continue;
      const month = date.slice(0, 7);
      if (date < seriesFrom && !sources?.has(month) && !(splitFrom && month === splitMonth)) continue;
      const amount = convert(row.amount_minor, row.currency, date);
      if (splitFrom && month === splitMonth) {
        splitIncome = amount === undefined || splitIncome === null ? null : splitIncome + amount;
      }
      const group = sources?.get(month);
      if (group) {
        const source = group.get(row.categoryId) ?? { categoryId: row.categoryId, amountMinor: 0, lastDay: 0 };
        source.lastDay = Math.max(source.lastDay, Number(date.slice(8)));
        if (amount === undefined) source.missingRate = true;
        else source.amountMinor += amount;
        group.set(row.categoryId, source);
      }
      if (date < seriesFrom) continue;
      incomeMonths?.add(month);
      if (amount !== undefined) series.get(month)!.incomeMinor += amount;
      if (date < from) continue;
      incomeCount++;
      const category = byCategory.get(row.categoryId) ?? { amountMinor: 0, count: 0 };
      category.count++;
      if (amount !== undefined) { incomeMinor += amount; category.amountMinor += amount; }
      byCategory.set(row.categoryId, category);
    }
    // Курсы на конец старого месяца могут быть уже за пределами bootstrap.
    const ratesToRsd: Record<string, number> = {};
    const rsd = splitFrom && rates.lookup("RSD", to)?.rate;
    if (rsd) for (const code of codes) {
      const rate = rates.lookup(code, to)?.rate;
      if (rate) ratesToRsd[code] = rsd / rate;
    }
    const names = new Map((app.db.prepare("SELECT id,name,color,emoji FROM income_categories WHERE workspace_id=?")
      .all(workspaceId) as Array<{ id: string; name: string; color: string | null; emoji: string | null }>).map((row) => [row.id, row]));
    return {
      currency: target,
      timeZone,
      from,
      to,
      seriesFrom,
      ...rates.status(readFrom, to, q.afterRates),
      incomeMinor,
      incomeCount,
      expenseMinor,
      expenseCount,
      missingCurrencies: [...missing],
      ...(incomeMonths && { incomeMonths: [...incomeMonths] }),
      months: [...series].map(([month, point]) => ({ month, ...point })),
      ...(splitFrom && { split: { expenses: [...points.values()], incomeMinor: splitIncome, ratesToRsd } }),
      ...(sources && {
        // Запрос без пагинации. Отсутствие курса обозначено у источника и не означает пропуска записей.
        complete: true,
        sourcesByMonth: [...sources].map(([month, group]) => ({
          month, sources: [...group.values()].sort((a, b) => a.categoryId.localeCompare(b.categoryId))
        }))
      }),
      incomeCategories: [...byCategory]
        .map(([id, point]) => ({ categoryId: id, name: names.get(id)?.name ?? "Unknown", color: names.get(id)?.color ?? null, emoji: names.get(id)?.emoji ?? null, ...point }))
        .sort((a, b) => b.amountMinor - a.amountMinor)
    };
  });
}
