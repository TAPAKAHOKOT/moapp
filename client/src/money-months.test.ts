import { describe, expect, it } from 'vitest'
import { moneyMonths, moneySummary } from './places'
import { broker, brokerCash, currency, newPrices, now, oldPrices, positions, timeZone } from './test/fixtures/february-2027'
import { localDateKey } from './utils'

const today = localDateKey(now, timeZone)
const rates = { base: 'RSD' as const, date: today, ratesToRsd: { RSD: 1, RUB: 1.316544, EUR: 117.62, BTC: 5_169_660, USDT: 108.5053 } }
const wallet = (id: string) => ({ ...broker, kind: 'sum' as const, name: id, id, currency: id })
const amount = (placeId: string, day: string, value: number, scale = 2) =>
  ({ placeId, day, amountMinor: Math.round(value * 10 ** scale), scale })
const card = wallet('RSD')

describe('Деньги по месяцам на 15 февраля 2027', () => {
  it('берёт 12 концов месяца и тот же итог, что в «Деньгах», а сравнивает с 15-м, не с концом февраля', () => {
    const places = [card, wallet('RUB'), wallet('EUR'), wallet('BTC'), wallet('USDT'), broker]
      .map((place, sortOrder) => ({ ...place, sortOrder }))
    const placeAmounts = [
      amount('RSD', '2026-02-15', 100_000), amount('RSD', '2026-02-28', 110_000), amount('RSD', '2027-02-13', 182_300),
      amount('RUB', '2027-02-06', 44_960), amount('EUR', '2027-01-05', 800),
      amount('BTC', '2027-01-26', .12, 8), amount('USDT', '2027-01-26', 1_500, 8), ...brokerCash,
    ]
    const data = { places, placeAmounts, positions, positionDays: oldPrices,
      rates: { ...rates, daily: { '2027-01-31': { EUR: 117, BTC: 5_000_000, USDT: 108 } } } }
    const { points, since, change } = moneyMonths(data, currency, today).series!
    expect(points.map(({ day }) => day)).toEqual([
      '2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31', '2026-06-30', '2026-07-31',
      '2026-08-31', '2026-09-30', '2026-10-31', '2026-11-30', '2026-12-31', '2027-01-31', today,
    ])
    expect(points.slice(0, 11).every(({ total }) => total === 110_000)).toBe(true)
    expect(points.at(-2)?.total).toBe(110_000 + 93_600 + 600_000 + 162_000)
    const summary = moneySummary({ ...data, amounts: placeAmounts, currency, today })
    expect(summary.rows.map(({ value }) => Math.round(value!))).toEqual([182_300, 59_192, 94_096, 620_359, 162_758, 432_748])
    expect(points.at(-1)?.total).toBe(summary.total)
    expect(Math.round(summary.total)).toBe(1_551_453)
    expect(since).toBeNull()
    expect(Math.round(change)).toBe(1_451_453)
  })

  it('ставит дату самого старого курса из вошедших в «Сейчас», включая валюту итога', () => {
    const places = [card, wallet('BTC'), wallet('USDT'), wallet('ADA')]
    const placeAmounts = [amount('RSD', '2026-09-01', 10), ...['BTC', 'USDT', 'ADA'].map((coin) => amount(coin, '2027-01-01', 1, 8))]
    const quoteDates = { BTC: '2027-02-13', USDT: today, RSD: '2027-02-14', ADA: '2027-01-05' }
    const data = { places, placeAmounts, rates: { ...rates, quoteDates } }
    const summary = moneySummary({ ...data, amounts: placeAmounts, currency, today })
    expect(summary.missingRates).toEqual(['ADA'])
    expect(summary.rateDay).toBe(quoteDates.BTC)
    expect(moneyMonths(data, currency, today).rateDay).toBe(summary.rateDay)
    const withoutBtc = { ...data, places: places.filter((place) => place.id !== 'BTC') }
    expect(moneyMonths(withoutBtc, currency, today).rateDay).toBe(quoteDates.RSD)
    expect(moneyMonths(withoutBtc, 'EUR', today).rateDay).toBe(today)
    expect(moneyMonths({ ...data, places: [card] }, currency, today)).toMatchObject({ hasCoins: false, rateDay: undefined })
  })

  it('пересчитывает неизменные суммы по курсам дней, заполняет пропуски кэша, исключает удалённое отовсюду', () => {
    const cash = wallet('EUR')
    const coin = wallet('BTC')
    const data = {
      placeAmounts: [amount('EUR', '2024-01-02', 10), amount('BTC', '2026-11-23', .1, 8)],
      rates: { ...rates, daily: {
        '2026-11-25': { EUR: 115, BTC: 4_000_000 }, '2026-12-31': { EUR: 116, BTC: 4_200_000 },
        '2027-02-01': { EUR: 117, BTC: 4_500_000 },
      } },
    }
    const both = moneyMonths({ ...data, places: [cash, coin] }, currency, today).series!
    expect(both.points.slice(0, 9).map(({ total }) => total)).toEqual(Array(9).fill(1150))
    expect(both.points.slice(9).map(({ total }) => total)).toEqual([401_150, 421_160, 421_160, 518_142.2])
    const removed = moneyMonths({ ...data, places: [{ ...cash, archivedAt: now.toISOString() }, coin] }, currency, today)
    expect(removed.firstMonth).toBe('2026-11')
    expect(removed.series?.points.map(({ total }) => total)).toEqual([400_000, 420_000, 420_000, 516_966])
    expect(removed.series).toMatchObject({ since: '2026-11', change: 116_966 })
    expect(moneyMonths({ ...data, places: [] }, currency, today).series).toBeNull()
  })

  it('докупка 10 штук сегодня и удаление фонда меняют только «сейчас»', () => {
    const start = '2024-02-12'
    const held = positions.map((item) => ({ ...item, createdDay: start }))
    const saved = oldPrices.map((entry) => ({ ...entry, day: start }))
    const data = { places: [broker], placeAmounts: [amount(broker.id, start, 0)], positions: held, rates,
      positionDays: [...saved, ...newPrices] }
    const before = moneyMonths(data, currency, today).series!
    const bought = { ...data, positionDays: [...data.positionDays.filter((entry) => entry !== newPrices[0]),
      { ...newPrices[0], sharesE6: 110_000_000 }] }
    const after = moneyMonths(bought, currency, today).series!
    expect(before.points.slice(0, -1).map(({ total }) => total)).toEqual(Array(12).fill(432_748.01))
    expect(after.points.slice(0, -1)).toEqual(before.points.slice(0, -1))
    expect(after.points.at(-1)?.total).toBe(Math.round(350_290 * 1.316544 * 100) / 100)
    expect(after.change - before.change).toBeCloseTo(18_400 * 1.316544, 2)
    const sold = held.map((item) => item.id === 'c' ? { ...item, archivedDay: today, archivedAt: now.toISOString() } : item)
    const removed = moneyMonths({ ...bought, positions: sold }, currency, today).series!
    expect(removed.points.slice(0, -1)).toEqual(before.points.slice(0, -1))
    expect(removed.points.at(-1)?.total).toBe(Math.round(298_800 * 1.316544 * 100) / 100)
  })

  it('два закрытых месяца нужны даже при нескольких обновлениях, отсчёт от первой суммы', () => {
    const history = (day: string) => moneyMonths({ places: [card], rates, placeAmounts: [
      amount(card.id, today, 0), amount(card.id, day, 200), amount(card.id, '2027-02-12', 100),
    ] }, currency, today)
    expect(history('2027-02-01')).toEqual({ firstMonth: '2027-02', series: null })
    expect(history('2027-01-01').series).toBeNull()
    expect(history('2026-12-31').series).toEqual({ since: '2026-12', change: -200, points: [
      { day: '2026-12-31', total: 200 }, { day: '2027-01-31', total: 200 }, { day: today, total: 0 },
    ] })
    expect(history('2026-02-16').series).toMatchObject({ since: '2026-02', change: -200 })
  })

  it('29 февраля сравнивает с 28 февраля, даже если 1 марта сумма уже изменилась', () => {
    const series = moneyMonths({ places: [card], rates, placeAmounts: [
      amount(card.id, '2023-02-28', 100), amount(card.id, '2023-03-01', 150),
    ] }, currency, '2024-02-29').series!
    expect(series).toMatchObject({ since: null, change: 50 })
  })
})
