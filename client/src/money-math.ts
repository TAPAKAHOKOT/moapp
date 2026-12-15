import { BALANCE_MONTHS, balanceConverter, balanceMonths, phoneBalance } from './balance'
import type { BalanceSource } from './balance'
import type { BalanceData, BalanceSplit, Category, Income, IncomeCategory, IncomeMonth, IncomeSource, PlaceData, PlacePosition, PositionDay, RateSnapshot, WorkspaceBootstrap } from './types'
import { localDateKey, monthDateRange, rateToRsd, shiftDateKey } from './utils'

type RecurringIncome = Pick<Income, 'categoryId' | 'amountMinor' | 'currency'> & { day: number }

/** Два месяца перед month (YYYY-MM) определяют повторение. Сумма, валюта и число — последнего поступления. */
export function recurringIncomes(month: string, incomes: readonly Income[], timeZone: string): RecurringIncome[] {
  const first = monthDateRange(`${month}-01`, -2).from
  const previous = monthDateRange(`${month}-01`, -1).from
  const lastDay = Number(monthDateRange(`${month}-01`).to.slice(8))
  const earlier = new Set<string>()
  const latest = new Map<string, Income>()
  for (const income of incomes) {
    if (income.deletedAt) continue
    const date = localDateKey(income.occurredAt, timeZone)
    if (date < first || date >= `${month}-01`) continue
    if (date < previous) earlier.add(income.categoryId)
    else {
      const known = latest.get(income.categoryId)
      if (!known || Date.parse(income.occurredAt) > Date.parse(known.occurredAt)) latest.set(income.categoryId, income)
    }
  }
  return [...latest.values()].filter(({ categoryId }) => earlier.has(categoryId)).map(({ categoryId, amountMinor, currency, occurredAt }) => ({
    categoryId, amountMinor, currency, day: Math.min(lastDay, Number(localDateKey(occurredAt, timeZone).slice(8))),
  }))
}

/** Ждём только в идущем месяце. Даже частичная или будущая запись этого месяца уже заменяет ожидание. */
export function expectedIncomes(month: string, now: Date, incomes: readonly Income[], timeZone: string): RecurringIncome[] {
  if (localDateKey(now, timeZone).slice(0, 7) !== month) return []
  return expectedThisMonth(month, incomes, timeZone)
}

function expectedThisMonth(month: string, incomes: readonly Income[], timeZone: string, categories: IncomeCategory[] = []) {
  const recorded = new Set(incomes.filter((income) => !income.deletedAt && localDateKey(income.occurredAt, timeZone).slice(0, 7) === month)
    .map((income) => income.categoryId))
  return recurringIncomes(month, incomes, timeZone).filter(({ categoryId }) => !recorded.has(categoryId)
    && !categories.some((item) => item.id === categoryId && item.archivedAt))
}

type GoalSource = Pick<WorkspaceBootstrap, 'goal' | 'rates' | 'currencies'>
type MonthRecords = Pick<WorkspaceBootstrap, 'expenses' | 'incomes' | 'incomeCategories' | 'rates' | 'currencies'>
type GoalHistory = GoalSource & MonthRecords
type GoalAmount = { currency: string; amountMinor: number }

/** Общая сумма нужна и при своей цели — для поля «каждый месяц» и кнопки сброса. */
export function sharedGoalFor(month: string, source: GoalSource, target: string, today: string): GoalAmount | null {
  let plan
  for (const row of source.goal?.plans ?? []) {
    if (row.fromMonth <= month && (!plan || row.fromMonth > plan.fromMonth)) plan = row
  }
  if (plan?.amountMinor == null) return null
  return convertGoal({ amountMinor: plan.amountMinor, currency: plan.currency }, month, source, target, today)
}

export function goalFor(month: string, source: GoalSource, target: string, today: string): GoalAmount | null {
  const own = source.goal?.months?.find((item) => item.month === month)
  return own ? convertGoal(own, month, source, target, today) : sharedGoalFor(month, source, target, today)
}

/** Если перевести нельзя, сохраняем исходную валюту для показа. */
function convertGoal({ currency, amountMinor: amount }: GoalAmount, month: string, source: GoalSource, target: string, today: string) {
  const original = { currency, amountMinor: amount }
  if (currency === target) return original
  const day = month < today.slice(0, 7) ? monthDateRange(`${month}-01`).to : today
  const amountMinor = balanceConverter(source, target)(original, day)
  return amountMinor === undefined ? original : { currency: target, amountMinor }
}

