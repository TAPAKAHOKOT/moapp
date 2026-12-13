// «Цели и кошельки» на стенде: сквозной пример из docs/goals-wallets/00-architecture.md, построенный от сегодняшней
// даты. `stand.mjs seed --gw` заводит пространство «Дом» на двоих и траты за 13 месяцев, `stand.mjs demo` дописывает
// поверх поднятой ревизии данные этапов — частями из каталога demo/ (как их писать — ниже, у runDemo, и в README).
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { HERE, readGwProfile, request, standOrigin } from './common.mjs'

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
/** Остальные траты идущего месяца — примерно столько в неделю, по вчера. */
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

// Остальные траты — по стартовым категориям: шанс в будний и выходной день, сумма до подгонки, часы, заметки.
const DAILY = [
  { category: 'Продукты', chance: [0.62, 0.9], amount: [700, 4200], hours: [9, 21], notes: ['Maxi', 'Lidl', 'Idea', 'Рынок', 'Пекарня', null, null] },
  { category: 'Кафе и рестораны', chance: [0.2, 0.5], amount: [900, 4500], hours: [12, 22], notes: ['Кафе', 'Кофе', 'Обед', 'Ужин', 'Wolt', 'Glovo'] },
  { category: 'Для дома', chance: [0.06, 0.12], amount: [1200, 7000], hours: [11, 20], notes: ['IKEA', 'Хозтовары', 'Посуда', null] },
  { category: 'Развлечения', chance: [0.04, 0.15], amount: [1000, 5000], hours: [15, 22], notes: ['Кино', 'Театр', 'Боулинг', 'Музей'] },
  { category: 'Прочее', chance: [0.07, 0.07], amount: [400, 3500], hours: [10, 20], notes: ['Аптека', 'Стрижка', 'Такси', 'Подарок', null] },
]
const SUBSCRIPTIONS = [{ day: 7, amount: 1290, note: 'Кино онлайн' }, { day: 12, amount: 690, note: 'Музыка' }, { day: 21, amount: 350, note: 'Облако' }]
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

/**
 * Траты стенда: `{ month, who: 'sasha' | 'zhenya', category, amount, note, at }`. В закончившемся месяце — три
 * обязательные (1-го, 2-го, 3-го) и остальные по дням, ровно на `spent` месяца; в идущем — обязательные, чьи дни уже
 * прошли, и остальные по ≈ REST_PER_WEEK в неделю по вчера. Сегодня трат нет.
 */
export function gwExpenses(today = new Date()) {
  const expenses = []
  for (const month of gwMonths(today)) {
    const next = random(month.key)
    const pick = (list) => list[Math.floor(next() * list.length)]
    const at = (day, [from, to]) => new Date(month.year, month.month - 1, day, from + Math.floor(next() * (to - from)), Math.floor(next() * 60))
    const lastDay = month.finished ? month.days : month.elapsed
    const own = []
    for (const item of OBLIGATORY) if (item.day <= lastDay) own.push({ who: 'sasha', category: item.name, amount: item.amount, note: null, at: at(item.day, [9, 11]) })
    if (lastDay) {
      const rest = month.finished ? month.spent - OBLIGATORY_TOTAL : Math.round(REST_PER_WEEK * lastDay / 7 / 100) * 100
      let fixed = 0
      for (const item of SUBSCRIPTIONS) if (item.day <= lastDay) { own.push({ who: 'sasha', category: 'Подписки', amount: item.amount, note: item.note, at: at(item.day, [6, 8]) }); fixed += item.amount }
      const big = month.finished ? Math.round((rest - USUAL_REST) / 1000) * 1000 : 0
      if (big >= 10_000) {
        const kind = BIG.find((item) => big <= item.upTo)
        own.push({ who: pick(['sasha', 'zhenya']), category: kind.category, amount: big, note: pick(kind.notes), at: at(10 + Math.floor(next() * 15), [11, 19]) })
        fixed += big
      }
      const daily = []
      for (let day = 1; day <= lastDay; day++) {
        const weekend = [0, 6].includes(new Date(month.year, month.month - 1, day).getDay())
        for (const spec of DAILY) {
          if (next() >= spec.chance[weekend ? 1 : 0]) continue
          daily.push({ who: next() < 0.55 ? 'sasha' : 'zhenya', category: spec.category, raw: spec.amount[0] + next() * (spec.amount[1] - spec.amount[0]), note: pick(spec.notes), at: at(day, spec.hours) })
        }
      }
      if (!daily.length) daily.push({ who: 'sasha', category: 'Продукты', raw: 1, note: null, at: at(lastDay, [9, 21]) })
      // Подгонка под сумму месяца: каждая трата округляется до 10 динаров, остаток округления — самой крупной.
      const target = rest - fixed
      const raw = daily.reduce((sum, item) => sum + item.raw, 0)
      for (const item of daily) item.amount = Math.max(100, Math.round(item.raw * target / raw / 10) * 10)
      daily.reduce((top, item) => item.amount > top.amount ? item : top).amount += target - daily.reduce((sum, item) => sum + item.amount, 0)
      for (const { raw: _raw, ...item } of daily) own.push(item)
    }
    const total = own.reduce((sum, item) => sum + item.amount, 0)
    if (month.finished && total !== month.spent) throw new Error(`траты ${month.key}: ${total} вместо ${month.spent}`)
    expenses.push(...own.sort((left, right) => left.at - right.at).map((item) => ({ month: month.key, ...item })))
  }
  return expenses
}

