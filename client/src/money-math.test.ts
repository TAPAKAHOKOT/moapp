import { describe, expect, it } from 'vitest'
import { sharedMonth, currentMonth, splitFromMonth, tempo, weekFromMonth, weekLine, monthWeeks, averageSpending, forOtherSpending, obligatoryPlan, roundHundreds, spendingByCategory, checkGoal, expectedIncomes, goalEstimate, goalFor, goalMonths, goalReached, goalScore, goalShortfall, incomeBreakdown, incomeSourcesByMonth, monthsList, recurringIncomes, sharedGoalFor, yearSavings } from './money-math'
import { categories, currency, expenses, goal, incomeCategories, incomes, now, record, timeZone, variableUtilities } from './test/fixtures/february-2027'
import { fallbackBalance, yearPeriod } from './balance'
import { localDateKey } from './utils'

const month = '2027-02'
const beforePay = new Date('2027-02-02T09:40:00+01:00')
const recorded = incomes.filter((item) => Date.parse(item.createdAt) <= beforePay.getTime())
const salary = { categoryId: 'salary', amountMinor: 210_000_00, currency, day: 5 }

it('делит проход по расходам между неделей, целью, темпом, годом и разбивкой трат только для одного снимка, дня, пояса и валюты', () => {
  const today = localDateKey(now, timeZone)
  let reads = 0
  const rates = { base: 'RSD' as const, date: today, ratesToRsd: { RSD: 1 } }
  const plain = { expenses, categories, incomes, incomeCategories, currencies: [], rates, goal }
  const source = { ...plain, expenses: expenses.map(({ occurredAt, ...item }) => ({
    ...item, get occurredAt() { reads++; return occurredAt },
  })) }
  expect(weekLine(source, currency, today, timeZone, sharedMonth)).toEqual(weekLine(plain, currency, today, timeZone))
  expect(splitFromMonth(currentMonth(source, currency, today, timeZone, sharedMonth)))
    .toEqual(splitFromMonth(currentMonth(plain, currency, today, timeZone)))
  expect(monthsList(source, currency, today, timeZone, sharedMonth)).toEqual(monthsList(plain, currency, today, timeZone))
  expect(yearSavings({ currency, timeZone }, source, today, sharedMonth))
    .toEqual(yearSavings(fallbackBalance(plain, currency, yearPeriod(today), timeZone), plain, today))
  expect(spendingByCategory(source, currency, today, timeZone, sharedMonth)).toEqual(spendingByCategory(plain, currency, today, timeZone))
  const changed = { goal: { plans: [{ fromMonth: month, amountMinor: 100, currency }] },
    categories: categories.map((item) => ({ ...item, obligatory: item.id === 'phone' })) }
  expect(tempo(currentMonth({ ...source, ...changed }, currency, today, timeZone, sharedMonth)))
    .toEqual(tempo(currentMonth({ ...plain, ...changed }, currency, today, timeZone)))
  expect(reads).toBe(expenses.length)
  sharedMonth(source, 'EUR', today, timeZone)
  sharedMonth(source, currency, today, timeZone)
  expect(reads).toBe(2 * expenses.length)
  sharedMonth(source, currency, '2027-02-16', timeZone)
  sharedMonth(source, currency, '2027-02-16', 'UTC')
  sharedMonth({ ...source, rates: { ...rates } }, currency, '2027-02-16', 'UTC')
  sharedMonth({ ...source, incomes: [] }, currency, today, timeZone)
  expect(reads).toBe(6 * expenses.length)
})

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