export type GoalMonth = {
  month: string
  closed: boolean
  currency: string
  goal: GoalAmount | null
  /** Для расчёта цели учитываем и ожидаемые поступления. */
  incomeMinor: number | null
  /** Нет доходов или не все записи удалось пересчитать. */
  leftMinor: number | null
  /** «Отложили» в списке — только по записям, как в «Итоге». */
  recordedLeftMinor: number | null
}

export function leftFor({ incomeMinor, expenseMinor }: { incomeMinor: number; expenseMinor: number }) {
  return incomeMinor - expenseMinor
}

/** Только окно телефона, даже когда в «Истории» уже догружены более старые записи. */
export function goalMonths(source: GoalHistory, currency: string, today: string, timeZone: string, readMonth = monthFacts): GoalMonth[] {
  const current = today.slice(0, 7)
  const { data, incomplete, income } = readMonth(source, currency, today, timeZone)
  const recordedLeftMinor = data.incomeCount > 0 && !incomplete.has(current) ? leftFor(data) : null
  return data.months.map(({ month, incomeMinor, expenseMinor }) => {
    const closed = month < current
    // Ожидаемое входит только в цель идущего месяца. Записанный «Итог» от него не зависит.
    const received = incomplete.has(month) ? null : closed ? incomeMinor : income?.incomeMinor ?? null
    const leftMinor = received ? leftFor({ incomeMinor: received, expenseMinor }) : null
    return {
      month, closed, currency, goal: goalFor(month, source, currency, today),
      incomeMinor: received,
      leftMinor, recordedLeftMinor: closed ? leftMinor : recordedLeftMinor,
    }
  })
}

function recordedMonths(incomes: Income[] | undefined, timeZone: string) {
  return new Set(incomes?.filter((item) => !item.deletedAt)
    .map((item) => localDateKey(item.occurredAt, timeZone).slice(0, 7)))
}

/** Прошлые с доходами (даже если не хватило курса), текущий и ещё год вперёд. */
export function monthsList(source: GoalHistory, currency: string, today: string, timeZone: string, readMonth = monthFacts) {
  const recorded = recordedMonths(source.incomes, timeZone)
  const months = goalMonths(source, currency, today, timeZone, readMonth).filter((item) => !item.closed || recorded.has(item.month))
  for (let offset = 1; offset <= 12; offset++) {
    const month = monthDateRange(today, offset).from.slice(0, 7)
    months.push({ month, closed: false, currency, goal: goalFor(month, source, currency, today), incomeMinor: null, leftMinor: null, recordedLeftMinor: null })
  }
  const own = new Set(source.goal?.months?.map((item) => item.month))
  return months.map((item) => ({ ...item, own: own.has(item.month) }))
}

export function roundHundreds(amountMinor: number, scale: number) {
  const step = 100 * scale
  return Math.round(amountMinor / step) * step
}

/** Для прикидки округляем среднее до сотен, а лучший месяц показываем точно. */
export function goalEstimate(months: GoalMonth[], scale: number) {
  const history = months.filter((item) => item.closed && item.leftMinor !== null).slice(-12)
  if (history.length < 3) return null
  const total = history.reduce((sum, item) => sum + item.leftMinor!, 0)
  const best = history.reduce((a, b) => a.leftMinor! >= b.leftMinor! ? a : b)
  return { averageMinor: roundHundreds(total / history.length, scale), bestMinor: best.leftMinor!, month: best.month }
}

type GoalComparison = Pick<GoalMonth, 'closed' | 'goal' | 'currency' | 'leftMinor'>

/** null — сравнивать пока нельзя. Сумма и остаток в одной валюте, до округления для экрана. */
export function goalShortfall({ closed, goal, currency, leftMinor }: GoalComparison) {
  if (!closed || !goal || goal.currency !== currency || leftMinor === null) return null
  return Math.max(0, goal.amountMinor - leftMinor)
}

export function goalReached(month: GoalComparison) {
  return goalShortfall(month) === 0
}

export function goalScore(months: GoalMonth[], through: string) {
  const comparable = months.filter((item) => item.month <= through && goalShortfall(item) !== null).slice(-6)
  return { reached: comparable.filter(goalReached).length, total: comparable.length }
}

