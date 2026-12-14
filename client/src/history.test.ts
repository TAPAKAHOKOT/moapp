import { afterEach, describe, expect, it, vi } from 'vitest'
import * as february from './test/fixtures/february-2027'
import { buildHistoryCsv, combinedHistoryTotals, defaultHistoryPreferences, filterHistoryExpenses, historyDateRange, historyTotals, parseHistoryPreferences, type HistoryFilters } from './history'
import type { Category, Currency, Expense, RateSnapshot, Tag } from './types'

const categories: Category[] = [
  { id: 'food', name: 'Еда', color: '#758d69', placement: 'main', sortOrder: 0, createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z', archivedAt: null, version: 1 },
  { id: 'transport', name: 'Транспорт', color: '#826f62', placement: 'main', sortOrder: 1, createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z', archivedAt: null, version: 1 },
]
const currencies: Currency[] = [
  { code: 'RSD', name: 'Сербский динар', symbol: 'дин.', decimals: 2 },
  { code: 'EUR', name: 'Евро', symbol: '€', decimals: 2 },
]
const tags: Tag[] = [
  { id: 'trip', name: 'Поездка', color: '#819978', sortOrder: 0, version: 1, createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z' },
  { id: 'work', name: 'Работа', color: null, sortOrder: 1, version: 1, createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z' },
]
const expenses: Expense[] = [
  { id: 'monday-food', amountMinor: 1_234, currency: 'RSD', categoryId: 'food', note: 'Обед, кофе', tagIds: ['work', 'trip'], occurredAt: '2026-08-24T10:00:00.000Z', createdAt: '2026-08-24T10:00:00.000Z', updatedAt: '2026-08-24T10:00:00.000Z', version: 1, deletedAt: null },
  { id: 'sunday-transport', amountMinor: 2_000, currency: 'RSD', categoryId: 'transport', note: null, occurredAt: '2026-08-30T20:00:00.000Z', createdAt: '2026-08-30T20:00:00.000Z', updatedAt: '2026-08-30T20:00:00.000Z', version: 1, deletedAt: null },
  { id: 'next-week-food', amountMinor: 5_000, currency: 'RSD', categoryId: 'food', note: null, occurredAt: '2026-08-31T10:00:00.000Z', createdAt: '2026-08-31T10:00:00.000Z', updatedAt: '2026-08-31T10:00:00.000Z', version: 1, deletedAt: null },
  { id: 'eur-food', amountMinor: 750, currency: 'EUR', categoryId: 'food', note: null, occurredAt: '2026-09-01T10:00:00.000Z', createdAt: '2026-09-01T10:00:00.000Z', updatedAt: '2026-09-01T10:00:00.000Z', version: 1, deletedAt: null },
  { id: 'deleted', amountMinor: 100, currency: 'RSD', categoryId: 'food', note: null, occurredAt: '2026-08-30T12:00:00.000Z', createdAt: '2026-08-30T12:00:00.000Z', updatedAt: '2026-08-30T12:00:00.000Z', version: 2, deletedAt: '2026-09-01T00:00:00.000Z' },
]

function filters(overrides: Partial<HistoryFilters> = {}): HistoryFilters {
  return { categoryIds: [], tagIds: [], currencies: [], period: 'all', from: '', to: '', ...overrides }
}

describe('history filters', () => {
  it('filters by category and a single Belgrade calendar day', () => {
    expect(filterHistoryExpenses(expenses, filters({ categoryIds: ['transport'], period: 'range', from: '2026-08-30', to: '2026-08-30' })).map((expense) => expense.id)).toEqual(['sunday-transport'])
  })

  it('uses Monday through Sunday for the current week', () => {
    expect(historyDateRange(filters({ period: 'this-week' }), '2026-08-30')).toEqual({ from: '2026-08-24', to: '2026-08-30' })
    expect(filterHistoryExpenses(expenses, filters({ period: 'this-week' }), '2026-08-30').map((expense) => expense.id)).toEqual(['sunday-transport', 'monday-food'])
  })

  it('accepts an interval entered in either order', () => {
    expect(filterHistoryExpenses(expenses, filters({ period: 'range', from: '2026-08-31', to: '2026-08-30' })).map((expense) => expense.id)).toEqual(['next-week-food', 'sunday-transport'])
  })

  it('filters by a tag and treats expenses without tags as untagged', () => {
    expect(filterHistoryExpenses(expenses, filters({ tagIds: ['trip'] })).map((expense) => expense.id)).toEqual(['monday-food'])
    expect(filterHistoryExpenses(expenses, filters({ tagIds: ['missing'] }))).toEqual([])
    // Несколько тегов — «или»: запись подходит, если несёт хотя бы один из них.
    expect(filterHistoryExpenses(expenses, filters({ tagIds: ['missing', 'work'] })).map((expense) => expense.id)).toEqual(['monday-food'])
  })

  it('filters by the expense currency', () => {
    expect(filterHistoryExpenses(expenses, filters({ currencies: ['EUR'] })).map((expense) => expense.id)).toEqual(['eur-food'])
    expect(filterHistoryExpenses(expenses, filters({ currencies: ['EUR', 'RSD'], categoryIds: ['food', 'transport'] })).map((expense) => expense.id)).toEqual(['eur-food', 'next-week-food', 'sunday-transport', 'monday-food'])
  })

  it('restores valid saved preferences and ignores malformed storage', () => {
    const saved = parseHistoryPreferences(JSON.stringify({ query: 'кофе', categoryIds: ['food', 'transport'], currencies: ['EUR'], period: 'range', from: '2026-08-01', to: '2026-08-31' }), '2026-09-01')
    expect(saved).toEqual({ query: 'кофе', categoryIds: ['food', 'transport'], tagIds: [], currencies: ['EUR'], period: 'range', from: '2026-08-01', to: '2026-08-31' })
    // Настройки прошлой версии хранили одно значение строкой.
    const legacy = parseHistoryPreferences(JSON.stringify({ categoryId: 'food', tagId: 'trip', currency: 'eur' }), '2026-09-01')
    expect(legacy).toMatchObject({ categoryIds: ['food'], tagIds: ['trip'], currencies: [] })
    // Старые сохранённые режимы («день», «неделя») больше не существуют и сбрасываются на «все даты».
    expect(parseHistoryPreferences(JSON.stringify({ period: 'day', date: '2026-08-30' }), '2026-09-01').period).toBe('all')
    expect(parseHistoryPreferences(JSON.stringify({ tagIds: ['trip', 'trip', 7] }), '2026-09-01').tagIds).toEqual(['trip'])
    expect(parseHistoryPreferences('{broken', '2026-09-01')).toEqual(defaultHistoryPreferences('2026-09-01'))
  })
})

describe('history filters against the previous implementation', () => {
  afterEach(() => { vi.restoreAllMocks() })

  // Прежний фильтр — эталон: день записи он считал всегда, даже у «Всех дат».
  const belgradeDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Belgrade', year: 'numeric', month: '2-digit', day: '2-digit' })
  const legacyDay = (iso: string) => {
    const parts = Object.fromEntries(belgradeDay.formatToParts(new Date(iso)).map((part) => [part.type, part.value]))
    return `${parts.year}-${parts.month}-${parts.day}`
  }
  const legacyFilter = (list: Expense[], active: HistoryFilters, today: string) => {
    const { from, to } = historyDateRange(active, today)
    return list.filter((expense) => {
      if (expense.deletedAt) return false
      if (active.categoryIds.length && !active.categoryIds.includes(expense.categoryId)) return false
      if (active.tagIds.length && !(expense.tagIds ?? []).some((id) => active.tagIds.includes(id))) return false
      if (active.currencies.length && !active.currencies.includes(expense.currency)) return false
      const date = legacyDay(expense.occurredAt)
      return (!from || date >= from) && (!to || date <= to)
    }).sort((left, right) => right.occurredAt.localeCompare(left.occurredAt))
  }

  // Записи у белградских полуночей, у смены месяца и переходов на летнее и зимнее время.
  const spread: Expense[] = []
  for (const [first, days] of [['2026-03-20', 22], ['2026-08-25', 12], ['2026-10-20', 16]] as const) {
    for (let day = 0; day < days; day += 1) {
      for (const [slot, time] of ['21:30', '22:30', '23:30', '00:30', '10:00'].entries()) {
        const date = new Date(`${first}T${time}:00.000Z`)
        date.setUTCDate(date.getUTCDate() + day)
        const at = date.toISOString()
        const index = spread.length
        spread.push({
          id: `e${index}`, amountMinor: 100 + index, currency: index % 3 ? 'RSD' : 'EUR', categoryId: slot % 2 ? 'food' : 'transport', note: null,
          tagIds: [undefined, [], ['trip'], ['work', 'trip']][index % 4], occurredAt: at, createdAt: at, updatedAt: at, version: 1,
          deletedAt: index % 11 === 0 ? at : null,
        })
      }
    }
  }
  const variants: Partial<HistoryFilters>[] = [
    { period: 'all' }, { period: 'today' }, { period: 'this-week' }, { period: 'this-month' },
    { period: 'range', from: '2026-03-28', to: '2026-03-30' }, { period: 'range', from: '2026-11-01', to: '2026-10-25' },
    { period: 'range', from: '2026-08-31', to: '' }, { period: 'range', from: '', to: '2026-03-29' }, { period: 'range', from: '', to: '' },
  ]
  const narrowing: Partial<HistoryFilters>[] = [{}, { categoryIds: ['food'] }, { tagIds: ['trip'] }, { currencies: ['EUR'] }, { categoryIds: ['transport'], tagIds: ['work'], currencies: ['RSD'] }]

  it('shows the same records in the same order for every period', () => {
    for (const today of ['2026-03-29', '2026-03-30', '2026-08-31', '2026-09-01', '2026-10-25', '2026-11-01']) {
      for (const variant of variants) {
        for (const extra of narrowing) {
          const active = filters({ ...variant, ...extra })
          expect(filterHistoryExpenses(spread, active, today).map((expense) => expense.id)).toEqual(legacyFilter(spread, active, today).map((expense) => expense.id))
        }
      }
    }
  })

  it('does not work out the day of each record when the period has no bounds', () => {
    const fresh = spread.map((expense, index) => ({ ...expense, occurredAt: new Date(Date.parse('2034-01-01T00:00:00.000Z') + index * 60_000).toISOString() }))
    const formatToParts = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts')
    expect(filterHistoryExpenses(fresh, filters({ period: 'all' }), '2034-01-01')).toHaveLength(fresh.filter((expense) => !expense.deletedAt).length)
    expect(filterHistoryExpenses(fresh, filters({ period: 'range', from: '', to: '' }), '2034-01-01')).toHaveLength(fresh.filter((expense) => !expense.deletedAt).length)
    expect(formatToParts).not.toHaveBeenCalled()
  })
})

describe('history CSV export', () => {
  it('keeps exact decimal amounts and safely quotes notes', () => {
    const csv = buildHistoryCsv([expenses[0]!], categories, currencies, tags)
    expect(csv.split('\n')[0]).toBe('occurred_at,date,time,category,tags,amount,currency,note,status,id')
    expect(csv).toContain('2026-08-24,12:00,Еда,Поездка; Работа,12.34,RSD,"Обед, кофе",counted,monday-food')
    expect(csv.split('\n')).toHaveLength(2)
    expect(buildHistoryCsv([expenses[1]!], categories, currencies, tags)).toContain('Транспорт,,20.00')
  })

  it('labels expenses the provider declined or reversed instead of dropping them', () => {
    const reversed: Expense = { ...expenses[1]!, voidedAt: '2026-09-02T00:00:00.000Z', voidReason: { provider: 'bybit-card', kind: 'reversed', txnId: 't', merchantName: 'VERO', amountMinor: 2_000, currency: 'RSD' } }
    expect(buildHistoryCsv([reversed], categories, currencies, tags)).toContain(',20.00,RSD,,reversed,sunday-transport')
  })
})

describe('historyTotals', () => {
  const rates: RateSnapshot = { base: 'RSD', date: '2026-08-10', ratesToRsd: { RSD: 1, EUR: 117 } }
  const row = (id: string, amountMinor: number, currency: string): Expense => ({ id, amountMinor, currency, categoryId: 'food', note: null, occurredAt: '2026-08-24T10:00:00.000Z', createdAt: '2026-08-24T10:00:00.000Z', updatedAt: '2026-08-24T10:00:00.000Z', version: 1, deletedAt: null })

  it('sums a single currency exactly in minor units', () => {
    const totals = historyTotals([row('a', 1_000, 'RSD'), row('b', 2_550, 'RSD')], currencies, rates, 'RSD')
    expect(totals).toMatchObject({ byCurrency: [{ currency: 'RSD', amountMinor: 3_550 }], target: 'RSD', missing: [] })
    expect(totals.converted).toBeCloseTo(35.5)
  })

  it('converts a mixed set into the target currency and lists the parts largest first', () => {
    const totals = historyTotals([row('a', 1_000, 'RSD'), row('b', 2_000, 'EUR')], currencies, rates, 'RSD')
    expect(totals.byCurrency).toEqual([{ currency: 'EUR', amountMinor: 2_000 }, { currency: 'RSD', amountMinor: 1_000 }])
    expect(totals.converted).toBeCloseTo(10 + 20 * 117)
  })

  it('leaves declined provider operations out of every total while they stay listed', () => {
    const declined: Expense = { ...row('c', 9_000, 'RSD'), voidedAt: '2026-09-02T00:00:00.000Z', voidReason: { provider: 'bybit-card', kind: 'declined', txnId: null, merchantName: null, amountMinor: 9_000, currency: 'RSD' } }
    const totals = historyTotals([row('a', 1_000, 'RSD'), declined], currencies, rates, 'RSD')
    expect(totals.byCurrency).toEqual([{ currency: 'RSD', amountMinor: 1_000 }])
    expect(totals.converted).toBeCloseTo(10)
  })

  it('converts each row by the rate of its own day when the server lists it', () => {
    const daily = { base: 'RSD' as const, date: '2026-09-05', ratesToRsd: { RSD: 1, EUR: 120 }, daily: { '2026-08-24': { RSD: 1, EUR: 117 } } }
    const totals = historyTotals([row('a', 1_000, 'EUR')], currencies, daily, 'RSD')
    expect(totals.converted).toBe(1170)
  })

  it('names currencies without a rate instead of guessing a total', () => {
    const totals = historyTotals([row('a', 1_000, 'RSD'), row('b', 500, 'USD')], currencies, rates, 'RSD')
    expect(totals.missing).toEqual(['USD'])
    expect(totals.converted).toBeNull()
  })
})

describe('relative history periods', () => {
  const filters = (period: HistoryFilters['period']): HistoryFilters => ({ categoryIds: [], tagIds: [], currencies: [], period, from: '', to: '' })

  it('derives presets from the given day', () => {
    expect(historyDateRange(filters('today'), '2026-09-03')).toEqual({ from: '2026-09-03', to: '2026-09-03' })
    expect(historyDateRange(filters('this-week'), '2026-09-03')).toEqual({ from: '2026-08-31', to: '2026-09-06' })
    expect(historyDateRange(filters('this-month'), '2026-09-03')).toEqual({ from: '2026-09-01', to: '2026-09-30' })
  })

  it('applies a preset to the expense list and keeps it after a reload', () => {
    expect(filterHistoryExpenses(expenses, filters('this-week'), '2026-09-03').map((expense) => expense.id)).toEqual(['eur-food', 'next-week-food'])
    expect(parseHistoryPreferences(JSON.stringify({ period: 'this-week' }), '2026-09-03').period).toBe('this-week')
    // «Прошлая неделя» и «прошлый месяц» больше не пресеты, а диапазоны из календаря: сохранённый режим сбрасывается.
    expect(parseHistoryPreferences(JSON.stringify({ period: 'last-week' }), '2026-09-03').period).toBe('all')
    expect(parseHistoryPreferences(JSON.stringify({ period: 'fortnight' }), '2026-09-03').period).toBe('all')
  })
})

describe('итоги «Всех»', () => {
  const date = '2027-02-05'
  const rates: RateSnapshot = { base: 'RSD', date, ratesToRsd: { RSD: 1, EUR: 117 } }
  const pay = february.record(date, 'salary', 210_000)
  const total = (items: Expense[]) => combinedHistoryTotals(items, new Set([pay]), currencies, rates, 'RSD')

  it('считает обе части без отменённых платежей и не повторяет валюту', () => {
    const groceries = february.record(date, 'products', 12.50)
    const cancelled = { ...february.record(date, 'phone', 500), voidedAt: february.now.toISOString() }
    expect(total([pay, groceries, cancelled]).label?.replace(/\s/g, ' ')).toBe('+210 000 · −12,50 RSD')
    expect(total([cancelled]).label).toBeNull()
  })

  it('в нескольких валютах использует общий курс, сохраняя обе исходные суммы', () => {
    const groceries = { ...february.record(date, 'products', 10), currency: 'EUR' }
    const { label, parts } = total([pay, groceries])
    expect(label?.replace(/\s/g, ' ')).toBe('≈ +210 000 · −1 170 RSD')
    expect(parts.replace(/\s/g, ' ')).toBe('+210 000 RSD · −10 €')
  })
})
