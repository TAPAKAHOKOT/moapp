import { OBLIGATORY } from '../gw-plan.mjs'

export const title = 'Обязательные траты (этап 05)'

export default async function obligatory(ctx) {
  const { categories } = await ctx.sasha('GET', '/categories')
  const categoryIds = OBLIGATORY.map(({ name }) => {
    const item = categories.find((category) => category.name === name)
    if (!item) throw new Error(`В «Доме» нет категории «${name}»`)
    return item.id
  })
  const saved = await ctx.sasha('PUT', '/goal', { obligatoryCategoryIds: categoryIds, tz: ctx.tz })
  const marked = saved.categories.filter((item) => !item.archivedAt && item.obligatory)
  if (marked.length !== categoryIds.length || marked.some((item) => !categoryIds.includes(item.id))) {
    throw new Error('Не сохранились обязательные траты')
  }
  ctx.log(marked.map((item) => item.name).join(', '))
}