/** Ряд за закрытый год от /analytics/balance или с телефона. Траты месяцев без дохода не входят даже в сумму. */
export function yearSavings(data: BalanceData | Pick<BalanceData, 'currency' | 'timeZone'>, source: GoalHistory, today: string, readMonth = monthFacts) {
  const { currency, timeZone } = data
  const current = today.slice(0, 7)
  const scale = 10 ** (source.currencies.find((item) => item.code === currency)?.decimals ?? 2)
  let series: BalanceData['months']
  let missing = false
  // Пока ответа нет или в нём пропущены курсы, используем те же 12 закрытых месяцев, что и для цели.
  // Только у телефона есть разбивка пропусков по месяцам. Трата без курса в месяце без доходов не мешает.
  if (!('months' in data) || data.missingCurrencies.length) {
    const phone = readMonth(source, currency, today, timeZone)
    series = phone.data.months.filter((item) => item.month < current && phone.incomeMonths.has(item.month))
    missing = series.some((item) => phone.incomplete.has(item.month))
  } else {
    series = data.months.filter((item) => item.incomeMinor > 0)
    if (data.incomeCount > series.length && series.length < data.months.length) {
      // Маленькое поступление при переводе могло округлиться до нуля. Это всё равно месяц с доходом.
      const convert = balanceConverter(source, currency)
      const tiny = source.incomes?.filter((item) => item.currency !== currency && convert(item, localDateKey(item.occurredAt, timeZone)) === 0)
      const rounded = recordedMonths(tiny, timeZone)
      series = data.months.filter((item) => item.incomeMinor > 0 || rounded.has(item.month))
    }
  }
  const months = series.map((item) => {
    const leftMinor = leftFor(item)
    const goal = goalFor(item.month, source, currency, today)
    const goalMinor = goal?.currency === currency ? goal.amountMinor : null
    const reached = goalReached({ closed: true, goal, currency, leftMinor })
    return { month: item.month, leftMinor, goal, goalMinor, reached }
  })
  const totalMinor = months.reduce((sum, item) => sum + item.leftMinor, 0)
  return {
    months, totalMinor, scale, missing,
    onlyCurrent: !months.length && recordedMonths(source.incomes, timeZone).has(current),
    averageMinor: months.length ? roundHundreds(totalMinor / months.length, scale) : 0,
    withGoal: months.filter((item) => item.goal).length,
    reached: months.filter((item) => item.reached).length,
  }
}

/** Проверка новой суммы не зависит от прежних целей. */
export function checkGoal(amountMinor: number, months: GoalMonth[]) {
  const recent = months.filter((item) => item.closed && item.leftMinor !== null).slice(-6)
  const results = recent.map(({ month, leftMinor }) => ({ month, leftMinor: leftMinor!, reached: leftMinor! >= amountMinor }))
  return { results, reached: results.filter((item) => item.reached).length, total: results.length }
}

/** Все записанные доходы есть на телефоне. Граница и курсы дня те же, что у «Итога». */
export function incomeSourcesByMonth(source: Pick<BalanceSource, 'incomes' | 'currencies' | 'rates'>, target: string, to: string, timeZone: string): IncomeMonth[] {
  const from = monthDateRange(to, 1 - BALANCE_MONTHS).from
  const months = new Map(balanceMonths(from, to).map((month) => [month, new Map<string, IncomeSource>()]))
  const convert = balanceConverter(source, target)
  for (const income of source.incomes) {
    if (income.deletedAt) continue
    const date = localDateKey(income.occurredAt, timeZone)
    if (date < from || date > to) continue
    const group = months.get(date.slice(0, 7))!
    const { categoryId } = income
    const item = group.get(categoryId) ?? { categoryId, lastDay: 0, amountMinor: 0 }
    item.lastDay = Math.max(item.lastDay, Number(date.slice(8)))
    const amount = convert(income, date)
    if (amount === undefined) item.missingRate = true
    else item.amountMinor += amount
    group.set(categoryId, item)
  }
  return [...months].map(([month, group]) => ({
    month, sources: [...group.values()].sort((a, b) => a.categoryId.localeCompare(b.categoryId)),
  }))
}

/** Один порядок источников для строк и всех столбиков. Среднее округляется один раз, до сотен единиц валюты. */
export function incomeBreakdown(series: IncomeMonth[], categories: IncomeCategory[], decimals: number) {
  const byId = new Map(categories.map((category) => [category.id, category]))
  const months = series.map(({ month, sources }) => ({
    month, sources: new Map(sources.map((item) => [item.categoryId, item])),
    totalMinor: sources.reduce((sum, item) => sum + item.amountMinor, 0),
  }))
  const paid = months.filter(({ sources }) => sources.size)
  const total = paid.reduce((sum, item) => sum + item.totalMinor, 0)
  const average = paid.length ? Math.round(total / (paid.length * 10 ** decimals * 100)) * 100 : 0
  const ids = new Set(paid.flatMap(({ sources }) => [...sources.keys()]))
  const rows = [...ids].map((id) => {
    const category = byId.get(id)
    const current = months.at(-1)?.sources.get(id)
    // Как у recurringIncomes, два предшествующих месяца определяют повторение.
    // Здесь показываем день фактического поступления в выбранном месяце.
    const recurring = months.at(-2)?.sources.has(id) && months.at(-3)?.sources.has(id)
    return {
      id, name: category?.name ?? 'Скрытая категория', color: category?.color,
      order: category?.sortOrder ?? Infinity, current, day: recurring ? current?.lastDay : undefined,
    }
  }).sort((a, b) => a.order - b.order)
  return { rows, months, average, missingRate: series.some(({ sources }) => sources.some((item) => item.missingRate)) }
}

