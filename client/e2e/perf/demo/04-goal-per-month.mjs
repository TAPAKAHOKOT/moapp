import { monthKey } from '../gw-plan.mjs'

export const title = 'Цель по месяцам (этап 04)'

export default async function goalMonths(ctx) {
  const [year, current] = ctx.month.split('-').map(Number)
  const changes = [[1, 60_000], [4, 20_000]].map(([offset, amount]) => ({
    month: monthKey(new Date(year, current - 1 + offset, 1)), amountMinor: amount * 100,
  }))
  const { months } = await ctx.sasha('PUT', '/goal', { months: changes, tz: ctx.tz })
  for (const { month, amountMinor } of changes) {
    if (!months.some((item) => item.month === month && item.amountMinor === amountMinor && item.currency === 'RSD')) {
      throw new Error(`Не сохранилась цель на ${month}`)
    }
    ctx.log(`${month} — ${amountMinor / 100} RSD`)
  }
}
