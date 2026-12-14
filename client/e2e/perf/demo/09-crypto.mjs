// Первый день места — день его первой суммы. Повторный demo не создаёт вторую пару кошельков.
export const title = 'Крипта (этап 09)'

export default async function cryptoPlaces(ctx) {
  const first = new Date(`${ctx.today}T12:00:00Z`)
  first.setUTCDate(first.getUTCDate() - 20)
  const day = first.toISOString().slice(0, 10)
  const wallets = [
    { key: 'wallet', name: 'Холодный кошелёк', currency: 'BTC', amountMinor: 12_000_000, call: ctx.sasha },
    { key: 'exchange', name: 'Биржа', currency: 'USDT', amountMinor: 150_000_000_000, call: ctx.zhenya },
  ]
  for (const { key, name, currency, amountMinor, call } of wallets) {
    const id = ctx.uuid(`place:${key}`)
    try {
      await call('POST', '/places', { id, name, currency, amountMinor, day })
    } catch (error) {
      // В ревизии 08 маршрут мест уже есть, но принимает только фиат.
      if (error.status === 400 && error.body?.error?.message === 'currency must be an ISO 4217 code') {
        ctx.log('эта ревизия ещё не принимает монеты, пропускаю')
        return
      }
      if (error.status !== 409 || error.body?.error?.code !== 'IDEMPOTENCY_CONFLICT') throw error
      if (error.body.error.details.current.place.archivedAt) {
        ctx.log(`${name} на стенде удалено, пропускаю`)
        continue
      }
    }
    await call('PUT', `/places/${id}/amounts/${day}`, { amountMinor })
    ctx.log(`${name} · ${amountMinor / 1e8} ${currency} · ${day}`)
  }
  // На 4.1 оба кошелька стоят перед демо-брокером этапа 08.
  const { places } = await ctx.sasha('GET', `/bootstrap?tz=${encodeURIComponent(ctx.tz)}`)
  const broker = places.find((place) => place.id === ctx.uuid('place:broker'))
  const exchange = places.find((place) => place.id === ctx.uuid('place:exchange'))
  if (broker && exchange && broker.sortOrder < exchange.sortOrder) {
    await ctx.sasha('PATCH', `/places/${broker.id}`, { version: broker.version, sortOrder: exchange.sortOrder + 1 })
  }
}
