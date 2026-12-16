import { countsInTotals } from './debts.js'
import { monthDateRange } from './dates.js'

type Income = { amountMinor: number; currency: string; categoryId: string; occurredAt: string; deletedAt: string | null }
export type RecurringIncome = Pick<Income, 'categoryId' | 'amountMinor' | 'currency'> & { day: number }

/** Два месяца перед month (YYYY-MM) определяют повторение. Сумма, валюта и число — последнего поступления. */
export function recurringForMonth(month: string, incomes: readonly Income[], dateOf: (value: string) => string): RecurringIncome[] {
  const first = monthDateRange(`${month}-01`, -2).from
  const previous = monthDateRange(`${month}-01`, -1).from
  const lastDay = Number(monthDateRange(`${month}-01`).to.slice(8))
  const earlier = new Set<string>()
  const latest = new Map<string, Income>()
  for (const income of incomes) {
    if (!countsInTotals(income) || income.deletedAt) continue
    const date = dateOf(income.occurredAt)
    if (date < first || date >= `${month}-01`) continue
    if (date < previous) earlier.add(income.categoryId)
    else {
      const known = latest.get(income.categoryId)
      if (!known || Date.parse(income.occurredAt) > Date.parse(known.occurredAt)) latest.set(income.categoryId, income)
    }
  }
  return [...latest.values()].filter(({ categoryId }) => earlier.has(categoryId)).map(({ categoryId, amountMinor, currency, occurredAt }) => ({
    categoryId, amountMinor, currency, day: Math.min(lastDay, Number(dateOf(occurredAt).slice(8))),
  }))
}