type SpendingHistory = Map<string, number | null>

function spendingFacts(today: string) {
  const from = today.slice(0, 8) + '01'
  const first = Number(today.slice(8)) <= 7 ? shiftDateKey(today, -28) : from
  const byCategory = new Map<string, SpendingHistory>()
  const recent = new Map<string, Map<string, { amount: number; missing: boolean }>>()
  const add = ({ categoryId }: { categoryId: string }, date: string, amount: number | undefined) => {
    const month = date.slice(0, 7)
    const history = byCategory.get(categoryId) ?? new Map<string, number | null>()
    const previous = history.get(month)
    history.set(month, previous === null || amount === undefined ? null : (previous ?? 0) + amount)
    byCategory.set(categoryId, history)
    if (date < first) return
    const days = recent.get(categoryId) ?? new Map<string, { amount: number; missing: boolean }>()
    const day = days.get(date) ?? { amount: 0, missing: false }
    if (amount === undefined) day.missing = true
    else day.amount += amount
    days.set(date, day)
    recent.set(categoryId, days)
  }
  return { byCategory, recent, add }
}

/** За один проход по расходам получаем «Итог» по месяцам, историю категорий и дни для темпа.
 * Цель и обязательные категории применяются позже, их правка не меняет исходные суммы. */
function monthFacts(source: MonthRecords, currency: string, today: string, timeZone: string, closed = false) {
  const from = today.slice(0, 8) + '01'
  const period = { from, to: today, seriesFrom: monthDateRange(today, -12).from }
  const records = {
    expenses: source.expenses, currencies: source.currencies, rates: source.rates,
    incomes: source.incomes ?? [], incomeCategories: source.incomeCategories ?? [],
  }
  const { byCategory, recent, add } = spendingFacts(today)
  const balance = phoneBalance(records, currency, period, timeZone, add)
  const income = closed ? recordedIncome(balance.incomplete.has(today.slice(0, 7)) ? null : balance.data.incomeMinor)
    : monthIncome(source, currency, today, timeZone)
  return { ...balance, byCategory, recent, income }
}

function recordedIncome(incomeMinor: number | null) {
  return incomeMinor === null ? null : { incomeMinor, receivedMinor: incomeMinor, expectedDays: [], receivedDay: undefined, scheduledDay: undefined }
}

function remoteFacts(to: string, split: BalanceSplit) {
  const { byCategory, recent, add } = spendingFacts(to)
  for (const item of split.expenses) add(item, item.date, item.amountMinor ?? undefined)
  return { byCategory, recent, income: recordedIncome(split.incomeMinor) }
}

type MonthFacts = ReturnType<typeof monthFacts>

// Только для неизменяемых снимков экранов. Старый список расходов не удерживаем.
// Для валюты пространства и личной валюты отчёта нужны независимые суммы.
const monthCache = new WeakMap<MonthRecords['expenses'], {
  incomes: MonthRecords['incomes']; incomeCategories: MonthRecords['incomeCategories']
  currencies: MonthRecords['currencies']; rates: MonthRecords['rates']
  today: string; timeZone: string; results: Map<string, MonthFacts>
}>()

export function sharedMonth(source: MonthRecords, currency: string, today: string, timeZone: string) {
  const { expenses, incomes, incomeCategories, currencies, rates } = source
  let cache = monthCache.get(expenses)
  if (!cache || cache.incomes !== incomes || cache.incomeCategories !== incomeCategories
    || cache.currencies !== currencies || cache.rates !== rates || cache.today !== today || cache.timeZone !== timeZone) {
    cache = { incomes, incomeCategories, currencies, rates, today, timeZone, results: new Map() }
    monthCache.set(expenses, cache)
  }
  const hit = cache.results.get(currency)
  if (hit) return hit
  const facts = monthFacts(source, currency, today, timeZone)
  if (cache.results.size === 2) cache.results.delete(cache.results.keys().next().value!)
  cache.results.set(currency, facts)
  return facts
}

export function spendingByCategory(source: MonthRecords, currency: string, today: string, timeZone: string, readMonth = monthFacts) {
  return readMonth(source, currency, today, timeZone).byCategory
}

