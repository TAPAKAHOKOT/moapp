import { monthDateRange } from './dates.js'

export const COIN_SCALE = 8
export type PlaceData = {
  places?: Place[] | undefined
  positions?: PlacePosition[] | undefined
  placeAmounts?: PlaceAmount[] | undefined
  positionDays?: PositionDay[] | undefined
}

export type RateSnapshot = {
  /** Даты котировок для оценки на сегодня. У каждой монеты и валюты своя дата. */
  quoteDates?: Record<string, string>
  pending?: boolean
  base: 'RSD'
  date: string | null
  ratesToRsd: Record<string, number>
  /** Rates to RSD on record days, today, the 1st, month ends and the comparison day for places, plus daily coin and foreign stock history. */
  daily?: Record<string, Record<string, number>>
}

/** Место «Денег»: карта, наличные, кошелёк, брокер. Одна валюта и одна сумма на день; общее для пространства. */
export type Place = {
  id: string
  name: string
  currency: string
  kind: 'sum' | 'shares'
  sortOrder: number
  version: number
  createdAt: string
  createdByUserId: string | null
  archivedAt: string | null
}

export type MoexPaper = { secid: string; board: string }
export type PlacePosition = {
  moex?: (MoexPaper & { lost: boolean }) | null
  id: string
  placeId: string
  name: string
  currency: string
  sortOrder: number
  version: number
  createdAt: string
  createdDay: string
  archivedAt: string | null
  archivedDay: string | null
}

export type PositionDay = {
  currency?: string
  priceDay?: string
  positionId: string
  day: string
  sharesE6: number
  priceE4: number
}

/** Сумма места на день телефона (у кошелька с акциями — ноль). `scale` — число знаков после запятой у `amountMinor`. */
export type PlaceAmount = {
  placeId: string
  day: string
  amountMinor: number
  scale: number
  /** Только у суммы до окна. Цена монеты в валюте пространства в день изменения количества. */
  coinBase?: { day: string; rate: number | null; added: boolean }
}

// Курс к динару на день покупки, если сервер прислал его для этого дня; иначе — последний известный. 0 — курса нет.
export function rateToRsd(rates: RateSnapshot, code: string, date?: string) {
  const table = date ? rates.daily?.[date] : undefined
  return table?.[code] ?? rates.ratesToRsd[code] ?? (code === 'RSD' ? 1 : 0)
}

// Штуки × цена в масштабе 10¹⁰. До округления даже 10 000 × 10 000 не помещается в безопасное целое Number.
function product(sharesE6: number, priceE4: number) {
  return BigInt(sharesE6) * BigInt(priceE4)
}

// Округляем один раз после сложения, ровно половину — от нуля.
function roundMinor(value: bigint, scale: number, denominator = 1n) {
  const divisor = 10n ** BigInt(10 - scale) * denominator
  return (value + (value < 0n ? -1n : 1n) * (divisor / 2n)) / divisor
}

export function positionMinor(sharesE6: number, priceE4: number, scale: number) {
  return roundMinor(product(sharesE6, priceE4), scale)
}

// В bootstrap пропуски заполнены сервером. В старом кэше у конца месяца может не быть
// своей строки. Для всех валют кошельков действует одно правило, в том числе для акций.
export function placeRate(rates: RateSnapshot, code: string, day: string) {
  if (code === 'RSD') return 1
  const exact = rates.daily?.[day]?.[code]
  if (exact) return exact
  const daily = rates.daily ?? {}
  const dates = Object.keys(daily).filter((date) => daily[date]![code])
  if (rates.date && rates.ratesToRsd[code]) dates.push(rates.date)
  dates.sort()
  return rateToRsd(rates, code, dates.filter((date) => date <= day).at(-1) ?? dates[0])
}

/** Концы месяцев считаются отдельно от сравнения: год назад могло быть, например, 15-е. */
export function moneySeries(first: string, today: string, totalOnDay: (day: string) => number) {
  const ends: string[] = []
  for (let offset = -12; offset < 0; offset++) {
    const { to } = monthDateRange(today, offset)
    if (to >= first) ends.push(to)
  }
  if (ends.length < 2) return null
  const yearAgo = monthDateRange(today, -12).from.slice(0, 7) + (today.endsWith('-02-29') ? '-28' : today.slice(7))
  const since = first > yearAgo ? first.slice(0, 7) : null
  const points = [...ends, today].map((day) => ({ day, total: totalOnDay(day) }))
  return { points, since, change: points.at(-1)!.total - totalOnDay(since ? first : yearAgo) }
}

// Сохраняем десятичную запись курса из bootstrap, включая малые курсы вида 1.2e-7.
function decimalRate(rate: number) {
  const [digits, exponent] = rate.toExponential().split('e')
  const integer = digits!.replace('.', '')
  return { value: BigInt(integer), power: Number(exponent) - integer.length + 1 }
}

type Valuation = { currency: string; rates?: RateSnapshot | undefined }
type PricedRow = {
  position: Pick<PlacePosition, 'currency'>
  current: Pick<PositionDay, 'sharesE6' | 'priceE4'>
  previous?: PositionDay | undefined
}

