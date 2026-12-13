// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import App, { AnalyticsView } from './App'
import * as workspaceApi from './workspace-api'
import * as offline from './workspace-offline'
import { queueMutation, readCachedBootstrap, readOutbox, removeMutation } from './workspace-offline'
import type { Income, IncomeCategory, WorkspaceBootstrap } from './types'
import { localDateKey, shiftDateKey } from './utils'

// Графики проверяет AnalyticsCharts.test.tsx: chart.js в jsdom не рисует.
vi.mock('./AnalyticsCharts', () => ({ default: () => null }))

/*
 * Доходы в целом приложении: React, IndexedDB и настоящий сервер в памяти — Fastify и SQLite из его тестовой обвязки.
 * Записи ходят так же, как расходы в `main`: через общую очередь, а снимок пространства берётся при загрузке. Женя —
 * второй участник того же пространства, она пишет прямо в сервер. Перезапуск — приложение снимается и рисуется заново:
 * с прошлого запуска остаётся только то, что лежит в IndexedDB, в localStorage и на сервере. Путь к серверу собирается
 * на ходу: проверка типов клиента не должна уходить в код сервера.
 */
type Reply = { statusCode: number; body: string; headers: Record<string, unknown>; json: () => any } // eslint-disable-line @typescript-eslint/no-explicit-any
type ServerApp = { inject: (options: { method: string; url: string; headers: Record<string, string>; payload?: string | object }) => Promise<Reply>; db: any; signCookie: (value: string) => string; close: () => Promise<void> } // eslint-disable-line @typescript-eslint/no-explicit-any

const serverRoot = `${process.cwd().replace(/\/client\/?$/, '')}/server/`
const server = (path: string) => import(/* @vite-ignore */ `${serverRoot}${path}`)
const today = localDateKey(new Date())
const WAIT = { timeout: 4000 }

let app: ServerApp
let config: { appOrigin: string }
let tools: Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

beforeAll(async () => {
  const [testApp, auth, db, users, tenant, access, cardQueue, mods, settings] = await Promise.all([
    server('test/test-app.ts'), server('src/auth.ts'), server('src/db.ts'), server('src/users.ts'), server('src/tenant-domain.ts'),
    server('src/access/index.ts'), server('src/card-queue.ts'), server('src/mods.ts'), server('src/settings.ts'),
  ])
  tools = { ...auth, ...db, ...users }
  config = testApp.testConfig()
  app = await testApp.buildTestApp({ config, plugins: [tenant.registerTenantDomainRoutes, access.registerAccessRoutes, cardQueue.registerCardQueueRoutes, mods.registerModRoutes, settings.registerSettingsRoutes] })
  // Курсы на год с запасом, 1 EUR = 117 RSD: ни снимок, ни итог за ними в сеть не пойдут.
  const first = shiftDateKey(today, -400)
  const now = new Date().toISOString()
  const insert = app.db.prepare(`INSERT INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at) VALUES (?,'EUR',?,?,?)`)
  app.db.transaction(() => {
    for (let date = first; date <= today; date = shiftDateKey(date, 1)) for (const [quote, rate] of [['EUR', 1], ['RSD', 117], ['USD', 1.2]] as const) insert.run(date, quote, rate, now)
    app.db.prepare('INSERT INTO exchange_rate_coverage(from_date,to_date) VALUES (?,?)').run(first, today)
  })()
})
afterAll(async () => { await app?.close() })

/*
 * Сеть телефона: fetch идёт в сервер с кукой Саши, без сети падает, как в браузере. `hooks` перехватывают запросы:
 * задерживают их по дороге к серверу или его ответ.
 */
type Call = { method: string; path: string; body?: string; signal?: AbortSignal | null; reply: () => Promise<Response> }
const net = { offline: false, cookie: '', hooks: [] as Array<(call: Call) => Promise<Response | undefined> | Response | undefined>, calls: [] as Array<{ method: string; path: string; status: number; body: string }> }
const aborted = () => new DOMException('The operation was aborted.', 'AbortError')

async function phoneFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (net.offline || !url.startsWith('/')) throw new TypeError('Failed to fetch')
  if (init.signal?.aborted) throw aborted()
  const method = (init.method ?? 'GET').toUpperCase()
  const body = typeof init.body === 'string' ? init.body : undefined
  const headers = { ...Object.fromEntries(new Headers(init.headers).entries()), cookie: net.cookie, origin: config.appOrigin }
  const reply = async () => {
    const answer = await app.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body }) })
    net.calls.push({ method, path: url, status: answer.statusCode, body: answer.body })
    return new Response(answer.statusCode === 204 ? null : answer.body, { status: answer.statusCode, headers: { 'content-type': 'application/json' } })
  }
  let answer: Response | undefined
  for (const hook of net.hooks) {
    answer = await hook({ method, path: url, body, signal: init.signal, reply })
    if (answer) break
  }
  answer ??= await reply()
  if (init.signal?.aborted) throw aborted()
  return answer
}

// Первый подходящий запрос стоит на `gate`; обрыв на телефоне снимает его с ошибкой AbortError.
function holdOnce(match: (call: Call) => boolean, beforeServer: boolean) {
  let release = () => {}
  let seen = () => {}
  const arrived = new Promise<void>((resolve) => { seen = resolve })
  const gate = new Promise<void>((resolve) => { release = resolve })
  let done = false
  net.hooks.push(async (call) => {
    if (done || !match(call)) return undefined
    done = true
    const ready = beforeServer ? null : await call.reply()
    seen()
    await new Promise<void>((resolve, reject) => {
      void gate.then(resolve)
      call.signal?.addEventListener('abort', () => reject(aborted()))
    })
    return ready ?? call.reply()
  })
  return { arrived, release: () => release() }
}
// Запрос задерживается по дороге: пока тест не скажет, сервер о нём не знает, а оборванный не узнает никогда.
const holdOnTheWay = (match: (call: Call) => boolean) => holdOnce(match, true)
// Сервер запрос выполнил, а ответ телефону отдаётся, когда скажет тест.
const holdAnswer = (match: (call: Call) => boolean) => holdOnce(match, false)

// Каждый следующий подходящий запрос сервер выполняет сразу, а ответ приходит на телефон на `ms` позже.
const answerLate = (match: (call: Call) => boolean, ms: number) => net.hooks.push(async (call) => {
  if (!match(call)) return undefined
  const answer = await call.reply()
  await new Promise((resolve) => setTimeout(resolve, ms))
  return answer
})