const AVERAGE_MONTHS = 3
function spendingMonths(month: string, history: SpendingHistory) {
  return [...history.keys()].filter((key) => key < month).sort().slice(-AVERAGE_MONTHS)
}

/** От старого месяца к новому веса растут от 1 до 3. Месяцы без трат пропускаем. */
export function averageSpending(month: string, history?: SpendingHistory) {
  if (!history) return undefined
  const recent = spendingMonths(month, history)
  if (!recent.length) return undefined
  let sum = 0, weights = 0
  for (const [index, key] of recent.entries()) {
    const amount = history.get(key)
    if (amount == null) return null
    const weight = index + 1
    sum += amount * weight
    weights += weight
  }
  return sum / weights
}

/** Первая трата месяца заменяет оценку своей категории. Ноль после пересчёта валюты тоже факт. */
export function obligatoryPlan(month: string, spending: Map<string, SpendingHistory>, categories: Category[]) {
  let total = 0
  for (const category of categories) {
    if (!category.obligatory || category.archivedAt) continue
    const history = spending.get(category.id)
    const amount = history?.has(month) ? history.get(month) : averageSpending(month, history)
    if (amount === null) return null
    total += amount ?? 0
  }
  return total
}

/** На все остальные траты месяца, включая уже оплаченные. */
export function forOtherSpending({ incomeMinor, goal, currency }: Pick<GoalMonth, 'incomeMinor' | 'goal' | 'currency'>, obligatoryMinor: number | null) {
  if (!incomeMinor || !goal || goal.currency !== currency || obligatoryMinor === null) return null
  return incomeMinor - obligatoryMinor - goal.amountMinor
}

/** От 1-го числа. В факте видны и сегодняшние траты. Оставшуюся сумму делим с сегодняшнего дня. */
export function monthWeeks(daily: number[], elapsed: number, remainingMinor: number | null, stepMinor: number) {
  const weeks = []
  const days = daily.length - elapsed
  for (let start = 0; start < daily.length; start += 7) {
    const end = Math.min(start + 7, daily.length)
    const ahead = end - Math.max(start, elapsed)
    const spentMinor = daily.slice(start, Math.min(end, elapsed + 1)).reduce((sum, amount) => sum + amount, 0)
    weeks.push({
      from: start + 1, to: end, current: start <= elapsed && elapsed < end,
      spentMinor, availableMinor: ahead > 0 && remainingMinor !== null && remainingMinor >= 0 ? roundWeek(remainingMinor * ahead / days, stepMinor) : null,
    })
  }
  return weeks
}

function roundWeek(minor: number, step: number) {
  return Math.round(minor / step) * step
}

type MonthSource = GoalHistory & Pick<WorkspaceBootstrap, 'categories' | 'olderExpenses' | 'expensesSince'>

function monthIncome(source: MonthRecords, currency: string, today: string, timeZone: string) {
  const month = today.slice(0, 7)
  const convert = balanceConverter(source, currency)
  const incomes = source.incomes ?? []
  const expected = expectedThisMonth(month, incomes, timeZone, source.incomeCategories)
  const received = new Set<number>()
  let receivedMinor = 0
  let scheduledDay: number | undefined
  for (const item of incomes) {
    if (item.deletedAt) continue
    const date = localDateKey(item.occurredAt, timeZone)
    if (!date.startsWith(month)) continue
    const day = Number(date.slice(8))
    // Запись уже заменила ожидание, но до её дня не нужны ни сумма, ни курс.
    if (date > today) {
      if (!scheduledDay || day < scheduledDay) scheduledDay = day
      continue
    }
    const amount = convert(item, date)
    if (amount === undefined) return null
    receivedMinor += amount
    received.add(day)
  }
  let incomeMinor = receivedMinor
  for (const item of expected) {
    const amount = convert(item, today)
    if (amount === undefined) return null
    incomeMinor += amount
  }
  return {
    incomeMinor, receivedMinor, scheduledDay, receivedDay: received.size === 1 ? [...received][0] : undefined,
    expectedDays: expected.map((item) => item.day),
  }
}

