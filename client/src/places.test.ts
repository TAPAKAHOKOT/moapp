import { describe, expect, it } from 'vitest'
import { formatAssetAmount } from './format'
import type { Place, PlaceAmount, RateSnapshot } from './types'
import {
  changeTone, coinHistory, convertMajor, formatChange, formatCompactChange, formatDayMonth, formatDaysAgo, formatMoneyCompact, formatPlaceChange, formatPlaceDelta, formatPlaceMoney,
  formatWhole, isStale, moneySummary, placeAmountOnDay, placeDraft, placeHistory, totalCaption, withPlace, withPlaceAmount, withoutPlace,
} from './places'

// Intl ставит между разрядами неразрывный пробел; сравниваем с обычным.
const plain = (text: string) => text.replace(/[  ]/g, ' ')

const place = (id: string, name: string, currency: string, sortOrder: number, createdAt = '2026-01-10T10:00:00.000Z'): Place => ({
  id, name, currency, kind: 'sum', sortOrder, version: 1, createdAt, createdByUserId: null, archivedAt: null,
})
const amount = (placeId: string, day: string, major: number, scale = 2): PlaceAmount => ({ placeId, day, amountMinor: Math.round(major * 10 ** scale), scale })

/*
 * Пример из 00-architecture.md: сейчас понедельник, 15 февраля 2027, 9:40 по Белграду, валюта пространства — RSD.
 * Курс рубля 1,316544 RSD, евро 117,62 RSD. Базовый набор — только фиат, в полном примере ещё два кошелька.
 */
describe('the February 2027 example', () => {
  const today = '2027-02-15'
  const rates: RateSnapshot = {
    base: 'RSD',
    date: today,
    ratesToRsd: { RSD: 1, RUB: 1.316544, EUR: 117.62 },
    daily: { [today]: { RSD: 1, RUB: 1.316544, EUR: 117.62 } },
  }
  const places = [
    place('card', 'Карта в динарах', 'RSD', 0),
    place('tbank', 'Т-Банк', 'RUB', 1),
    place('cash', 'Наличные', 'EUR', 2),
    place('broker', 'Брокер', 'RUB', 3),
  ]
  const amounts = [
    amount('card', '2027-02-13', 182_300),
    amount('tbank', '2027-01-15', 42_500),
    amount('tbank', '2027-01-25', 51_000),
    amount('tbank', '2027-02-06', 44_960),
    amount('cash', '2027-01-05', 800),
    amount('broker', '2027-02-12', 328_700),
  ]

  it('adds the places up in dinars at today’s rate: 182 300 + 59 192 + 94 096 + 432 748 = 768 336', () => {
    const summary = moneySummary({ places, amounts, rates, currency: 'RSD', today })
    expect(summary.rows.map((row) => formatWhole(row.value!))).toEqual(['182 300', '59 192', '94 096', '432 748'].map((text) => text.replace(/ /g, ' ')))
    expect(plain(formatWhole(summary.total))).toBe('768 336')
    expect(summary.missingRates).toEqual([])
  })

  it('includes 0,12 BTC and 1 500 USDT in the 15 February total', () => {
    const summary = moneySummary({
      places: [...places, place('wallet', 'Холодный кошелёк', 'BTC', 4), place('exchange', 'Биржа', 'USDT', 5)],
      amounts: [...amounts, amount('wallet', '2027-01-26', 0.12, 8), amount('exchange', '2027-01-26', 1_500, 8)],
      rates: { ...rates, daily: { [today]: { ...rates.ratesToRsd, BTC: 5_169_660, USDT: 108.5053 } } },
      currency: 'RSD', today,
    })
    expect(summary.rows.slice(-2).map((row) => plain(formatWhole(row.value!)))).toEqual(['620 359', '162 758'])
    expect(plain(formatWhole(summary.total))).toBe('1 551 453')
  })

  it('tells when each place was updated, and cash from 41 days ago is stale', () => {
    const summary = moneySummary({ places, amounts, rates, currency: 'RSD', today })
    expect(summary.rows.map((row) => formatDaysAgo(row.daysAgo!))).toEqual(['2 дня назад', '9 дней назад', '41 день назад', '3 дня назад'])
    expect(summary.rows.map((row) => isStale(row.daysAgo))).toEqual([false, false, true, false])
    expect(plain(formatPlaceMoney(summary.rows[1]!.amount!.amountMinor, 2, 'RUB'))).toBe('44 960 ₽')
    expect(plain(formatPlaceMoney(summary.rows[2]!.amount!.amountMinor, 2, 'EUR'))).toBe('800 €')
  })

  it('a new Т-Банк amount of 52 300 ₽ is about 68 855 RSD and ▲ 7 340 ₽ since 6 February', () => {
    const draft = placeDraft({ place: places[1]!, amounts, scale: 2, draftMajor: 52_300, rates, currency: 'RSD', today })
    expect(plain(formatWhole(draft.value!))).toBe('68 855')
    expect(draft.base).toEqual({ day: '2027-02-06', delta: 7_340 })
    expect(plain(formatPlaceChange(draft.base!.delta, 2, 'RUB'))).toBe('▲ 7 340 ₽')
    expect(formatDayMonth(draft.base!.day, today)).toBe('6 февраля')
  })

  it('«Раньше» lists Т-Банк newest first: ▼ 6 040, ▲ 8 500 and nothing for the first amount', () => {
    const history = placeHistory(amounts, 'tbank', today)
    expect(history.map((row) => [row.day, row.delta === null ? '' : plain(formatPlaceDelta(row.delta, 2))])).toEqual([
      ['2027-02-06', '▼ 6 040'],
      ['2027-01-25', '▲ 8 500'],
      ['2027-01-15', ''],
    ])
    expect(history.map((row) => formatDayMonth(row.day, today))).toEqual(['6 февраля', '25 января', '15 января'])
  })

  it('the small card says 1,55 млн and ▲ 87 тыс.', () => {
    expect(plain(formatMoneyCompact(1_551_453))).toBe('1,55 млн')
    expect(plain(formatMoneyCompact(86_600))).toBe('87 тыс.')
    expect(plain(formatChange(86_600))).toBe('▲ 86 600')
  })
})