const isSync = (call: Call) => call.method === 'POST' && call.path.endsWith('/sync')
const isOrder = (call: Call) => call.method === 'PUT' && call.path.endsWith('/income-categories/order')
const isBootstrap = (call: Call) => call.method === 'GET' && call.path.includes('/bootstrap')

// Пространство «Дом»: Саша — владелец, Женя — участница. У Саши может быть ещё своя «Дача». Ссылки доступа обоим уже
// сохранены: приложение их не просит. Открывается «Дом».
async function household({ currency = 'RSD', dacha = false } = {}) {
  const now = new Date().toISOString()
  const [sasha, zhenya] = ['Саша', 'Женя'].map((name) => tools.createUser(app.db, name, now))
  const workspaceId = crypto.randomUUID()
  const dachaId = crypto.randomUUID()
  app.db.transaction(() => {
    for (const user of [sasha, zhenya]) app.db.prepare('UPDATE users SET recovery_token_hash=?, recovery_generation=1 WHERE id=?').run(`recovery-${user.id}`, user.id)
    for (const [id, name] of dacha ? [[workspaceId, 'Дом'], [dachaId, 'Дача']] : [[workspaceId, 'Дом']]) {
      app.db.prepare('INSERT INTO workspaces(id,name,owner_user_id,version,created_at,updated_at,currency) VALUES (?,?,?,1,?,?,?)').run(id, name, sasha.id, now, now, currency)
      tools.seedWorkspaceCategories(app.db, id)
      tools.seedWorkspaceIncomeCategories(app.db, id, now)
    }
    for (const user of [sasha, zhenya]) app.db.prepare('INSERT INTO memberships(workspace_id,user_id,joined_at,added_by_user_id) VALUES (?,?,?,?)').run(workspaceId, user.id, now, user === sasha ? null : sasha.id)
    if (dacha) app.db.prepare('INSERT INTO memberships(workspace_id,user_id,joined_at,added_by_user_id) VALUES (?,?,?,NULL)').run(dachaId, sasha.id, now)
  })()
  const [phone, other] = [sasha, zhenya].map((user) => {
    const session = tools.createSession(app.db, config, { userId: user.id })
    const cookie = `${tools.sessionCookieName(config)}=${app.signCookie(session.token)}`
    const call = async (method: string, path: string, payload?: unknown) => {
      const answer = await app.inject({ method, url: `/api/workspaces/${workspaceId}${path}`, headers: { cookie, origin: config.appOrigin, 'x-moapp-expected-user-id': user.id, 'x-moapp-expected-session-id': session.id }, ...(payload === undefined ? {} : { payload: payload as object }) })
      if (answer.statusCode >= 300) throw new Error(`${method} ${path}: ${answer.statusCode} ${answer.body}`)
      return answer.statusCode === 204 ? null : answer.json()
    }
    return { userId: user.id as string, cookie, call }
  })
  net.cookie = phone!.cookie
  localStorage.setItem(`moapp:v2:active-workspace:${phone!.userId}`, workspaceId)
  // Доход Жени — столько-то минут назад: у записей разное время, и «История» ставит их по порядку.
  const income = (amountMinor: number, categoryId = 'salary', minutesAgo = 1) => other!.call('POST', '/incomes', { id: crypto.randomUUID(), amountMinor, currency, categoryId, note: null, occurredAt: new Date(Date.now() - minutesAgo * 60_000).toISOString() }) as Promise<Income>
  // Порядок категорий доходов на сервере, каким его видит Женя.
  const serverOrder = async () => ((await other!.call('GET', '/income-categories') as { categories: IncomeCategory[] }).categories).filter((item) => !item.archivedAt).sort((a, b) => a.sortOrder - b.sortOrder).map((item) => item.name)
  return { workspaceId, dachaId, sasha: phone!, zhenya: { ...other!, income, serverOrder } }
}

