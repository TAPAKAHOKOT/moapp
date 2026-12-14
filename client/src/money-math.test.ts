import { describe, expect, it } from 'vitest'
import { checkGoal, expectedIncomes, goalFor, goalMonths, goalReached, goalScore, goalShortfall, incomeBreakdown, incomeSourcesByMonth, recurringIncomes } from './money-math'
import { currency, expenses, goal, incomeCategories, incomes, now, record, timeZone } from './test/fixtures/february-2027'
import { fallbackBalance } from './balance'
import { localDateKey } from './utils'

const month = '2027-02'
const beforePay = new Date('2027-02-02T09:40:00+01:00')
const recorded = incomes.filter((item) => Date.parse(item.createdAt) <= beforePay.getTime())
const salary = { categoryId: 'salary', amountMinor: 210_000_00, currency, day: 5 }

describe('Ожидаемые доходы февраля', () => {
  it('2-го ждём зарплату, 15-го она уже записана, а повторение остаётся', () => {
    expect(expectedIncomes(month, beforePay, recorded, timeZone)).toEqual([salary])
    expect(expectedIncomes(month, now, incomes, timeZone)).toEqual([])
    expect(recurringIncomes(month, incomes, timeZone)).toEqual([salary])
    expect(incomeCategories.find((item) => item.id === salary.categoryId)?.name).toBe('Зарплата')
  })

  it('ждём и после 5-го, но только до конца месяца по местному времени', () => {
    expect(expectedIncomes(month, new Date('2027-02-07T10:00:00Z'), recorded, timeZone)).toEqual([salary])
    expect(expectedIncomes(month, new Date('2027-02-28T23:00:00Z'), recorded, timeZone)).toEqual([])
  })

  it.each(['2026-12', '2027-01'])('пропуск в %s прерывает повторение', (missing) => {
    const gap = recorded.map((item) => item.occurredAt.startsWith(missing) ? { ...item, deletedAt: now.toISOString() } : item)
    expect(expectedIncomes(month, beforePay, gap, timeZone)).toEqual([])
  })

  it('считает источники отдельно, берёт последнее поступление, ограничивает 31-е концом февраля', () => {
    const other = { ...record('2027-01-31', 'freelance', 400), currency: 'EUR' }
    const two = [other, ...recorded, record('2026-12-02', 'freelance', 500)]
    expect(expectedIncomes(month, now, two, timeZone)).toEqual([{ categoryId: 'freelance', amountMinor: 400_00, currency: 'EUR', day: 28 }, salary])
    expect(expectedIncomes(month, now, [...two, record('2027-02-02', 'freelance', 2)], timeZone)).toEqual([salary])
  })

  it('часть зарплаты или запись будущим числом заменяет ожидание, удалённая — нет', () => {
    const partial = record('2027-02-01', 'salary', 1)
    expect(expectedIncomes(month, beforePay, [...recorded, partial], timeZone)).toEqual([])
    expect(expectedIncomes(month, beforePay, incomes, timeZone)).toEqual([])
    expect(expectedIncomes(month, beforePay, [...recorded, { ...partial, deletedAt: beforePay.toISOString() }], timeZone)).toEqual([salary])
  })

  it('в записанном итоге января и февраля сходятся суммы примера', () => {
    const source = { incomes, expenses, incomeCategories, currencies: [], rates: { base: 'RSD' as const, date: '2027-02-15', ratesToRsd: { RSD: 1 } } }
    const balance = fallbackBalance(source, currency, { from: '2027-02-01', to: '2027-02-15', seriesFrom: '2026-02-01' }, timeZone)
    expect(balance.months.at(-2)).toMatchObject({ incomeMinor: 245_000_00, expenseMinor: 224_000_00 })
    expect(balance.incomeMinor - balance.expenseMinor).toBe(81_300_00)
    expect(balance.months.slice(0, -1).reduce((sum, item) => sum + item.incomeMinor - item.expenseMinor, 0)).toBe(421_000_00)
  })
})