describe('the amount of a place on a day', () => {
  const amounts = [amount('a', '2026-11-03', 100), amount('a', '2026-11-20', 250), amount('b', '2026-11-25', 9)]

  it('is the last amount on or before that day, and there is none before the first one', () => {
    expect(placeAmountOnDay(amounts, 'a', '2026-11-02')).toBeUndefined()
    expect(placeAmountOnDay(amounts, 'a', '2026-11-03')?.amountMinor).toBe(10_000)
    expect(placeAmountOnDay(amounts, 'a', '2026-11-19')?.amountMinor).toBe(10_000)
    expect(placeAmountOnDay(amounts, 'a', '2026-12-31')?.amountMinor).toBe(25_000)
    expect(placeAmountOnDay(amounts, 'b', '2026-11-24')).toBeUndefined()
  })
})

describe('the total and «▲ с 1-го» on our own numbers', () => {
  // Сегодня 13 декабря 2026. На 1-е евро стоило 117 RSD, сегодня 118; доллар — 108 и 110.
  const today = '2026-12-13'
  const rates: RateSnapshot = {
    base: 'RSD',
    date: '2026-12-12',
    ratesToRsd: { RSD: 1, EUR: 118, USD: 110 },
    daily: {
      [today]: { RSD: 1, EUR: 118, USD: 110 },
      '2026-12-01': { RSD: 1, EUR: 117, USD: 108 },
    },
  }

  it('compares the same places now and on the 1st, each at its own day’s rate', () => {
    const places = [place('cash', 'Наличные', 'EUR', 0), place('card', 'Карта', 'RSD', 1)]
    const amounts = [amount('cash', '2026-11-20', 1_000), amount('cash', '2026-12-10', 1_200), amount('card', '2026-11-30', 50_000), amount('card', today, 40_000)]
    const summary = moneySummary({ places, amounts, rates, currency: 'RSD', today })
    expect(summary.total).toBe(1_200 * 118 + 40_000)
    // На 1-е: 1 000 € × 117 + 50 000 = 167 000; сейчас: 1 200 € × 118 + 40 000 = 181 600.
    expect(summary.change).toBe(181_600 - 167_000)
    expect(summary.firstDay).toBe('2026-12-01')
  })

  it('leaves a place added after the 1st out of the comparison but keeps it in the total', () => {
    const places = [place('cash', 'Наличные', 'EUR', 0), place('new', 'Новая карта', 'RSD', 1, '2026-12-13T08:00:00.000Z')]
    const amounts = [amount('cash', '2026-11-20', 1_000), amount('new', today, 30_000)]
    const summary = moneySummary({ places, amounts, rates, currency: 'RSD', today })
    expect(summary.total).toBe(1_000 * 118 + 30_000)
    expect(summary.change).toBe(1_000 * 118 - 1_000 * 117)
  })

  it('has nothing to compare when every place is newer than the 1st', () => {
    const summary = moneySummary({ places: [place('new', 'Карта', 'RSD', 0)], amounts: [amount('new', today, 5)], rates, currency: 'RSD', today })
    expect(summary.change).toBeNull()
    expect(summary.total).toBe(5)
  })

  it('keeps a place untouched for two years in the total and in the comparison: only the rate moved', () => {
    const summary = moneySummary({ places: [place('old', 'Старый счёт', 'USD', 0)], amounts: [amount('old', '2024-11-02', 500)], rates, currency: 'RSD', today })
    expect(summary.rows[0]!.daysAgo).toBe(771)
    expect(summary.total).toBe(500 * 110)
    expect(summary.change).toBe(500 * 110 - 500 * 108)
  })

  it('shows a place without a rate in its own currency, out of the total and the comparison', () => {
    const places = [place('cash', 'Наличные', 'EUR', 0), place('gbp', 'Фунты', 'GBP', 1)]
    const amounts = [amount('cash', '2026-11-20', 10), amount('gbp', '2026-11-20', 300)]
    const summary = moneySummary({ places, amounts, rates, currency: 'RSD', today })
    expect(summary.rows[1]!.value).toBeNull()
    expect(summary.missingRates).toEqual(['GBP'])
    expect(summary.total).toBe(10 * 118)
    expect(summary.change).toBe(10 * 118 - 10 * 117)
  })

  it('counts an empty place as zero and orders places by their order, then by creation', () => {
    const places = [place('b', 'Б', 'RSD', 1), place('z', 'Я', 'RSD', 0, '2026-12-02T00:00:00.000Z'), place('a', 'А', 'RSD', 0, '2026-12-01T00:00:00.000Z')]
    const amounts = [amount('a', today, 0), amount('b', today, 7), amount('z', today, 3)]
    const summary = moneySummary({ places, amounts, rates, currency: 'RSD', today })
    expect(summary.rows.map((row) => row.place.id)).toEqual(['a', 'z', 'b'])
    expect(summary.total).toBe(10)
  })

  it('totals in the workspace currency even when it is not the dinar', () => {
    const summary = moneySummary({ places: [place('card', 'Карта', 'RSD', 0)], amounts: [amount('card', today, 11_800)], rates, currency: 'EUR', today })
    expect(summary.total).toBeCloseTo(100)
    expect(convertMajor(100, 'EUR', 'EUR', rates, today, 2)).toBe(100)
  })

  it('compares a new amount with the last one before today: today’s own amount is the one being replaced', () => {
    const amounts = [amount('cash', '2026-12-05', 1_000), amount('cash', today, 1_100)]
    const draft = placeDraft({ place: { id: 'cash', currency: 'EUR' }, amounts, scale: 2, draftMajor: 1_250, rates, currency: 'RSD', today })
    expect(draft.base).toEqual({ day: '2026-12-05', delta: 250 })
    expect(draft.value).toBe(1_250 * 118)
    const unchanged = placeDraft({ place: { id: 'cash', currency: 'EUR' }, amounts, scale: 2, draftMajor: 1_000, rates, currency: 'RSD', today })
    expect(unchanged.base).toBeNull()
    const first = placeDraft({ place: { id: 'cash', currency: 'EUR' }, amounts: [amount('cash', today, 5)], scale: 2, draftMajor: 7, rates, currency: 'RSD', today })
    expect(first.base).toBeNull()
  })

  it('caps «Раньше» at the latest amounts, still comparing each with the one before it', () => {
    const amounts = Array.from({ length: 8 }, (_, index) => amount('cash', `2026-11-${String(index + 10)}`, 100 + index * 10))
    const history = placeHistory(amounts, 'cash', today)
    expect(history).toHaveLength(5)
    expect(history[0]!.day).toBe('2026-11-17')
    expect(history.every((row) => row.delta === 10)).toBe(true)
  })

  /*
   * Второй участник живёт в UTC+14: у него уже 14 декабря, у этого телефона ещё 13-е. Его запись на 14-е — впереди.
   */
  it('keeps «Раньше» and the card on this phone’s calendar: an amount ahead waits for its day', () => {
    const places = [place('card', 'Карта', 'RSD', 0)]
    const amounts = [amount('card', '2026-11-30', 100), amount('card', '2026-12-10', 150), amount('card', '2026-12-14', 200)]
    const summary = moneySummary({ places, amounts, rates, currency: 'RSD', today })
    expect(summary.rows[0]!.amount?.day).toBe('2026-12-10')
    expect(summary.rows[0]!.daysAgo).toBe(3)
    expect(summary.total).toBe(150)
    expect(placeHistory(amounts, 'card', today).map((row) => [row.day, row.amount.amountMinor, row.delta])).toEqual([
      ['2026-12-10', 15_000, 50],
      ['2026-11-30', 10_000, null],
    ])
    // Наступило 14-е и на этом телефоне — запись встаёт в карточку и в «Раньше».
    expect(placeHistory(amounts, 'card', '2026-12-14')[0]).toEqual({ day: '2026-12-14', amount: amounts[2], delta: 50 })
  })

  it('shows a place whose only amount is still ahead as today’s, so its row is never empty', () => {
    const places = [place('cash', 'Наличные', 'EUR', 0), place('fresh', 'Новая карта', 'RSD', 1, '2026-12-13T20:00:00.000Z')]
    const amounts = [amount('cash', '2026-11-20', 1_000), amount('fresh', '2026-12-14', 30_000)]
    const summary = moneySummary({ places, amounts, rates, currency: 'RSD', today })
    expect(summary.rows[1]!.amount?.amountMinor).toBe(3_000_000)
    expect(formatDaysAgo(summary.rows[1]!.daysAgo!)).toBe('сегодня')
    expect(summary.total).toBe(1_000 * 118 + 30_000)
    // В сравнение с 1-м такое место не входит: на 1-е его ещё не было.
    expect(summary.change).toBe(1_000 * 118 - 1_000 * 117)
    expect(placeHistory(amounts, 'fresh', today)).toEqual([])
  })
})

