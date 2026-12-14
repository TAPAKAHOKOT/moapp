// Переходим к штукам в день последней суммы «Брокера» из 08. Более ранняя история остаётся в рублях.
export const title = 'Акции в штуках (этап 10)'

export default async function stocks(ctx) {
  const data = await ctx.sasha('GET', `/bootstrap?tz=${encodeURIComponent(ctx.tz)}`)
  if (!data.positions) return ctx.log('в этой ревизии ещё нет акций, пропускаю')
  const place = data.places.find((item) => item.id === ctx.uuid('place:broker'))
  if (!place) return ctx.log('нет демо-«Брокера», пропускаю')
  const date = new Date(`${ctx.today}T12:00:00Z`)
  date.setUTCDate(date.getUTCDate() - 3)
  const day = date.toISOString().slice(0, 10)
  const path = `/places/${place.id}`
  if (place.kind !== 'shares') await ctx.zhenya('PATCH', path, { version: place.version, kind: 'shares' })
  for (const [key, name, shares, price] of [
    ['a', 'Акция A', 100, 1802],
    ['b', 'Акция B', 40, 2430],
    ['c', 'Фонд C', 1900, 27],
  ]) {
    const id = ctx.uuid(`position:${key}`)
    const existing = data.positions.find((item) => item.id === id)
    if (existing?.archivedAt) {
      ctx.log(`${name} уже убрали, пропускаю`)
    } else if (existing) {
      await ctx.zhenya('PUT', `/positions/${id}/days/${day}`, { shares, price })
    } else {
      await ctx.zhenya('POST', `${path}/positions`, { id, name, shares, price, day })
    }
  }
  await ctx.zhenya('PUT', `${path}/amounts/${day}`, { amountMinor: 0 })
  ctx.log(`Брокер · цены на ${day}, свободных 0 ₽`)
}
