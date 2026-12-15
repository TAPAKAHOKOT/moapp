import { moneySeries, placeRate, stocksOnDay } from './money-math'
import type { Currency, Place, PlaceAmount, PlaceData, RateSnapshot } from './types'
import { formatAssetAmount, pluralRu } from './format'
import { cachedDateTimeFormat, cachedNumberFormat } from './utils'

/*
 * «Деньги»: где сколько лежит. Всё, что карточка показывает как «было» и «▲ с …», считается по одной вещи —
 * сумме места на день: последняя записанная сумма или стоимость акций на этот день.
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

// В кэш попадают только исходные числа. У вычисленной суммы даже копейки могут выйти за пределы Number.
type ValuedPlaces = PlaceData & { currency?: string; rates?: RateSnapshot }
type PlaceValue = Omit<PlaceAmount, 'amountMinor'> & { amountMinor: number | bigint }
export const majorOf = (amount: Pick<PlaceValue, 'amountMinor' | 'scale'>) => Number(amount.amountMinor) / 10 ** amount.scale

/** Сумма места на день: последняя запись с day ≤ d. До первой записи места ещё не было — суммы нет. */
function cashOnDay(amounts: readonly PlaceAmount[], placeId: string, day: string): PlaceAmount | undefined {
  let found: PlaceAmount | undefined
  for (const amount of amounts) {
    if (amount.placeId !== placeId || amount.day > day) continue
    if (!found || amount.day > found.day) found = amount
  }
  return found
}

export function placeAmountOnDay(amounts: readonly PlaceAmount[], placeId: string, day: string, data: ValuedPlaces = {}): PlaceValue | undefined {
  return withStocks(cashOnDay(amounts, placeId, day), day, data)
}

function withStocks(cash: PlaceAmount | undefined, day: string, data: ValuedPlaces, wallet?: Place, missing?: Set<string>): PlaceValue | undefined {
  if (!cash) return undefined
  const place = wallet ?? data.places?.find((item) => item.id === cash.placeId)
  const shares = place ? place.kind === 'shares' : data.positions?.some((item) => item.placeId === cash.placeId)
  if (!shares) return cash
  const currency = data.currency ?? place?.currency
  if (!currency) return undefined
  // В старом кэше может оставаться ненулевая сумма. У кошелька «Акции» учитываем только бумаги.
  const stocks = stocksOnDay({ ...data, currency }, cash.placeId, day > cash.day ? day : cash.day, cash.scale)
  const minor = stocks.totalMinor
  if (minor === null) {
    for (const code of stocks.missingRates) missing?.add(code)
    return undefined
  }
  return { ...cash, day: stocks.lastDay > cash.day ? stocks.lastDay : cash.day,
    amountMinor: minor <= Number.MAX_SAFE_INTEGER ? Number(minor) : minor }
}

/*
 * Сумма, которую карточка показывает на сегодня, — сумма места на сегодняшний день телефона. Одно исключение: у места
 * все записи ещё впереди (второй участник в UTC+14 уже живёт завтрашним днём и только что завёл место). Пустой строки
 * без суммы и даты тогда не бывает — первая запись показывается как сегодняшняя. Записи, которые впереди у места с
 * прошлыми суммами, ждут своего дня: карточка показывает сумму на сегодня, «Раньше» их не видит.
 */
function cashShown(amounts: readonly PlaceAmount[], placeId: string, today: string): PlaceAmount | undefined {
  const onDay = cashOnDay(amounts, placeId, today)
  if (onDay) return onDay
  let first: PlaceAmount | undefined
  for (const amount of amounts) if (amount.placeId === placeId && (!first || amount.day < first.day)) first = amount
  return first
}

export function placeAmountShown(amounts: readonly PlaceAmount[], placeId: string, today: string, data: ValuedPlaces = {}) {
  return withStocks(cashShown(amounts, placeId, today), today, data)
}

