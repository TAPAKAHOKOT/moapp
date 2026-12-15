import { COIN_SCALE, convertMajor, majorOf, placeAmountOnDay, type ValuedPlaces, type PlaceValue } from '../../server/src/shared/wallets'
export { COIN_SCALE, coinRateDay, convertMajor, majorOf, placeAmountOnDay, placeAmountShown, orderPlaces, daysBetween,
  firstOfMonth, moneySummary, moneyMonths, type MoneyRow, type MoneySummary } from '../../server/src/shared/wallets'
import type { Currency, Place, PlaceAmount, PlaceData, RateSnapshot } from './types'
import { formatAssetAmount, pluralRu } from './format'
import { cachedDateTimeFormat, cachedNumberFormat } from './utils'

/*
 * «Деньги»: где сколько лежит. Всё, что карточка показывает как «было» и «▲ с …», считается по одной вещи —
 * сумме места на день: последняя записанная сумма или стоимость акций на этот день.
 */

// Монеты доступны только в шторке места. Общий каталог валют остаётся фиатным.
export const PLACE_COINS: Currency[] = [
  ['BTC', 'биткоин'],
  ['ETH', 'эфир'],
  ['USDT', 'цифровой доллар (Tether)'],
  ['USDC', 'цифровой доллар (USD Coin)'],
  ['SOL', 'солана'],
].map(([code, name]) => ({ code, name, symbol: code, decimals: COIN_SCALE }))

export const STALE_AFTER_DAYS = 30

export type PlaceHistoryRow = {
  /** День, когда место обновляли. */
  day: string
  /** Сумма места на этот день. */
  amount: PlaceValue
  /** Разница с суммой на день раньше, в валюте места; null — раньше суммы не было. */
  delta: number | null
}

/*
 * «Раньше»: дни, когда место обновляли, — не позже сегодняшнего дня телефона, новые сверху. Сумма каждого дня и
 * разница с прошлым разом учитывают и цены, и день удаления акции.
 */
export function placeHistory(amounts: readonly PlaceAmount[], placeId: string, today: string, data: ValuedPlaces = {}, limit = 5): PlaceHistoryRow[] {
  const days = new Set(amounts.filter((amount) => amount.placeId === placeId).map((amount) => amount.day))
  const positions = data.positions?.filter((item) => item.placeId === placeId) ?? []
  const ids = new Set(positions.map((item) => item.id))
  for (const item of positions) if (item.archivedDay) days.add(item.archivedDay)
  for (const item of data.positionDays ?? []) if (ids.has(item.positionId)) days.add(item.day)
  return [...days].filter((day) => day <= today).sort().reverse().slice(0, limit).flatMap((day) => {
    const amount = placeAmountOnDay(amounts, placeId, day, data)
    if (!amount) return []
    const before = placeAmountOnDay(amounts, placeId, shiftDay(day, -1), data)
    return { day, amount, delta: before ? Number(BigInt(amount.amountMinor) - BigInt(before.amountMinor)) / 10 ** amount.scale : null }
  })
}

/*
 * Подсказка под «Сколько сейчас»: сколько это в валюте итога по курсу на сегодня и на сколько сумма изменилась с
 * прошлого раза. Для фиата сравниваем с последней суммой до сегодняшнего дня, для монет — с ценой в день покупки.
 */
export function placeDraft({ place, amounts, draftMajor, scale, rates, currency, today, ...stocks }: Pick<PlaceData, 'positions' | 'positionDays'> & {
  place: Pick<Place, 'id' | 'currency'>
  amounts: readonly PlaceAmount[]
  draftMajor: number
  scale: number
  rates: RateSnapshot
  currency: string
  today: string
}) {
  const value = convertMajor(draftMajor, place.currency, currency, rates, today)
  if (scale === COIN_SCALE) {
    // Изменение цены относится только к сохранённому количеству. Повторная запись
    // того же количества не начинает отсчёт заново.
    const history = amounts.filter((amount) => amount.placeId === place.id && amount.day <= today)
      .sort((a, b) => b.day.localeCompare(a.day))
    let base = history[0]
    if (!base || value === null || draftMajor !== majorOf(base)) return { value, base: null }
    for (const amount of history) {
      if (amount.amountMinor !== base.amountMinor) break
      base = amount
    }
    const day = base.coinBase?.day ?? base.day
    const rate = base.coinBase ? base.coinBase.rate : convertMajor(1, place.currency, currency, rates, day)
    const delta = rate === null ? 0 : Math.round(value - draftMajor * rate)
    return { value, base: delta ? { day, delta } : null }
  }
  const base = placeAmountOnDay(amounts, place.id, shiftDay(today, -1), { ...stocks, rates, currency: place.currency })
  const delta = base ? draftMajor - majorOf(base) : null
  return { value, base: base && delta ? { day: base.day, delta } : null }
}

