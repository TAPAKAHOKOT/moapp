import { describe, expect, it } from 'vitest'
import { currentMonth, monthPlan, splitFromMonth, weekLine } from './money-math'
import { categories, currency, expenses, goal, incomeCategories, incomes, now, record, timeZone } from './test/fixtures/february-2027'
import { localDateKey } from './utils'

const today = localDateKey(now, timeZone)
const rates = { base: 'RSD' as const, date: today, ratesToRsd: { RSD: 1 } }
const source = { expenses, categories, incomes, incomeCategories, currencies: [], rates, goal }
const split = (day: string, extra: typeof expenses = []) =>
  splitFromMonth(currentMonth({ ...source, expenses: [...expenses, ...extra] }, currency, day, timeZone))

describe('Обязательные и остальные', () => {
  it('15-го показывает 101 300 за месяц и столько же на будущую неделю, сколько «Расход»', () => {
    expect(weekLine(source, currency, today, timeZone)).toMatchObject({
      kind: 'week', remainingMinor: 41_300_00, limitMinor: 20_650_00, previousWeeklyMinor: 30_000_00,
    })
    expect(split(today)).toMatchObject({
      paidMinor: 68_700_00, obligatoryMinor: 68_700_00, monthlyMinor: 101_300_00, spentMinor: 60_000_00,
      weeks: [
        { spentMinor: 30_400_00 }, { spentMinor: 29_600_00 },
        { current: true, spentMinor: 0, availableMinor: 20_650_00 }, { availableMinor: 20_650_00 },
      ],
    })
  })

  it('сегодняшняя покупка сразу меняет столбик и остаток, «тратили по» по-прежнему по вчера', () => {
    const extra = [record(today, 'products', 5_000)]
    const weeks = [{}, {}, { spentMinor: 5_000_00, availableMinor: 18_150_00 }, { availableMinor: 18_150_00 }]
    expect(split(today, extra)).toMatchObject({ spentMinor: 65_000_00, weeks })
    expect(weekLine({ ...source, expenses: [...expenses, ...extra] }, currency, today, timeZone))
      .toMatchObject({ weeks, limitMinor: 18_150_00, previousWeeklyMinor: 30_000_00 })
  })

  it('в начале месяца берёт ожидаемую зарплату и делит остаток с сегодняшнего дня', () => {
    const early = { ...source, incomes: incomes.filter((item) => item.occurredAt < '2027-02') }
    const on = (day: string) => splitFromMonth(currentMonth(early, currency, day, timeZone))
    expect(on('2027-02-01')).toMatchObject({
      paidMinor: 50_000_00, obligatoryMinor: 68_700_00, spentMinor: 3_000_00,
      weeks: [{ spentMinor: 3_000_00, availableMinor: 24_600_00 }, {}, {}, {}],
    })
    expect(on('2027-02-02')).toMatchObject({
      monthlyMinor: 101_300_00,
      weeks: [{ availableMinor: 21_850_00 }, { availableMinor: 25_500_00 }, {}, {}],
    })
  })

  it('18-го с холодильником видны все 51 800 этой недели без штриховки', () => {
    const extra = [record('2027-02-16', 'products', 6_800)]
    expect(split('2027-02-18', extra)).toMatchObject({
      spentMinor: 66_800_00,
      weeks: [{}, {}, { spentMinor: 6_800_00, availableMinor: 12_550_00 }, { availableMinor: 21_950_00 }],
    })
    expect(split('2027-02-18', [...extra, record('2027-02-18', 'products', 45_000)])).toMatchObject({
      spentMinor: 111_800_00,
      weeks: [{}, {}, { spentMinor: 51_800_00, availableMinor: null }, { availableMinor: null }],
    })
  })

  it('26-го считает на три дня до конца месяца', () => {
    const end = (extra: number) => split('2027-02-26', [record('2027-02-25', 'products', extra)])
    expect(end(32_450)).toMatchObject({
      spentMinor: 92_450_00, weeks: [{}, {}, {}, { current: true, spentMinor: 32_450_00, availableMinor: 8_850_00 }],
    })
    expect(end(50_000)).toMatchObject({
      spentMinor: 110_000_00, weeks: [{}, {}, {}, { current: true, spentMinor: 50_000_00, availableMinor: null }],
    })
  })

  it('в январе учитывает обе выплаты и последнюю короткую неделю, не ждёт пропущенную зарплату', () => {
    const january = (entries: typeof incomes) => splitFromMonth(monthPlan({ ...source, incomes: entries }, currency, today, timeZone, '2027-01-31'))
    expect(january(incomes)).toMatchObject({
      closed: true, paidMinor: 68_700_00, spentMinor: 155_300_00, monthlyMinor: 136_300_00,
      weeks: [{ spentMinor: 155_300_00 }, {}, {}, {}, { from: 29, to: 31, current: false, availableMinor: null }],
    })
    expect(january(incomes.filter((item) => !item.occurredAt.startsWith('2027-01')))).toMatchObject({ monthlyMinor: null })
  })

  it('в закрытом месяце без цели факту не нужны курсы доходов и более ранних оплат', () => {
    const january = { ...source, goal: undefined,
      incomes: [{ ...record('2027-01-05', 'salary', 800), currency: 'EUR' }],
      expenses: [...expenses, { ...record('2026-12-02', 'rent', 100), currency: 'EUR' }],
    }
    const past = (data: typeof january) => splitFromMonth(monthPlan(data, currency, today, timeZone, '2027-01-31'))
    expect(past(january)).toMatchObject({
      closed: true, paidMinor: 68_700_00, spentMinor: 155_300_00, monthlyMinor: null,
      weeks: [{ spentMinor: 155_300_00, availableMinor: null }, {}, {}, {}, { current: false }],
    })
    expect(past({ ...january, categories: [] })).toMatchObject({ obligatoryCount: 0, spentMinor: 224_000_00 })
    const unknown = { ...record('2027-01-10', 'products', 10), currency: 'EUR' }
    expect(past({ ...january, expenses: [...expenses, unknown] })).toEqual({ kind: 'rates' })
  })

  it('в текущем месяце без цели пустой вид, без отметок все траты идут в остальные', () => {
    expect(splitFromMonth(currentMonth({ ...source, goal: undefined }, currency, today, timeZone))).toBeNull()
    const unmarked = categories.map((item) => ({ ...item, obligatory: false }))
    expect(splitFromMonth(currentMonth({ ...source, categories: unmarked }, currency, today, timeZone)))
      .toMatchObject({ obligatoryCount: 0, spentMinor: 128_700_00, monthlyMinor: 170_000_00 })
  })
})