describe('words', () => {
  it('counts days in Russian and marks dates older than 30 days', () => {
    expect([0, 1, 2, 5, 21, 41].map(formatDaysAgo)).toEqual(['сегодня', 'вчера', '2 дня назад', '5 дней назад', '21 день назад', '41 день назад'])
    expect([isStale(30), isStale(31), isStale(null)]).toEqual([false, true, false])
  })

  it('names the total’s currency and adds the year only for another year', () => {
    expect(totalCaption('RSD')).toBe('Всё в динарах по курсу на сегодня')
    expect(totalCaption('EUR')).toBe('Всё в евро по курсу на сегодня')
    expect(totalCaption('KZT')).toBe('Всё в KZT по курсу на сегодня')
    expect(formatDayMonth('2025-12-31', '2026-01-05')).toBe('31 декабря 2025')
  })

  it('colours a change by its sign, a hundredth included, and a whole total by what it shows', () => {
    // 100 → 100,01 — это рост, а не «без изменений»; дробное падение — нейтральное ▼.
    expect([changeTone(100.01 - 100), changeTone(99.99 - 100), changeTone(0)]).toEqual(['up', 'down', 'flat'])
    expect([formatPlaceChange(100.01 - 100, 2, 'EUR'), formatPlaceDelta(99.99 - 100, 2)].map(plain)).toEqual(['▲ 0,01 €', '▼ 0,01'])
    // Итог — в целых: 0,3 на экране — «0», и цвет у него нейтральный (карточка передаёт округлённое).
    expect([formatChange(0.3), changeTone(Math.round(0.3))]).toEqual(['0', 'flat'])
  })

  it('shows minor units only when they are there, and the arrow only when something changed', () => {
    expect(plain(formatPlaceMoney(150_050, 2, 'USD'))).toBe('1 500,50 $')
    expect(plain(formatPlaceMoney(0, 2, 'EUR'))).toBe('0 €')
    expect([formatChange(-6_040.4), formatChange(0.3)].map(plain)).toEqual(['▼ 6 040', '0'])
    expect(plain(formatMoneyCompact(1_500))).toBe('1,5 тыс.')
    expect(plain(formatMoneyCompact(950))).toBe('950')
  })
})

