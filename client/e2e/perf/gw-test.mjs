// Правила посева «Целей и кошельков» (gw-plan.mjs) на числах, заданных здесь независимо: траты закончившихся месяцев по
// ряду примера, дни и суммы обязательных, граница «сегодня», недели идущего месяца по 7 дней от 1-го.
//   node --test client/e2e/perf/gw-test.mjs
// Имя не *.test.mjs: vitest клиента собирает такие файлы и в e2e/.
import assert from 'node:assert/strict'
import { test } from 'node:test'

process.env.TZ = 'Europe/Belgrade'
const { gwExpenses, gwMonths } = await import('./gw-plan.mjs')

// Траты закончившихся месяцев, от старого к новому: зарплата 210 000 минус «осталось» примера (38, 41, 47, 30, 55, 12,
// 43, 46, 52, −8, 44, 21 тыс.), в последнем — 210 000 + 35 000 подработки минус 21 000.
const SPENT = [172, 169, 163, 180, 155, 198, 167, 164, 158, 218, 166, 224].map((thousands) => thousands * 1000)
const OBLIGATORY = { Аренда: { day: 1, amount: 50_000 }, Коммуналка: { day: 2, amount: 12_000 }, Связь: { day: 3, amount: 6_700 } }
const OTHER = ['Продукты', 'Кафе и рестораны', 'Для дома', 'Развлечения', 'Прочее', 'Подписки']
const PER_WEEK = 30_000

const two = (value) => String(value).padStart(2, '0')
const dayOf = (date) => `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`
const total = (list) => list.reduce((sum, item) => sum + item.amount, 0)
const isObligatory = (item) => Object.hasOwn(OBLIGATORY, item.category)

// Месяц за `back` месяцев до месяца `today`: ключ и число дней — счётом, без календаря Date.
function monthBefore(today, back) {
  const index = today.getFullYear() * 12 + today.getMonth() - back
  const year = Math.floor(index / 12)
  const month = index % 12 + 1
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  return { key: `${year}-${two(month)}`, days: [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] }
}

/** Общие правила на момент посева `today`; ответ — траты идущего месяца и остальные траты его прошедших недель. */
function checkPlan(today) {
  const plan = gwExpenses(today)
  assert.deepEqual(gwExpenses(new Date(today)), plan, 'тот же момент — те же траты')
  const months = Array.from({ length: 13 }, (_, index) => monthBefore(today, 12 - index))
  const current = months[12]
  const date = today.getDate()

  for (const item of plan) {
    assert.ok(Number.isInteger(item.amount) && item.amount > 0, `сумма ${item.amount}`)
    assert.ok(isObligatory(item) || OTHER.includes(item.category), `категория ${item.category}`)
    assert.ok(['sasha', 'zhenya'].includes(item.who), `кто ${item.who}`)
    assert.equal(item.month, dayOf(item.at).slice(0, 7), 'месяц записи — месяц её дня')
    assert.ok(months.some((month) => month.key === item.month), `${item.month} — вне 13 месяцев`)
    assert.ok(item.at <= today, `в будущем: ${item.category} ${item.at.toISOString()}`)
  }

  months.slice(0, 12).forEach((month, index) => {
    const own = plan.filter((item) => item.month === month.key)
    assert.equal(total(own), SPENT[index], `${month.key}: все траты`)
    assert.ok(own.every((item) => item.at.getDate() <= month.days))
    for (const [name, { day, amount }] of Object.entries(OBLIGATORY)) {
      const found = own.filter((item) => item.category === name).map((item) => [dayOf(item.at), item.amount])
      assert.deepEqual(found, [[`${month.key}-${two(day)}`, amount]], `${month.key}: ${name}`)
    }
  })

  const own = plan.filter((item) => item.month === current.key)
  for (const [name, { day, amount }] of Object.entries(OBLIGATORY)) {
    const found = own.filter((item) => item.category === name).map((item) => [dayOf(item.at), item.amount])
    assert.deepEqual(found, day <= date ? [[`${current.key}-${two(day)}`, amount]] : [], `${current.key}: ${name} на ${date}-е`)
  }
  const other = own.filter((item) => !isObligatory(item))
  assert.ok(other.every((item) => item.at.getDate() < date), 'остальные траты — по вчера')
  const weeks = []
  for (let from = 1; from < date; from += 7) {
    const to = Math.min(from + 6, date - 1)
    const spent = total(other.filter((item) => item.at.getDate() >= from && item.at.getDate() <= to))
    const expected = PER_WEEK * (to - from + 1) / 7
    assert.ok(Math.abs(spent - expected) <= 10, `${current.key}, ${from}–${to}: ${spent} вместо ≈ ${Math.round(expected)}`)
    weeks.push(spent)
  }

  // Месяцы, которые видят части demo (ctx.months).
  const described = gwMonths(today)
  assert.deepEqual(described.map((month) => month.key), months.map((month) => month.key))
  described.slice(0, 12).forEach((month, index) => {
    const income = index === 11 ? 245_000 : 210_000
    assert.deepEqual(
      { finished: month.finished, days: month.days, income: month.income, spent: month.spent, left: month.left },
      { finished: true, days: months[index].days, income, spent: SPENT[index], left: income - SPENT[index] },
      month.key,
    )
  })
  assert.deepEqual({ finished: described[12].finished, days: described[12].days, elapsed: described[12].elapsed }, { finished: false, days: current.days, elapsed: date - 1 })
  return { own, weeks }
}

