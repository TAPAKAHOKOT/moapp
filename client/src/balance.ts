import { countsInTotals } from '../../server/src/shared/debts'
import type { BalanceData, Currency, Expense, Income, IncomeCategory, RateSnapshot } from './types'
import { localDateKey, monthDateRange } from './utils'

export const BALANCE_MONTHS = 6

export type BalancePeriod = { from: string; to: string; seriesFrom: string }

/** «Итог» за месяц окончания периода. В идущем месяце считаем по сегодня включительно. */
export function balancePeriod(end: string, today: string): BalancePeriod {
  const month = monthDateRange(end)
  return {
    from: month.from,
    to: month.from <= today && today < month.to ? today : month.to,
    seriesFrom: monthDateRange(end, 1 - BALANCE_MONTHS).from,
  }
}

/** Год всегда заканчивается последним днём прошлого месяца по календарю телефона. */
export function yearPeriod(today: string): BalancePeriod {
  const { from } = monthDateRange(today, -12)
  return { from, seriesFrom: from, to: monthDateRange(today, -1).to }
}

export type BalanceSource = { expenses: Expense[]; incomes: Income[]; incomeCategories: IncomeCategory[]; currencies: Currency[]; rates: RateSnapshot }

/** Месяцы ряда, «2026-06», от первого до последнего включительно. */
export function balanceMonths(seriesFrom: string, to: string) {
  const months: string[] = []
  for (let month = seriesFrom.slice(0, 7); month <= to.slice(0, 7); month = monthDateRange(`${month}-01`, 1).from.slice(0, 7)) months.push(month)
  return months
}

/*
 * Курс валюты в день записи так, как его держит сервер: сколько единиц валюты дают за один евро. В снимке курсы дня —
 * к динару, но динар и евро в нём есть всегда, и курс к евро из них восстанавливается до последнего знака: курсы ЕЦБ —
 * короткие десятичные числа, а пятнадцати значащих цифр хватает, чтобы снять погрешность деления. Курс берётся только
 * из таблицы дня: последний курс (`ratesToRsd`) у каждой валюты свой по дате и к дню записи может не относиться. Нет
 * курса дня — запись не посчитана: с сетью итог считает сервер, без сети он помечен неполным.
 */
function eurRate(rates: RateSnapshot, code: string, date: string): number | undefined {
  if (code === 'EUR') return 1
  const rsdPer = (currency: string) => rates.daily?.[date]?.[currency]
  const rsdPerEur = rsdPer('EUR'), rsdPerUnit = code === 'RSD' ? 1 : rsdPer(code)
  if (!rsdPerEur || !rsdPerUnit) return undefined
  return code === 'RSD' ? rsdPerEur : Number((rsdPerEur / rsdPerUnit).toPrecision(15))
}

/** Одинаковое округление для записи и цели. Отсутствующий курс дня не заменяем сегодняшним. */
export function balanceConverter(source: Pick<BalanceSource, 'rates' | 'currencies'>, target: string) {
  const digits = (code: string) => source.currencies.find((currency) => currency.code === code)?.decimals ?? 2
  const decimals = digits(target)
  return (record: Pick<Income, 'currency' | 'amountMinor'>, date: string) => {
    if (record.currency === target) return record.amountMinor
    const sourceRate = eurRate(source.rates, record.currency, date)
    const targetRate = eurRate(source.rates, target, date)
    if (!sourceRate || !targetRate) return undefined
    return Math.round(record.amountMinor / 10 ** digits(record.currency) / sourceRate * targetRate * 10 ** decimals)
  }
}

/**
 * Тот же итог, что считает сервер, — по записям на телефоне и курсам дня: его видно сразу и без сети. Перевод — тем же
 * действием, что на сервере (/analytics/balance): сумма делится на курс своей валюты к евро, умножается на курс валюты
 * итога и округляется до копеек отдельно для каждой записи. Поэтому суммы совпадают до копейки и на дробных числах,
 * где другой порядок действий сдвигает округление.
 */