function monthSpending(source: MonthSource, currency: string, today: string, facts: Pick<MonthFacts, 'byCategory' | 'recent'>,
  obligatory: Set<string>, actualOnly: boolean) {
  const month = today.slice(0, 7)
  let paidMinor = 0
  for (const id of obligatory) {
    const paid = facts.byCategory.get(id)?.get(month)
    if (paid === null) return null
    paidMinor += paid ?? 0
  }
  // Для факта за месяц без цели история оплат и её курсы не нужны.
  const obligatoryMinor = actualOnly ? paidMinor : obligatoryPlan(month, facts.byCategory, source.categories)
  if (obligatoryMinor === null) return null

  const { from, to } = monthDateRange(today)
  const day = Number(today.slice(8))
  const elapsed = day - 1
  const lastDay = Number(to.slice(8))
  const days = lastDay - elapsed
  const lookback = elapsed < 7 ? 28 : elapsed
  const daily = Array<number>(lastDay).fill(0)
  let spentMinor: number | null = 0
  let previous = 0
  for (const [categoryId, entries] of facts.recent) {
    if (obligatory.has(categoryId)) continue
    for (const [date, { amount, missing }] of entries) {
      if (missing) {
        // Сегодняшние остальные траты нужны для остатка до цели, но не для темпа по вчера.
        if (date < today) return null
        spentMinor = null
      }
      if (date < today) previous += amount
      if (date >= from) {
        if (spentMinor !== null) spentMinor += amount
        daily[Number(date.slice(8)) - 1] += amount
      }
    }
  }

  const scale = 10 ** (source.currencies.find((item) => item.code === currency)?.decimals ?? 2)
  const stepMinor = currency === 'RSD' ? 50 * scale : scale
  return {
    obligatoryMinor, paidMinor, spentMinor, daily, day, days, lastDay, elapsed, scale, stepMinor,
    previous, lookback, previousWeeklyMinor: roundWeek(previous * 7 / lookback, stepMinor),
  }
}

export function currentMonth(source: MonthSource, currency: string, today: string, timeZone: string, readMonth = monthFacts) {
  return monthPlan(source, currency, today, timeZone, today, undefined, readMonth)
}

/** Один расчёт для строки недели, «Темпа», «Итога» и «Обязательных и остальных». */
export function monthPlan(source: MonthSource, currency: string, today: string, timeZone: string, to: string,
  remote?: BalanceSplit, readMonth = monthFacts) {
  const month = to.slice(0, 7)
  const closed = month < today.slice(0, 7)
  const goalSource = remote ? { ...source, rates: { ...source.rates, daily: { [to]: remote.ratesToRsd } } } : source
  const goal = goalFor(month, goalSource, currency, today)
  const obligatory = new Set(source.categories.filter((item) => item.obligatory && !item.archivedAt).map((item) => item.id))
  if (!closed && !goal && !obligatory.size) return null
  const facts = remote ? remoteFacts(to, remote) : readMonth(source, currency, to, timeZone, closed)
  // История нужна только категориям без трат в выбранном месяце.
  const first = closed && !remote && source.olderExpenses && source.expensesSince
  const partialHistory = Boolean(goal && first && monthDateRange(to, -12).from < first
    && [...obligatory].some((id) => {
      const history = facts.byCategory.get(id)
      return !history || (!history.has(month) && spendingMonths(month, history).length < AVERAGE_MONTHS)
    }))
  return {
    month, currency, goal, closed, obligatoryCount: obligatory.size, partialHistory,
    missingMonth: Boolean(first && `${month}-01` < first),
    income: facts.income,
    spending: monthSpending(source, currency, to, facts, obligatory, closed && !goal),
  }
}

type MonthPlan = ReturnType<typeof monthPlan>

/** Без отмеченных категорий у карточки остаётся прежний прогноз по всем тратам. */
export function tempo(plan: MonthPlan) {
  if (!plan?.obligatoryCount) return null
  const { spending, income, goal } = plan
  if (!spending) return { kind: 'rates' } as const
  const { obligatoryMinor, previous, lookback, lastDay, previousWeeklyMinor } = spending
  // Недельная сумма округлена для подписи. В прогноз идёт точная доля за день.
  const forecastMinor = obligatoryMinor + previous * lastDay / lookback
  const savedMinor = income?.incomeMinor ? income.incomeMinor - forecastMinor : null
  return { kind: 'forecast', forecastMinor, obligatoryMinor, previousWeeklyMinor, savedMinor, goal, missingIncomeRate: !income } as const
}

export function weekLine(source: MonthSource, currency: string, today: string, timeZone: string, readMonth = monthFacts) {
  return weekFromMonth(currentMonth(source, currency, today, timeZone, readMonth))
}

