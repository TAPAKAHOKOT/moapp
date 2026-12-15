// Места «Денег» (этап 08): четыре места примера из 00-architecture.md без крипты (кошельки — этап 09) и их история.
// Даты — от сегодняшнего дня стенда; будущих дней нет. Суммы на конец каждого из 12 прошлых месяцев растут вместе
// примерно на 30 000 RSD в месяц; у Т-Банка ещё 15-го и 25-го прошлого месяца и 6-го этого — как в «Раньше» на 4.2.
// Историю пишем на прошлые дни через API сумм, у «Брокера» — через цены за штуку.
// Повторный demo. Пока первая запись окна та же (обычно — в том же месяце), запрос создания тот же: сервер отвечает 200.
// Когда она другая (другой месяц), место уже есть с другой первой суммой — 409 с ним самим. В обоих случаях
// переписывается вся новая история, первая запись окна тоже: прогон с другим окном мог записать на её день другую сумму.
// Место, которое на стенде удалили, demo не возвращает — пропускает со строкой в выводе. Суммы прошлых прогонов на дни,
// которых в новой истории нет (прежние «последние» дни), остаются: удалять сумму дня API не умеет. Такие дни demo
// называет в выводе; вид свежего стенда — down, up и demo.
// Карточку «Деньги» demo не ставит: это ждущий блок «Аналитики», и с первым местом она встаёт сама у того, кто про неё
// не решал (у Саши и Жени посева раскладка аналитики не сохранена): первой, а с доходами этапа 01 — сразу за «Итогом».
// Убранную «−» demo не возвращает.
export const title = 'Места «Денег» (этап 08)'

// Курсы стенда (perf/server.mjs) примерно такие: рубль ≈ 1,22 RSD, евро ≈ 117 RSD. Ими делится общий рост по местам.
const APPROX_RSD = { RSD: 1, RUB: 1.22, EUR: 117.2 }
const MONTHLY_GROWTH_RSD = 30_000

const PLACES = [
  { key: 'card', name: 'Карта в динарах', currency: 'RSD', amount: 182_300, round: 100, daysAgo: 2 },
  { key: 'tbank', name: 'Т-Банк', currency: 'RUB', amount: 44_960, round: 10 },
  { key: 'cash', name: 'Наличные', currency: 'EUR', amount: 800, round: 10, daysAgo: 41 },
  { key: 'broker', name: 'Брокер', kind: 'shares', currency: 'RUB', amount: 328_700, round: 100, daysAgo: 3, by: 'zhenya' },
]