const nav = (tab: string) => fireEvent.click(within(screen.getByRole('navigation', { name: 'Основная навигация' })).getByRole('button', { name: tab }))
const plain = (text: string | null | undefined) => (text ?? '').replace(/[  ]/g, ' ')
const shownSlot = () => document.querySelector<HTMLElement>('.page-slot:not([aria-hidden="true"])')!
// «Сохранить 1 005 RSD»: разряды разделены неразрывным пробелом.
const save = (label: string) => fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${label.replace(/ /g, '\\s')}$`) }))

// В jsdom у ленты страниц нет ширины, и переезд на другую вкладку никогда не кончается: ответ на правку, открытую из
// «Истории», ждёт его конца. Лента шириной 430 px и запоминает прокрутку, как в браузере.
function widePager() {
  const pager = document.querySelector<HTMLElement>('main.pager')!
  let left = 0
  Object.defineProperty(pager, 'clientWidth', { configurable: true, get: () => 430 })
  Object.defineProperty(pager, 'scrollLeft', { configurable: true, get: () => left, set: (value: number) => { left = value } })
  return pager
}

async function openPhone() {
  const shown = render(<App/>)
  await screen.findByRole('radiogroup', { name: 'Что записываем' }, WAIT)
  return shown
}

// Перезапуск: приложение снято, сеть такая, как скажет тест, и оно открывается заново.
async function restart(shown: ReturnType<typeof render>, { offline = false } = {}) {
  shown.unmount()
  goOnline(!offline)
  return openPhone()
}

function goOnline(online: boolean) {
  net.offline = !online
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: online })
  act(() => { window.dispatchEvent(new Event(online ? 'online' : 'offline')) })
}

// Доходы в «Истории»: строка — категория, заметка и сумма.
async function historyIncomes() {
  nav('История')
  const chip = await screen.findByRole('button', { name: 'Показывать доходы' }, WAIT)
  if (chip.getAttribute('aria-pressed') !== 'true') fireEvent.click(chip)
  return [...shownSlot().querySelectorAll('.history-row')].map((row) => plain(row.textContent))
}

async function openIncome(text: RegExp) {
  await historyIncomes()
  const row = [...shownSlot().querySelectorAll<HTMLButtonElement>('.history-row')].find((item) => text.test(plain(item.textContent)))
  if (!row) throw new Error(`no row ${text}`)
  fireEvent.click(row)
  await waitFor(() => expect(shownSlot().querySelector('.entry-view')).not.toBeNull(), WAIT)
}

async function writeIncome(digits: string, category: RegExp) {
  nav('Расход')
  const kinds = await screen.findByRole('radiogroup', { name: 'Что записываем' }, WAIT)
  fireEvent.click(within(kinds).getByRole('radio', { name: 'Доход' }))
  for (const digit of digits) fireEvent.click(screen.getByRole('button', { name: digit }))
  fireEvent.click(screen.getByRole('button', { name: category }))
  fireEvent.click(screen.getByRole('button', { name: /^Сохранить / }))
}

async function balanceRows() {
  nav('Аналитика')
  const card = await waitFor(() => { const found = shownSlot().querySelector('.balance-card:not(.small)'); if (!found) throw new Error('no «Итог»'); return found }, WAIT)
  return { card, rows: () => [...card.querySelectorAll('.balance-row')].map((row) => plain(row.textContent)) }
}

// Ответы сервера на «Итог», по порядку: сколько пришло.
const balanceAnswers = () => net.calls.filter((call) => call.path.includes('/analytics/balance') && call.status === 200).map((call) => (JSON.parse(call.body) as { incomeMinor: number }).incomeMinor)

// Время идёт по четверти секунды: между кусками React рисует то, что успело прийти, как на телефоне.
async function elapse(ms: number) {
  for (let left = ms; left > 0; left -= 250) await act(async () => { await new Promise((resolve) => setTimeout(resolve, Math.min(250, left))) })
}

// Категории доходов: в «Категориях» у каждой открытой — ручка, по порядку строк.
async function openCategories() {
  nav('Настройки')
  fireEvent.click(await screen.findByRole('button', { name: /^Категории/ }, WAIT))
  const sheet = screen.getByRole('dialog', { name: 'Категории' })
  const up = (index: number) => fireEvent.keyDown(within(sheet).getAllByRole('button', { name: 'Перетащить, чтобы изменить порядок' })[index]!, { key: 'ArrowUp' })
  const names = () => [...[...sheet.querySelectorAll('.drag-list')].at(-1)!.querySelectorAll('.drag-row .category-name')].map((node) => node.textContent)
  return { sheet, up, names, close: () => fireEvent.click(within(sheet).getByRole('button', { name: 'Закрыть' })) }
}

async function switchWorkspace(name: string) {
  fireEvent.click(document.querySelector<HTMLButtonElement>('.workspace-name-button')!)
  const sheet = await screen.findByRole('dialog', { name: 'Пространства' }, WAIT)
  fireEvent.click(within(sheet).getByRole('button', { name: new RegExp(`^${name}`) }))
}

const cached = async (userId: string, workspaceId: string) => (await readCachedBootstrap(userId, workspaceId))?.incomes?.filter((item) => !item.deletedAt).map((item) => [item.amountMinor, item.note, item.pending ?? false])
const cachedOrder = async (userId: string, workspaceId: string) => ((await readCachedBootstrap(userId, workspaceId))?.incomeCategories ?? []).filter((item) => !item.archivedAt).sort((a, b) => a.sortOrder - b.sortOrder).map((item) => item.name)
const queue = async (userId: string, workspaceId: string) => (await readOutbox(userId, workspaceId)).map((item) => [item.type, item.status ?? 'queued', (item.payload as { amountMinor?: number }).amountMinor])

beforeEach(async () => {
  vi.stubGlobal('fetch', phoneFetch)
  // Без движения: карточки и лента встают сразу.
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduced-motion'), media: query, addEventListener() {}, removeEventListener() {} }))
  goOnline(true)
  await workspaceApi.probeServer()
})

afterEach(() => {
  cleanup()
  net.hooks = []
  net.calls = []
  workspaceApi.setSessionContext(null)
  workspaceApi.allowWorkspaceMutations()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('«Итог» and the queue of the phone', () => {
  it('waits for the queue itself, not for marks on records, and asks the server once nothing waits there unconfirmed', async () => {
    const userId = crypto.randomUUID()
    const workspaceId = crypto.randomUUID()
    const now = new Date().toISOString()
    const at = '2026-08-01T00:00:00.000Z'
    const salary: IncomeCategory = { id: 'salary', name: 'Зарплата', color: '#3b7a4c', emoji: '💼', sortOrder: 0, createdAt: at, updatedAt: at, archivedAt: null, version: 1 }
    const pay: Income = { id: 'pay', amountMinor: 100_000_00, currency: 'RSD', categoryId: 'salary', note: null, occurredAt: now, createdAt: now, updatedAt: now, version: 1, deletedAt: null, pending: true }
    const workspace = { id: workspaceId, name: 'Дом', role: 'owner' as const, version: 1, joinedAt: at }
    // Месяц старше трат на телефоне: своего расчёта у телефона нет, итог считает только сервер. Запись ещё с пометкой
    // «ждёт отправки».
    const bootstrap: WorkspaceBootstrap = {
      workspaceId, workspace, categories: [], tags: [], expenses: [], incomeCategories: [salary], incomes: [pay],
      currencies: [{ code: 'RSD', name: 'Сербский динар', symbol: 'дин.', decimals: 2 }], rates: { base: 'RSD', date: today, ratesToRsd: { RSD: 1 } },
      defaultAnalyticsCurrency: 'RSD', serverTime: now, olderExpenses: 3, expensesSince: shiftDateKey(today, 1),
    }
    vi.spyOn(workspaceApi, 'getAnalytics').mockResolvedValue({ currency: 'RSD', from: today, to: today, totalMinor: 0, expenseCount: 0, convertedCount: 0, rateDate: null, missingCurrencies: [], daily: [], categories: [], tags: [], weekdays: [], calendar: [] })
    const balance = vi.spyOn(workspaceApi, 'getBalance').mockImplementation(async (_workspaceId, period, currency) => ({ currency, timeZone: 'Europe/Belgrade', ...period, incomeMinor: 100_000_00, incomeCount: 1, expenseMinor: 0, expenseCount: 0, missingCurrencies: [], months: [], incomeCategories: [] }))
    // В очереди телефона — доход, которого сервер ещё не видел.
    const operation = workspaceApi.buildExpenseOperation(userId, workspaceId, 'createIncome', pay, crypto.randomUUID(), now)
    await queueMutation(userId, workspaceId, operation)
    const { container } = render(<AnalyticsView userId={userId} workspaceId={workspaceId} bootstrap={bootstrap} theme="light" online/>)
    const card = () => container.querySelector('.balance-card')!
    await waitFor(() => expect(card().querySelector('.balance-empty')?.textContent).toBe('Посчитаем, когда записи уйдут на сервер'))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
    expect(balance).not.toHaveBeenCalled()

    // Сервер отказал этому изменению — оно ждёт решения в «Не отправлено», а не отправки: итог спрашивается, пометка на
    // записи ему не мешает.
    await queueMutation(userId, workspaceId, { ...operation, status: 'failed', errorCode: 'CATEGORY_INVALID', error: 'Категория недоступна' })
    await waitFor(() => expect(plain(card().querySelector('.balance-row')?.textContent)).toBe('Пришло+100 000 RSD'))
    expect(balance).toHaveBeenCalledTimes(1)
    await removeMutation(userId, workspaceId, operation.operationId)
  })

  it('keeps its own count while a new income takes longer than the wait for sends to reach the server, and takes the server total after it', async () => {
    const home = await household()
    await home.zhenya.income(100_00)
    const phone = await openPhone()
    const before = await balanceRows()
    await waitFor(() => expect(balanceAnswers().at(-1)).toBe(100_00), WAIT)
    expect(before.rows()[0]).toBe('Пришло · Зарплата+100 RSD')

    // Связь медленная: доход уходит сразу, но до сервера доберётся нескоро.
    const slow = holdOnTheWay(isSync)
    await writeIncome('5', /Зарплата/)
    await slow.arrived
    expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([['createIncome', 'queued', 5_00]])
    const asked = balanceAnswers().length
    const waiting = await balanceRows()
    expect(waiting.rows()[0]).toBe('Пришло · Зарплата+105 RSD')
    // Дольше, чем запросы ждут отправки: сервер дохода ещё не видел, и его итог карточка не берёт.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, workspaceApi.SEND_WAIT_MS + 500)) })
    expect(waiting.rows()[0]).toBe('Пришло · Зарплата+105 RSD')
    expect(balanceAnswers()).toHaveLength(asked)

    // Доход дошёл, очередь опустела — итог снова с сервера, уже с ним.
    slow.release()
    await waitFor(async () => expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([]), WAIT)
    await waitFor(() => expect(balanceAnswers().at(-1)).toBe(105_00), WAIT)
    expect(waiting.rows()[0]).toBe('Пришло · Зарплата+105 RSD')
    phone.unmount()
  }, 20_000)

  it('takes a failed read of the queue for an unknown queue, not an empty one, keeps its own count and reads again', async () => {
    const home = await household()
    await home.zhenya.income(100_00)
    const phone = await openPhone()
    await balanceRows()
    await waitFor(() => expect(balanceAnswers().at(-1)).toBe(100_00), WAIT)
    const slow = holdOnTheWay(isSync)
    await writeIncome('5', /Зарплата/)
    await slow.arrived
    const waiting = await balanceRows()
    expect(waiting.rows()[0]).toBe('Пришло · Зарплата+105 RSD')
    const asked = balanceAnswers().length

    // Приложение вернулось на передний план, а IndexedDB один раз не дала прочитать очередь.
    const reads = vi.spyOn(offline, 'readOutbox')
    act(() => {
      reads.mockRejectedValueOnce(new DOMException('The operation failed for reasons unrelated to the database itself.', 'UnknownError'))
      window.dispatchEvent(new Event('focus'))
    })
    expect(reads).toHaveBeenCalledTimes(1)
    // С запасом дольше, чем запросы ждут отправки: доход по-прежнему ждёт в очереди, и итог сервера без него карточка не
    // берёт.
    await elapse(workspaceApi.SEND_WAIT_MS + 1500)
    expect(waiting.rows()[0]).toBe('Пришло · Зарплата+105 RSD')
    expect(balanceAnswers()).toHaveLength(asked)
    // Очередь прочитана снова — уже без ошибки.
    expect(reads.mock.calls.length).toBeGreaterThan(1)
    expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([['createIncome', 'queued', 5_00]])

    slow.release()
    await waitFor(async () => expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([]), WAIT)
    await waitFor(() => expect(balanceAnswers().at(-1)).toBe(105_00), WAIT)
    expect(waiting.rows()[0]).toBe('Пришло · Зарплата+105 RSD')
    phone.unmount()
  }, 20_000)

  it('asks the server again once «Сохранить мою версию» went through, while the snapshot with it is still on its way', async () => {
    const home = await household()
    const pay = await home.zhenya.income(100_00)
    let phone = await openPhone()
    expect(await historyIncomes()).toEqual(['Зарплата+100,00 RSD'])
    // Саша без сети поднимает сумму до 1 005, а Женя тем временем — до 200.
    goOnline(false)
    await openIncome(/Зарплата/)
    fireEvent.click(screen.getByRole('button', { name: '5' }))
    save('Сохранить 1 005 RSD')
    await waitFor(async () => expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([['updateIncome', 'queued', 1_005_00]]), WAIT)
    await home.zhenya.call('PATCH', `/incomes/${pay.id}`, { amountMinor: 200_00, version: 1 })
    // С сетью правка Саши уходит в «Не отправлено», а «Итог» берёт у сервера 200.
    phone = await restart(phone)
    await waitFor(async () => expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([['updateIncome', 'conflict', 1_005_00]]), WAIT)
    const card = await balanceRows()
    await waitFor(() => expect(balanceAnswers().at(-1)).toBe(200_00), WAIT)
    expect(card.rows()[0]).toBe('Пришло · Зарплата+200 RSD')

    // Саша сохраняет свою версию: сервер принимает 1 005, а снимок после этого задержан.
    const snapshot = holdAnswer(isBootstrap)
    fireEvent.click(await screen.findByRole('button', { name: 'Не отправлено: 1. Открыть список' }, WAIT))
    const sheet = await screen.findByRole('dialog', { name: 'Не отправлено' }, WAIT)
    fireEvent.click(await within(sheet).findByRole('button', { name: 'Сохранить мою версию' }, WAIT))
    await waitFor(async () => expect(await home.zhenya.call('GET', `/incomes/${pay.id}`)).toMatchObject({ amountMinor: 1_005_00, version: 3 }), WAIT)
    await waitFor(async () => expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([]), WAIT)
    await snapshot.arrived
    // Очередь опустела: прежний ответ 200 карточка не берёт и спрашивает сервер заново, хотя записи и снимок на телефоне
    // всё те же.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, workspaceApi.SEND_WAIT_MS + 100)) })
    expect(card.rows()[0]).toBe('Пришло · Зарплата+1 005 RSD')
    expect(balanceAnswers().at(-1)).toBe(1_005_00)
    snapshot.release()
    await waitFor(async () => expect(await cached(home.sasha.userId, home.workspaceId)).toEqual([[1_005_00, null, false]]), WAIT)
    expect(card.rows()[0]).toBe('Пришло · Зарплата+1 005 RSD')
    phone.unmount()
  }, 20_000)

  it('keeps the app open when touching the storage itself throws, shows the phone’s own count and reads the queue again', async () => {
    const home = await household()
    await home.zhenya.income(100_00)
    const phone = await openPhone()
    await waitFor(async () => expect(await cached(home.sasha.userId, home.workspaceId)).toEqual([[100_00, null, false]]), WAIT)
    expect(document.querySelector('.balance-card')).toBeNull()

    // Пространство загружено, а дальше браузер не пускает в хранилище: само обращение к `indexedDB` бросает SecurityError.
    const storage = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')!
    let touched = 0
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, get: () => { touched++; throw new DOMException('The operation is insecure.', 'SecurityError') } })
    try {
      // «Аналитика» открывается: приложение на месте, «Итог» — расчёт телефона, сервер не спрошен.
      const shown = await balanceRows()
      expect(shown.rows()[0]).toBe('Пришло · Зарплата+100 RSD')
      const first = touched
      expect(first).toBeGreaterThan(0)
      await elapse(1500)
      expect(screen.getByRole('navigation', { name: 'Основная навигация' })).not.toBeNull()
      expect(shown.rows()[0]).toBe('Пришло · Зарплата+100 RSD')
      expect(balanceAnswers()).toEqual([])
      // Очередь читают снова, как после обычного отказа чтения.
      expect(touched).toBeGreaterThan(first)
    } finally {
      Object.defineProperty(globalThis, 'indexedDB', storage)
    }
    // Хранилище снова доступно: очередь прочитана, и сервер спрошен.
    await waitFor(() => expect(balanceAnswers()).toEqual([100_00]), WAIT)
    phone.unmount()
  })

  it('forgets the queue and the server answers while it is off the screen, and reads the queue again before asking once it is back', async () => {
    const home = await household()
    const pay = await home.zhenya.income(100_00)
    let phone = await openPhone()
    expect(await historyIncomes()).toEqual(['Зарплата+100,00 RSD'])
    goOnline(false)
    await openIncome(/Зарплата/)
    fireEvent.click(screen.getByRole('button', { name: '5' }))
    save('Сохранить 1 005 RSD')
    await waitFor(async () => expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([['updateIncome', 'queued', 1_005_00]]), WAIT)
    await home.zhenya.call('PATCH', `/incomes/${pay.id}`, { amountMinor: 200_00, version: 1 })
    phone = await restart(phone)
    await waitFor(async () => expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([['updateIncome', 'conflict', 1_005_00]]), WAIT)
    await balanceRows()
    await waitFor(() => expect(balanceAnswers().at(-1)).toBe(200_00), WAIT)
    // Настройка экрана: «−» убирает «Итог», пунктир возвращает.
    const arrange = async (action: string) => {
      fireEvent.click(screen.getByRole('button', { name: 'Настроить экран' }))
      fireEvent.click(await screen.findByRole('button', { name: action }, WAIT))
      fireEvent.click(screen.getByRole('button', { name: 'Готово' }))
    }
    await arrange('Убрать «Итог»')
    await waitFor(() => expect(shownSlot().querySelector('.balance-card')).toBeNull(), WAIT)

    // Пока «Итога» нет, Саша сохраняет свою версию: сервер принимает 1 005, а снимок с ней задержан.
    const snapshot = holdAnswer(isBootstrap)
    fireEvent.click(await screen.findByRole('button', { name: 'Не отправлено: 1. Открыть список' }, WAIT))
    const sheet = await screen.findByRole('dialog', { name: 'Не отправлено' }, WAIT)
    fireEvent.click(await within(sheet).findByRole('button', { name: 'Сохранить мою версию' }, WAIT))
    await waitFor(async () => expect(await home.zhenya.call('GET', `/incomes/${pay.id}`)).toMatchObject({ amountMinor: 1_005_00, version: 3 }), WAIT)
    await waitFor(async () => expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([]), WAIT)
    await snapshot.arrived
    const open = screen.queryByRole('dialog', { name: 'Не отправлено' })
    if (open) fireEvent.click(within(open).getAllByRole('button', { name: 'Закрыть' })[0]!)

    // «Итог» вернули: прежний ответ 200 он не берёт, а читает очередь и спрашивает сервер заново.
    await arrange('Вернуть «Итог»')
    await elapse(workspaceApi.SEND_WAIT_MS + 100)
    expect((await balanceRows()).rows()[0]).toBe('Пришло · Зарплата+1 005 RSD')
    expect(balanceAnswers().at(-1)).toBe(1_005_00)
    snapshot.release()
    await waitFor(async () => expect(await cached(home.sasha.userId, home.workspaceId)).toEqual([[1_005_00, null, false]]), WAIT)
    phone.unmount()
  }, 20_000)
})

describe('an income written on the phone goes through the queue like an expense in main', () => {
  it('reaches the server and the other phone after connecting, and the author’s list with the next load', async () => {
    const home = await household()
    let phone = await openPhone()
    goOnline(false)
    await writeIncome('5', /Зарплата/)
    await waitFor(async () => expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([['createIncome', 'queued', 5_00]]), WAIT)
    expect(await historyIncomes()).toEqual(['Зарплата+5,00 RSD'])

    // С сетью очередь уходит: доход у сервера и у Жени.
    phone = await restart(phone)
    await waitFor(async () => expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([]), WAIT)
    await waitFor(async () => expect((await home.zhenya.call('GET', '/incomes') as { incomes: Income[] }).incomes.map((item) => item.amountMinor)).toEqual([5_00]), WAIT)
    // У самого Саши — со следующей загрузкой, как расход в `main`. Пока снимок не пришёл, «История» пуста и стоит с
    // одним чипом «Доходы»; с записью встаёт вся строка фильтров.
    phone = await restart(phone)
    await waitFor(async () => expect(await cached(home.sasha.userId, home.workspaceId)).toEqual([[5_00, null, false]]), WAIT)
    nav('История')
    await screen.findByRole('button', { name: 'Период истории' }, WAIT)
    expect(await historyIncomes()).toEqual(['Зарплата+5,00 RSD'])
    phone.unmount()
  })

  it('shows the version of Женя after the queue met her edit and puts the next edit on top of it, keeping her note', async () => {
    const home = await household()
    const pay = await home.zhenya.income(100_00)
    let phone = await openPhone()
    widePager()
    expect(await historyIncomes()).toEqual(['Зарплата+100,00 RSD'])

    // Саша без сети поднимает сумму до 1 005, а Женя тем временем — до 200, с заметкой.
    goOnline(false)
    await openIncome(/Зарплата/)
    fireEvent.click(screen.getByRole('button', { name: '5' }))
    save('Сохранить 1 005 RSD')
    await waitFor(async () => expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([['updateIncome', 'queued', 1_005_00]]), WAIT)
    await home.zhenya.call('PATCH', `/incomes/${pay.id}`, { amountMinor: 200_00, note: 'от Жени', version: 1 })

    // С сетью снимок приносит версию Жени, а правка Саши уходит в «Не отправлено».
    phone = await restart(phone)
    const pager = widePager()
    await waitFor(async () => expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([['updateIncome', 'conflict', 1_005_00]]), WAIT)
    await waitFor(async () => expect(await historyIncomes()).toEqual(['Зарплатаот Жени+200,00 RSD']), WAIT)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Не отправлено: 1. Открыть список' })).not.toBeNull(), WAIT)

    // Следующая правка — поверх версии Жени: Саша дописывает 7, сервер принимает 2 007, заметка на месте. Ответ сервера
    // приходит на телефон с опозданием.
    answerLate(isSync, 150)
    await openIncome(/Зарплата/)
    fireEvent.click(screen.getByRole('button', { name: '7' }))
    save('Сохранить 2 007 RSD')
    // Лента вернулась в «Историю» и встала — ответ на правку ложится в список.
    fireEvent.scroll(pager)
    await waitFor(async () => expect(await home.zhenya.call('GET', `/incomes/${pay.id}`)).toMatchObject({ amountMinor: 2_007_00, note: 'от Жени', version: 3 }), WAIT)
    // На телефоне — сама запись сервера, с автором и временем правки и без пометки, а не своя с той же версией.
    const stored = await home.zhenya.call('GET', `/incomes/${pay.id}`) as Income
    expect(stored.createdByUserId).toBe(home.zhenya.userId)
    await waitFor(async () => expect((await readCachedBootstrap(home.sasha.userId, home.workspaceId))?.incomes?.find((item) => item.id === pay.id)).toEqual(stored), WAIT)
    await waitFor(async () => expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([['updateIncome', 'conflict', 1_005_00]]), WAIT)
    phone.unmount()
  })
})

describe('the currency picked by hand on the blank card', () => {
  const kinds = () => screen.getByRole('radiogroup', { name: 'Что записываем' })
  const currency = () => shownSlot().querySelector('.entry-card:not(.aside) .amount-row button')?.textContent
  async function pickCurrency(code: string) {
    fireEvent.click(shownSlot().querySelector<HTMLButtonElement>('.entry-card:not(.aside) .amount-row button')!)
    const sheet = await screen.findByRole('dialog', { name: 'Валюта' }, WAIT)
    const more = within(sheet).queryByRole('button', { name: 'Другая валюта…' })
    if (more) fireEvent.click(more)
    fireEvent.click(within(sheet).getByRole('button', { name: new RegExp(`^${code}`) }))
  }
  // Категория из «Ещё».
  function pickMore(name: string) {
    fireEvent.click(screen.getByRole('button', { name: /^Ещё \d/ }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Другие категории' })).getByRole('button', { name }))
  }

  it('stays when «Доход» drops the chosen expense category before anything is typed, and reaches the server', async () => {
    const home = await household()
    // Последний доход Жени — в долларах: с них начинается нетронутая карточка дохода.
    await home.zhenya.call('POST', '/incomes', { id: crypto.randomUUID(), amountMinor: 50_00, currency: 'USD', categoryId: 'salary', note: null, occurredAt: new Date(Date.now() - 60_000).toISOString() })
    const phone = await openPhone()
    fireEvent.click(within(kinds()).getByRole('radio', { name: 'Доход' }))
    expect(currency()).toBe('USD')
    fireEvent.click(within(kinds()).getByRole('radio', { name: 'Расход' }))
    expect(currency()).toBe('RSD')

    // EUR и «Прочее» выбраны руками, суммы ещё нет. «Доход» снимает категорию, а валюту оставляет.
    await pickCurrency('EUR')
    pickMore('Прочее')
    fireEvent.click(within(kinds()).getByRole('radio', { name: 'Доход' }))
    expect(currency()).toBe('EUR')
    fireEvent.click(screen.getByRole('button', { name: '9' }))
    fireEvent.click(screen.getByRole('button', { name: /Зарплата/ }))
    save('Сохранить 9 EUR')
    await waitFor(async () => expect((await home.zhenya.call('GET', '/incomes') as { incomes: Income[] }).incomes.map((item) => [item.amountMinor, item.currency])).toContainEqual([9_00, 'EUR']), WAIT)
    phone.unmount()
  })

  it('stays when «Расход» drops the chosen income category before anything is typed, and reaches the server', async () => {
    const home = await household()
    const phone = await openPhone()
    fireEvent.click(within(kinds()).getByRole('radio', { name: 'Доход' }))
    await pickCurrency('EUR')
    pickMore('Другое')
    fireEvent.click(within(kinds()).getByRole('radio', { name: 'Расход' }))
    expect(currency()).toBe('EUR')
    fireEvent.click(screen.getByRole('button', { name: '9' }))
    pickMore('Прочее')
    save('Сохранить 9 EUR')
    await waitFor(async () => expect((await home.zhenya.call('GET', '/expenses') as { expenses: Array<{ amountMinor: number; currency: string }> }).expenses.map((item) => [item.amountMinor, item.currency])).toContainEqual([9_00, 'EUR']), WAIT)
    phone.unmount()
  })

  it('gives way on the blank expense card to a new workspace currency, as in main, and the next expenses go in it', async () => {
    const home = await household()
    const phone = await openPhone()
    // На пустой карточке расхода EUR выбран руками, суммы нет.
    await pickCurrency('EUR')
    expect(currency()).toBe('EUR')
    // Саша — владелец «Дома»: в настройках меняет валюту пространства с RSD на USD.
    nav('Настройки')
    fireEvent.click(await screen.findByRole('button', { name: /^Валюта/ }, WAIT))
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Валюта' }, WAIT)).getByRole('button', { name: /^USD/ }))
    await screen.findByText('Новые расходы — в USD', undefined, WAIT)

    // Две траты подряд — обе уходят в новой валюте пространства.
    nav('Расход')
    for (const digit of ['9', '7']) {
      fireEvent.click(await screen.findByRole('button', { name: digit }, WAIT))
      pickMore('Прочее')
      fireEvent.click(screen.getByRole('button', { name: /^Сохранить / }))
      await waitFor(() => expect(screen.queryByRole('button', { name: /^Сохранить / })).toBeNull(), WAIT)
    }
    const expenses = async () => (await home.zhenya.call('GET', '/expenses') as { expenses: Array<{ amountMinor: number; currency: string }> }).expenses.map((item) => [item.amountMinor, item.currency]).sort((a, b) => Number(a[0]) - Number(b[0]))
    await waitFor(async () => expect(await expenses()).toHaveLength(2), WAIT)
    expect(await expenses()).toEqual([[7_00, 'USD'], [9_00, 'USD']])
    phone.unmount()
  })
})

describe('reordering income categories in the app', () => {
  const first = ['Подработка', 'Зарплата', 'Кэшбэк и проценты', 'Подарки', 'Другое']
  const second = ['Подработка', 'Кэшбэк и проценты', 'Зарплата', 'Подарки', 'Другое']

  it('goes on when the person leaves «Категории» for «История»: it is their own change in their workspace', async () => {
    const home = await household()
    const phone = await openPhone()
    const categories = await openCategories()
    const answer = holdAnswer(isOrder)
    categories.up(1)
    categories.up(2)
    expect(categories.names()).toEqual(second)
    await answer.arrived
    categories.close()
    nav('История')
    answer.release()
    await waitFor(async () => expect(await home.zhenya.serverOrder()).toEqual(second), WAIT)
    await waitFor(async () => expect(await cachedOrder(home.sasha.userId, home.workspaceId)).toEqual(second), WAIT)
    phone.unmount()
  })

  it('stops what still waits when the person switches the workspace and leaves the confirmed order on the screen and in the cache', async () => {
    const home = await household({ dacha: true })
    const phone = await openPhone()
    const categories = await openCategories()
    // Первую перестановку сервер принял, и ответ пришёл; вторая застряла по дороге.
    categories.up(1)
    await waitFor(async () => expect(await cachedOrder(home.sasha.userId, home.workspaceId)).toEqual(first), WAIT)
    await waitFor(() => expect(net.calls.filter((call) => call.method === 'PUT' && call.status === 200)).toHaveLength(1), WAIT)
    const stuck = holdOnTheWay(isOrder)
    categories.up(2)
    expect(categories.names()).toEqual(second)
    await stuck.arrived
    categories.close()
    await switchWorkspace('Дача')
    await waitFor(() => expect(document.querySelector('.workspace-name-button')?.textContent).toBe('Дача'), WAIT)

    // Вторая до сервера не дошла и не дойдёт: на сервере и в кэше «Дома» — первая.
    stuck.release()
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
    expect(await home.zhenya.serverOrder()).toEqual(first)
    await waitFor(async () => expect(await cachedOrder(home.sasha.userId, home.workspaceId)).toEqual(first), WAIT)
    // Без сети «Дом» открывается из того, что осталось на телефоне.
    goOnline(false)
    await switchWorkspace('Дом')
    await waitFor(() => expect(document.querySelector('.workspace-name-button')?.textContent).toBe('Дом'), WAIT)
    expect((await openCategories()).names()).toEqual(first)
    phone.unmount()
  })

  it('keeps the server order when a category is renamed while a reorder is on its way and the server refuses the reorder', async () => {
    const home = await household()
    const places = async () => Object.fromEntries((await home.zhenya.call('GET', '/income-categories') as { categories: IncomeCategory[] }).categories.map((item) => [item.name, item.sortOrder]))
    const before = await places()
    const phone = await openPhone()
    const categories = await openCategories()
    // Перестановка застряла по дороге, и сервер на неё ответит отказом.
    let refuse = () => {}
    const refused = new Promise<void>((resolve) => { refuse = resolve })
    let stuck = () => {}
    const arrived = new Promise<void>((resolve) => { stuck = resolve })
    net.hooks.push(async (call) => {
      if (!isOrder(call)) return undefined
      stuck()
      await refused
      return new Response(JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE', message: 'Сервер временно недоступен' } }), { status: 503, headers: { 'content-type': 'application/json' } })
    })
    categories.up(1)
    expect(categories.names()).toEqual(first)
    await arrived

    // Тем временем «Подработка» становится «Бонусом»: сервер правку принимает, а место у неё прежнее.
    fireEvent.click(within(categories.sheet).getByRole('button', { name: 'Подработка' }))
    const editor = screen.getByRole('dialog', { name: 'Категория дохода' })
    fireEvent.change(within(editor).getByRole('textbox', { name: 'Название' }), { target: { value: 'Бонус' } })
    fireEvent.click(within(editor).getByRole('button', { name: 'Сохранить' }))
    await waitFor(async () => expect(Object.keys(await places())).toContain('Бонус'), WAIT)
    const { Подработка: place, ...rest } = before
    expect(await places()).toEqual({ ...rest, Бонус: place })
    // Перестановке сервер отказал: порядок на сервере — прежний.
    refuse()
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
    expect(await places()).toEqual({ ...rest, Бонус: place })
    expect(await home.zhenya.serverOrder()).toEqual(['Зарплата', 'Бонус', 'Кэшбэк и проценты', 'Подарки', 'Другое'])
    phone.unmount()
  })
})

describe('editing an income category in the app', () => {
  // Что уходит в правках категорий доходов: тела запросов PATCH по порядку.
  function sentEdits() {
    const bodies: unknown[] = []
    net.hooks.push((call) => { if (call.method === 'PATCH' && call.path.includes('/income-categories/')) bodies.push(JSON.parse(call.body ?? '{}')); return undefined })
    return bodies
  }
  const serverSalary = async (home: Awaited<ReturnType<typeof household>>) => (await home.zhenya.call('GET', '/income-categories') as { categories: IncomeCategory[] }).categories.find((item) => item.id === 'salary')
  function edit(sheet: HTMLElement, name: string) {
    fireEvent.click(within(sheet).getByRole('button', { name }))
    const editor = screen.getByRole('dialog', { name: 'Категория дохода' })
    return {
      rename: (value: string) => fireEvent.change(within(editor).getByRole('textbox', { name: 'Название' }), { target: { value } }),
      save: () => fireEvent.click(within(editor).getByRole('button', { name: 'Сохранить' })),
    }
  }

  it('keeps the name typed after a late snapshot brought the same old name back', async () => {
    const home = await household()
    // Первый запуск оставляет снимок на телефоне. Следующий открывается с него, а снимок с «Зарплатой» версии 1 задержан.
    let phone = await openPhone()
    await waitFor(async () => expect(await cachedOrder(home.sasha.userId, home.workspaceId)).toHaveLength(5), WAIT)
    phone.unmount()
    const late = holdAnswer(isBootstrap)
    phone = await openPhone()
    await late.arrived
    const edits = sentEdits()
    const categories = await openCategories()

    // «Зарплата» становится «Окладом» — сервер принимает версию 2.
    const first = edit(categories.sheet, 'Зарплата')
    first.rename('Оклад')
    first.save()
    await waitFor(async () => expect(await serverSalary(home)).toMatchObject({ name: 'Оклад', version: 2 }), WAIT)
    // Саша открывает «Оклад» и набирает «Зарплата», а тут приходит запоздавший снимок со старым названием.
    await within(categories.sheet).findByRole('button', { name: 'Оклад' }, WAIT)
    const second = edit(categories.sheet, 'Оклад')
    second.rename('Зарплата')
    late.release()
    await waitFor(() => expect(categories.names()).toContain('Зарплата'), WAIT)
    second.save()
    await waitFor(() => expect(edits).toHaveLength(2), WAIT)
    expect(edits[1]).toEqual({ name: 'Зарплата', version: 2 })
    await waitFor(async () => expect(await serverSalary(home)).toMatchObject({ name: 'Зарплата', version: 3 }), WAIT)
    phone.unmount()
  })

  it('sends only the new name when Женя changed the colour and the icon meanwhile, so her change stays', async () => {
    const home = await household()
    const phone = await openPhone()
    const edits = sentEdits()
    const categories = await openCategories()
    const editor = edit(categories.sheet, 'Зарплата')
    // Пока редактор открыт, Женя меняет цвет и значок «Зарплаты», и свежий снимок приносит их Саше.
    await home.zhenya.call('PATCH', '/income-categories/salary', { color: '#E9A76F', emoji: '💼', version: 1 })
    goOnline(true)
    await waitFor(async () => expect((await readCachedBootstrap(home.sasha.userId, home.workspaceId))?.incomeCategories?.find((item) => item.id === 'salary')).toMatchObject({ emoji: '💼', version: 2 }), WAIT)
    // Под редактором список уже со значком Жени.
    const salaryRow = () => [...categories.sheet.querySelectorAll('.drag-row')].find((row) => row.querySelector('.category-name')?.textContent === 'Зарплата')
    await waitFor(() => expect(salaryRow()?.textContent).toContain('💼'), WAIT)

    // Саша меняет только название: в правке нет прежних цвета и значка. Версия уже другая — сервер отказывает, и правка
    // Жени цела.
    editor.rename('Оклад')
    editor.save()
    await waitFor(() => expect(edits).toHaveLength(1), WAIT)
    expect(edits[0]).toEqual({ name: 'Оклад', version: 1 })
    await waitFor(() => expect(net.calls.some((call) => call.method === 'PATCH' && call.status === 409)).toBe(true), WAIT)
    expect(await serverSalary(home)).toMatchObject({ name: 'Зарплата', color: '#E9A76F', emoji: '💼', version: 2 })
    phone.unmount()
  })
})

describe('an update of the app while an income is typed', () => {
  it('asks to save or clear the draft of a record, not of an expense', async () => {
    await household()
    // Новая версия приложения уже ждёт: в шапке «Обновить».
    const waiting = { postMessage: vi.fn() }
    const registration = { waiting, active: {}, installing: null, addEventListener() {}, update: async () => {} }
    Object.defineProperty(window.navigator, 'serviceWorker', { configurable: true, value: { controller: {}, ready: Promise.resolve(registration), getRegistration: async () => registration, addEventListener() {}, removeEventListener() {} } })
    try {
      const phone = await openPhone()
      const update = await screen.findByRole('button', { name: 'Обновить' }, WAIT)
      fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Что записываем' })).getByRole('radio', { name: 'Доход' }))
      fireEvent.click(screen.getByRole('button', { name: '5' }))
      fireEvent.click(update)
      expect(await screen.findByText('Сначала сохраните или очистите черновик записи.')).not.toBeNull()
      expect(waiting.postMessage).not.toHaveBeenCalled()
      phone.unmount()
    } finally {
      delete (window.navigator as { serviceWorker?: unknown }).serviceWorker
    }
  })
})

describe('«История» while the snapshot is on its way', () => {
  it('keeps «Доходы» the same button when the records arrive, so a press on it stays about incomes', async () => {
    const home = await household()
    // Первый запуск: записей ещё нет, и снимок без них остаётся на телефоне.
    let phone = await openPhone()
    await waitFor(async () => expect(await cached(home.sasha.userId, home.workspaceId)).toEqual([]), WAIT)
    phone.unmount()
    // Тем временем Женя записала доход. Следующий запуск открывается с телефона, а свежий снимок задержан.
    await home.zhenya.income(100_00)
    const snapshot = holdAnswer(isBootstrap)
    phone = await openPhone()
    await snapshot.arrived
    nav('История')
    const chip = await screen.findByRole('button', { name: 'Показывать доходы' }, WAIT)
    expect(screen.queryByRole('button', { name: 'Период истории' })).toBeNull()
    // Пока снимок не пришёл, нажатие на «Доходы» открывает доходы.
    fireEvent.click(chip)
    expect(chip.getAttribute('aria-pressed')).toBe('true')

    // Снимок пришёл, с записями встала вся строка фильтров. Тот же узел — по-прежнему «Доходы», и они открыты.
    snapshot.release()
    const period = await screen.findByRole('button', { name: 'Период истории' }, WAIT)
    expect(period).not.toBe(chip)
    expect(chip.isConnected).toBe(true)
    expect(chip.getAttribute('aria-label')).toBe('Показывать доходы')
    expect(chip.getAttribute('aria-pressed')).toBe('true')
    await waitFor(() => expect([...shownSlot().querySelectorAll('.history-row')].map((row) => plain(row.textContent))).toEqual(['Зарплата+100,00 RSD']), WAIT)
    // Нажатие на него же возвращает расходы, а выбор периода не открывается.
    fireEvent.click(chip)
    expect(chip.getAttribute('aria-pressed')).toBe('false')
    expect(screen.queryByRole('dialog')).toBeNull()
    phone.unmount()
  })
})