describe('Цель месяца', () => {
  const today = '2027-02-15'
  const rates = { base: 'RSD' as const, date: today, ratesToRsd: { RSD: 1, EUR: 135 } }
  const source = { expenses, incomes, incomeCategories, currencies: [], rates, goal }
  const months = goalMonths(source, currency, today, timeZone)
  const closed = months.slice(0, -1)
  const marks = (items: typeof months) => items.filter(goalReached).map((item) => item.month)

  it('считает все двенадцать остатков, год и проверку по последним шести закончившимся месяцам', () => {
    const saved = closed.map((item) => item.leftMinor! / 100)
    expect(saved).toEqual([38, 41, 47, 30, 55, 12, 43, 46, 52, -8, 44, 21].map((item) => item * 1000))
    const total = saved.reduce((sum, value) => sum + value, 0)
    expect(total).toBe(421_000)
    expect(Math.round(total / 12 / 100) * 100).toBe(35_100)
    expect(marks(months)).toHaveLength(7)
    expect(marks(closed.slice(-6))).toEqual(['2026-08', '2026-09', '2026-10', '2026-12'])
    expect(goalScore(months, '2027-01')).toEqual({ reached: 4, total: 6 })
    const check = checkGoal(40_000_00, months)
    expect(check).toMatchObject({ reached: 4, total: 6 })
    expect(check.results.filter((item) => !item.reached)).toEqual([
      { month: '2026-11', leftMinor: -8_000_00, reached: false }, { month: '2027-01', leftMinor: 21_000_00, reached: false },
    ])
    expect(checkGoal(21_000_00, months).reached).toBe(5)
    expect(goalShortfall(closed.at(-1)!)).toBe(19_000_00)
    expect(goalShortfall(closed.at(-3)!)).toBe(48_000_00)
    expect(months.at(-1)?.leftMinor).toBe(81_300_00)
    expect(goalShortfall(months.at(-1)!)).toBeNull()
  })

  it('учитывает ожидание зарплаты только в текущем месяце и только у открытой категории', () => {
    const early = { ...source, incomes: recorded }
    const february = goalMonths(early, currency, '2027-02-02', timeZone).at(-1)!
    expect(february.leftMinor).toBe((210_000 - 50_000 - 12_000 - 3_000) * 100)
    expect(goalReached(february)).toBe(false)
    const archived = incomeCategories.map((item) => ({ ...item, archivedAt: beforePay.toISOString() }))
    expect(goalMonths({ ...early, incomeCategories: archived }, currency, '2027-02-02', timeZone).at(-1)?.leftMinor).toBeNull()
  })

  it('учитывает fromMonth, смену суммы, отмену и повторную установку только с их месяца', () => {
    const plans = (amountMinor: number | null) => [{ fromMonth: month, amountMinor, currency }, ...goal.plans]
    for (const amountMinor of [30_000_00, null]) {
      const next = { ...source, goal: { plans: plans(amountMinor) } }
      const after = goalMonths(next, currency, today, timeZone)
      expect(marks(after)).toEqual(marks(months))
      expect(after.at(-1)?.goal?.amountMinor ?? null).toBe(amountMinor)
      expect(goalShortfall(after.at(-2)!)).toBe(19_000_00)
      expect(goalFor('2027-04', next, currency, today)?.amountMinor ?? null).toBe(amountMinor)
    }
    const back = { ...source, goal: { plans: [...plans(null), { fromMonth: '2027-04', amountMinor: 10_000_00, currency }] } }
    expect(goalFor('2027-01', back, currency, today)?.amountMinor).toBe(40_000_00)
    expect(goalFor('2027-03', back, currency, today)).toBeNull()
    expect(goalFor('2027-04', back, currency, today)?.amountMinor).toBe(10_000_00)
    expect(goalFor('2027-01', { ...source, goal: undefined }, currency, today)).toBeNull()
  })

  it('сравнивает и в евро по курсу последнего дня месяца, без курса сохраняет валюту и не ставит ✓', () => {
    const daily: Record<string, Record<string, number>> = {}
    for (const item of [...expenses, ...incomes]) daily[item.occurredAt.slice(0, 10)] = { RSD: 1, EUR: 100 }
    daily['2026-12-31'] = { RSD: 1, EUR: 125 }
    daily['2027-01-31'] = { RSD: 1, EUR: 80 }
    daily[today] = { RSD: 1, EUR: 160 }
    const changed = { ...source, rates: { ...rates, daily } }
    const last = goalMonths(changed, 'EUR', today, timeZone).slice(-3)
    expect(last.map((item) => item.goal)).toEqual([320, 500, 250].map((value) => ({ amountMinor: value * 100, currency: 'EUR' })))
    expect(marks(last)).toEqual(['2026-12'])
    expect(goalFor('2027-05', changed, 'EUR', today)?.amountMinor).toBe(250_00)
    delete daily['2026-12-31']
    const missing = goalMonths(changed, 'EUR', today, timeZone).at(-3)!
    expect(missing.goal).toEqual({ amountMinor: 40_000_00, currency: 'RSD' })
    expect(goalReached(missing)).toBe(false)
    expect(goalShortfall(missing)).toBeNull()
    daily['2026-12-31'] = { RSD: 1, EUR: 100 }
    delete daily['2026-12-01']
    expect(goalReached(goalMonths(changed, 'EUR', today, timeZone).at(-3)!)).toBe(false)
  })

  it('не считает месяцы без дохода, без цели и за пределами окна, засчитывает точное равенство', () => {
    const limited = {
      ...source,
      incomes: [record('2026-01-31', 'salary', 100_000), ...incomes.filter((item) => !item.occurredAt.startsWith('2026-12'))],
      goal: { plans: [{ fromMonth: '2026-10', amountMinor: 21_000_00, currency }] },
    }
    const history = goalMonths(limited, currency, today, timeZone)
    expect(history[0]?.month).toBe('2026-02')
    expect(marks(history)).toEqual(['2026-10', '2027-01'])
    expect(goalShortfall(history.at(-3)!)).toBeNull()
    expect(goalScore(history, '2027-01')).toEqual({ reached: 2, total: 3 })
    expect(checkGoal(21_000_00, history).results.some((item) => item.month === '2026-12')).toBe(false)
    expect(checkGoal(21_000_00, goalMonths({ ...source, incomes: [] }, currency, today, timeZone)).total).toBe(0)
  })
})

