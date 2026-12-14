import type { Currency, Place, PlaceAmount, RateSnapshot } from './types'
import { formatAssetAmount, pluralRu } from './format'
import { cachedDateTimeFormat, cachedNumberFormat, rateToRsd } from './utils'

/*
 * «Деньги»: где сколько лежит. Всё, что карточка показывает как «было» и «▲ с …», считается по одной вещи —
 * сумме места на день: последней записи с днём не позже этого дня. Других источников истории нет.
 */

// Монеты доступны только в шторке места. Общий каталог валют остаётся фиатным.
export const COIN_SCALE = 8
export const PLACE_COINS: Currency[] = [
  ['BTC', 'биткоин'],
  ['ETH', 'эфир'],
  ['USDT', 'цифровой доллар (Tether)'],
  ['USDC', 'цифровой доллар (USD Coin)'],
  ['SOL', 'солана'],
].map(([code, name]) => ({ code, name, symbol: code, decimals: COIN_SCALE }))

export const STALE_AFTER_DAYS = 30

export const majorOf = (amount: Pick<PlaceAmount, 'amountMinor' | 'scale'>) => amount.amountMinor / 10 ** amount.scale

/** Сумма места на день: последняя запись с day ≤ d. До первой записи места ещё не было — суммы нет. */
export function placeAmountOnDay(amounts: readonly PlaceAmount[], placeId: string, day: string): PlaceAmount | undefined {
  let found: PlaceAmount | undefined
  for (const amount of amounts) {
    if (amount.placeId !== placeId || amount.day > day) continue
    if (!found || amount.day > found.day) found = amount
  }
  return found
}

/*
 * Сумма, которую карточка показывает на сегодня, — сумма места на сегодняшний день телефона. Одно исключение: у места
 * все записи ещё впереди (второй участник в UTC+14 уже живёт завтрашним днём и только что завёл место). Пустой строки
 * без суммы и даты тогда не бывает — первая запись показывается как сегодняшняя. Записи, которые впереди у места с
 * прошлыми суммами, ждут своего дня: карточка показывает сумму на сегодня, «Раньше» их не видит.
 */
export function placeAmountShown(amounts: readonly PlaceAmount[], placeId: string, today: string): PlaceAmount | undefined {
  const onDay = placeAmountOnDay(amounts, placeId, today)
  if (onDay) return onDay
  let first: PlaceAmount | undefined
  for (const amount of amounts) if (amount.placeId === placeId && (!first || amount.day < first.day)) first = amount
  return first
}

// В bootstrap пропуски уже заполнены сервером. Для неполного кэша берём ближайший
// предыдущий курс, а до первой цены — ближайший следующий.
function coinRate(rates: RateSnapshot, code: string, day: string) {
  if (code === 'RSD') return 1
  const exact = rates.daily?.[day]?.[code]
  if (exact) return exact
  const daily = rates.daily ?? {}
  const dates = Object.keys(daily).filter((date) => daily[date][code])
  if (rates.date && rates.ratesToRsd[code]) dates.push(rates.date)
  dates.sort()
  const date = dates.filter((date) => date <= day).at(-1) ?? dates[0]
  return rateToRsd(rates, code, date)
}

/** Сумма в валюте итога по курсу дня. null — для одной из валют нет курса. */
export function convertMajor(major: number, currency: string, target: string, rates: RateSnapshot, day: string, scale: number): number | null {
  if (currency === target) return major
  const rate = scale === COIN_SCALE ? coinRate : rateToRsd
  const source = rate(rates, currency, day)
  const destination = rate(rates, target, day)
  return source && destination ? major * source / destination : null
}

export function daysBetween(from: string, to: string) {
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000)
}

export function firstOfMonth(day: string) {
  return `${day.slice(0, 8)}01`
}

export type MoneyRow = {
  place: Place
  /** Сумма места на сегодня (placeAmountShown). */
  amount: PlaceAmount | undefined
  /** В валюте итога по курсу на сегодня; null — курса нет, место показывается в своей валюте и в итог не входит. */
  value: number | null
  /** Сколько дней назад обновляли; null — сумм у места нет. Запись, которая ещё впереди, — «сегодня». */
  daysAgo: number | null
}

export type MoneySummary = {
  rows: MoneyRow[]
  /** Сумма последних сумм мест в валюте итога по курсу на сегодня. */
  total: number
  /** Валюты мест без курса: их места не входят ни в итог, ни в сравнение. */
  missingRates: string[]
  /** 1-е число текущего месяца. */
  firstDay: string
  /** Всего сейчас минус всего на 1-е — только по местам, у которых на 1-е уже была сумма. null — сравнивать не с чем. */
  change: number | null
}

export function orderPlaces(places: readonly Place[]) {
  return [...places].sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
}

