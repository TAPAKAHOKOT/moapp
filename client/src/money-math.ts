import type { Income } from './types'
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
  const recorded = new Set(incomes.filter((income) => !income.deletedAt && localDateKey(income.occurredAt, timeZone).slice(0, 7) === month)
    .map((income) => income.categoryId))
  return recurringIncomes(month, incomes, timeZone).filter(({ categoryId }) => !recorded.has(categoryId))
}
