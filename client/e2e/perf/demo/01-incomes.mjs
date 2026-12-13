// Доходы этапа 01 на стенде «Целей и кошельков»: «Зарплата» 210 000 каждого 5-го за 13 месяцев (в идущем — если 5-е
// уже прошло, как обязательные траты посева: по вчера) от Саши и «Подработка» 35 000 в прошлом месяце от Жени. Потом
// часть сверяет «осталось» закончившихся месяцев с рядом примера (LEFT) по «Итогу» сервера.
import { LEFT, SALARY, SIDE_JOB } from '../gw.mjs'

export const title = 'Доходы (этап 01)'

const pad = (value) => String(value).padStart(2, '0')

export default async function (ctx) {
  const { categories } = await ctx.sasha('GET', '/income-categories')
  const category = (name) => {
    const found = categories.find((item) => item.name === name && !item.archivedAt)
    if (!found) throw new Error(`в «Доме» нет открытой категории дохода «${name}»`)
    return found.id
  }
  const income = (key, amount, categoryId, day, note = null) => ({ id: ctx.uuid(key), amountMinor: amount * 100, currency: 'RSD', categoryId, note, occurredAt: ctx.at(day, '10:00') })

  const finished = ctx.months.filter((month) => month.finished)
  const current = ctx.months.find((month) => !month.finished)
  const paid = [...finished, ...(current && SALARY.day <= current.elapsed ? [current] : [])]
  const salary = category(SALARY.name)
  for (const month of paid) await ctx.sasha('POST', '/incomes', income(`income:salary:${month.key}`, SALARY.amount, salary, `${month.key}-${pad(SALARY.day)}`))
  const last = finished.at(-1)
  await ctx.zhenya('POST', '/incomes', income(`income:side-job:${last.key}`, SIDE_JOB.amount, category(SIDE_JOB.name), `${last.key}-${pad(SIDE_JOB.day)}`, 'перевод за сайт'))
  ctx.log(`зарплата за ${paid.length} мес. (${paid[0].key}…${paid.at(-1).key}), подработка — ${last.key}`)

  // «Осталось» по месяцам — так, как его покажет «Итог»: доходы месяца минус все его траты.
  const lastDay = `${last.key}-${pad(last.days)}`
  const query = new URLSearchParams({ from: `${last.key}-01`, to: lastDay, seriesFrom: `${finished[0].key}-01`, currency: 'RSD', tz: ctx.tz })
  const balance = await ctx.sasha('GET', `/analytics/balance?${query}`)
  const rows = finished.map((month, index) => {
    const found = balance.months.find((item) => item.month === month.key) ?? { incomeMinor: 0, expenseMinor: 0 }
    const left = (found.incomeMinor - found.expenseMinor) / 100
    return { month: month.key, income: found.incomeMinor / 100, spent: found.expenseMinor / 100, left, expected: LEFT[index] * 1000 }
  })
  for (const row of rows) ctx.log(`${row.month}: пришло ${row.income}, ушло ${row.spent}, осталось ${row.left}${row.left === row.expected ? '' : ` — ждали ${row.expected}`}`)
  const wrong = rows.filter((row) => row.left !== row.expected)
  if (wrong.length) throw new Error(`«осталось» не сходится с рядом примера в ${wrong.map((row) => row.month).join(', ')}: стенд посеян в другом месяце? (seed --gw заново, потом up и demo)`)
}
