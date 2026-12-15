export const title = 'Цены с Мосбиржи (этап 15)'

export default async function moex(ctx) {
  const data = await ctx.sasha('GET', `/bootstrap?tz=${encodeURIComponent(ctx.tz)}`)
  for (const [key, secid] of [['a', 'SBER'], ['c', 'TMOS']]) {
    const position = data.positions?.find((item) => item.id === ctx.uuid(`position:${key}`))
    if (!position || position.archivedAt || !('moex' in position)) continue
    const { day } = await ctx.sasha('POST', `/positions/${position.id}/moex`, { secid, board: 'TQBR', tz: ctx.tz })
    ctx.log(`${position.name} · ${secid} · ${day.priceDay}`)
  }
}
