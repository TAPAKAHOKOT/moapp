// План стенда «Целей и кошельков»: сквозной пример из docs/goals-wallets/00-architecture.md, построенный от
// сегодняшней даты. Чистые функции от «сегодня» — без сервера, файлов и браузеров: их сеет и сверяет gw.mjs, а правила
// проверяет gw-test.mjs на независимо заданных числах. Снаружи всё это берут из gw.mjs.

/* Числа примера. Суммы — в динарах; в базе, как у всех расходов RSD, — в сотых (×100). */
export const GW_WORKSPACE = { name: 'Дом', currency: 'RSD' }
/** Саша заводит «Дом», Женя входит в него по приглашению. Имена вымышленные. */
export const GW_MEMBERS = [{ key: 'sasha', name: 'Саша' }, { key: 'zhenya', name: 'Женя' }]
/** Доходы пишет этап 01 (demo): зарплата каждый месяц, подработка — только в последнем закончившемся. */
export const SALARY = { name: 'Зарплата', day: 5, amount: 210_000 }
export const SIDE_JOB = { name: 'Подработка', day: 20, amount: 35_000 }
/** Обязательные траты — каждый месяц. В стартовом наборе категорий их нет: посев заводит их сам. */
export const OBLIGATORY = [
  { name: 'Аренда', day: 1, amount: 50_000, color: '#d98f70' },
  { name: 'Коммуналка', day: 2, amount: 12_000, color: '#d2ad62' },
  { name: 'Связь', day: 3, amount: 6_700, color: '#7d9db4' },
]
const OBLIGATORY_TOTAL = OBLIGATORY.reduce((sum, item) => sum + item.amount, 0)
/** «Осталось», тыс. RSD, по 12 закончившимся месяцам от старого к новому: доходы месяца минус все его траты. */
export const LEFT = [38, 41, 47, 30, 55, 12, 43, 46, 52, -8, 44, 21]
/** Остальные траты идущего месяца — столько за каждые 7 дней от 1-го, по вчера. */
export const REST_PER_WEEK = 30_000
/** Часовой пояс этого Mac: траты посева стоят в его дни и часы, им же считаются месяцы в запросах. */
export const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone

const pad = (value) => String(value).padStart(2, '0')
export const dateKey = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
export const monthKey = (date) => dateKey(date).slice(0, 7)

/**
 * Месяцы стенда: 12 закончившихся, от старого к новому, и идущий. У закончившегося — `income` (доходы, которые
 * запишет этап 01), `left` (осталось) и `spent` = income − left: все траты месяца. У идущего — `elapsed`: сколько его
 * дней уже прошло (по вчера).
 */
export function gwMonths(today = new Date()) {
  const months = []
  for (let back = 12; back >= 0; back--) {
    const first = new Date(today.getFullYear(), today.getMonth() - back, 1)
    const month = { key: monthKey(first), year: first.getFullYear(), month: first.getMonth() + 1, days: new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate(), finished: back > 0 }
    if (back > 0) {
      const income = SALARY.amount + (back === 1 ? SIDE_JOB.amount : 0)
      const left = LEFT[12 - back] * 1000
      Object.assign(month, { income, left, spent: income - left })
    } else month.elapsed = today.getDate() - 1
    months.push(month)
  }
  return months
}

/**
 * Недели идущего месяца по правилу недель из 00-architecture.md — по 7 дней от 1-го (1–7, 8–14, 15–21, 22–28, остаток),
 * но только прошедшие дни, по вчера: `{ from, to, days, rest }`, где `rest` — остальные траты отрезка: REST_PER_WEEK за
 * полные 7 дней, за неполный отрезок — пропорционально его прошедшим дням (до 10 динаров).
 */
export function gwWeeks(today = new Date()) {
  const elapsed = today.getDate() - 1
  const weeks = []
  for (let from = 1; from <= elapsed; from += 7) {
    const to = Math.min(from + 6, elapsed)
    const days = to - from + 1
    weeks.push({ from, to, days, rest: Math.round(REST_PER_WEEK * days / 7 / 10) * 10 })
  }
  return weeks
}

// Остальные траты — по стартовым категориям: шанс в будний и выходной день, сумма до подгонки, часы, заметки.
const DAILY = [
  { category: 'Продукты', chance: [0.62, 0.9], amount: [700, 4200], hours: [9, 21], notes: ['Maxi', 'Lidl', 'Idea', 'Рынок', 'Пекарня', null, null] },
  { category: 'Кафе и рестораны', chance: [0.2, 0.5], amount: [900, 4500], hours: [12, 22], notes: ['Кафе', 'Кофе', 'Обед', 'Ужин', 'Wolt', 'Glovo'] },
  { category: 'Для дома', chance: [0.06, 0.12], amount: [1200, 7000], hours: [11, 20], notes: ['IKEA', 'Хозтовары', 'Посуда', null] },
  { category: 'Развлечения', chance: [0.04, 0.15], amount: [1000, 5000], hours: [15, 22], notes: ['Кино', 'Театр', 'Боулинг', 'Музей'] },
  { category: 'Прочее', chance: [0.07, 0.07], amount: [400, 3500], hours: [10, 20], notes: ['Аптека', 'Стрижка', 'Такси', 'Подарок', null] },
]
const SUBSCRIPTIONS = [{ day: 7, amount: 1290, note: 'Кино онлайн' }, { day: 12, amount: 690, note: 'Музыка' }, { day: 21, amount: 350, note: 'Облако' }]
// Обязательные — рано утром своего дня: сегодняшняя есть уже при посеве утром, а посев ещё раньше ставит её на момент
// посева — в будущем трат нет.
const OBLIGATORY_HOURS = [6, 7]
// Обычно остальных трат за месяц около 95 000; что сверх — одна крупная покупка, как в жизни.
const USUAL_REST = 95_000
const BIG = [
  { upTo: 25_000, category: 'Развлечения', notes: ['Билеты на концерт'] },
  { upTo: 45_000, category: 'Для дома', notes: ['Пылесос'] },
  { upTo: Infinity, category: 'Для дома', notes: ['Холодильник', 'Стиральная машина'] },
]