describe('workspace data after the server answered', () => {
  it('replaces a place by id or adds a created one last, and a day amount replaces the one of the same day', () => {
    const cash = place('cash', 'Наличные', 'EUR', 0)
    expect(withPlace(undefined, cash, { add: true })).toEqual([cash])
    expect(withPlace([cash], { ...cash, name: 'Кошелёк', version: 2 })).toEqual([{ ...cash, name: 'Кошелёк', version: 2 }])
    const amounts = [amount('cash', '2026-12-01', 10), amount('cash', '2026-12-13', 20)]
    expect(withPlaceAmount({ places: [cash], placeAmounts: amounts }, amount('cash', '2026-12-13', 25))).toEqual([amount('cash', '2026-12-01', 10), amount('cash', '2026-12-13', 25)])
    expect(withPlaceAmount({ places: [cash] }, amount('cash', '2026-12-13', 5))).toEqual([amount('cash', '2026-12-13', 5)])
  })

  // Ревью круга 2, блокер 2: ответ, пришедший позже свежих данных, не откатывает их.
  it('does not bring back a place deleted while the answer was on its way, nor replace a newer version with an older one', () => {
    const cash = place('cash', 'Наличные', 'EUR', 0)
    const renamed = { ...cash, name: 'Кошелёк', version: 3 }
    expect(withPlace([], { ...cash, version: 2 })).toEqual([])
    expect(withPlace([renamed], { ...cash, name: 'Копилка', version: 2 })).toEqual([renamed])
    expect(withPlace([renamed], { ...cash, name: 'Копилка', version: 2 }, { add: true })).toEqual([renamed])
    expect(withPlaceAmount({ places: [], placeAmounts: [] }, amount('cash', '2026-12-13', 25))).toEqual([])
  })

  it('takes a deleted place away together with its amounts', () => {
    const data = { places: [place('a', 'А', 'RSD', 0), place('b', 'Б', 'RSD', 1)], placeAmounts: [amount('a', '2026-12-01', 1), amount('b', '2026-12-01', 2)] }
    expect(withoutPlace(data, 'a')).toEqual({ places: [data.places[1]], placeAmounts: [data.placeAmounts[1]] })
    expect(withoutPlace({}, 'a')).toEqual({ places: [], placeAmounts: [] })
  })

  it('shortens the growth for the small card', () => {
    expect([formatCompactChange(86_600), formatCompactChange(-1_500), formatCompactChange(0.2)].map(plain)).toEqual(['▲ 87 тыс.', '▼ 1,5 тыс.', '0'])
  })
})