const shift = (day, days) => {
  const date = new Date(`${day}T12:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}
const monthOf = (day, months) => {
  const date = new Date(`${day.slice(0, 7)}-01T12:00:00Z`)
  date.setUTCMonth(date.getUTCMonth() + months)
  return date.toISOString().slice(0, 7)
}
const monthEnd = (month) => shift(`${monthOf(`${month}-01`, 1)}-01`, -1)
const minor = (major) => Math.round(major * 100)

export default async function places(ctx) {
  const today = ctx.today
  // «6-е этого месяца» бывает только с 8-го: раньше оно в будущем или почти сегодня — тогда вся история Т-Банка
  // сдвигается на месяц назад.
  const anchor = Number(today.slice(8)) >= 8 ? today.slice(0, 7) : monthOf(today, -1)
  const tbankHistory = [
    [`${monthOf(`${anchor}-01`, -1)}-15`, 42_500],
    [`${monthOf(`${anchor}-01`, -1)}-25`, 51_000],
    [`${anchor}-06`, 44_960],
  ]
  const total = PLACES.reduce((sum, place) => sum + place.amount * APPROX_RSD[place.currency], 0)
  const ends = Array.from({ length: 12 }, (_, index) => monthEnd(monthOf(today, index - 12)))
  const written = new Map()
  for (const place of PLACES) {
    const id = ctx.uuid(`place:${place.key}`)
    const call = place.by === 'zhenya' ? ctx.zhenya : ctx.sasha
    const last = place.key === 'tbank' ? tbankHistory[tbankHistory.length - 1][0] : shift(today, -place.daysAgo)
    const firstOwn = place.key === 'tbank' ? tbankHistory[0][0] : last
    // Своя доля общего роста в валюте места: место, где лежит больше, и растёт больше.
    const step = MONTHLY_GROWTH_RSD * (place.amount * APPROX_RSD[place.currency] / total) / APPROX_RSD[place.currency]
    const history = ends
      .filter((day) => day < firstOwn)
      .map((day) => {
        const monthsBack = (Number(today.slice(0, 4)) - Number(day.slice(0, 4))) * 12 + Number(today.slice(5, 7)) - Number(day.slice(5, 7))
        return [day, Math.max(0, Math.round((place.amount - step * monthsBack) / place.round) * place.round)]
      })
    // «За год» сравнивает с тем же числом, которое обычно раньше первого конца месяца.
    // Начинаем с 1-го, сохраняя суммы и цены всех 12 месячных точек.
    history.unshift([`${ends[0].slice(0, 7)}-01`, history[0][1]])
    if (place.key === 'tbank') history.push(...tbankHistory.slice(0, -1))
    // Последние цены «Брокера» вписывает 10-stocks. До этого те же суммы на конец месяца дают 100 штук A.
    if (place.kind !== 'shares') history.push([last, place.amount])
    for (const [day] of history) if (day >= today) throw new Error(`${place.name}: день ${day} не в прошлом (сегодня ${today})`)
    const [first] = history
    const stock = place.kind === 'shares' ? { id: ctx.uuid('position:a'), name: 'Акция A', currency: place.currency, shares: 100 } : null
    const initial = stock ? { kind: 'shares', positions: [{ ...stock, price: first[1] / stock.shares }] } : { currency: place.currency, amountMinor: minor(first[1]) }
    let answer, existing = null
    try {
      answer = await call('POST', '/places', { id, name: place.name, day: first[0], ...initial })
      // Узнанный повтор (200) отвечает местом, каким оно стало, с последней суммой — она не на первый день истории.
      if (answer.place.version !== 1 || answer.amount?.day !== first[0]) existing = answer.place
    } catch (error) {
      if (error.status !== 409 || error.body?.error?.code !== 'IDEMPOTENCY_CONFLICT') throw error
      answer = error.body.error.details?.current
      existing = answer?.place
      if (!existing) throw error
    }
    if (existing?.archivedAt) {
      ctx.log(`${place.name}: на стенде удалено — пропускаю, demo его не возвращает`)
      continue
    }
    if (stock) {
      const saved = answer.positions?.find((item) => item.id === stock.id)
      if (!saved || saved.archivedAt || saved.moex) continue
      for (const [day, amount] of history) {
        if (day >= saved.createdDay) await call('PUT', `/positions/${stock.id}/days/${day}`, { shares: stock.shares, price: amount / stock.shares })
      }
      ctx.log(`${place.name}: цены на конец месяца с ${saved.createdDay}`)
      continue
    }
    // Все дни истории, первый тоже: место прошлого прогона (200 или 409) могло хранить на любой из них другую сумму, а
    // повторный PUT той же суммы ничего не портит.
    for (const [day, amount] of history) await call('PUT', `/places/${id}/amounts/${day}`, { amountMinor: minor(amount) })
    written.set(id, { name: place.name, days: new Set(history.map(([day]) => day)) })
    ctx.log(`${place.name}: ${history.length} сумм с ${first[0]}, последняя ${last}${existing ? ' — место уже было, история переписана' : ''}`)
  }
  const shown = await ctx.sasha('GET', `/bootstrap?tz=${encodeURIComponent(ctx.tz)}`)
  for (const [id, { name, days }] of written) {
    const other = shown.placeAmounts.filter((amount) => amount.placeId === id && !days.has(amount.day)).map((amount) => amount.day)
    if (other.length) ctx.log(`${name}: на стенде есть и суммы за ${other.join(', ')} — прошлый прогон или правка; удалить сумму дня API не умеет, вид свежего стенда — down, up и demo`)
  }
  ctx.log(`мест ${written.size}, сумм ${[...written.values()].reduce((sum, place) => sum + place.days.size, 0)}; карточка «Деньги» встаёт сама у того, кто про неё не решал: первой в «Аналитике», а с доходами — сразу за «Итогом»`)
}
