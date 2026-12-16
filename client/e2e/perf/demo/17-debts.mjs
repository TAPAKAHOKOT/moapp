export const title = 'Займы (этап 17)'

export default async function loans(ctx) {
  const data = await ctx.sasha('GET', '/bootstrap?tz=' + encodeURIComponent(ctx.tz))
  const existing = new Set([...data.expenses, ...data.incomes].map((item) => item.id))
  const ago = (months) => {
    const { key, days } = ctx.months.at(-1 - months)
    return key + '-' + String(Math.min(Number(ctx.today.slice(8)), days)).padStart(2, '0')
  }
  async function add(key, path, currency, amount, note, day, returnedOn = null) {
    const id = ctx.uuid('loan:' + key)
    if (existing.has(id)) return
    await ctx.sasha('POST', '/' + path, {
      id, note, categoryId: 'builtin:debt', amountMinor: amount * 100, currency,
      occurredAt: ctx.at(day, '10:00'), returnedOn,
    })
  }
  await add('lent', 'expenses', 'EUR', 200, 'Женя', ago(1))
  await add('deposit', 'expenses', 'EUR', 1000, 'Залог за квартиру', ago(12))
  await add('borrowed', 'incomes', 'RUB', 3000, 'Саша', ago(2))
  await add('guitar', 'expenses', 'EUR', 100, 'Гитара', ago(3), ago(1))
  ctx.log('Займы · вам должны 1 200 €, вы должны 3 000 ₽, возвращён один займ')
}
