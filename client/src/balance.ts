import type { AnalyticsPeriod, BalanceData, Currency, Expense, Income, IncomeCategory, RateSnapshot } from './types'
import { convertExpense, hasRate, localDateKey, monthDateRange } from './utils'

/*
 * «Итог»: сколько пришло, сколько ушло и что осталось. Доходы и траты живут каждый в своём списке и встречаются только
 * здесь. Доход приходит раз в месяц, поэтому итог — помесячный: за неделю он считается за её месяц, а свои даты — как
 * есть. Рядом — шесть месяцев до него, чтобы было с чем сравнить.
 */

export const BALANCE_MONTHS = 6

export type BalancePeriod = { from: string; to: string; seriesFrom: string; kind: 'month' | 'range' }

/**
 * Период итога по периоду аналитики: для недели и месяца — месяц, в котором кончается выбранный период, по сегодняшний
 * день; для своих дат — сами даты. `to` уже не дальше сегодняшнего дня.
 */
export function balancePeriod(period: AnalyticsPeriod, from: string, to: string, today: string): BalancePeriod {
  const month = monthDateRange(to)
  const start = period === 'range' ? from : month.from
  const end = period === 'range' ? to : month.to < today ? month.to : today
  // Сервер принимает ряд, только если он начинается не позже самого периода.
  const series = monthDateRange(end, 1 - BALANCE_MONTHS).from
  return { from: start, to: end, seriesFrom: series < start ? series : start, kind: period === 'range' ? 'range' : 'month' }
}

export type BalanceSource = { expenses: Expense[]; incomes: Income[]; incomeCategories: IncomeCategory[]; currencies: Currency[]; rates: RateSnapshot }

/** Месяцы ряда, «2026-06», от первого до последнего включительно. */
export function balanceMonths(seriesFrom: string, to: string) {
  const months: string[] = []
  for (let month = seriesFrom.slice(0, 7); month <= to.slice(0, 7); month = monthDateRange(`${month}-01`, 1).from.slice(0, 7)) months.push(month)
  return months
}

/**
 * Тот же итог, что считает сервер, — по записям на телефоне и курсам дня: его видно сразу и без сети. Каждая запись
 * округляется до копеек отдельно, как в аналитике трат, чтобы «Ушло» совпало с её суммой.
 */
export function fallbackBalance(source: BalanceSource, target: string, period: Pick<BalancePeriod, 'from' | 'to' | 'seriesFrom'>, timeZone?: string): BalanceData {
  const decimals = source.currencies.find((currency) => currency.code === target)?.decimals ?? 2
  const months = balanceMonths(period.seriesFrom, period.to)
  const series = new Map(months.map((month) => [month, { month, incomeMinor: 0, expenseMinor: 0 }]))
  const missing = new Set<string>()
  const byCategory = new Map<string, { amountMinor: number; count: number }>()
  let incomeMinor = 0, incomeCount = 0, expenseMinor = 0, expenseCount = 0
  const convert = (record: Expense | Income, date: string) => {
    if (!hasRate(source.rates, record.currency, target, date)) { missing.add(record.currency); return undefined }
    return Math.round(convertExpense(record, target, source.currencies, source.rates) * 10 ** decimals)
  }
  // Счётчики — все записи периода, как у сервера; в суммы идут только те, что удалось перевести.
  for (const expense of source.expenses) {
    if (expense.deletedAt || expense.voidedAt) continue
    const date = localDateKey(expense.occurredAt, timeZone)
    if (date < period.seriesFrom || date > period.to) continue
    if (date >= period.from) expenseCount++
    const amount = convert(expense, date)
    if (amount === undefined) continue
    series.get(date.slice(0, 7))!.expenseMinor += amount
    if (date >= period.from) expenseMinor += amount
  }
  for (const income of source.incomes) {
    if (income.deletedAt) continue
    const date = localDateKey(income.occurredAt, timeZone)
    if (date < period.seriesFrom || date > period.to) continue
    const amount = convert(income, date)
    if (amount !== undefined) series.get(date.slice(0, 7))!.incomeMinor += amount
    if (date < period.from) continue
    incomeCount++
    const point = byCategory.get(income.categoryId) ?? { amountMinor: 0, count: 0 }
    point.count++
    if (amount !== undefined) { incomeMinor += amount; point.amountMinor += amount }
    byCategory.set(income.categoryId, point)
  }
  const categories = new Map(source.incomeCategories.map((category) => [category.id, category]))
  return {
    currency: target,
    timeZone: timeZone ?? '',
    from: period.from,
    to: period.to,
    seriesFrom: period.seriesFrom,
    incomeMinor,
    incomeCount,
    expenseMinor,
    expenseCount,
    missingCurrencies: [...missing],
    months: [...series.values()],
    incomeCategories: [...byCategory].map(([categoryId, point]) => {
      const category = categories.get(categoryId)
      return { categoryId, name: category?.name ?? '', color: category?.color ?? null, emoji: category?.emoji ?? null, ...point }
    }).sort((left, right) => right.amountMinor - left.amountMinor),
  }
}

const MONTHS = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь']
const SHORT_MONTHS = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек']

/** «За ноябрь», а для прошлого года — «За ноябрь 2025». Свои даты — «За выбранные дни». */
export function balanceCaption(period: Pick<BalancePeriod, 'from' | 'kind'>, today: string) {
  if (period.kind === 'range') return 'За выбранные дни'
  const name = MONTHS[Number(period.from.slice(5, 7)) - 1]
  return `За ${name}${period.from.slice(0, 4) === today.slice(0, 4) ? '' : ` ${period.from.slice(0, 4)}`}`
}

export const shortMonth = (month: string) => SHORT_MONTHS[Number(month.slice(5, 7)) - 1]!

/** «2026-11» → «ноябрь». */
export const monthName = (month: string) => MONTHS[Number(month.slice(5, 7)) - 1]!