export function fallbackBalance(source: BalanceSource, target: string, period: BalancePeriod, timeZone?: string): BalanceData {
  return phoneBalance(source, target, period, timeZone).data
}

export function phoneBalance(source: BalanceSource, target: string, period: BalancePeriod, timeZone?: string,
  onExpense?: (expense: Expense, date: string, amount: number | undefined) => void) {
  const toMinor = balanceConverter(source, target)
  const incomplete = new Set<string>()
  const incomeMonths = new Set<string>()
  const months = balanceMonths(period.seriesFrom, period.to)
  const series = new Map(months.map((month) => [month, { month, incomeMinor: 0, expenseMinor: 0 }]))
  const missing = new Set<string>()
  const byCategory = new Map<string, { amountMinor: number; count: number }>()
  let incomeMinor = 0, incomeCount = 0, expenseMinor = 0, expenseCount = 0
  const convert = (record: Expense | Income, date: string) => {
    const amount = toMinor(record, date)
    if (amount === undefined) {
      missing.add(record.currency)
      incomplete.add(date.slice(0, 7))
    }
    return amount
  }
  // Счётчики — все записи периода, как у сервера; в суммы идут только те, что удалось перевести.
  for (const expense of source.expenses) {
    if (!countsInTotals(expense) || expense.deletedAt || expense.voidedAt) continue
    const date = localDateKey(expense.occurredAt, timeZone)
    if (date < period.seriesFrom || date > period.to) continue
    if (date >= period.from) expenseCount++
    const amount = convert(expense, date)
    onExpense?.(expense, date, amount)
    if (amount === undefined) continue
    series.get(date.slice(0, 7))!.expenseMinor += amount
    if (date >= period.from) expenseMinor += amount
  }
  for (const income of source.incomes) {
    if (!countsInTotals(income) || income.deletedAt) continue
    const date = localDateKey(income.occurredAt, timeZone)
    if (date < period.seriesFrom || date > period.to) continue
    // Доход был и при пропуске курса или округлении до нуля.
    const month = date.slice(0, 7)
    incomeMonths.add(month)
    const amount = convert(income, date)
    if (amount !== undefined) series.get(month)!.incomeMinor += amount
    if (date < period.from) continue
    incomeCount++
    const point = byCategory.get(income.categoryId) ?? { amountMinor: 0, count: 0 }
    point.count++
    if (amount !== undefined) { incomeMinor += amount; point.amountMinor += amount }
    byCategory.set(income.categoryId, point)
  }
  const categories = new Map(source.incomeCategories.map((category) => [category.id, category]))
  const data: BalanceData = {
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
  return { data, incomplete, incomeMonths }
}

const MONTHS = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь']
const SHORT_MONTHS = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек']

/** Год нужен только для другого года, день — для идущего месяца. */
export function balanceCaption({ from }: Pick<BalancePeriod, 'from'>, today: string, withDay = true) {
  const year = from.slice(0, 4) === today.slice(0, 4) ? '' : ` ${from.slice(0, 4)}`
  const day = withDay && from.slice(0, 7) === today.slice(0, 7) ? `, по ${Number(today.slice(8))}-е` : ''
  return `За ${monthName(from)}${year}${day}`
}

export const shortMonth = (month: string) => SHORT_MONTHS[Number(month.slice(5, 7)) - 1]!

/** «2026-11» → «ноябрь». */
export const monthName = (month: string) => MONTHS[Number(month.slice(5, 7)) - 1]!

export const monthOf = (month: string) => ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'][Number(month.slice(5)) - 1]

export const inMonth = (month: string) => ['январе', 'феврале', 'марте', 'апреле', 'мае', 'июне', 'июле', 'августе', 'сентябре', 'октябре', 'ноябре', 'декабре'][Number(month.slice(5)) - 1]
