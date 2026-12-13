import type { AnalyticsPeriod, BalanceData, Currency, Expense, Income, IncomeCategory, RateSnapshot } from './types'
import { localDateKey, monthDateRange } from './utils'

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

/*
 * Курс валюты в день записи так, как его держит сервер: сколько единиц валюты дают за один евро. В снимке курсы дня —
 * к динару, но динар и евро в нём есть всегда, и курс к евро из них восстанавливается до последнего знака: курсы ЕЦБ —
 * короткие десятичные числа, а пятнадцати значащих цифр хватает, чтобы снять погрешность деления. Дни после последнего
 * курса сервер считает по последнему курсу — телефон тоже. Для более ранних дней последний курс не подставляется:
 * без курса дня запись не посчитана, и итог помечен неполным.
 */
function eurRate(rates: RateSnapshot, code: string, date: string): number | undefined {
  if (code === 'EUR') return 1
  const rsdPer = (currency: string) => rates.daily?.[date]?.[currency] ?? (rates.date && date >= rates.date ? rates.ratesToRsd[currency] : undefined)
  const rsdPerEur = rsdPer('EUR'), rsdPerUnit = code === 'RSD' ? 1 : rsdPer(code)
  if (!rsdPerEur || !rsdPerUnit) return undefined
  return code === 'RSD' ? rsdPerEur : Number((rsdPerEur / rsdPerUnit).toPrecision(15))
}

/**
 * Тот же итог, что считает сервер, — по записям на телефоне и курсам дня: его видно сразу и без сети. Перевод — тем же
 * действием, что на сервере (/analytics/balance): сумма делится на курс своей валюты к евро, умножается на курс валюты
 * итога и округляется до копеек отдельно для каждой записи. Поэтому суммы совпадают до копейки и на дробных числах,
 * где другой порядок действий сдвигает округление.
 */
export function fallbackBalance(source: BalanceSource, target: string, period: Pick<BalancePeriod, 'from' | 'to' | 'seriesFrom'>, timeZone?: string): BalanceData {
  const digits = (code: string) => source.currencies.find((currency) => currency.code === code)?.decimals ?? 2
  const decimals = digits(target)
  const months = balanceMonths(period.seriesFrom, period.to)
  const series = new Map(months.map((month) => [month, { month, incomeMinor: 0, expenseMinor: 0 }]))
  const missing = new Set<string>()
  const byCategory = new Map<string, { amountMinor: number; count: number }>()
  let incomeMinor = 0, incomeCount = 0, expenseMinor = 0, expenseCount = 0
  const convert = (record: Expense | Income, date: string) => {
    if (record.currency === target) return record.amountMinor
    const sourceRate = eurRate(source.rates, record.currency, date)
    const targetRate = eurRate(source.rates, target, date)
    if (!sourceRate || !targetRate) { missing.add(record.currency); return undefined }
    return Math.round(record.amountMinor / 10 ** digits(record.currency) / sourceRate * targetRate * 10 ** decimals)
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