/*
 * Итог и «▲ с 1-го». Итог — последние суммы мест по курсу на сегодня. Сравнение — по тем же местам сейчас и на 1-е
 * число (последние суммы на 1-е, курсы на 1-е). Место, у которого на 1-е суммы ещё не было, в сравнение не входит:
 * иначе само добавление выглядело бы ростом. Место, которое не обновляли годами, входит и туда и туда — его последняя
 * сумма до окна приходит в bootstrap.
 */
export function moneySummary({ places, amounts, rates, currency, today }: {
  places: readonly Place[]
  amounts: readonly PlaceAmount[]
  rates: RateSnapshot
  currency: string
  today: string
}): MoneySummary {
  const firstDay = firstOfMonth(today)
  const missing = new Set<string>()
  let total = 0
  let change = 0
  let compared = 0
  const rows = orderPlaces(places).map((place): MoneyRow => {
    const amount = placeAmountShown(amounts, place.id, today)
    const value = amount ? convertMajor(majorOf(amount), place.currency, currency, rates, today, amount.scale) : null
    if (amount && value === null) missing.add(place.currency)
    if (value !== null) total += value
    const then = placeAmountOnDay(amounts, place.id, firstDay)
    const thenValue = then ? convertMajor(majorOf(then), place.currency, currency, rates, firstDay, then.scale) : null
    if (value !== null && thenValue !== null) {
      change += value - thenValue
      compared += 1
    }
    return { place, amount, value, daysAgo: amount ? Math.max(0, daysBetween(amount.day, today)) : null }
  })
  return { rows, total, missingRates: [...missing], firstDay, change: compared ? change : null }
}

export type PlaceHistoryRow = {
  /** День, когда место обновляли. */
  day: string
  /** Сумма места на этот день. */
  amount: PlaceAmount
  /** Разница с суммой на день раньше, в валюте места; null — раньше суммы не было. */
  delta: number | null
}

/*
 * «Раньше»: дни, когда место обновляли, — не позже сегодняшнего дня телефона, новые сверху. Сумма каждого дня и
 * разница с прошлым разом берутся из суммы места на день, как всё «было» в карточке: на этапе акций она считается
 * иначе, а история за ней следует сама.
 */
export function placeHistory(amounts: readonly PlaceAmount[], placeId: string, today: string, limit = 5): PlaceHistoryRow[] {
  const days = [...new Set(amounts.filter((amount) => amount.placeId === placeId && amount.day <= today).map((amount) => amount.day))]
    .sort().reverse().slice(0, limit)
  return days.map((day) => {
    const amount = placeAmountOnDay(amounts, placeId, day)!
    const before = placeAmountOnDay(amounts, placeId, shiftDay(day, -1))
    return { day, amount, delta: before ? majorOf(amount) - majorOf(before) : null }
  })
}

/*
 * Подсказка под «Сколько сейчас»: сколько это в валюте итога по курсу на сегодня и на сколько сумма изменилась с
 * прошлого раза. Для фиата сравниваем с последней суммой до сегодняшнего дня, для монет — с ценой в день покупки.
 */
export function placeDraft({ place, amounts, draftMajor, scale, rates, currency, today }: {
  place: Pick<Place, 'id' | 'currency'>
  amounts: readonly PlaceAmount[]
  draftMajor: number
  scale: number
  rates: RateSnapshot
  currency: string
  today: string
}) {
  const value = convertMajor(draftMajor, place.currency, currency, rates, today, scale)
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
    const rate = base.coinBase ? base.coinBase.rate : convertMajor(1, place.currency, currency, rates, day, scale)
    const delta = rate === null ? 0 : Math.round(value - draftMajor * rate)
    return { value, base: delta ? { day, delta } : null }
  }
  const base = placeAmountOnDay(amounts, place.id, shiftDay(today, -1))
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
    const value = convertMajor(majorOf(amount), place.currency, currency, rates, day, amount.scale)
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
export function formatPlaceMoney(amountMinor: number, scale: number, currency: string) {
  if (scale === COIN_SCALE) return formatAssetAmount(amountMinor, scale, currency)
  const major = amountMinor / 10 ** scale
  const fraction = amountMinor % 10 ** scale ? scale : 0
  try {
    return cachedNumberFormat('ru-RU', { style: 'currency', currency, minimumFractionDigits: fraction, maximumFractionDigits: fraction }).format(major)
  } catch {
    return `${cachedNumberFormat('ru-RU', { minimumFractionDigits: fraction, maximumFractionDigits: fraction }).format(major)} ${currency}`
  }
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
export function totalCaption(currency: string) {
  return `Всё ${currencyInWords(currency)} по курсу на сегодня`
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
export function withoutPlace(data: { places?: Place[]; placeAmounts?: PlaceAmount[] }, placeId: string) {
  return {
    places: (data.places ?? []).filter((place) => place.id !== placeId),
    placeAmounts: (data.placeAmounts ?? []).filter((amount) => amount.placeId !== placeId),
  }
}
