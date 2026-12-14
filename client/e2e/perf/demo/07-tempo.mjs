// Записи, отметки и цель уже есть. «Темп» сам не встаёт: на свежем стенде показываем оба размера.
// «Итог» и «Деньги» по-прежнему ждут своих данных.
export const title = 'Темп (этап 07)'

export function tempoLayout(small) {
  const first = small ? ['money', 'pace', 'balance', 'trend'] : ['pace', 'trend', 'balance', 'money']
  return {
    shown: [...first, 'categories', 'tags', 'weekdays'], hidden: [], waiting: ['balance', 'money'],
    ...(small ? { small: ['money', 'pace'] } : {}),
  }
}

export default async function tempo(ctx) {
  const { categories } = await ctx.sasha('GET', '/categories')
  if (!categories.some((item) => item.obligatory && !item.archivedAt)) return
  for (const [call, small] of [[ctx.sasha, false], [ctx.zhenya, true]]) {
    const { settings } = await call('GET', '/api/session')
    if (settings?.analyticsBlocks || settings?.analyticsPeriod) continue
    await call('PATCH', '/api/me/settings', { settings: { analyticsPeriod: 'month', analyticsBlocks: tempoLayout(small) } })
    ctx.log(small ? 'Женя — маленький «Темп»' : 'Саша — большой «Темп»')
  }
}
