import { balanceConverter, phoneBalance } from './balance'
import type { Income, WorkspaceBootstrap } from './types'
import { localDateKey, monthDateRange } from './utils'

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

function expectedThisMonth(month: string, incomes: readonly Income[], timeZone: string) {
  const recorded = new Set(incomes.filter((income) => !income.deletedAt && localDateKey(income.occurredAt, timeZone).slice(0, 7) === month)
    .map((income) => income.categoryId))
  return recurringIncomes(month, incomes, timeZone).filter(({ categoryId }) => !recorded.has(categoryId))
}

type GoalSource = Pick<WorkspaceBootstrap, 'goal' | 'rates' | 'currencies'>
type GoalAmount = { currency: string; amountMinor: number }

/** Последняя действующая строка. Если перевести нельзя, сохраняем исходную валюту для показа. */
export function goalFor(month: string, source: GoalSource, target: string, today: string): GoalAmount | null {
  let plan
  for (const row of source.goal?.plans ?? []) {
    if (row.fromMonth <= month && (!plan || row.fromMonth > plan.fromMonth)) plan = row
  }
  if (plan?.amountMinor == null) return null
  const original = { amountMinor: plan.amountMinor, currency: plan.currency }
  if (plan.currency === target) return original
  const day = month < today.slice(0, 7) ? monthDateRange(`${month}-01`).to : today
  const amountMinor = balanceConverter(source, target)(original, day)
  return amountMinor === undefined ? original : { currency: target, amountMinor }
}

export type GoalMonth = {
  month: string
  closed: boolean
  currency: string
  goal: GoalAmount | null
  /** Нет доходов или не все записи удалось пересчитать. */
  leftMinor: number | null
}

export function leftFor({ incomeMinor, expenseMinor }: { incomeMinor: number; expenseMinor: number }) {
  return incomeMinor - expenseMinor
}

/** Только окно телефона, даже когда в «Истории» уже догружены более старые записи. */
export function goalMonths(source: GoalSource & Pick<WorkspaceBootstrap, 'expenses' | 'incomes' | 'incomeCategories'>,
  currency: string, today: string, timeZone: string): GoalMonth[] {
  const current = today.slice(0, 7)
  const incomes = source.incomes ?? []
  const incomeCategories = source.incomeCategories ?? []
  const period = { from: `${current}-01`, to: today, seriesFrom: monthDateRange(today, -12).from }
  const { data, incomplete } = phoneBalance({ ...source, incomes, incomeCategories }, currency, period, timeZone)
  // Ожидаемое учитываем только для цели идущего месяца. В записанный «Итог» оно не попадает.
  const convert = balanceConverter(source, currency)
  let expected = 0
  for (const income of expectedThisMonth(current, incomes, timeZone)) {
    if (incomeCategories.some((item) => item.id === income.categoryId && item.archivedAt)) continue
    const amount = convert(income, today)
    if (amount === undefined) incomplete.add(current)
    else expected += amount
  }
  return data.months.map(({ month, incomeMinor, expenseMinor }) => {
    const closed = month < current
    const received = incomeMinor + (closed ? 0 : expected)
    return {
      month, closed, currency, goal: goalFor(month, source, currency, today),
      leftMinor: received && !incomplete.has(month) ? leftFor({ incomeMinor: received, expenseMinor }) : null,
    }
  })
}

/** null — сравнивать пока нельзя. Сумма и остаток в одной валюте, до округления для экрана. */
export function goalShortfall({ closed, goal, currency, leftMinor }: GoalMonth) {
  if (!closed || !goal || goal.currency !== currency || leftMinor === null) return null
  return Math.max(0, goal.amountMinor - leftMinor)
}

export function goalReached(month: GoalMonth) {
  return goalShortfall(month) === 0
}

export function goalScore(months: GoalMonth[], through: string) {
  const comparable = months.filter((item) => item.month <= through && goalShortfall(item) !== null).slice(-6)
  return { reached: comparable.filter(goalReached).length, total: comparable.length }
}

/** Проверка новой суммы не зависит от прежних целей. */
export function checkGoal(amountMinor: number, months: GoalMonth[]) {
  const recent = months.filter((item) => item.closed && item.leftMinor !== null).slice(-6)
  const results = recent.map(({ month, leftMinor }) => ({ month, leftMinor: leftMinor!, reached: leftMinor! >= amountMinor }))
  return { results, reached: results.filter((item) => item.reached).length, total: results.length }
}