describe('Отложено за год', () => {
  const today = localDateKey(now, timeZone)
  const source = { incomes, expenses, incomeCategories, currencies: [], goal, rates: { base: 'RSD' as const, date: today, ratesToRsd: { RSD: 1 } } }
  const period = yearPeriod(today)
  const data = fallbackBalance(source, currency, period, timeZone)
  const year = yearSavings(data, source, today)

  it('берёт ровно 12 закончившихся месяцев, в том числе ноябрь в минус', () => {
    expect(period).toEqual({ from: '2026-02-01', seriesFrom: '2026-02-01', to: '2027-01-31' })
    expect(yearPeriod('2028-03-01').to).toBe('2028-02-29')
    expect(year).toMatchObject({ totalMinor: 421_000_00, averageMinor: 35_100_00, reached: 7, withGoal: 12 })
    expect(year.months.map((item) => item.leftMinor)).toEqual([38, 41, 47, 30, 55, 12, 43, 46, 52, -8, 44, 21].map((v) => v * 1000_00))
    expect(year.months[9]).toMatchObject({ month: '2026-11', leftMinor: -8_000_00, reached: false })
    expect(year.months.filter((item) => item.reached).map((item) => item.month)).toEqual([
      '2026-03', '2026-04', '2026-06', '2026-08', '2026-09', '2026-10', '2026-12',
    ])
  })

  it('учитывает свою цель только в её месяце, сравнивает до округления и ставит ✓ при равенстве', () => {
    const own = (amountMinor: number) => yearSavings(data, { ...source, goal: {
      plans: goal.plans, months: [{ month: '2026-03', currency, amountMinor }],
    } }, today)
    const changed = own(41_000_01)
    expect(changed.months[1]).toMatchObject({ goalMinor: 41_000_01, reached: false })
    expect(changed.reached).toBe(6)
    expect(own(41_000_00).months[1].reached).toBe(true)
    expect(changed.months.filter((item) => item.month !== '2026-03')).toEqual(year.months.filter((item) => item.month !== '2026-03'))
  })

  it('пропускает месяцы без доходов вместе с их тратами, а в проверку цели берёт только месяцы с целью', () => {
    const sparse = { ...source, incomes: incomes.filter((item) => item.occurredAt >= '2026-09') }
    const balance = fallbackBalance(sparse, currency, period, timeZone)
    const plans = [...goal.plans, { fromMonth: '2026-11', amountMinor: null, currency }]
    const few = yearSavings(balance, { ...source, goal: { plans } }, today)
    expect(few.months.map((item) => item.month)).toEqual(['2026-09', '2026-10', '2026-11', '2026-12', '2027-01'])
    expect(few).toMatchObject({ totalMinor: 155_000_00, averageMinor: 31_000_00, reached: 2, withGoal: 2 })
    expect(few.months.at(-2)).toMatchObject({ goalMinor: null, reached: false })
    expect(yearSavings(balance, { ...source, goal: undefined }, today)).toMatchObject({ reached: 0, withGoal: 0 })
  })

  it('не теряет месяц, если записанный доход при переводе округлился до нуля', () => {
    const date = '2027-01-05'
    const tiny = { ...source, incomes: [record(date, 'salary', 0.01)], expenses: [record(date, 'products', 117)],
      rates: { ...source.rates, daily: { [date]: { RSD: 1, EUR: 117 } } } }
    const year = yearSavings(fallbackBalance(tiny, 'EUR', period, timeZone), tiny, today)
    expect(yearSavings({ currency: 'EUR', timeZone }, tiny, today, sharedMonth)).toEqual(year)
    expect(year.months).toHaveLength(1)
    expect(year.totalMinor).toBe(-100)
  })

  it('сравнивает цель по курсу конца месяца, без курса нет пунктира и ✓', () => {
    const rates = { ...source.rates, daily: { '2026-03-31': { EUR: 100, RSD: 1 } } }
    const plans = [{ fromMonth: '0000-01', amountMinor: 410_00, currency: 'EUR' }]
    const converted = yearSavings(data, { ...source, rates, goal: { plans } }, today)
    expect(converted.months[1]).toMatchObject({ goalMinor: 41_000_00, reached: true })
    expect(converted.months[2]).toMatchObject({ goalMinor: null, goal: { currency: 'EUR', amountMinor: 410_00 }, reached: false })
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

describe('Цель по месяцам', () => {
  const today = '2027-02-15'
  const rates = { base: 'RSD' as const, date: today, ratesToRsd: { RSD: 1 } }
  const source = { expenses, incomes, incomeCategories, currencies: [], rates, goal }
  const list = monthsList(source, currency, today, timeZone)

  it('2 февраля в «отложили» попадают только записанные доходы, даже если ещё ждём зарплату', () => {
    const february = (incomes: typeof recorded) => monthsList({ ...source, incomes }, currency, '2027-02-02', timeZone)
      .find((item) => item.month === month)
    expect(february(recorded)).toMatchObject({ recordedLeftMinor: null, leftMinor: 145_000_00 })
    expect(february([...recorded, record('2027-02-01', 'freelance', 70_000)]))
      .toMatchObject({ recordedLeftMinor: 5_000_00, leftMinor: 215_000_00 })
  })

  it('показывает год с доходами, текущий месяц и следующие двенадцать, без отметок до конца месяца', () => {
    expect(list).toHaveLength(25)
    expect(list[0].month).toBe('2026-02')
    expect(list.at(-1)?.month).toBe('2028-02')
    expect(list.slice(10, 17).map((item) => [
      item.month, item.goal?.amountMinor, item.own, item.leftMinor, goalReached(item),
    ])).toEqual([
      ['2026-12', 40_000_00, false, 44_000_00, true],
      ['2027-01', 40_000_00, false, 21_000_00, false],
      ['2027-02', 40_000_00, false, 81_300_00, false],
      ['2027-03', 60_000_00, true, null, false],
      ['2027-04', 40_000_00, false, null, false],
      ['2027-05', 40_000_00, false, null, false],
      ['2027-06', 20_000_00, true, null, false],
    ])
    expect(goalEstimate(list, 100)).toEqual({ averageMinor: 35_100_00, bestMinor: 55_000_00, month: '2026-06' })
  })

  it('при смене общей суммы не трогает прошлые месяцы, март и июнь, при сбросе возвращает общую', () => {
    const plans = [...goal.plans, { fromMonth: '2027-02', amountMinor: 45_000_00, currency }]
    const changed = monthsList({ ...source, goal: { ...goal, plans } }, currency, today, timeZone)
    expect(changed.slice(0, 12)).toEqual(list.slice(0, 12))
    expect(changed.slice(12, 17).map((item) => item.goal?.amountMinor)).toEqual([45_000_00, 60_000_00, 45_000_00, 45_000_00, 20_000_00])
    const reset = { ...source, goal: { ...goal, months: goal.months.slice(1) } }
    expect(goalFor('2027-03', reset, currency, today)?.amountMinor).toBe(40_000_00)
    expect(goalFor('2027-06', reset, currency, today)?.amountMinor).toBe(20_000_00)
  })

  it('оставляет свою сумму в наступившем месяце, даже равную общей, и сравнивает с ней после закрытия', () => {
    const march = monthsList(source, currency, '2027-03-01', timeZone).find((item) => item.month === '2027-03')
    expect(march).toMatchObject({ closed: false, own: true, goal: { amountMinor: 60_000_00 } })
    expect(sharedGoalFor('2027-03', source, currency, '2027-03-01')?.amountMinor).toBe(40_000_00)
    const months = [
      { month: '2027-02', currency, amountMinor: 40_000_00 },
      { month: '2026-12', currency, amountMinor: 50_000_00 },
      { month: '2027-01', currency, amountMinor: 20_000_00 },
    ]
    const history = monthsList({ ...source, goal: { ...goal, months } }, currency, today, timeZone)
    expect(history[12]).toMatchObject({ own: true, goal: { amountMinor: 40_000_00 } })
    expect(history.slice(10, 13).map(goalReached)).toEqual([false, true, false])
  })

  it('не добирает старые, удалённые и пустые месяцы, скрывает подсказку до третьего полного итога', () => {
    const few = [
      record('2026-01-31', 'salary', 100_000),
      { ...record('2026-08-05', 'salary', 210_000), deletedAt: now.toISOString() },
      { ...record('2026-09-05', 'salary', 210_000), currency: 'EUR' },
      ...incomes.filter((item) => item.occurredAt >= '2026-12'),
    ]
    const history = monthsList({ ...source, incomes: few }, currency, today, timeZone)
    expect(history.filter((item) => item.closed).map((item) => item.month)).toEqual(['2026-09', '2026-12', '2027-01'])
    expect(history[0].leftMinor).toBeNull()
    expect(goalEstimate(history, 100)).toBeNull()
    const three = monthsList({ ...source, incomes: [...few, record('2026-11-05', 'salary', 210_000)] }, currency, today, timeZone)
    expect(goalEstimate(three, 100)).toEqual({ averageMinor: 19_000_00, bestMinor: 44_000_00, month: '2026-12' })
    expect(monthsList({ ...source, incomes: [] }, currency, today, timeZone)).toHaveLength(13)
  })

  it('пересчитывает свою сумму по курсу на сегодня или конец месяца, без курса оставляет её в своей валюте', () => {
    const months = [...goal.months, { month: '2027-01', amountMinor: 30_000_00, currency }]
    const daily = { '2027-01-31': { EUR: 100 }, [today]: { EUR: 150 } }
    const euro = { ...source, goal: { ...goal, months }, rates: { ...rates, daily } }
    expect(goalFor('2027-01', euro, 'EUR', today)).toEqual({ currency: 'EUR', amountMinor: 300_00 })
    expect(goalFor('2027-03', euro, 'EUR', today)).toEqual({ currency: 'EUR', amountMinor: 400_00 })
    expect(goalFor('2027-03', source, 'EUR', today)).toEqual({ currency, amountMinor: 60_000_00 })
  })
})

describe('Обязательные траты', () => {
  const today = '2027-02-15'
  const rates = { base: 'RSD' as const, date: today, ratesToRsd: { RSD: 1 } }
  const source = { expenses, incomes, incomeCategories, currencies: [], rates, goal }
  const history = (items: typeof expenses) => spendingByCategory({ ...source, expenses: items }, currency, today, timeZone)

  it.each(['2027-02-02', today])('%s — на остальные траты остаётся 101 300 и до, и после зарплаты', (day) => {
    const data = { ...source, incomes: day === today ? incomes : recorded }
    const spending = spendingByCategory(data, currency, day, timeZone)
    const amounts = ['rent', 'utilities', 'phone'].map((id) => roundHundreds(averageSpending(month, spending.get(id))!, 100))
    expect(amounts).toEqual([50_000_00, 12_000_00, 6_700_00])
    const plan = obligatoryPlan(month, spending, categories)
    expect(plan).toBe(68_700_00)
    const current = goalMonths(data, currency, day, timeZone).at(-1)!
    expect(current.incomeMinor).toBe(210_000_00)
    expect(forOtherSpending(current, plan)).toBe(101_300_00)
    expect(forOtherSpending({ ...current, goal: null }, plan)).toBeNull()
    expect(forOtherSpending({ ...current, incomeMinor: 0 }, plan)).toBeNull()
  })

  it('сначала складывает по месяцам, затем взвешивает три последних с тратами и округляет лишь подпись', () => {
    const spending = history([
      record('2027-01-10', 'rent', 400), record('2027-01-15', 'rent', 653),
      record('2026-02-02', 'rent', 50_000), // четвёртый с конца
      record('2026-11-10', 'rent', 1_150), record('2026-08-10', 'rent', 900),
      record('2027-02-01', 'rent', 900), record('2027-02-16', 'rent', 500),
      { ...record('2026-12-01', 'rent', 500), deletedAt: now.toISOString() },
      { ...record('2027-02-02', 'rent', 500), voidedAt: now.toISOString() },
      record('2027-02-15', 'phone', 275), // только в этом месяце
      record('2026-01-31', 'utilities', 900), // за пределами окна телефона
      record('2027-01-01', 'products', 4_500), // не отмечены
    ])
    const average = averageSpending(month, spending.get('rent'))!
    expect(average).toBe((1_053_00 * 3 + 1_150_00 * 2 + 900_00) / 6)
    expect(roundHundreds(average, 100)).toBe(1_100_00)
    expect(roundHundreds(104_949, 100)).toBe(1_000_00)
    expect(roundHundreds(150, 1)).toBe(200)
    expect(averageSpending(month, spending.get('phone'))).toBeUndefined()
    expect(averageSpending(month, spending.get('utilities'))).toBeUndefined()
    expect(obligatoryPlan(month, spending, categories)).toBe(900_00 + 275_00)
  })

  it('для одного месяца берёт его сумму, для двух даёт больший вес последнему', () => {
    const spending = history([record('2026-05-02', 'phone', 100), record('2027-01-01', 'phone', 200)])
    expect(averageSpending('2027-01', spending.get('phone'))).toBe(100_00)
    expect(averageSpending(month, spending.get('phone'))).toBe(500_00 / 3)
    expect(obligatoryPlan(month, spending, categories)).toBe(500_00 / 3)
    spending.get('phone')!.set(month, 0)
    expect(obligatoryPlan(month, spending, categories)).toBe(0)
  })

  it('берёт факт вместо среднего отдельно по каждой категории, учитывает местный день и курс каждой записи', () => {
    const daily = { '2027-01-02': { EUR: 100 }, '2027-01-10': { EUR: 120 } }
    const items = [
      { ...record('2027-01-02', 'rent', 10), currency: 'EUR' },
      { ...record('2027-01-10', 'rent', 10), currency: 'EUR' },
      record('2027-01-02', 'phone', 100),
      { ...record('2027-01-31', 'phone', 400), occurredAt: '2027-01-31T23:15:00Z' },
      record('2027-02-01', 'rent', 1_500),
    ]
    const spending = spendingByCategory({ ...source, expenses: items, rates: { ...rates, daily } }, currency, today, timeZone)
    expect(averageSpending(month, spending.get('rent'))).toBe(2_200_00)
    expect(averageSpending(month, spending.get('phone'))).toBe(100_00)
    expect(obligatoryPlan(month, spending, categories)).toBe(1_900_00)
    expect(obligatoryPlan(month, spending, [])).toBe(0)
    expect(obligatoryPlan(month, history(items), categories)).toBe(1_900_00)
    expect(obligatoryPlan(month, history(items.slice(0, -1)), categories)).toBeNull()
    expect(obligatoryPlan(month, history([...items, { ...record(today, 'phone', 10), currency: 'EUR' }]), categories)).toBeNull()
    const hidden = categories.map((item) => item.id === 'rent' ? { ...item, archivedAt: now.toISOString() } : item)
    expect(obligatoryPlan(month, history(items), hidden)).toBe(400_00)
  })

  it('неделя, «Темп» и карточка берут точную оценку до первой траты, потом сумму всех трат категории', () => {
    const plan = (extra: typeof expenses) => currentMonth({ ...source, categories, expenses: [...variableUtilities, ...extra] }, currency, today, timeZone)
    const before = plan([])
    expect(tempo(before)).toMatchObject({ obligatoryMinor: 69_050_50, forecastMinor: 189_050_50, savedMinor: 20_949_50 })
    expect(weekFromMonth(before)).toMatchObject({ remainingMinor: 40_949_50, limitMinor: 20_450_00 })
    expect(splitFromMonth(before)).toMatchObject({
      monthlyMinor: 100_949_50, weeks: [{}, {}, { availableMinor: 20_450_00 }, { availableMinor: 20_450_00 }],
    })
    const first = record('2027-02-10', 'utilities', 2_000)
    expect(tempo(plan([first]))).toMatchObject({ obligatoryMinor: 58_700_00, forecastMinor: 178_700_00 })
    const after = plan([first, record(today, 'utilities', 8_000)])
    expect(tempo(after)).toMatchObject({ obligatoryMinor: 66_700_00, forecastMinor: 186_700_00 })
    expect(weekFromMonth(after)).toMatchObject({ limitMinor: 21_650_00 })
    expect(splitFromMonth(after)).toMatchObject({
      monthlyMinor: 103_300_00, weeks: [{}, {}, { availableMinor: 21_650_00 }, { availableMinor: 21_650_00 }],
    })
  })
})

describe('Неделя до цели', () => {
  const today = localDateKey(now, timeZone)
  const rates = { base: 'RSD' as const, date: today, ratesToRsd: { RSD: 1 } }
  const source = { expenses, categories, incomes, incomeCategories, currencies: [], rates, goal }
  const onDay = (day: string, items = expenses) => weekLine({ ...source, expenses: items }, currency, day, timeZone)
  const less = [...expenses, record('2027-02-16', 'products', 6_800)]

  it('15 февраля и с тремя блоками — 41 300 на 14 дней, две прошлые недели и две впереди', () => {
    expect(onDay(today)).toMatchObject({
      kind: 'week', days: 14, lastDay: 28, receivedDay: 5, expectedDays: [],
      incomeMinor: 210_000_00, obligatoryCount: 3, obligatoryMinor: 68_700_00, goalMinor: 40_000_00,
      spentMinor: 60_000_00, remainingMinor: 41_300_00, limitMinor: 20_650_00, previousWeeklyMinor: 30_000_00,
      weeks: [
        { from: 1, to: 7, current: false, spentMinor: 30_400_00, availableMinor: null },
        { from: 8, to: 14, current: false, spentMinor: 29_600_00, availableMinor: null },
        { from: 15, to: 21, current: true, spentMinor: 0, availableMinor: 20_650_00 },
        { from: 22, to: 28, current: false, spentMinor: 0, availableMinor: 20_650_00 },
      ],
    })
  })

  it('для валюты без дробной части округляет до единицы', () => {
    const code = 'JPY'
    const data = { ...source, categories: [], currencies: [{ code, name: 'Иена', symbol: '¥', decimals: 0 }],
      goal: { plans: [{ fromMonth: month, currency: code, amountMinor: 100 }] },
      expenses: [{ ...record('2027-02-10', 'products', 0), amountMinor: 346, currency: code }],
      incomes: [{ ...record('2027-02-05', 'salary', 0), amountMinor: 790, currency: code }] }
    expect(weekLine(data, code, today, timeZone)).toMatchObject({
      remainingMinor: 344, limitMinor: 172, previousWeeklyMinor: 173,
      weeks: [{}, {}, { availableMinor: 172 }, { availableMinor: 172 }],
    })
  })

  it.each(['EUR', 'USD', 'RUB'])('в %s округляет неделю, «тратили» и столбики до единицы, остаток хранит точно', (code) => {
    const data = { ...source, categories: [], goal: { plans: [{ fromMonth: month, currency: code, amountMinor: 100_00 }] },
      expenses: [{ ...record('2027-02-10', 'products', 0), amountMinor: 345_20, currency: code }],
      incomes: [{ ...record('2027-02-05', 'salary', 790), currency: code }] }
    const plan = currentMonth(data, code, today, timeZone)
    const weeks = [{}, {}, { availableMinor: 172_00 }, { availableMinor: 172_00 }]
    expect(weekFromMonth(plan)).toMatchObject({
      remainingMinor: 344_80, limitMinor: 172_00, previousWeeklyMinor: 173_00, weeks,
    })
    expect(splitFromMonth(plan)).toMatchObject({ weeks })
    expect(weekLine(data, code, '2027-02-26', timeZone)).toMatchObject({ kind: 'end', limitMinor: 345_00 })
  })

  it('18 февраля — факт по сегодня, темп по вчера и ещё четыре дня этой недели', () => {
    expect(onDay('2027-02-18', less)).toMatchObject({
      kind: 'week', days: 11, remainingMinor: 34_500_00, limitMinor: 21_950_00, previousWeeklyMinor: 27_500_00,
      weeks: [{}, {}, { current: true, spentMinor: 6_800_00, availableMinor: 12_550_00 }, { availableMinor: 21_950_00 }],
    })
    const fridge = [...less, record('2027-02-18', 'products', 45_000)]
    expect(onDay('2027-02-18', fridge)).toMatchObject({
      kind: 'miss', remainingMinor: -10_500_00, beforeGoalMinor: 29_500_00, limitMinor: 18_750_00, previousWeeklyMinor: 27_500_00,
      weeks: [{}, {}, { spentMinor: 51_800_00, availableMinor: null }, { spentMinor: 0, availableMinor: null }],
    })
  })

  it('1-го и 2-го — за 28 дней по вчера, зарплата ожидается, связь уже учтена, будущих трат нет', () => {
    const early = { ...source, incomes: recorded }
    expect(weekLine(early, currency, '2027-02-01', timeZone)).toMatchObject({
      kind: 'week', days: 28, spentMinor: 3_000_00, previousWeeklyMinor: 38_850_00,
    })
    expect(weekLine(early, currency, localDateKey(beforePay, timeZone), timeZone)).toMatchObject({
      kind: 'week', days: 27, expectedDays: [5], incomeMinor: 210_000_00, obligatoryMinor: 68_700_00,
      remainingMinor: 98_300_00, limitMinor: 25_500_00, previousWeeklyMinor: 35_000_00,
    })
    expect(weekLine({ ...early, incomes: [] }, currency, '2027-02-01', timeZone)).toMatchObject({ kind: 'income' })
    expect(weekLine({ ...early, incomes: [], goal: undefined }, currency, '2027-02-01', timeZone)).toBeNull()
  })

  it('сегодняшний доход заменяет ожидание, будущая запись отменяет ожидание, скрытая категория его не даёт', () => {
    const early = { ...source, incomes: recorded }
    expect(weekLine(source, currency, '2027-02-02', timeZone)).toMatchObject({ kind: 'scheduled', scheduledDay: 5 })
    const partial = [...recorded, record('2027-02-02', 'salary', 100_000)]
    expect(weekLine({ ...source, incomes: partial }, currency, '2027-02-02', timeZone)).toMatchObject({ incomeMinor: 100_000_00, expectedDays: [] })
    const archived = incomeCategories.map((item) => ({ ...item, archivedAt: now.toISOString() }))
    expect(weekLine({ ...early, incomeCategories: archived }, currency, today, timeZone)).toMatchObject({ kind: 'income' })
  })

  it('на семь дней ещё даёт неделю, на три дня — сумму до конца, при недостаче бережёт от минуса', () => {
    expect(onDay('2027-02-22')).toMatchObject({ kind: 'week', days: 7, limitMinor: 41_300_00 })
    const end = (extra: number) => onDay('2027-02-26', [...expenses, record('2027-02-25', 'products', extra)])
    expect(end(32_450)).toMatchObject({ kind: 'end', days: 3, spentMinor: 92_450_00, limitMinor: 8_850_00 })
    expect(end(41_300)).toMatchObject({ kind: 'end', remainingMinor: 0, limitMinor: 0 })
    expect(end(41_301)).toMatchObject({ kind: 'miss', remainingMinor: -100, limitMinor: 40_000_00 })
    expect(end(50_000)).toMatchObject({ kind: 'miss', remainingMinor: -8_700_00, beforeGoalMinor: 31_300_00, limitMinor: 31_300_00 })
    expect(end(81_300)).toMatchObject({ kind: 'miss', beforeGoalMinor: 0, limitMinor: 0 })
    expect(end(89_300)).toMatchObject({ kind: 'miss', beforeGoalMinor: -8_000_00, limitMinor: 8_000_00 })
  })

  it('считает по курсам дней и местной дате, со своей целью, без отменённых и удалённых записей', () => {
    const euro = { ...record('2027-02-14', 'products', 10), currency: 'EUR' }
    const atMidnight = { ...euro, occurredAt: '2027-02-14T23:10:00Z' }
    const data = { ...source, expenses: [...expenses, euro, atMidnight, { ...euro, voidedAt: now.toISOString() }, { ...euro, deletedAt: now.toISOString() }],
      goal: { ...goal, months: [{ month, currency, amountMinor: 60_000_00 }] } }
    expect(weekLine(data, currency, today, timeZone)).toMatchObject({ kind: 'rates' })
    const daily = { '2027-02-14': { EUR: 100 }, [today]: { EUR: 120 } }
    expect(weekLine({ ...data, rates: { ...rates, daily } }, currency, today, timeZone)).toMatchObject({
      kind: 'week', spentMinor: 62_200_00, remainingMinor: 19_100_00, limitMinor: 9_550_00, previousWeeklyMinor: 30_500_00,
    })
  })

  it.each([29, 30, 31])('в месяце из %i дней делит последнюю неделю по числу оставшихся дней', (length) => {
    const daily = Array(length).fill(100)
    const weeks = monthWeeks(daily, 25, (length - 25) * 1_000_00, 50_00)
    expect(weeks.slice(3)).toEqual([
      { from: 22, to: 28, current: true, spentMinor: 500, availableMinor: 3_000_00 },
      { from: 29, to: length, current: false, spentMinor: 0, availableMinor: (length - 28) * 1_000_00 },
    ])
  })
})

describe('Темп идущего месяца', () => {
  const today = localDateKey(now, timeZone)
  const rates = { base: 'RSD' as const, date: today, ratesToRsd: { RSD: 1 } }
  const source = { expenses, categories, incomes, incomeCategories, currencies: [], rates, goal }

  it('15 февраля — 68 700 обязательных и две недели по 30 000', () => {
    expect(tempo(currentMonth(source, currency, today, timeZone))).toMatchObject({
      forecastMinor: 188_700_00, savedMinor: 21_300_00, obligatoryMinor: 68_700_00, previousWeeklyMinor: 30_000_00,
    })
  })

  it('2 февраля в 8:50 — аренда и 3 000 остальных, учитываем ещё не оплаченное и ожидаемую зарплату', () => {
    const at = new Date('2027-02-02T08:50:00+01:00')
    const early = { ...source, incomes: recorded, expenses: expenses.filter((item) => Date.parse(item.occurredAt) <= at.getTime()) }
    expect(tempo(currentMonth(early, currency, localDateKey(at, timeZone), timeZone))).toMatchObject({
      forecastMinor: 208_700_00, savedMinor: 1_300_00, obligatoryMinor: 68_700_00, previousWeeklyMinor: 35_000_00,
    })
  })

  it('переключается с 28 дней на дни месяца 8-го, без цели и без доходов тоже даёт прогноз', () => {
    const data = { ...source, goal: undefined, incomes: [] }
    expect(tempo(currentMonth(data, currency, '2027-02-07', timeZone))).toMatchObject({
      forecastMinor: 71_700_00, savedMinor: null, goal: null,
    })
    expect(tempo(currentMonth(data, currency, '2027-02-08', timeZone))).toMatchObject({
      forecastMinor: 190_300_00, savedMinor: null, goal: null,
    })
  })

  it('18-го не умножает округлённую подпись и не прибавляет сегодняшнюю покупку', () => {
    const data = { ...source, expenses: [...expenses, record('2027-02-16', 'products', 6_800), record('2027-02-18', 'products', 45_000)] }
    expect(tempo(currentMonth(data, currency, '2027-02-18', timeZone))).toMatchObject({
      previousWeeklyMinor: 27_500_00, forecastMinor: 68_700_00 + 66_800_00 * 28 / 17,
    })
  })

  it('в последний день марта считает за 31 день, с фактической арендой выше средней и своей целью', () => {
    const data = { ...source, expenses: [...expenses, record('2027-03-01', 'products', 150_000), record('2027-03-31', 'rent', 55_000)] }
    expect(tempo(currentMonth(data, currency, '2027-03-31', timeZone))).toMatchObject({
      forecastMinor: 228_700_00, savedMinor: -18_700_00, goal: { amountMinor: 60_000_00, currency },
    })
  })

  it('без отметок или только с архивными оставляет прежний расчёт', () => {
    for (const changes of [{ obligatory: false }, { archivedAt: now.toISOString() }]) {
      const data = { ...source, categories: categories.map((item) => ({ ...item, ...changes })) }
      expect(tempo(currentMonth(data, currency, today, timeZone))).toBeNull()
    }
  })

  it('берёт курс дня каждой записи, для цели — сегодняшний, не выдаёт неполный прогноз без курса', () => {
    const data = { ...source, expenses: [record('2027-02-01', 'rent', 50_000), record('2027-02-14', 'products', 6_000)] }
    expect(tempo(currentMonth(data, 'EUR', today, timeZone))).toEqual({ kind: 'rates' })
    const daily = { '2027-02-01': { EUR: 100 }, '2027-02-05': { EUR: 105 }, '2027-02-14': { EUR: 120 }, [today]: { EUR: 125 } }
    expect(tempo(currentMonth({ ...data, rates: { ...rates, daily } }, 'EUR', today, timeZone))).toMatchObject({
      forecastMinor: 600_00, savedMinor: 1_400_00, goal: { amountMinor: 320_00, currency: 'EUR' },
    })
  })
})
