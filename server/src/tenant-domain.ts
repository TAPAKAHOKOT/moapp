import type { FastifyInstance } from "fastify";
import { registerAnalyticsRoutes } from "./analytics.js";
import { readCategories, registerCategoryRoutes } from "./categories.js";
import { EXPENSE_SELECT, expenseJson, registerExpenseRoutes, type ExpenseRow } from "./expenses.js";
import { registerTagRoutes, TAGS_ORDERED, tagJson, type TagRow } from "./tags.js";
import { INCOME_CATEGORIES_ORDERED, incomeCategoryJson, incomeJson, registerIncomeRoutes, type IncomeCategoryRow, type IncomeRow } from "./incomes.js";
import { buildQuoteLookup, coinCatalogue, daysFrom, registerRateRoutes, requestRates, waitForRates } from "./rates.js";
import { registerSyncRoutes } from "./sync.js";
import { noStore, workspaceContext } from "./tenant-domain-guard.js";
import { jsonError } from "./validation.js";
import { bootstrapWindowStart, localDateKey, requestTimeZone, utcBound } from "./calendar.js";
import { getWorkspaceSummary } from "./workspaces.js";
import { bootstrapPositions, registerPositionRoutes } from "./positions.js";
import { bootstrapPlaces, coinStarts, fallbackCoins, registerPlaceRoutes } from "./places.js";
import { readGoal, registerGoalRoutes } from "./goals.js";
import { readMemberSettings } from "./settings.js";

function availableCurrencies() {
  const display = new Intl.DisplayNames(["ru"], { type: "currency" });
  const pinned = ["RSD", "EUR", "USD", "RUB"];
  const codes = [...new Set([...pinned, ...Intl.supportedValuesOf("currency")])];
  return codes.map((code) => {
    const format = new Intl.NumberFormat("ru", { style: "currency", currency: code });
    const options = format.resolvedOptions();
    const symbol = format.formatToParts(0).find((part) => part.type === "currency")?.value ?? code;
    return { code, name: display.of(code) ?? code, symbol, decimals: options.maximumFractionDigits ?? 2 };
  });
}

// ~300 Intl formatters per call; the catalogue never changes while the process runs.
let currencyCatalogue: ReturnType<typeof availableCurrencies> | undefined;
function currencyList() {
  return currencyCatalogue ??= availableCurrencies();
}

/*
 * Rates for every day that has an expense or an income, in the same "to RSD" shape as the latest snapshot. The client
 * converts history totals and its offline analytics by the rate of the purchase day, exactly like the server's
 * analytics, so both screens show one number. Codes are RSD, EUR and USD, the workspace currency, the analytics
 * currency of the member asking and the record currencies. Every other currency stays out to keep the answer small:
 * one picked offline has no day rates until the next bootstrap. A currency without any stored rate is left out too.
 * Days are the client's calendar days (?tz=…), the same ones the analytics endpoint groups by.
 *
 * Places add today, the 1st, month ends and the comparison day. Coins and foreign shares also need every day since the first holding in the window.
 */
export function dailyRates(app: FastifyInstance, codes: Set<string>, days: Set<string>, coins: Map<string, string>, today: string) {
  const lookup = buildQuoteLookup(app, codes);
  const latest = bootstrapRates(app.db);
  const daily: Record<string, Record<string, number>> = {};
  for (const date of days) {
    const rsd = lookup("RSD", date)?.rate;
    if (!rsd) continue;
    const table: Record<string, number> = { RSD: 1 };
    for (const code of codes) {
      if (code === "RSD" || date < (coins.get(code) ?? "")) continue;
      const quote = lookup(code, date);
      if (quote) table[code] = rsd / quote.rate;
    }
    daily[date] = table;
  }
  // Ключ в daily — день оценки, а цена монеты, как и цена валюты итога, может быть старше.
  for (const code of codes) {
    const quote = lookup(code, today);
    if (quote) latest.quoteDates[code] = quote.date;
  }
  return { ...latest, daily };
}

function bootstrapRates(db: FastifyInstance["db"]) {
  const latest = db.prepare(`SELECT MAX(rate_date) date FROM exchange_rates
    WHERE base_currency='EUR' AND quote_currency='RSD'`).get() as { date: string | null };
  const ratesToRsd: Record<string, number> = { RSD: 1 };
  const quoteDates: Record<string, string> = {};
  if (!latest.date) return { base: "RSD" as const, date: null, ratesToRsd, quoteDates };
  const rows = db.prepare(`SELECT rate.quote_currency quote,rate.rate,rate.rate_date day
    FROM exchange_rates rate
    JOIN (SELECT quote_currency,MAX(rate_date) rate_date FROM exchange_rates
      WHERE base_currency='EUR' GROUP BY quote_currency) newest
      ON newest.quote_currency=rate.quote_currency AND newest.rate_date=rate.rate_date
    WHERE rate.base_currency='EUR'`).all() as Array<{ quote: string; rate: number; day: string }>;
  const rsd = rows.find((row) => row.quote === "RSD")?.rate;
  if (rsd) for (const row of rows) {
    ratesToRsd[row.quote] = rsd / row.rate;
    // Для ещё не выбранной монеты достаточно передать отличие от общей даты.
    if (row.day !== latest.date) quoteDates[row.quote] = row.day;
  }
  ratesToRsd.RSD = 1;
  return { base: "RSD" as const, date: latest.date, ratesToRsd, quoteDates };
}

