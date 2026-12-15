export const title = 'Цены с Мосбиржи (этап 15)'

export default async function moex(ctx) {
  const data = await ctx.sasha('GET', `/bootstrap?tz=${encodeURIComponent(ctx.tz)}`)
  for (const [key, secid] of [['a', 'SBER'], ['c', 'TMOS']]) {
    const position = data.positions?.find((item) => item.id === ctx.uuid(`position:${key}`))
    if (!position || position.archivedAt || !('moex' in position)) continue
    const { day } = await ctx.sasha('POST', `/positions/${position.id}/moex`, { secid, board: 'TQBR', tz: ctx.tz })
    ctx.log(`${position.name} · ${secid} · ${day.priceDay}`)
  }

  // У «Брокера» остаются три позиции этапа 10 и прежняя ручная цена B.
  const manual = data.positions?.find((item) => item.id === ctx.uuid('position:b'))
  const id = ctx.uuid('place:broker-eur')
  if (!manual || !('moex' in manual) || data.places.some((place) => place.id === id)) return
  await ctx.sasha('POST', '/places', {
    id, name: 'Второй брокер', kind: 'shares', day: manual.createdDay,
    positions: [{ id: ctx.uuid('position:d'), name: 'Акция D', currency: 'EUR', shares: 15, price: 4.5 }],
  })
  ctx.log('Второй брокер · Акция D · EUR, для привязки к SBERP')
}