const names = (list) => list.map((item) => item.category)

test('часовой пояс теста — Europe/Belgrade', () => {
  assert.equal(new Date(2027, 1, 15, 9, 40).toISOString(), '2027-02-15T08:40:00.000Z')
})

test('1-е число до рассвета: только Аренда, на момент посева, остальных трат нет', () => {
  const today = new Date(2026, 11, 1, 0, 20)
  const { own, weeks } = checkPlan(today)
  assert.deepEqual(names(own), ['Аренда'])
  assert.ok(own[0].at <= today)
  assert.deepEqual(weeks, [])
})

test('2-е число: Аренда, Коммуналка и остальные за 1-е', () => {
  const { own, weeks } = checkPlan(new Date(2026, 11, 2, 12, 0))
  assert.deepEqual(names(own.filter(isObligatory)), ['Аренда', 'Коммуналка'])
  assert.equal(weeks.length, 1)
})

test('3-е число раньше утренней обязательной: Связь всё равно есть, но не позже посева', () => {
  const today = new Date(2026, 11, 3, 6, 5)
  const { own, weeks } = checkPlan(today)
  const phone = own.find((item) => item.category === 'Связь')
  assert.ok(phone && phone.at <= today && dayOf(phone.at) === '2026-12-03')
  assert.equal(weeks.length, 1)
})

test('4-е число: все три обязательные, неделя 1–3 — 3/7 от 30 000', () => {
  const { own, weeks } = checkPlan(new Date(2026, 11, 4, 8, 0))
  assert.deepEqual(names(own.filter(isObligatory)), ['Аренда', 'Коммуналка', 'Связь'])
  assert.equal(weeks.length, 1)
})

test('1 января — переход года: закончившиеся месяцы — весь прошлый год, декабрь — 224 000', () => {
  const today = new Date(2027, 0, 1, 0, 5)
  const plan = gwExpenses(today)
  const { own } = checkPlan(today)
  assert.deepEqual(names(own), ['Аренда'])
  assert.equal(plan[0].month, '2026-01')
  assert.equal(total(plan.filter((item) => item.month === '2026-12')), 224_000)
})

test('февраль из 28 дней идёт: три полные недели и 22–27', () => {
  const { weeks } = checkPlan(new Date(2027, 1, 28, 18, 0))
  assert.equal(weeks.length, 4)
  assert.deepEqual(weeks.slice(0, 3), [30_000, 30_000, 30_000])
})

test('февраль из 28 дней закончился: его траты — в 28 днях', () => {
  const today = new Date(2027, 2, 1, 9, 0)
  checkPlan(today)
  const february = gwExpenses(today).filter((item) => item.month === '2027-02')
  assert.ok(february.some((item) => item.at.getDate() === 28) && february.every((item) => item.at.getDate() <= 28))
})

test('февраль из 29 дней идёт: четыре полные недели', () => {
  const { weeks } = checkPlan(new Date(2028, 1, 29, 12, 0))
  assert.deepEqual(weeks, [30_000, 30_000, 30_000, 30_000])
})

test('февраль из 29 дней закончился: 29-е тоже его день', () => {
  const today = new Date(2028, 2, 1, 9, 0)
  checkPlan(today)
  assert.ok(gwExpenses(today).some((item) => dayOf(item.at) === '2028-02-29'))
})

test('15 февраля 2027 (сквозной пример): 1–7 и 8–14 — по 30 000, 15-го трат нет', () => {
  const { own, weeks } = checkPlan(new Date(2027, 1, 15, 9, 40))
  assert.deepEqual(weeks, [30_000, 30_000])
  assert.deepEqual(own.filter((item) => item.at.getDate() === 15), [])
})

test('31-е число: четыре полные недели и 29–30', () => {
  const { weeks } = checkPlan(new Date(2026, 11, 31, 23, 30))
  assert.equal(weeks.length, 5)
  assert.deepEqual(weeks.slice(0, 4), [30_000, 30_000, 30_000, 30_000])
})
