// Строке хватает данных этапов 01, 03 и 05. Проверяем их в том же ответе, который получит телефон.
import { monthKey, OBLIGATORY, SALARY } from '../gw-plan.mjs'

export const title = 'Неделя до цели (этап 06)'

export default async function weekLine(ctx) {
  const data = await ctx.sasha('GET', `/bootstrap?tz=${encodeURIComponent(ctx.tz)}`)
  if (!data.goal || !data.categories.some((item) => 'obligatory' in item)) return
  const salary = data.incomeCategories.find((item) => !item.archivedAt && item.name === SALARY.name)
  const paid = new Set(data.incomes.filter((item) => item.categoryId === salary?.id && item.amountMinor === SALARY.amount * 100)
    .map((item) => monthKey(new Date(item.occurredAt))))
  const goal = data.goal.plans.filter((item) => item.fromMonth <= ctx.month).at(-1)
  const marked = data.categories.filter((item) => item.obligatory && !item.archivedAt)
  if (goal?.amountMinor !== 40_000_00 || !OBLIGATORY.every(({ name }) => marked.some((item) => item.name === name))
    || !ctx.months.slice(-3, -1).every(({ key }) => paid.has(key))) {
    throw new Error('Для строки недели нужны цель, обязательные траты и зарплата за два прошлых месяца')
  }
  ctx.log(`цель 40 000 RSD, обязательные отмечены, зарплата ${paid.has(ctx.month) ? 'пришла' : 'ожидается'}`)
}
