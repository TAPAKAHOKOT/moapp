import { countsInTotals } from '../../server/src/shared/debts'
import { formatAnalyticsAmount, money } from './format'
import type { Category, Currency, Expense, RateSnapshot, Tag } from './types'
import { appTimeZone, convertExpense, hasRate, localDateKey, monthDateRange, weekDateRange } from './utils'

// Относительные пресеты считаются от сегодняшнего дня при каждом применении, поэтому сохранённый фильтр не устаревает.
export const HISTORY_PERIODS = ['all', 'today', 'this-week', 'this-month', 'range'] as const
export type HistoryPeriod = typeof HISTORY_PERIODS[number]
export const HISTORY_PERIOD_LABELS: Record<HistoryPeriod, string> = {
  all: 'Все даты', today: 'Сегодня', 'this-week': 'Эта неделя', 'this-month': 'Этот месяц', range: 'Выбрать даты',
}

// Фильтры по категории, тегу и валюте принимают несколько значений: внутри одного фильтра — «или», между фильтрами — «и».
export type HistoryFilters = {
  categoryIds: string[]
  tagIds: string[]
  currencies: string[]
  period: HistoryPeriod
  from: string
  to: string
}

export type HistoryPreferences = HistoryFilters & { query: string }

export function defaultHistoryPreferences(today: string): HistoryPreferences {
  return { query: '', categoryIds: [], tagIds: [], currencies: [], period: 'all', from: `${today.slice(0, 8)}01`, to: today }
}

// Сохранённые фильтры приходят объектом из настроек аккаунта или строкой JSON из старой памяти телефона.
export function parseHistoryPreferences(raw: unknown, today: string): HistoryPreferences {
  const defaults = defaultHistoryPreferences(today)
  if (!raw) return defaults
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) as unknown : raw
    if (!parsed || typeof parsed !== 'object') return defaults
    const saved = parsed as Partial<Record<keyof HistoryPreferences | 'categoryId' | 'tagId' | 'currency', unknown>>
    const date = (value: unknown, fallback: string) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : fallback
    const period = (HISTORY_PERIODS as readonly unknown[]).includes(saved.period) ? saved.period as HistoryPeriod : defaults.period
    // Старые настройки хранили одно значение строкой; оно становится списком из одного элемента.
    const ids = (list: unknown, single: unknown, valid: (value: string) => boolean) => {
      const raw = Array.isArray(list) ? list : typeof single === 'string' && single ? [single] : []
      return [...new Set(raw.filter((value): value is string => typeof value === 'string' && value.length > 0 && valid(value)))].slice(0, 50)
    }
    return {
      query: typeof saved.query === 'string' ? saved.query.slice(0, 200) : defaults.query,
      categoryIds: ids(saved.categoryIds, saved.categoryId, (value) => value.length <= 100),
      tagIds: ids(saved.tagIds, saved.tagId, (value) => value.length <= 100),
      currencies: ids(saved.currencies, saved.currency, (value) => /^[A-Z]{3}$/.test(value)),
      period,
      from: date(saved.from, defaults.from),
      to: date(saved.to, defaults.to),
    }
  } catch {
    return defaults
  }
}

export function historyDateRange(filters: HistoryFilters, today = localDateKey(new Date())): { from?: string; to?: string } {
  if (filters.period === 'today') return { from: today, to: today }
  if (filters.period === 'this-week') return weekDateRange(today)
  if (filters.period === 'this-month') return monthDateRange(today)
  if (filters.period !== 'range') return {}
  if (filters.from && filters.to && filters.from > filters.to) return { from: filters.to, to: filters.from }
  return { from: filters.from || undefined, to: filters.to || undefined }
}

export function filterHistoryExpenses(expenses: Expense[], filters: HistoryFilters, today = localDateKey(new Date()), categoryKey = (item: Expense) => item.categoryId) {
  const { from, to } = historyDateRange(filters, today)
  // У «Всех дат» границ нет — день записи не нужен, и его не считаем.
  const bounded = Boolean(from || to)
  return expenses.filter((expense) => {
    if (expense.deletedAt) return false
    if (filters.categoryIds.length && !filters.categoryIds.includes(categoryKey(expense))) return false
    if (filters.tagIds.length && !(expense.tagIds ?? []).some((id) => filters.tagIds.includes(id))) return false
    if (filters.currencies.length && !filters.currencies.includes(expense.currency)) return false
    if (!bounded) return true
    const date = localDateKey(expense.occurredAt)
    return (!from || date >= from) && (!to || date <= to)
  }).sort((left, right) => right.occurredAt.localeCompare(left.occurredAt))
}

// Имена тегов расхода в стабильном порядке — для строки истории, поиска и экспорта.
export function expenseTagNames(expense: Pick<Expense, 'tagIds'>, tags: Tag[] | ReadonlyMap<string, Pick<Tag, 'name'>>) {
  const byId = Array.isArray(tags) ? new Map(tags.map((tag) => [tag.id, tag])) : tags
  return (expense.tagIds ?? []).map((id) => byId.get(id)?.name).filter((name): name is string => Boolean(name)).sort((left, right) => left.localeCompare(right, 'ru-RU'))
}