describe('«Доходы» за полгода', () => {
  const today = localDateKey(now, timeZone)
  const breakdown = (entries = incomes, to = today) => {
    const source = { incomes: entries, currencies: [], rates: { base: 'RSD' as const, date: today, ratesToRsd: { RSD: 1 } } }
    return incomeBreakdown(incomeSourcesByMonth(source, currency, to, timeZone), incomeCategories, 2)
  }

  it('показывает зарплату 5-го, подработку только в январе и среднее до сотен', () => {
    const { rows, months, average } = breakdown()
    expect(rows.map(({ name, day, current }) => [name, day, current?.amountMinor ?? 0])).toEqual([
      ['Зарплата', 5, 210_000_00], ['Подработка', undefined, 0],
    ])
    expect(months.map(({ month }) => month)).toEqual(['2026-09', '2026-10', '2026-11', '2026-12', '2027-01', '2027-02'])
    expect(months.map(({ totalMinor }) => totalMinor)).toEqual([210_000_00, 210_000_00, 210_000_00, 210_000_00, 245_000_00, 210_000_00])
    expect(months.at(-2)?.sources.get('salary')?.amountMinor).toBe(210_000_00)
    expect(months.at(-2)?.sources.get('freelance')?.amountMinor).toBe(35_000_00)
    expect(average).toBe(215_800)
  })

  it('делит на число месяцев с записями, без ожидаемых, удалённых, будущих и вышедших за полгода', () => {
    const result = breakdown([
      record('2026-08-31', 'old', 500), record('2026-12-05', 'salary', 300), record('2027-01-05', 'salary', 400),
      { ...record('2027-02-01', 'freelance', 90), deletedAt: today }, record('2027-02-16', 'salary', 700),
    ])
    expect(result.rows).toHaveLength(1)
    expect(result.months.at(-1)?.totalMinor).toBe(0)
    expect(result.average).toBe(400)
    expect(breakdown([])).toMatchObject({ rows: [], average: 0 })
  })

  it('показывает день последней выплаты только у повторяющегося источника и суммирует части', () => {
    const last = { ...record('2027-02-08', 'salary', 200), occurredAt: '2027-02-08T23:15:00Z' }
    const { rows } = breakdown([last, ...incomes, record('2027-02-07', 'freelance', 70)])
    expect(rows[0]).toMatchObject({ day: 9, current: { amountMinor: 210_200_00 } })
    expect(rows[1]?.day).toBeUndefined()
    expect(breakdown([{ ...last, currency: 'GBP' }]).missingRate).toBe(true)
  })
})