/** Линия по дням с первой суммы в пределах 13 календарных месяцев, как в bootstrap. */
export function coinHistory(place: Place, amounts: readonly PlaceAmount[], rates: RateSnapshot, currency: string, today: string) {
  const own = amounts.filter((amount) => amount.placeId === place.id && amount.day <= today)
  const first = own.map((amount) => amount.day).sort()[0]
  if (!first) return null
  const since = `${Number(today.slice(0, 4)) - 1}${today.slice(4, 7)}-01`
  const from = first < since ? since : first
  const values: number[] = []
  for (let day = from; day <= today; day = shiftDay(day, 1)) {
    const amount = placeAmountOnDay(own, place.id, day)!
    const value = convertMajor(majorOf(amount), place.currency, currency, rates, day)
    if (value === null) return null
    values.push(value)
  }
  return { from, values }
}

function shiftDay(day: string, days: number) {
  const date = new Date(`${day}T12:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

// ——— Слова и числа карточки ———

/** «сегодня», «вчера», «2 дня назад», «41 день назад». */
export function formatDaysAgo(days: number) {
  if (days <= 0) return 'сегодня'
  if (days === 1) return 'вчера'
  return `${days} ${pluralRu(days, ['день', 'дня', 'дней'])} назад`
}

export const isStale = (days: number | null) => days !== null && days > STALE_AFTER_DAYS

/** «6 февраля»; другой год — «6 февраля 2025». */
export function formatDayMonth(day: string, today: string) {
  const options: Intl.DateTimeFormatOptions = day.slice(0, 4) === today.slice(0, 4)
    ? { day: 'numeric', month: 'long', timeZone: 'UTC' }
    : { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }
  return cachedDateTimeFormat('ru-RU', options).format(new Date(`${day}T12:00:00Z`)).replace(' г.', '')
}

/** Целые единицы с разрядами: «1 551 453». */
export function formatWhole(value: number) {
  return cachedNumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(Math.round(value) || 0)
}

/** Разница со стрелкой: «▲ 86 600», «▼ 6 040»; ноль — без стрелки. */
export function formatChange(value: number) {
  const whole = Math.round(value)
  return whole > 0 ? `▲ ${formatWhole(whole)}` : whole < 0 ? `▼ ${formatWhole(-whole)}` : '0'
}

/*
 * Цвет разницы — по её знаку: рост на 0,01 — тоже рост, а не «без изменений». Итог показывается в целых, поэтому его
 * разницу сюда передают уже округлённой — стрелка и цвет совпадают с числом на экране.
 */
export const changeTone = (value: number) => (value > 0 ? 'up' : value < 0 ? 'down' : 'flat')

/** Сумма места в своей валюте: «44 960 ₽», «800 €», «1 500,50 $» — копейки только если они есть. */
export function formatPlaceMoney(amountMinor: number | bigint, scale: number, currency: string) {
  if (scale === COIN_SCALE) return formatAssetAmount(Number(amountMinor), scale, currency)
  const value = BigInt(amountMinor)
  const divisor = 10n ** BigInt(scale)
  const fraction = value % divisor
  const digits = fraction ? scale : 0
  // Делим целые и подставляем копейки отдельно, включая случаи, когда сумма не помещается в Number.
  const options = { minimumFractionDigits: digits, maximumFractionDigits: digits }
  const parts = (format: Intl.NumberFormat) => format.formatToParts(value / divisor)
    .map((part) => part.type === 'fraction' ? String(fraction).padStart(scale, '0') : part.value).join('')
  try {
    return parts(cachedNumberFormat('ru-RU', { style: 'currency', currency, ...options }))
  } catch {
    return `${parts(cachedNumberFormat('ru-RU', options))} ${currency}`
  }
}

export function formatPrice(priceE4: number, currency: string) {
  if (priceE4 % 100 === 0) return formatPlaceMoney(priceE4 / 100, 2, currency)
  if (priceE4 % 10 === 0) return formatPlaceMoney(priceE4 / 10, 3, currency)
  return formatPlaceMoney(priceE4, 4, currency)
}

export function formatPriceChange(price: number, previous?: number) {
  if (!previous || previous === price) return ''
  const percent = cachedNumberFormat('ru-RU', { minimumFractionDigits: 1, maximumFractionDigits: 1 })
    .format(Math.abs(price - previous) / previous * 100)
  return `${price > previous ? '▲' : '▼'} ${percent}%`
}

/** Разница в своей валюте: «▲ 7 340 ₽». */
export function formatPlaceChange(delta: number, scale: number, currency: string) {
  const minor = Math.round(Math.abs(delta) * 10 ** scale)
  return `${delta > 0 ? '▲' : '▼'} ${formatPlaceMoney(minor, scale, currency)}`
}

/** Разница в своей валюте без знака валюты, для «Раньше»: «▼ 6 040». */
export function formatPlaceDelta(delta: number, scale: number) {
  const minor = Math.round(Math.abs(delta) * 10 ** scale)
  const fraction = scale !== COIN_SCALE && minor % 10 ** scale ? scale : 0
  return `${delta > 0 ? '▲' : '▼'} ${cachedNumberFormat('ru-RU', { minimumFractionDigits: fraction, maximumFractionDigits: scale }).format(minor / 10 ** scale)}`
}

/** Разница коротко, для маленькой карточки: «▲ 87 тыс.», «▼ 1,5 тыс.»; ноль — без стрелки. */
export function formatCompactChange(value: number) {
  const whole = Math.round(value)
  return whole > 0 ? `▲ ${formatMoneyCompact(whole)}` : whole < 0 ? `▼ ${formatMoneyCompact(-whole)}` : '0'
}

/** Коротко для маленькой карточки: «1,55 млн», «87 тыс.», «1,5 тыс.», «950». */
export function formatMoneyCompact(value: number) {
  const size = Math.abs(value)
  const digits = size >= 1_000_000 ? 2 : size >= 10_000 ? 0 : size >= 1_000 ? 1 : 0
  return cachedNumberFormat('ru-RU', { notation: 'compact', maximumFractionDigits: digits }).format(Math.round(value))
}

const CURRENCY_IN_WORDS: Record<string, string> = {
  RSD: 'в динарах', EUR: 'в евро', USD: 'в долларах', RUB: 'в рублях', GBP: 'в фунтах', CHF: 'во франках',
}

export const currencyInWords = (currency: string) => CURRENCY_IN_WORDS[currency] ?? `в ${currency}`

/** «Всё в динарах по курсу на сегодня»; у редкой валюты — её код. */
export function totalCaption(currency: string, day = 'сегодня') {
  return `Всё ${currencyInWords(currency)} по курсу на ${day}`
}

// ——— Данные пространства после ответа сервера: места меняются только при сети, поэтому кладём ровно то, что он вернул ———
// Ответ ложится на данные, какими они стали к его приходу: пока он шёл, место могли удалить или поменять ещё раз.

/**
 * Место из ответа сервера заменяет то же место, если оно не старше (по version). Отсутствующее место добавляется только
 * при `add` (место создано): ответ на переименование не возвращает место, удалённое, пока он шёл.
 */
export function withPlace(places: readonly Place[] | undefined, place: Place, { add = false }: { add?: boolean } = {}): Place[] {
  const list = places ?? []
  const known = list.find((item) => item.id === place.id)
  if (!known) return add ? [...list, place] : [...list]
  return known.version > place.version ? [...list] : list.map((item) => (item.id === place.id ? place : item))
}

/** Сумма дня заменяет прежнюю сумму того же дня: одна запись на место и день. Сумма места, которого уже нет, не ложится. */
export function withPlaceAmount(data: { places?: Place[]; placeAmounts?: PlaceAmount[] }, amount: PlaceAmount): PlaceAmount[] {
  const amounts = data.placeAmounts ?? []
  if (!(data.places ?? []).some((place) => place.id === amount.placeId)) return [...amounts]
  return [...amounts.filter((item) => item.placeId !== amount.placeId || item.day !== amount.day), amount]
}

/** Удалённое место уходит из карточки вместе со своими суммами. */
export function withoutPlace(data: PlaceData, placeId: string) {
  const ids = new Set(data.positions?.filter((item) => item.placeId === placeId).map((item) => item.id))
  return {
    places: (data.places ?? []).filter((place) => place.id !== placeId),
    placeAmounts: (data.placeAmounts ?? []).filter((amount) => amount.placeId !== placeId),
    positions: data.positions?.filter((item) => item.placeId !== placeId),
    positionDays: data.positionDays?.filter((item) => !ids.has(item.positionId)),
  }
}

/** Кэш и экран всегда получают места вместе с исходными суммами и ценами. */
export function placeData({ places, placeAmounts, positions, positionDays }: PlaceData): PlaceData {
  return { places, placeAmounts, positions, positionDays }
}