function decimalAmount(amountMinor: number, decimals: number) {
  const sign = amountMinor < 0 ? '-' : ''
  const digits = String(Math.abs(amountMinor)).padStart(decimals + 1, '0')
  if (!decimals) return `${sign}${digits}`
  return `${sign}${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`
}

function csvCell(value: string | number) {
  const text = String(value).replace(/\r\n?|\n/g, ' ')
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export function buildHistoryCsv(expenses: Expense[], categories: Category[], currencies: Currency[], tags: Tag[] = []) {
  const categoryMap = new Map(categories.map((category) => [category.id, category.name]))
  const decimals = new Map(currencies.map((currency) => [currency.code, currency.decimals]))
  const rows = expenses.filter(countsInTotals).map((expense) => {
    const date = localDateKey(expense.occurredAt)
    const time = new Date(expense.occurredAt).toLocaleTimeString('en-GB', {
      timeZone: appTimeZone(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    })
    return [
      expense.occurredAt,
      date,
      time,
      categoryMap.get(expense.categoryId) ?? 'Архивная категория',
      expenseTagNames(expense, tags).join('; '),
      decimalAmount(expense.amountMinor, decimals.get(expense.currency) ?? 2),
      expense.currency,
      expense.note ?? '',
      expense.voidedAt ? (expense.voidReason?.kind ?? 'declined') : 'counted',
      expense.id,
    ].map(csvCell).join(',')
  })
  return ['occurred_at,date,time,category,tags,amount,currency,note,status,id', ...rows].join('\n')
}

export type HistoryTotals = {
  /** Sums per original currency, largest first. */
  byCurrency: { currency: string; amountMinor: number }[]
  /** Everything converted into the target currency, or null when a rate is missing. */
  converted: number | null
  target: string
  missing: string[]
}

// Итог по показанным записям: в одной валюте — точная сумма, в нескольких — пересчёт по курсам снимка.
export function historyTotals(shown: Expense[], currencies: Currency[], rates: RateSnapshot, target: string): HistoryTotals {
  // Declined/reversed provider operations stay visible but never count.
  const expenses = shown.filter((expense) => countsInTotals(expense) && !expense.voidedAt)
  const byCurrency = new Map<string, number>()
  for (const expense of expenses) byCurrency.set(expense.currency, (byCurrency.get(expense.currency) ?? 0) + expense.amountMinor)
  const missing = [...new Set(expenses.filter((expense) => !hasRate(rates, expense.currency, target, localDateKey(expense.occurredAt))).map((expense) => expense.currency))].sort()
  const converted = missing.length ? null : expenses.reduce((sum, expense) => sum + convertExpense(expense, target, currencies, rates), 0)
  return {
    byCurrency: [...byCurrency].map(([currency, amountMinor]) => ({ currency, amountMinor })).sort((left, right) => right.amountMinor - left.amountMinor || left.currency.localeCompare(right.currency)),
    converted,
    target,
    missing,
  }
}

// Во «Всех» валюта общая для двух сумм. Одну валюту складываем без пересчёта,
// для нескольких сохраняем расшифровку в исходных валютах, в том числе если не хватило курса.
export function combinedHistoryTotals(items: Expense[], incomes: ReadonlySet<Expense>, currencies: Currency[], rates: RateSnapshot, target: string) {
  const incoming = historyTotals(items.filter((item) => incomes.has(item)), currencies, rates, target)
  const outgoing = historyTotals(items.filter((item) => !incomes.has(item)), currencies, rates, target)
  const codes = new Set([...incoming.byCurrency, ...outgoing.byCurrency].map((part) => part.currency))
  const multiple = codes.size > 1
  const currency = multiple ? target : [...codes][0] ?? target
  const missing = [...new Set([...incoming.missing, ...outgoing.missing])]
  const parts = multiple ? [incoming, outgoing].flatMap((totals, index) => totals.byCurrency.map((part) =>
    (index ? '−' : '+') + money(part.amountMinor, part.currency, currencies))).join(' · ') : ''
  if (multiple && missing.length) return { label: parts, parts: '', missing }
  const amount = (totals: HistoryTotals, withCurrency = true) => {
    if (multiple) return totals.converted ? formatAnalyticsAmount(totals.converted, withCurrency ? target : undefined) : ''
    const minor = totals.byCurrency[0]?.amountMinor
    return minor ? money(minor, currency, currencies, withCurrency) : ''
  }
  const spent = amount(outgoing)
  const earned = amount(incoming, !spent)
  const label = [earned && '+' + earned, spent && '−' + spent].filter(Boolean).join(' · ')
  return { label: label ? (multiple ? '≈ ' : '') + label : null, parts, missing }
}