/** Условия проверяем по точным остаткам. Округляем только числа для показа. */
export function weekFromMonth(plan: MonthPlan) {
  if (!plan?.goal || plan.closed) return null
  const { month, currency, goal, income, spending, obligatoryCount } = plan
  const missing = { kind: 'rates', month } as const
  if (!income) return missing
  if (!income.incomeMinor) return income.scheduledDay
    ? { kind: 'scheduled', month, scheduledDay: income.scheduledDay } as const
    : { kind: 'income', month } as const
  if (goal.currency !== currency || !spending || spending.spentMinor === null) return missing
  const { obligatoryMinor, spentMinor, daily, day, days, lastDay, elapsed, stepMinor, previousWeeklyMinor } = spending
  const beforeGoalMinor = income.incomeMinor - obligatoryMinor - spentMinor
  const remainingMinor = beforeGoalMinor - goal.amountMinor
  const kind = remainingMinor < 0 ? 'miss' : days < 7 ? 'end' : 'week'
  const available = kind === 'miss' ? beforeGoalMinor : remainingMinor
  const limitMinor = roundWeek(available > 0 && days >= 7 ? available * 7 / days : Math.abs(available), stepMinor)
  return {
    kind, month, day, days, lastDay, currency, ...income, obligatoryMinor, obligatoryCount,
    goalMinor: goal.amountMinor, spentMinor, remainingMinor, beforeGoalMinor, limitMinor,
    previousWeeklyMinor,
    weeks: monthWeeks(daily, elapsed, remainingMinor, stepMinor),
  } as const
}

export type WeekLine = NonNullable<ReturnType<typeof weekLine>>

export function splitFromMonth(plan: MonthPlan) {
  if (!plan || (!plan.closed && !plan.goal)) return null
  if (plan.missingMonth) return { kind: 'missing' } as const
  const { spending, income, currency, goal, obligatoryCount, closed } = plan
  if (!spending || spending.spentMinor === null || (goal && (!income || goal.currency !== currency))) return { kind: 'rates' } as const
  const { paidMinor, obligatoryMinor, spentMinor, daily, elapsed, day, lastDay, scale } = spending
  const partial = plan.partialHistory
  const monthlyMinor = partial || !income ? null : forOtherSpending({ incomeMinor: income.incomeMinor, goal, currency }, obligatoryMinor)
  const line = weekFromMonth(plan)
  const weeks = line && 'weeks' in line ? line.weeks
    : monthWeeks(daily, closed ? lastDay : elapsed, null, spending.stepMinor)
  return {
    kind: 'split', closed, day, scale, obligatoryCount, paidMinor, obligatoryMinor, spentMinor, monthlyMinor, partial, weeks,
    incomeMonth: line?.kind === 'income' ? line.month : null,
    scheduledDay: line?.kind === 'scheduled' ? line.scheduledDay : null,
  } as const
}

// Штуки × цена в масштабе 10¹⁰. До округления даже 10 000 × 10 000 не помещается в безопасное целое Number.
function product(sharesE6: number, priceE4: number) {
  return BigInt(sharesE6) * BigInt(priceE4)
}

// Округляем один раз после сложения, ровно половину — от нуля.
function roundMinor(value: bigint, scale: number, denominator = 1n) {
  const divisor = 10n ** BigInt(10 - scale) * denominator
  return (value + (value < 0n ? -1n : 1n) * (divisor / 2n)) / divisor
}

export function positionMinor(sharesE6: number, priceE4: number, scale: number) {
  return roundMinor(product(sharesE6, priceE4), scale)
}

// В bootstrap пропуски заполнены сервером. В старом кэше у конца месяца может не быть
// своей строки. Для всех валют кошельков действует одно правило, в том числе для акций.
export function placeRate(rates: RateSnapshot, code: string, day: string) {
  if (code === 'RSD') return 1
  const exact = rates.daily?.[day]?.[code]
  if (exact) return exact
  const daily = rates.daily ?? {}
  const dates = Object.keys(daily).filter((date) => daily[date][code])
  if (rates.date && rates.ratesToRsd[code]) dates.push(rates.date)
  dates.sort()
  return rateToRsd(rates, code, dates.filter((date) => date <= day).at(-1) ?? dates[0])
}

/** Концы месяцев считаются отдельно от сравнения: год назад могло быть, например, 15-е. */
export function moneySeries(first: string, today: string, totalOnDay: (day: string) => number) {
  const ends: string[] = []
  for (let offset = -12; offset < 0; offset++) {
    const { to } = monthDateRange(today, offset)
    if (to >= first) ends.push(to)
  }
  if (ends.length < 2) return null
  const yearAgo = monthDateRange(today, -12).from.slice(0, 7) + (today.endsWith('-02-29') ? '-28' : today.slice(7))
  const since = first > yearAgo ? first.slice(0, 7) : null
  const points = [...ends, today].map((day) => ({ day, total: totalOnDay(day) }))
  return { points, since, change: points.at(-1)!.total - totalOnDay(since ? first : yearAgo) }
}