/** Сумма в валюте итога по курсу дня. null — для одной из валют нет курса. */
export function convertMajor(major: number, currency: string, target: string, rates: RateSnapshot, day: string): number | null {
  if (currency === target) return major
  const source = placeRate(rates, currency, day)
  const destination = placeRate(rates, target, day)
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
  /** Исходная запись суммы. У кошелька с акциями из неё нужны день и масштаб. */
  cash: PlaceAmount | undefined
  /** Сумма места на сегодня. */
  amount: PlaceValue | undefined
  /** В валюте итога по курсу на сегодня; null — курса нет, место показывается в своей валюте и в итог не входит. */
  value: number | null
  /** Сколько дней назад обновляли; null — сумм у места нет. Запись, которая ещё впереди, — «сегодня». */
  daysAgo: number | null
}

export type MoneySummary = {
  rows: MoneyRow[]
  /** Сумма последних сумм мест в валюте итога по курсу на сегодня. */
  total: number
  /** Самая ранняя дата курса крипты, вошедшего в сегодняшний итог. */
  rateDay?: string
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
export function moneySummary({ places, amounts, rates, currency, today, ...stocks }: Pick<PlaceData, 'positions' | 'positionDays'> & {
  places: readonly Place[]
  amounts: readonly PlaceAmount[]
  rates: RateSnapshot
  currency: string
  today: string
}): MoneySummary {
  const firstDay = firstOfMonth(today)
  const valuation = { ...stocks, currency, rates }
  const missing = new Set<string>()
  let total = 0
  let rateDay: string | undefined
  let change = 0
  let compared = 0
  const rows = orderPlaces(places).map((place): MoneyRow => {
    const cash = cashShown(amounts, place.id, today)
    const unit = place.kind === 'shares' ? currency : place.currency
    const amount = withStocks(cash, today, valuation, place, missing)
    const value = amount ? convertMajor(majorOf(amount), unit, currency, rates, today) : null
    if (amount && value === null) missing.add(place.currency)
    if (value !== null) {
      total += value
      if (amount?.scale === COIN_SCALE) {
        const day = coinRateDay(rates, place.currency, currency)
        if (day && (!rateDay || day < rateDay)) rateDay = day
      }
    }
    const then = withStocks(cashOnDay(amounts, place.id, firstDay), firstDay, valuation, place)
    const thenValue = then ? convertMajor(majorOf(then), unit, currency, rates, firstDay) : null
    if (value !== null && thenValue !== null) {
      change += value - thenValue
      compared += 1
    }
    return { place, cash, amount, value, daysAgo: amount ? Math.max(0, daysBetween(amount.day, today)) : null }
  })
  return { rows, total, rateDay, missingRates: [...missing], firstDay, change: compared ? change : null }
}

/** История только живых кошельков. «Сейчас» берём целиком из «Денег», включая правило разных часовых поясов. */
export function moneyMonths(data: PlaceData & { rates: RateSnapshot }, currency: string, today: string) {
  const { placeAmounts: amounts = [], positions, positionDays, rates } = data
  const places = (data.places ?? []).filter((place) => !place.archivedAt)
  const ids = new Set(places.map((place) => place.id))
  let first: string | null = null
  for (const { placeId, day } of amounts) {
    if (ids.has(placeId) && day <= today && (!first || day < first)) first = day
  }
  const valuation = { places, positions, positionDays, rates, currency }
  let rateDay: string | undefined
  let hasCoins: boolean | undefined
  const series = first === null ? null : moneySeries(first, today, (day) => {
    if (day === today) {
      const summary = moneySummary({ ...valuation, amounts, today })
      rateDay = summary.rateDay
      hasCoins = summary.rows.some(({ amount }) => amount?.scale === COIN_SCALE)
      return summary.total
    }
    let total = 0
    for (const place of places) {
      const amount = placeAmountOnDay(amounts, place.id, day, valuation)
      if (!amount) continue
      const unit = place.kind === 'shares' ? currency : place.currency
      total += convertMajor(majorOf(amount), unit, currency, rates, day) ?? 0
    }
    return total
  })
  return { firstMonth: first?.slice(0, 7), series, rateDay, hasCoins }
}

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

// Общая дата в старых снимках относится к динару. Из двух котировок берём более раннюю,
// евро служит базой и собственной котировки не требует.
export function coinRateDay(rates: RateSnapshot, coin: string, target: string) {
  const source = rates.quoteDates?.[coin] ?? rates.date
  const dest = target === 'EUR' ? null : rates.quoteDates?.[target] ?? rates.date
  return dest && (!source || dest < source) ? dest : source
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