// Сначала складываем произведения в каждой валюте. Затем приводим курсы к общему
// масштабу и делим на курс валюты пространства только при округлении всего кошелька.
export function stockTotals(rows: readonly PricedRow[], day: string, scale: number, { currency, rates }: Valuation) {
  const sums = new Map<string, { total: bigint; change: bigint }>()
  for (const { position, current, previous } of rows) {
    const code = position.currency
    const sum = sums.get(code) ?? { total: 0n, change: 0n }
    sum.total += product(current.sharesE6, current.priceE4)
    if (previous) sum.change += product(previous.sharesE6, current.priceE4 - previous.priceE4)
    sums.set(code, sum)
  }
  const rate = (code: string) => rates ? placeRate(rates, code, day) : 0
  const target = rate(currency)
  const missingRates = new Set<string>()
  let missingChange = false
  const own = sums.get(currency)
  sums.delete(currency)
  const base = decimalRate(target || 1)
  const foreign = []
  let power = base.power
  for (const [code, sum] of sums) {
    if (!sum.total && !sum.change) continue
    const source = rate(code)
    if (!source || !target) {
      // При нуле штук цена может понадобиться только для изменения, сама сумма известна.
      if (sum.total) missingRates.add(source ? currency : code)
      if (sum.change) missingChange = true
      continue
    }
    const quote = decimalRate(source)
    power = Math.min(power, quote.power)
    foreign.push({ ...sum, quote })
  }
  const scaled = (quote: ReturnType<typeof decimalRate>) => quote.value * 10n ** BigInt(quote.power - power)
  const divisor = scaled(base)
  let total = (own?.total ?? 0n) * divisor
  let change = (own?.change ?? 0n) * divisor
  for (const item of foreign) {
    const factor = scaled(item.quote)
    total += item.total * factor
    change += item.change * factor
  }
  return {
    totalMinor: missingRates.size ? null : roundMinor(total, scale, divisor),
    changeMinor: missingChange ? null : roundMinor(change, scale, divisor),
    missingRates: [...missingRates],
  }
}

export type StockRow = { position: PlacePosition; current: PositionDay; previous?: PositionDay | undefined }

/** На день d берём последние штуки и цену, для сравнения — последние строго до d.
 * Дата сравнения общая для места: к ней остальные цены переносятся вперёд без изменений.
 * Дата самой суммы учитывает и удаление. Нынешний способ ведения места на историю не влияет. */
export function stocksOnDay({ positions = [], positionDays = [], currency, rates }: PlaceData & Valuation, placeId: string, day: string, scale: number) {
  const own = positions.filter((item) => item.placeId === placeId && item.createdDay <= day)
  const ids = new Set(own.map((item) => item.id))
  const current = new Map<string, PositionDay>()
  const previous = new Map<string, PositionDay>()
  let lastDay = ''
  let previousDay = ''
  for (const entry of positionDays) {
    const id = entry.positionId
    if (!ids.has(id) || entry.day > day) continue
    if (entry.day > lastDay) lastDay = entry.day
    if (entry.day > (current.get(id)?.day ?? '')) current.set(id, entry)
    if (entry.day < day) {
      if (entry.day > previousDay) previousDay = entry.day
      if (entry.day > (previous.get(id)?.day ?? '')) previous.set(id, entry)
    }
  }
  const rows: StockRow[] = []
  for (const position of own) {
    if (position.archivedDay && position.archivedDay <= day) {
      if (position.archivedDay > lastDay) lastDay = position.archivedDay
      continue
    }
    const value = current.get(position.id)
    if (!value) continue
    const before = previous.get(position.id)
    // Привязка может сменить валюту. Старые суммы остаются в валюте своей цены.
    const code = value.currency ?? position.currency
    rows.push({
      position: code === position.currency ? position : { ...position, currency: code },
      current: value, previous: (before?.currency ?? position.currency) === code ? before : undefined,
    })
  }
  rows.sort((a, b) => a.position.sortOrder - b.position.sortOrder)
  return { rows, lastDay, previousDay, ...stockTotals(rows, day, scale, { currency, rates }) }
}

// В кэш попадают только исходные числа. У вычисленной суммы даже копейки могут выйти за пределы Number.
export type ValuedPlaces = PlaceData & { currency?: string; rates?: RateSnapshot | undefined }
export type PlaceValue = Omit<PlaceAmount, 'amountMinor'> & { amountMinor: number | bigint }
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
  rateDay?: string | undefined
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
  const missingRates = new Set<string>()
  const series = first === null ? null : moneySeries(first, today, (day) => {
    if (day === today) {
      const summary = moneySummary({ ...valuation, amounts, today })
      for (const code of summary.missingRates) missingRates.add(code)
      rateDay = summary.rateDay
      hasCoins = summary.rows.some(({ amount }) => amount?.scale === COIN_SCALE)
      return summary.total
    }
    let total = 0
    for (const place of places) {
      const amount = withStocks(cashOnDay(amounts, place.id, day), day, valuation, place, missingRates)
      if (!amount) continue
      const unit = place.kind === 'shares' ? currency : place.currency
      const value = convertMajor(majorOf(amount), unit, currency, rates, day)
      if (value === null) missingRates.add(unit)
      else total += value
    }
    return total
  })
  return { firstMonth: first?.slice(0, 7), series, rateDay, hasCoins, ...(missingRates.size > 0 && { missingRates: [...missingRates] }) }
}

// Общая дата в старых снимках относится к динару. Из двух котировок берём более раннюю,
// евро служит базой и собственной котировки не требует.
export function coinRateDay(rates: RateSnapshot, coin: string, target: string) {
  const source = rates.quoteDates?.[coin] ?? rates.date
  const dest = target === 'EUR' ? null : rates.quoteDates?.[target] ?? rates.date
  return dest && (!source || dest < source) ? dest : source
}