// Сохраняем десятичную запись курса из bootstrap, включая малые курсы вида 1.2e-7.
function decimalRate(rate: number) {
  const [digits, exponent] = rate.toExponential().split('e')
  const integer = digits.replace('.', '')
  return { value: BigInt(integer), power: Number(exponent) - integer.length + 1 }
}

type Valuation = { currency: string; rates?: RateSnapshot }
type PricedRow = {
  position: Pick<PlacePosition, 'currency'>
  current: Pick<PositionDay, 'sharesE6' | 'priceE4'>
  previous?: PositionDay
}

// Сначала складываем произведения в каждой валюте. Затем приводим курсы к общему
// масштабу и делим на курс валюты пространства только при округлении всего кошелька.
export function stockTotals(rows: readonly PricedRow[], day: string, scale: number, { currency, rates }: Valuation) {
  const sums = new Map<string, { total: bigint; change: bigint }>()
  for (const { position, current, previous } of rows) {
    const code = position.currency
    const sum = sums.get(code) ?? { total: 0n, change: 0n }
    sum.total += product(current.sharesE6, current.priceE4)
    if (previous) sum.change += product(previous.sharesE6, current.priceE4 - previous.priceE4)
    sums.set(code, sum)
  }
  const rate = (code: string) => rates ? placeRate(rates, code, day) : 0
  const target = rate(currency)
  const missingRates = new Set<string>()
  let missingChange = false
  const own = sums.get(currency)
  sums.delete(currency)
  const base = decimalRate(target || 1)
  const foreign = []
  let power = base.power
  for (const [code, sum] of sums) {
    if (!sum.total && !sum.change) continue
    const source = rate(code)
    if (!source || !target) {
      // При нуле штук цена может понадобиться только для изменения, сама сумма известна.
      if (sum.total) missingRates.add(source ? currency : code)
      if (sum.change) missingChange = true
      continue
    }
    const quote = decimalRate(source)
    power = Math.min(power, quote.power)
    foreign.push({ ...sum, quote })
  }
  const scaled = (quote: ReturnType<typeof decimalRate>) => quote.value * 10n ** BigInt(quote.power - power)
  const divisor = scaled(base)
  let total = (own?.total ?? 0n) * divisor
  let change = (own?.change ?? 0n) * divisor
  for (const item of foreign) {
    const factor = scaled(item.quote)
    total += item.total * factor
    change += item.change * factor
  }
  return {
    totalMinor: missingRates.size ? null : roundMinor(total, scale, divisor),
    changeMinor: missingChange ? null : roundMinor(change, scale, divisor),
    missingRates: [...missingRates],
  }
}

export type StockRow = { position: PlacePosition; current: PositionDay; previous?: PositionDay }

/** На день d берём последние штуки и цену, для сравнения — последние строго до d.
 * Дата сравнения общая для места: к ней остальные цены переносятся вперёд без изменений.
 * Дата самой суммы учитывает и удаление. Нынешний способ ведения места на историю не влияет. */
export function stocksOnDay({ positions = [], positionDays = [], currency, rates }: PlaceData & Valuation, placeId: string, day: string, scale: number) {
  const own = positions.filter((item) => item.placeId === placeId && item.createdDay <= day)
  const ids = new Set(own.map((item) => item.id))
  const current = new Map<string, PositionDay>()
  const previous = new Map<string, PositionDay>()
  let lastDay = ''
  let previousDay = ''
  for (const entry of positionDays) {
    const id = entry.positionId
    if (!ids.has(id) || entry.day > day) continue
    if (entry.day > lastDay) lastDay = entry.day
    if (entry.day > (current.get(id)?.day ?? '')) current.set(id, entry)
    if (entry.day < day) {
      if (entry.day > previousDay) previousDay = entry.day
      if (entry.day > (previous.get(id)?.day ?? '')) previous.set(id, entry)
    }
  }
  const rows: StockRow[] = []
  for (const position of own) {
    if (position.archivedDay && position.archivedDay <= day) {
      if (position.archivedDay > lastDay) lastDay = position.archivedDay
      continue
    }
    const value = current.get(position.id)
    if (!value) continue
    const before = previous.get(position.id)
    // Привязка может сменить валюту. Старые суммы остаются в валюте своей цены.
    const code = value.currency ?? position.currency
    rows.push({
      position: code === position.currency ? position : { ...position, currency: code },
      current: value, previous: (before?.currency ?? position.currency) === code ? before : undefined,
    })
  }
  rows.sort((a, b) => a.position.sortOrder - b.position.sortOrder)
  return { rows, lastDay, previousDay, ...stockTotals(rows, day, scale, { currency, rates }) }
}