export function walletRateDays(today: string, placeAmounts: { day: string }[], hasPlaces: boolean) {
  const extraDays: string[] = [];
  if (hasPlaces) {
    // Для «за год» нужен курс самого дня, а у молодого кошелька — дня первой суммы.
    const yearAgo = bootstrapWindowStart(today).slice(0, 7) + (today.endsWith("-02-29") ? "-28" : today.slice(7));
    const start = placeAmounts.reduce((day, amount) => amount.day < day ? amount.day : day, today);
    extraDays.push(`${today.slice(0, 8)}01`, start > yearAgo ? start : yearAgo);
  }
  const end = new Date(`${today.slice(0, 7)}-01T00:00:00Z`);
  const months = hasPlaces ? 13 : 12;
  for (let i = 0; i < months; i++) {
    end.setUTCDate(0);
    extraDays.push(end.toISOString().slice(0, 10));
  }
  return extraDays;
}

async function registerBootstrapRoute(app: FastifyInstance): Promise<void> {
  app.get("/api/workspaces/:workspaceId/bootstrap", {
    preHandler: app.requireWorkspaceMember,
    onSend: noStore
  }, async (request, reply) => {
    const { workspaceId, userId } = workspaceContext(request);
    const query = request.query as { tz?: string; afterRates?: string };
    const timeZone = requestTimeZone(query.tz);
    const today = localDateKey(new Date(), timeZone);
    const followUp = query.afterRates === "1";
    if (followUp) {
      const since = [...coinStarts(app, workspaceId, today).values()].sort()[0];
      if (since) await waitForRates(app, since, today);
    }
    // После обращения к источнику заново проверяем членство и читаем свежие данные пространства.
    const workspace = getWorkspaceSummary(app.db, workspaceId, userId);
    if (!workspace) return reply.code(404).send(jsonError("WORKSPACE_NOT_FOUND", "Workspace not found"));
    const coins = coinStarts(app, workspaceId, today);
    const first = [...coins.values()].sort()[0];
    const pending = !followUp && first && requestRates(app, first, today, coins);
    // Первичная загрузка отдаёт последние 12 месяцев по календарю клиента; более ранние записи считаются и
    // подгружаются с экрана истории по запросу (GET /expenses?to=…), чтобы стартовый ответ не рос вместе с историей.
    const expensesSince = bootstrapWindowStart(today);
    const lower = utcBound(expensesSince, -1);
    // Карточке займов нужны все даты. Обычные траты загружаем за окно истории.
    const rows = followUp ? [] : app.db.prepare(`${EXPENSE_SELECT}
      WHERE e.workspace_id=? AND e.deleted_at IS NULL AND (e.occurred_at >= ? OR e.category_id IS NULL)
      ORDER BY e.occurred_at DESC,e.id DESC`).all(workspaceId, lower) as ExpenseRow[];
    const days = new Set<string>();
    const expenses = rows.filter((row) => {
      const day = localDateKey(row.occurred_at, timeZone);
      if (row.category_id === null) return true;
      if (day < expensesSince) return false;
      days.add(day);
      return true;
    });
    // Доходов в месяц единицы, поэтому они приходят все, без окна в двенадцать месяцев: история и «Итог» их не догружают.
    const incomes = followUp ? [] : app.db.prepare(`SELECT * FROM incomes WHERE workspace_id=? AND deleted_at IS NULL
      ORDER BY occurred_at DESC,id DESC`).all(workspaceId) as IncomeRow[];
    // Свои настройки человека в этом пространстве; чужие сюда не попадают. Валюта аналитики — тоже своя у каждого.
    const settings = readMemberSettings(app.db, workspaceId, userId);
    const analyticsCurrency = typeof settings.analyticsCurrency === "string" && settings.analyticsCurrency ? settings.analyticsCurrency : workspace.currency;
    const { places, placeAmounts } = bootstrapPlaces(app, workspaceId, today, workspace.currency);
    const holdings = bootstrapPositions(app, workspaceId, today);
    const placeCurrencies = [...new Set([...places, ...holdings.positions, ...holdings.positionDays].map((item) => item.currency))];
    const extraDays: string[] = [];
    let historyStart = first;
    const foreignPositions = new Set(holdings.positionDays.filter((day) => day.currency !== workspace.currency).map((day) => day.positionId));
    for (const position of holdings.positions) {
      if (!foreignPositions.has(position.id) || (position.archivedDay && position.archivedDay <= expensesSince)) continue;
      const start = position.createdDay < expensesSince ? expensesSince : position.createdDay;
      if (!historyStart || start < historyStart) historyStart = start;
    }
    if (historyStart) extraDays.push(...daysFrom(historyStart, today));
    const goal = readGoal(app, workspaceId);
    const goalCurrencies = [...goal.plans, ...goal.months].map((item) => item.currency);
    // Нужны и дни без записей. При другой валюте аналитики готовим курсы уже к первому сохранению.
    if (places.length || goal.plans.length || (incomes.some((row) => row.category_id !== null) && analyticsCurrency !== workspace.currency)) {
      extraDays.push(today, ...walletRateDays(today, placeAmounts, places.length > 0));
    }
    for (const row of incomes) if (row.category_id !== null) days.add(localDateKey(row.occurred_at, timeZone));
    for (const day of extraDays) days.add(day);
    const codes = new Set(["RSD", "EUR", "USD", analyticsCurrency, workspace.currency, ...goalCurrencies]);
    for (const row of expenses) if (row.category_id !== null) codes.add(row.currency);
    for (const row of incomes) if (row.category_id !== null) codes.add(row.currency);
    for (const code of placeCurrencies) codes.add(code);
    if (followUp) {
      // Для уточнения нужны только даты и валюты. Не собираем теги и не сортируем записи повторно.
      const records = app.db.prepare(`SELECT currency,occurred_at,1 AS expense FROM expenses
        WHERE workspace_id=? AND deleted_at IS NULL AND category_id IS NOT NULL AND occurred_at>=?
        UNION ALL SELECT currency,occurred_at,0 FROM incomes WHERE workspace_id=? AND deleted_at IS NULL AND category_id IS NOT NULL`);
      for (const row of records.iterate(workspaceId, lower, workspaceId) as Iterable<{ currency: string; occurred_at: string; expense: number }>) {
        const day = localDateKey(row.occurred_at, timeZone);
        if (row.expense && day < expensesSince) continue;
        days.add(day);
        codes.add(row.currency);
      }
      return { workspaceId, rates: dailyRates(app, codes, days, coins, today) };
    }
    const rates = { ...dailyRates(app, codes, days, coins, today), ...(pending && { pending: true }) };
    const older = app.db.prepare(`SELECT COUNT(*) AS count FROM expenses
      WHERE workspace_id=? AND deleted_at IS NULL AND category_id IS NOT NULL AND occurred_at < ?`).get(workspaceId, lower) as { count: number };
    const catalogue = coinCatalogue(app);
    const categories = readCategories(app, workspaceId, true);
    const tags = app.db.prepare(TAGS_ORDERED).all(workspaceId) as TagRow[];
    const incomeCategories = app.db.prepare(INCOME_CATEGORIES_ORDERED).all(workspaceId) as IncomeCategoryRow[];
    return {
      workspaceId,
      workspace,
      categories,
      tags: tags.map(tagJson),
      expenses: expenses.map(expenseJson),
      expensesSince,
      olderExpenses: older.count + rows.length - expenses.length,
      incomeCategories: incomeCategories.map(incomeCategoryJson),
      incomes: incomes.map(incomeJson),
      goal,
      places,
      placeAmounts,
      ...holdings,
      currencies: currencyList(),
      placeCoins: catalogue?.current ?? fallbackCoins(coins.keys()),
      rates,
      timeZone,
      // Итоги по умолчанию показываются в валюте пространства; поле оставлено под именем, которое знают старые кэши.
      defaultAnalyticsCurrency: workspace.currency,
      settings,
      serverTime: new Date().toISOString()
    };
  });
}