// Свой генератор у каждого месяца: тот же месяц в тот же день даёт те же траты.
function random(seedText) {
  let state = 2166136261
  for (const char of seedText) state = Math.imul(state ^ char.charCodeAt(0), 16777619)
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

// Подгонка под сумму: каждая трата округляется до 10 динаров (не меньше 100), остаток округления — самой крупной.
function fit(items, target) {
  const raw = items.reduce((sum, item) => sum + item.raw, 0)
  for (const item of items) item.amount = Math.max(100, Math.round(item.raw * target / raw / 10) * 10)
  items.reduce((top, item) => item.amount > top.amount ? item : top).amount += target - items.reduce((sum, item) => sum + item.amount, 0)
  if (items.some((item) => item.amount <= 0)) throw new Error(`подгонка под ${target}: трата не больше нуля`)
  return items.map(({ raw: _raw, ...item }) => item)
}

/**
 * План трат на «сегодня» (`today` — момент посева): `{ month, who: 'sasha' | 'zhenya', category, amount, note, at }`.
 * В закончившемся месяце — три обязательные (1-го, 2-го, 3-го) и остальные по дням, ровно на `spent` месяца. В идущем —
 * обязательные, чьи дни наступили, сегодняшняя тоже (рано утром, но не позже `today`), и остальные по вчера: на каждую
 * неделю из gwWeeks — её `rest`. Сегодня, кроме обязательной, трат нет, в будущем — никаких.
 */
export function gwExpenses(today = new Date()) {
  const expenses = []
  for (const month of gwMonths(today)) {
    const next = random(month.key)
    const pick = (list) => list[Math.floor(next() * list.length)]
    const at = (day, [from, to]) => new Date(month.year, month.month - 1, day, from + Math.floor(next() * (to - from)), Math.floor(next() * 60))
    const subscriptions = (from, to) => SUBSCRIPTIONS.filter((item) => item.day >= from && item.day <= to)
      .map((item) => ({ who: 'sasha', category: 'Подписки', amount: item.amount, note: item.note, at: at(item.day, [6, 8]) }))
    const daily = (from, to) => {
      const items = []
      for (let day = from; day <= to; day++) {
        const weekend = [0, 6].includes(new Date(month.year, month.month - 1, day).getDay())
        for (const spec of DAILY) {
          if (next() >= spec.chance[weekend ? 1 : 0]) continue
          items.push({ who: next() < 0.55 ? 'sasha' : 'zhenya', category: spec.category, raw: spec.amount[0] + next() * (spec.amount[1] - spec.amount[0]), note: pick(spec.notes), at: at(day, spec.hours) })
        }
      }
      if (!items.length) items.push({ who: 'sasha', category: 'Продукты', raw: 1, note: null, at: at(to, [9, 21]) })
      return items
    }
    const sum = (items) => items.reduce((total, item) => total + item.amount, 0)

    const own = []
    const lastObligatory = month.finished ? month.days : today.getDate()
    for (const item of OBLIGATORY) {
      if (item.day > lastObligatory) continue
      const time = at(item.day, OBLIGATORY_HOURS)
      own.push({ who: 'sasha', category: item.name, amount: item.amount, note: null, at: time > today ? new Date(today) : time })
    }
    if (month.finished) {
      const rest = month.spent - OBLIGATORY_TOTAL
      const fixed = subscriptions(1, month.days)
      const big = Math.round((rest - USUAL_REST) / 1000) * 1000
      if (big >= 10_000) {
        const kind = BIG.find((item) => big <= item.upTo)
        fixed.push({ who: pick(['sasha', 'zhenya']), category: kind.category, amount: big, note: pick(kind.notes), at: at(10 + Math.floor(next() * 15), [11, 19]) })
      }
      own.push(...fixed, ...fit(daily(1, month.days), rest - sum(fixed)))
      if (sum(own) !== month.spent) throw new Error(`траты ${month.key}: ${sum(own)} вместо ${month.spent}`)
    } else {
      for (const week of gwWeeks(today)) {
        const fixed = subscriptions(week.from, week.to)
        own.push(...fixed, ...fit(daily(week.from, week.to), week.rest - sum(fixed)))
      }
    }
    expenses.push(...own.sort((left, right) => left.at - right.at).map((item) => ({ month: month.key, ...item })))
  }
  return expenses
}