describe('coin places', () => {
  const today = '2027-02-15'
  const wallet = place('w', 'Кошелёк', 'ETH', 1)
  const amounts = [
    amount('w', '2027-02-14', 3, 8), amount('w', '2027-02-11', 1, 8),
    amount('other', today, 90, 8), amount('w', '2027-02-13', 3, 8),
    amount('w', '2027-02-16', 4, 8),
  ]
  const rates: RateSnapshot = {
    base: 'RSD', date: today, ratesToRsd: { RSD: 1, ETH: 1_300 },
    daily: { '2027-02-12': { ETH: 1_000 }, '2027-02-13': { ETH: 1_100 }, [today]: { ETH: 1_300 } },
  }

  it('plots quantities on their own days, carrying over gaps and taking the first price before it', () => {
    expect(coinHistory(wallet, amounts, rates, 'RSD', today)).toEqual({
      from: '2027-02-11', values: [1_000, 1_000, 3_300, 3_300, 3_900],
    })
    expect(coinHistory(wallet, amounts, rates, 'RSD', '2027-02-10')).toBeNull()
    const old = coinHistory(wallet, [amount('w', '2021-01-01', 2, 8)], rates, 'RSD', today)!
    expect(old.from).toBe('2026-02-01')
    expect(old.values).toHaveLength(380)
  })

  it('counts only price movement since the last real quantity change, even after saving the same amount', () => {
    const input = { place: wallet, amounts, scale: 8, draftMajor: 3, rates, currency: 'RSD', today }
    expect(placeDraft(input)).toEqual({ value: 3_900, base: { day: '2027-02-13', delta: 600 } })
    expect(placeDraft({ ...input, draftMajor: 2 })).toEqual({ value: 2_600, base: null })
    expect(placeDraft({ ...input, draftMajor: 4 })).toEqual({ value: 5_200, base: null })
    expect(placeDraft({ ...input, amounts: [...amounts, amount('w', today, 2, 8)], draftMajor: 2 }).base).toBeNull()
    expect(placeDraft({ ...input, draftMajor: 0 })).toEqual({ value: 0, base: null })
  })

  it('compares at the original price even if the last purchase predates the chart', () => {
    const old = { ...amount('w', '2025-12-20', 2, 8), coinBase: { day: '2025-11-01', rate: 800, added: false } }
    const input = { place: wallet, amounts: [old], scale: 8, draftMajor: 2, rates, currency: 'RSD', today }
    expect(placeDraft(input).base).toEqual({ day: '2025-11-01', delta: 1_000 })
    expect(placeDraft({ ...input, amounts: [old, amount('w', '2027-02-13', 3, 8)], draftMajor: 3 }).base)
      .toEqual({ day: '2027-02-13', delta: 600 })
  })

  it('uses the workspace currency at each date and omits an unavailable series', () => {
    const fx = { ...rates, daily: { '2027-02-13': { ETH: 1_100, EUR: 100 }, [today]: { ETH: 1_300, EUR: 130 } } }
    expect(placeDraft({ place: wallet, amounts, scale: 8, draftMajor: 3, rates: fx, currency: 'EUR', today })).toEqual({
      value: 30, base: { day: '2027-02-13', delta: -3 },
    })
    expect(coinHistory({ ...wallet, currency: 'SOL' }, amounts, rates, 'RSD', today)).toBeNull()
  })

  it('shows all significant decimals and no trailing zeros without currency-style formatting', () => {
    expect(formatAssetAmount(12_000_000, 8, 'BTC')).toBe('0,12 BTC')
    expect(plain(formatPlaceMoney(150_000_000_000, 8, 'USDT'))).toBe('1 500 USDT')
    expect(formatPlaceMoney(1, 8, 'USDC')).toBe('0,00000001 USDC')
    expect(formatPlaceMoney(0, 8, 'SOL')).toBe('0 SOL')
    expect(formatPlaceDelta(-0.015, 8)).toBe('▼ 0,015')
  })
})
