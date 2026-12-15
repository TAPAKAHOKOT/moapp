import { describe, expect, it } from 'vitest'
import { positionMinor, stocksOnDay } from './money-math'
import { formatPlaceMoney, formatPriceChange, moneySummary, placeAmountOnDay, placeDraft, placeHistory } from './places'
import { broker, brokerCash, currency, newPrices, now, oldPrices, positions, timeZone } from './test/fixtures/february-2027'
import { localDateKey } from './utils'

const today = localDateKey(now, timeZone)
const then = '2027-02-12'
const prices = { positions, positionDays: [...newPrices, ...oldPrices] }
const rates = { base: 'RSD' as const, date: today, ratesToRsd: { RSD: 1, RUB: 1.316544, EUR: 117.62, BTC: 5_169_660, USDT: 108.5053 } }

describe('Брокер, 15 февраля', () => {
  it('после ввода цен изменились и Брокер, и «Всего» с остальными пятью местами', () => {
    const others = [
      ['Карта в динарах', 'RSD', 182_300_00, 2], ['Т-Банк', 'RUB', 44_960_00, 2], ['Наличные', 'EUR', 800_00, 2],
      ['Холодный кошелёк', 'BTC', 12_000_000, 8], ['Биржа', 'USDT', 150_000_000_000, 8],
    ] as const
    const places = [...others.map(([name, currency], sortOrder) => ({ ...broker, id: name, name, currency, sortOrder, kind: 'sum' as const })), { ...broker, sortOrder: 5 }]
    const amounts = [...others.map(([placeId, , amountMinor, scale]) => ({ placeId, day: then, amountMinor, scale })), ...brokerCash]
    const data = { places, amounts, currency, today, rates, positions }
    const before = moneySummary({ ...data, positionDays: oldPrices })
    const after = moneySummary({ ...data, ...prices })
    expect(before.rows.map((row) => Math.round(row.value!))).toEqual([182_300, 59_192, 94_096, 620_359, 162_758, 432_748])
    expect(Math.round(before.total)).toBe(1_551_453)
    const value = after.rows.find((row) => row.place.id === broker.id)!
    expect(value.amount?.amountMinor).toBe(436_947_79)
    expect(value.daysAgo).toBe(0)
    expect(Math.round(value.value!)).toBe(436_948)
    expect(Math.round(after.total)).toBe(1_555_653)
    expect(stocksOnDay({ ...prices, currency, rates }, broker.id, today, 2)).toMatchObject({ totalMinor: 436_947_79n, changeMinor: 4_199_78n })
    const stocks = stocksOnDay({ ...prices, currency: 'RUB' }, broker.id, today, 2)
    expect(stocks.rows.map(({ current }) => positionMinor(current.sharesE6, current.priceE4, 2))).toEqual([184_000_00n, 96_400_00n, 51_490_00n])
    expect(stocks.rows.map(({ current, previous }) => formatPriceChange(current.priceE4, previous?.priceE4))).toEqual(['▲ 2,1%', '▼ 0,8%', '▲ 0,4%'])
    expect(stocks).toMatchObject({ totalMinor: 331_890_00n, previousDay: then, changeMinor: 3190_00n })
  })

  it('считает прошлый день в евро и не сравнивает рублёвую цену с ценой в евро', () => {
    const data = {
      currency, positions: [positions[0]], rates: { ...rates, daily: { [then]: { EUR: 110, RUB: 1.2 }, [today]: { EUR: 115, RUB: 1.5 } } },
      positionDays: [
        { positionId: 'a', day: then, sharesE6: 2_000_000, priceE4: 8_0000, currency: 'EUR' },
        { positionId: 'a', day: today, sharesE6: 3_000_000, priceE4: 20_0000, currency: 'RUB' },
      ],
    }
    expect(placeAmountOnDay(brokerCash, broker.id, then, data)?.amountMinor).toBe(1760_00)
    const current = stocksOnDay(data, broker.id, today, 2)
    expect(current).toMatchObject({ totalMinor: 90_00n, changeMinor: 0n })
    expect(current.rows[0].previous).toBeUndefined()
  })

  it('рубли и доллары переводит по курсу выбранного дня, а изменение цен — по сегодняшнему и без докупки', () => {
    const first = '2027-02-01'
    const yesterday = '2027-02-14'
    const amounts = [{ ...brokerCash[0], day: first }]
    const data = {
      currency, places: [broker], amounts, today,
      rates: { ...rates, daily: {
        [first]: { RUB: 1.2, USD: 100 }, [yesterday]: { RUB: 1.25, USD: 102 }, [today]: { RUB: 1.5, USD: 110 },
      } },
      positions: [{ ...positions[0], createdDay: first }, { ...positions[1], currency: 'USD', createdDay: first }],
      positionDays: [
        { positionId: 'a', day: first, sharesE6: 10_000_000, priceE4: 10_0000 },
        { positionId: 'b', day: first, sharesE6: 2_000_000, priceE4: 20_0000 },
        { positionId: 'a', day: today, sharesE6: 15_000_000, priceE4: 12_0000 },
        { positionId: 'b', day: today, sharesE6: 2_000_000, priceE4: 19_0000 },
      ],
    }
    expect(placeAmountOnDay(amounts, broker.id, first, data)?.amountMinor).toBe(4_120_00)
    expect(placeAmountOnDay(amounts, broker.id, yesterday, data)?.amountMinor).toBe(4_205_00)
    // 15 × 12 × 1,5 + 2 × 19 × 110. Изменение цен: 10 × 2 × 1,5 − 2 × 1 × 110.
    expect(stocksOnDay(data, broker.id, today, 2)).toMatchObject({ totalMinor: 4_450_00n, changeMinor: -190_00n, previousDay: first })
    expect(moneySummary(data)).toMatchObject({ total: 4450, change: 330, missingRates: [] })
    expect(stocksOnDay({ ...data, currency: 'USD' }, broker.id, today, 2)).toMatchObject({ totalMinor: 40_45n, changeMinor: -173n })
    expect(moneySummary({ ...data, rates })).toMatchObject({ total: 0, change: null, missingRates: ['USD'], rows: [{ value: null }] })
    const sold = data.positionDays.map((row) => row.day === today && row.positionId === 'b' ? { ...row, sharesE6: 0 } : row)
    expect(stocksOnDay({ ...data, rates, positionDays: sold }, broker.id, today, 2)).toMatchObject({
      totalMinor: 236_98n, changeMinor: null,
    })
  })

  it('докупка на 18 400 ₽ меняет сумму, рост от цены остаётся 3 190 ₽ и прошлые дни те же', () => {
    const bought = { currency: 'RUB', positions, positionDays: prices.positionDays.map((item) => item === newPrices[0] ? { ...item, sharesE6: 110_000_000 } : item) }
    expect(stocksOnDay(bought, broker.id, today, 2)).toMatchObject({ totalMinor: 350_290_00n, changeMinor: 3190_00n, previousDay: then })
    expect(placeAmountOnDay(brokerCash, broker.id, then, bought)?.amountMinor).toBe(328_700_00)
    expect(placeAmountOnDay(brokerCash, broker.id, '2027-02-14', bought)?.amountMinor).toBe(328_700_00)
    const removed = { ...bought, positions: positions.map((item) => item.id === 'c' ? { ...item, archivedDay: today, archivedAt: now.toISOString() } : item) }
    expect(placeAmountOnDay(brokerCash, broker.id, today, removed)?.amountMinor).toBe(298_800_00)
    expect(placeAmountOnDay(brokerCash, broker.id, then, removed)?.amountMinor).toBe(328_700_00)
  })

  it('после удаления последней акции сумма нулевая, «Раньше» и «с 1-го» учитывают прошлые цены', () => {
    const amounts = [{ ...brokerCash[0], day: '2027-01-01' }]
    const position = { ...positions[0], createdDay: '2027-01-20', archivedDay: today, archivedAt: now.toISOString() }
    const data = { currency: 'RUB', positions: [position], positionDays: [
      { positionId: position.id, day: position.createdDay, sharesE6: 10_000_000, priceE4: 500_0000 },
      { positionId: position.id, day: then, sharesE6: 10_000_000, priceE4: 510_0000 },
    ] }
    const summary = moneySummary({ places: [broker], amounts, ...data, rates, today })
    expect(summary).toMatchObject({ total: 0, change: -5000 })
    expect(placeHistory(amounts, broker.id, today, data).map((row) => [row.day, row.amount.amountMinor, row.delta])).toEqual([
      [today, 0, -5100], [then, 5100_00, 100], ['2027-01-20', 5000_00, 5000], ['2027-01-01', 0, null],
    ])
    expect(placeDraft({ amounts, place: { ...broker, currency: 'RUB' }, draftMajor: 0, scale: 2, rates, today, ...data }).base).toEqual({ day: then, delta: -5100 })
  })

  it('считает только акции даже со старым ненулевым остатком в кэше, покупка не даёт роста', () => {
    const amounts = [{ ...brokerCash[0], amountMinor: 800_00 }]
    const portfolio = { places: [broker], amounts, rates, today, currency: 'RUB' }
    expect(moneySummary(portfolio).total).toBe(0)
    const data = {
      currency: 'RUB', positions: [{ ...positions[0], createdDay: today }],
      positionDays: [{ positionId: positions[0].id, day: today, sharesE6: 10_000_000, priceE4: 500_0000 }],
    }
    expect(moneySummary({ ...portfolio, ...data }).total).toBe(5000)
    expect(placeAmountOnDay(amounts, broker.id, today, data)?.amountMinor).toBe(5000_00)
    expect(stocksOnDay(data, broker.id, today, 2).changeMinor).toBe(0n)
    expect(placeAmountOnDay(amounts, broker.id, '2027-02-14', { ...data, places: [broker] })?.amountMinor).toBe(0)
  })

  it('у новой акции нет роста, ноль штук остаётся в списке, сравнение идёт с последней датой всего места', () => {
    const data = { currency: 'RUB', positions, positionDays: [oldPrices[0], { ...oldPrices[1], day: '2027-02-13' }, { ...newPrices[0], sharesE6: 0 }, newPrices[2]] }
    const result = stocksOnDay(data, broker.id, today, 2)
    expect(result.previousDay).toBe('2027-02-13')
    expect(result.changeMinor).toBe(3800_00n)
    expect(result.rows.map(({ current }) => current.sharesE6)).toEqual([0, 40_000_000, 1_900_000_000])
    expect(result.rows[2].previous).toBeUndefined()
    expect(result.totalMinor).toBe(148_690_00n)
  })

  it('считает в целых до конца, в том числе на границе половины копейки', () => {
    expect(positionMinor(10_000_000_000, 100_000_000, 2)).toBe(10_000_000_000n)
    // 10 049,999999 × 10 000,0001 = 100 500 000,9949999999. Number округлил бы вверх на копейку.
    expect(positionMinor(10_049_999_999, 100_000_001, 2)).toBe(10_050_000_099n)
    expect(positionMinor(500_000, 100, 2)).toBe(1n)
    expect(positionMinor(500_000, 100, 3)).toBe(5n)
    expect(positionMinor(500_000, 100, 0)).toBe(0n)
    const data = { currency: 'RUB', positions, positionDays: oldPrices.slice(0, 2).map((item) => ({ ...item, sharesE6: 400_000, priceE4: 100 })) }
    expect(stocksOnDay(data, broker.id, today, 2).totalMinor).toBe(1n) // 0,004 + 0,004
    const halfDown = { ...oldPrices[0], sharesE6: 500_000, priceE4: 200 }
    expect(stocksOnDay({ currency: 'RUB', positions, positionDays: [halfDown, { ...halfDown, day: today, priceE4: 100 }] }, broker.id, today, 2).changeMinor).toBe(-1n)
    // 100 500 000,9949999999 × 3 ≈ 301 500 002,9849999997. Не округляем до пересчёта.
    const precise = { currency, rates: { ...rates, ratesToRsd: { RUB: 3 } }, positions,
      positionDays: [{ ...oldPrices[0], sharesE6: 10_049_999_999, priceE4: 100_000_001 }] }
    expect(stocksOnDay(precise, broker.id, today, 2).totalMinor).toBe(30_150_000_298n)
    const large = positionMinor(1_000_000_000_000_001, 1_000_000_000, 2)
    expect(formatPlaceMoney(large, 2, 'RUB').replace(/\s/g, ' ')).toBe('100 000 000 000 000,10 ₽')
  })
})