async function registerUpgradeRequiredRoutes(app: FastifyInstance): Promise<void> {
  const handler = async (_request: unknown, reply: import("fastify").FastifyReply) => reply.code(410)
    .send(jsonError("UPGRADE_REQUIRED", "This API version is no longer supported"));
  const routes: Array<{ method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE"; url: string }> = [
    { method: "GET", url: "/api/bootstrap" },
    { method: "GET", url: "/api/expenses" },
    { method: "GET", url: "/api/expenses/:id" },
    { method: "POST", url: "/api/expenses" },
    { method: "PATCH", url: "/api/expenses/:id" },
    { method: "DELETE", url: "/api/expenses/:id" },
    { method: "GET", url: "/api/categories" },
    { method: "POST", url: "/api/categories" },
    { method: "PATCH", url: "/api/categories/:id" },
    { method: "DELETE", url: "/api/categories/:id" },
    { method: "PUT", url: "/api/categories/order" },
    { method: "GET", url: "/api/analytics" },
    { method: "POST", url: "/api/sync" }
  ];
  for (const route of routes) app.route({ ...route, onSend: noStore, handler });
}

export async function registerTenantDomainRoutes(app: FastifyInstance): Promise<void> {
  await registerBootstrapRoute(app);
  await registerCategoryRoutes(app);
  await registerTagRoutes(app);
  await registerPlaceRoutes(app);
  await registerPositionRoutes(app);
  await registerGoalRoutes(app);
  await registerExpenseRoutes(app);
  await registerIncomeRoutes(app);
  await registerAnalyticsRoutes(app);
  await registerSyncRoutes(app);
  await registerRateRoutes(app);
  await registerUpgradeRequiredRoutes(app);
}