const money = (amount) => amount.toLocaleString('ru-RU')
export function plural(count, [one, few, many]) {
  const tens = Math.abs(count) % 100
  const last = tens % 10
  return `${count} ${tens > 10 && tens < 20 ? many : last === 1 ? one : last >= 2 && last <= 4 ? few : many}`
}

/**
 * Посев на запущенном сервере (stand.mjs seed --gw): Саша заводит «Дом» и зовёт Женю ссылкой-приглашением, Женя
 * входит под своим именем, Саша добавляет обязательные категории, оба записывают траты через синхронизацию, как
 * телефоны. Ответ — профиль: пространство и входы участников для API (`members[i]` — userId, sessionId, cookie).
 */
export async function seedGw(port, today = new Date()) {
  const origin = `http://localhost:${port}`
  const call = async (profile, method, path, body) => {
    const response = await request(port, method, path, { body, profile, origin })
    if (!response.ok) throw new Error(`${method} ${path} → ${response.status} ${response.text}`)
    return response
  }
  const signUp = async (member) => {
    const { json, cookie } = await call(null, 'POST', '/api/identity', { displayName: member.name })
    return { ...member, userId: json.user.id, sessionId: json.currentSessionId, cookie: cookie.split(';', 1)[0] }
  }
  const sasha = await signUp(GW_MEMBERS[0])
  const workspaceId = randomUUID()
  const space = `/api/workspaces/${workspaceId}`
  await call(sasha, 'POST', '/api/workspaces', { id: workspaceId, ...GW_WORKSPACE })
  const { json: invitation } = await call(sasha, 'POST', `${space}/invitations`, {})
  const token = new URL(invitation.url).hash.replace('#/join/', '')
  const zhenya = await signUp(GW_MEMBERS[1])
  await call(zhenya, 'POST', '/api/access/invitations/preview', { token })
  await call(zhenya, 'POST', '/api/access/invitations/accept', { token })
  const starter = (await call(sasha, 'GET', `${space}/categories`)).json.categories
  for (const [index, item] of OBLIGATORY.entries()) {
    await call(sasha, 'POST', `${space}/categories`, { id: randomUUID(), name: item.name, placement: 'additional', sortOrder: starter.length + index, color: item.color })
  }
  const categoryId = new Map((await call(sasha, 'GET', `${space}/categories`)).json.categories.map((category) => [category.name, category.id]))
  const expenses = gwExpenses(today)
  for (const member of [sasha, zhenya]) {
    const operations = expenses.filter((item) => item.who === member.key).map((item) => {
      if (!categoryId.has(item.category)) throw new Error(`нет категории «${item.category}»`)
      return { operationId: randomUUID(), type: 'createExpense', payload: {
        id: randomUUID(), amountMinor: item.amount * 100, currency: GW_WORKSPACE.currency, categoryId: categoryId.get(item.category),
        note: item.note, occurredAt: item.at.toISOString(), tagIds: [],
      } }
    })
    for (let offset = 0; offset < operations.length; offset += 200) {
      const { json } = await call(member, 'POST', `${space}/sync`, { operations: operations.slice(offset, offset + 200) })
      const failed = json.results.filter((result) => result.status !== 'applied')
      if (failed.length) throw new Error(`не записалось: ${JSON.stringify(failed[0])}`)
    }
  }
  return { workspaceId, workspace: GW_WORKSPACE.name, seededOn: dateKey(today), members: [sasha, zhenya], expenses: expenses.length }
}

/**
 * Сверка с примером тем же расчётом, что у «Аналитики»: траты каждого закончившегося месяца — его `spent`, то есть
 * осталось = доходы − траты повторяет ряд LEFT, когда этап 01 допишет доходы. Ответ — строки для печати.
 */
export async function checkGw(port, profile, today = new Date(), origin = standOrigin(port)) {
  const owner = profile.members[0]
  const lines = []
  for (const month of gwMonths(today)) {
    const to = month.finished ? `${month.key}-${pad(month.days)}` : dateKey(today)
    const query = new URLSearchParams({ from: `${month.key}-01`, to, currency: GW_WORKSPACE.currency, tz: TZ })
    const response = await request(port, 'GET', `/api/workspaces/${profile.workspaceId}/analytics?${query}`, { profile: owner, origin })
    if (!response.ok) throw new Error(`аналитика ${month.key} → ${response.status} ${response.text}`)
    const spent = response.json.totalMinor / 100
    if (month.finished && spent !== month.spent) throw new Error(`траты ${month.key}: в «Аналитике» ${money(spent)} вместо ${money(month.spent)}`)
    const count = plural(response.json.expenseCount, ['запись', 'записи', 'записей'])
    lines.push(month.finished
      ? `${month.key}  траты ${money(spent).padStart(8)}  доходы ${money(month.income).padStart(8)}  осталось ${money(month.left).padStart(7)}  (${count})`
      : `${month.key}  траты ${money(spent).padStart(8)}  — идёт, по вчера (${count})`)
  }
  return lines
}

