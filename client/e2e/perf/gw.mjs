// «Цели и кошельки» на стенде: сквозной пример из docs/goals-wallets/00-architecture.md, построенный от сегодняшней
// даты. `stand.mjs seed --gw` заводит пространство «Дом» на двоих и траты за 13 месяцев, `stand.mjs demo` дописывает
// поверх поднятой ревизии данные этапов — частями из каталога demo/ (как их писать — ниже, у runDemo, и в README).
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { HERE, gwSet, liveStand, normalizePort, request, staleGwMessage, standOrigin } from './common.mjs'
import { GW_MEMBERS, GW_WORKSPACE, OBLIGATORY, REST_PER_WEEK, TZ, dateKey, gwExpenses, gwMonths, monthKey } from './gw-plan.mjs'

// План — чистые функции от «сегодня» в gw-plan.mjs; части demo и сценарии берут его отсюда, как раньше.
export {
  GW_MEMBERS, GW_WORKSPACE, LEFT, OBLIGATORY, REST_PER_WEEK, SALARY, SIDE_JOB, TZ, dateKey, gwExpenses, gwMonths, gwWeeks, monthKey,
} from './gw-plan.mjs'

const pad = (value) => String(value).padStart(2, '0')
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
 * Сверка посева с сервером, а не с планом. Каждый закончившийся месяц в «Аналитике» — его `spent`: осталось = доходы −
 * траты повторит ряд LEFT, когда этап 01 допишет доходы. Идущий месяц — по самим записям: обязательные на своих днях,
 * чьи дни наступили; остальные — по вчера, и каждая прошедшая неделя от 1-го ≈ REST_PER_WEEK × её дни / 7; в будущем
 * ничего; записей столько, сколько посеяно. Ответ — строки для печати.
 */
export async function checkGw(port, profile, today = new Date(), origin = standOrigin(port)) {
  const get = async (path) => {
    const response = await request(port, 'GET', `/api/workspaces/${profile.workspaceId}${path}`, { profile: profile.members[0], origin })
    if (!response.ok) throw new Error(`GET ${path} → ${response.status} ${response.text}`)
    return response.json
  }
  const months = gwMonths(today)
  const current = months.at(-1)
  const date = today.getDate()
  const boot = await get(`/bootstrap?tz=${encodeURIComponent(TZ)}`)
  const planned = gwExpenses(today).length
  if (boot.expenses.length !== planned || boot.olderExpenses) throw new Error(`в базе ${boot.expenses.length} трат за 13 месяцев и ${boot.olderExpenses} старше, посеяно ${planned}`)
  const names = new Map(boot.categories.map((category) => [category.id, category.name]))
  const records = boot.expenses.map((expense) => ({ name: names.get(expense.categoryId), amount: expense.amountMinor / 100, at: new Date(expense.occurredAt) }))
  const now = new Date()
  const future = records.find((record) => record.at > now)
  if (future) throw new Error(`трата в будущем: ${future.name} ${future.at.toISOString()}`)

  const running = records.filter((record) => monthKey(record.at) === current.key)
  for (const item of OBLIGATORY) {
    const found = running.filter((record) => record.name === item.name).map((record) => `${dateKey(record.at)} ${money(record.amount)}`)
    const expected = item.day <= date ? [`${current.key}-${pad(item.day)} ${money(item.amount)}`] : []
    if (found.join() !== expected.join()) throw new Error(`${current.key}: ${item.name} — ${found.join(', ') || 'нет'} вместо ${expected.join() || 'ничего'}`)
  }
  const rest = running.filter((record) => !OBLIGATORY.some((item) => item.name === record.name))
  const late = rest.find((record) => record.at.getDate() >= date)
  if (late) throw new Error(`${current.key}: остальная трата за ${dateKey(late.at)}, а они идут по вчера`)
  const weeks = []
  for (let from = 1; from < date; from += 7) {
    const to = Math.min(from + 6, date - 1)
    const spent = rest.filter((record) => record.at.getDate() >= from && record.at.getDate() <= to).reduce((sum, record) => sum + record.amount, 0)
    const expected = REST_PER_WEEK * (to - from + 1) / 7
    if (Math.abs(spent - expected) > 10) throw new Error(`${current.key}, ${from}–${to}: остальных ${money(spent)} вместо ≈ ${money(Math.round(expected))}`)
    weeks.push(`${from}–${to}: ${money(spent)}`)
  }

  const lines = []
  for (const month of months) {
    const to = month.finished ? `${month.key}-${pad(month.days)}` : dateKey(today)
    const query = new URLSearchParams({ from: `${month.key}-01`, to, currency: GW_WORKSPACE.currency, tz: TZ })
    const analytics = await get(`/analytics?${query}`)
    const spent = analytics.totalMinor / 100
    const expected = month.finished ? month.spent : running.reduce((sum, record) => sum + record.amount, 0)
    if (spent !== expected) throw new Error(`траты ${month.key}: в «Аналитике» ${money(spent)} вместо ${money(expected)}`)
    const count = plural(analytics.expenseCount, ['запись', 'записи', 'записей'])
    if (month.finished) {
      lines.push(`${month.key}  траты ${money(spent).padStart(8)}  доходы ${money(month.income).padStart(8)}  осталось ${money(month.left).padStart(7)}  (${count})`)
    } else {
      const obligatory = spent - rest.reduce((sum, record) => sum + record.amount, 0)
      lines.push(`${month.key}  траты ${money(spent).padStart(8)}  — идёт: обязательные ${money(obligatory)}, остальные по неделям ${weeks.join(' · ') || 'ещё не начались'} (${count})`)
    }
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
export async function runDemo(port, { origin, today = new Date() } = {}) {
  // Сначала — всё, что видно без сети: записи порта (живой свой сервер), вид стенда и посев, с которого он поднят. Так
  // стенд старше последнего seed --gw узнаётся и тогда, когда частей нет.
  port = normalizePort(port)
  const stand = liveStand(port, { kind: 'gw' })
  if (stand.kind !== 'gw') throw new Error(`на ${port} стенд замеров: demo дописывает только стенд «Целей и кошельков» (up <rev> --gw)`)
  const { profile } = gwSet()
  if (stand.workspaceId !== profile.workspaceId) throw new Error(staleGwMessage(port))
  // Есть ли что дописывать: без частей demo к стенду не обращается вовсе (даже GET /api/session после часа простоя
  // продлевает сессию — это запись в базу).
  const parts = existsSync(DEMO_DIR) ? readdirSync(DEMO_DIR).filter((name) => PART.test(name)).sort() : []
  if (!parts.length) {
    console.log(`demo: в ${DEMO_DIR} нет частей этапов — дописывать нечего, всё пропущено`)
    return true
  }
  origin ??= stand.origin
  for (const member of profile.members) {
    const session = await request(port, 'GET', '/api/session', { profile: member, origin })
    if (!session.json?.authenticated || !session.json.workspaces?.some((workspace) => workspace.id === profile.workspaceId)) {
      throw new Error(`на ${port} нет «${profile.workspace}» с участником ${member.name}: это не стенд «Целей и кошельков» или он поднят до последнего seed --gw (up <rev> --gw заново)`)
    }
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
