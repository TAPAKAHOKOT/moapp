export const title = 'Цель месяца (этап 03)'

export default async function goal(ctx) {
  const { plans } = await ctx.sasha('PUT', '/goal', { amountMinor: 40_000_00, tz: ctx.tz })
  if (!plans.some((plan) => plan.fromMonth === '0000-01' && plan.amountMinor === 40_000_00 && plan.currency === 'RSD')) {
    throw new Error('У первой цели другая сумма. Для примера нужен свежий стенд.')
  }
  ctx.log('40 000 RSD с самого начала')
}