/* --- demo: данные этапов поверх поднятой ревизии --- */

const DEMO_DIR = resolve(HERE, 'demo')
const PART = /^\d{2}-[\w-]+\.mjs$/

/** Маршрута нет в этой ревизии (сервер ответил 404 «API route not found») — часть или её кусок пропускается. */
export class MissingRoute extends Error {}

// Постоянный UUID для ключа: повторный demo шлёт те же id, и сервер узнаёт повтор (200 вместо второй записи).
function stableUuid(text) {
  const hex = createHash('sha256').update(text).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((parseInt(hex[16], 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function demoContext({ port, origin, profile, today, label }) {
  const skipped = []
  const caller = (member) => async (method, path, body) => {
    const url = path.startsWith('/api/') ? path : `/api/workspaces/${profile.workspaceId}${path}`
    const response = await request(port, method, url, { body, profile: member, origin })
    const route = `${method} ${url.replace(profile.workspaceId, ':id')}`
    if (response.status === 404 && response.json?.error?.message === 'API route not found') throw new MissingRoute(`в этой ревизии нет ${route}`)
    if (!response.ok) throw Object.assign(new Error(`${route} → ${response.status} ${response.text}`), { status: response.status, body: response.json })
    return response.json
  }
  const [sasha, zhenya] = profile.members
  return {
    port, origin, workspaceId: profile.workspaceId,
    today: dateKey(today), month: monthKey(today), tz: TZ, months: gwMonths(today),
    sasha: caller(sasha), zhenya: caller(zhenya),
    uuid: (key) => stableUuid(`${profile.workspaceId}:${key}`),
    at: (day, time = '12:00') => new Date(`${day}T${time}:00`).toISOString(),
    async optional(what, action) {
      try { return await action() } catch (error) {
        if (!(error instanceof MissingRoute)) throw error
        skipped.push(`${what} (${error.message})`)
        return undefined
      }
    },
    log: (...args) => console.log(`  ${label}:`, ...args),
    skipped,
  }
}

/**
 * `stand.mjs demo`: части этапов из demo/ по порядку имён (`01-incomes.mjs`, `08-places.mjs`, …), каждая — модуль с
 * `export const title = '…'` и `export default async function (ctx) { … }`. ctx:
 *   port, origin, workspaceId — стенд, его адрес (Origin запросов) и «Дом»;
 *   today 'YYYY-MM-DD', month 'YYYY-MM', tz — сегодня по часам этого Mac и его часовой пояс;
 *   months — те же месяцы, что у посева (gwMonths): ключ, дни, у закончившихся income, left, spent;
 *   sasha(method, path, body), zhenya(…) — запрос от имени участника, ответ — JSON; путь без /api/ в начале — от
 *     /api/workspaces/<«Дом»>; ошибка сервера бросается (status, body);
 *   uuid(key) — постоянный id: повторный demo на том же стенде не задваивает записи;
 *   at('YYYY-MM-DD', 'HH:MM') — ISO-время этого дня по часам Mac;
 *   optional(что, action) — кусок, который пропускается, если его маршрута в ревизии нет;
 *   log(…) — строка вывода с именем части.
 * Маршрут, которого нет, вне optional пропускает всю часть: так demo этапа идёт и на ревизии без этого этапа. Ответ —
 * true, если ни одна часть не упала.
 */
export async function runDemo(port, { origin = standOrigin(port), today = new Date() } = {}) {
  const profile = readGwProfile()
  for (const member of profile.members) {
    const session = await request(port, 'GET', '/api/session', { profile: member, origin })
    if (!session.json?.authenticated || !session.json.workspaces?.some((workspace) => workspace.id === profile.workspaceId)) {
      throw new Error(`на ${port} нет «${profile.workspace}» с участником ${member.name}: это не стенд «Целей и кошельков» или он поднят до последнего seed --gw (up <rev> --gw заново)`)
    }
  }
  const parts = existsSync(DEMO_DIR) ? readdirSync(DEMO_DIR).filter((name) => PART.test(name)).sort() : []
  if (!parts.length) {
    console.log(`demo: в ${DEMO_DIR} нет частей этапов — дописывать нечего, всё пропущено`)
    return true
  }
  let ok = true
  for (const file of parts) {
    const part = await import(pathToFileURL(resolve(DEMO_DIR, file)).href)
    const label = file.replace(/\.mjs$/, '')
    const name = part.title ? `${label} · ${part.title}` : label
    const ctx = demoContext({ port, origin, profile, today, label })
    try {
      await part.default(ctx)
      console.log(`${name}: готово${ctx.skipped.length ? `, пропущено: ${ctx.skipped.join('; ')}` : ''}`)
    } catch (error) {
      if (error instanceof MissingRoute) console.log(`${name}: пропущено — ${error.message}`)
      else { ok = false; console.error(`${name}: ошибка — ${error.stack ?? error}`) }
    }
  }
  return ok
}
