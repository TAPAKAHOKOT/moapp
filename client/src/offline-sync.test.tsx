// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import * as workspaceApi from './workspace-api'
import { readCachedBootstrap, readOutbox } from './workspace-offline'
import type { Income } from './types'
import { localDateKey, shiftDateKey } from './utils'

// Графики проверяет AnalyticsCharts.test.tsx: chart.js в jsdom не рисует.
vi.mock('./AnalyticsCharts', () => ({ default: () => null }))

/*
 * Телефон Саши целиком: React, IndexedDB и настоящий сервер в памяти — Fastify и SQLite из его тестовой обвязки. Женя —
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
 * отвечают вместо сервера, задерживают его ответ или отказывают.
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

const failOnce = (match: (call: Call) => boolean, status = 503) => {
  let done = false
  net.hooks.push((call) => {
    if (done || !match(call)) return undefined
    done = true
    return new Response(JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE', message: 'Service unavailable' } }), { status, headers: { 'content-type': 'application/json' } })
  })
}

// Ответ сервера собирается сразу, а отдаётся телефону, когда тест скажет: так снимок, собранный до изменений, приходит после них.
const holdOnce = (match: (call: Call) => boolean) => {
  let release = () => {}
  let seen = () => {}
  const arrived = new Promise<void>((resolve) => { seen = resolve })
  const gate = new Promise<void>((resolve) => { release = resolve })
  let done = false
  net.hooks.push(async (call) => {
    if (done || !match(call)) return undefined
    done = true
    const ready = await call.reply()
    seen()
    await new Promise<void>((resolve, reject) => {
      void gate.then(resolve)
      call.signal?.addEventListener('abort', () => reject(aborted()))
    })
    return ready
  })
  return { arrived, release: () => release() }
}

const isSnapshot = (call: Call) => call.method === 'GET' && call.path.includes('/bootstrap?')
const isSync = (call: Call) => call.method === 'POST' && call.path.endsWith('/sync')

// Пространство «Дом»: Саша — владелец, Женя — участник. Ссылки доступа обоим уже сохранены: приложение их не просит.
async function household(currency = 'RSD') {
  const now = new Date().toISOString()
  const [sasha, zhenya] = ['Саша', 'Женя'].map((name) => tools.createUser(app.db, name, now))
  const workspaceId = crypto.randomUUID()
  app.db.transaction(() => {
    for (const user of [sasha, zhenya]) app.db.prepare('UPDATE users SET recovery_token_hash=?, recovery_generation=1 WHERE id=?').run(`recovery-${user.id}`, user.id)
    app.db.prepare('INSERT INTO workspaces(id,name,owner_user_id,version,created_at,updated_at,currency) VALUES (?,?,?,1,?,?,?)').run(workspaceId, 'Дом', sasha.id, now, now, currency)
    tools.seedWorkspaceCategories(app.db, workspaceId)
    tools.seedWorkspaceIncomeCategories(app.db, workspaceId, now)
    for (const user of [sasha, zhenya]) app.db.prepare('INSERT INTO memberships(workspace_id,user_id,joined_at,added_by_user_id) VALUES (?,?,?,?)').run(workspaceId, user.id, now, user === sasha ? null : sasha.id)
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
  // Доход Жени — столько-то минут назад: у записей разное время, и «История» ставит их по порядку.
  const income = (amountMinor: number, categoryId = 'salary', minutesAgo = 1) => other!.call('POST', '/incomes', { id: crypto.randomUUID(), amountMinor, currency, categoryId, note: null, occurredAt: new Date(Date.now() - minutesAgo * 60_000).toISOString() }) as Promise<Income>
  return { workspaceId, sasha: phone!, zhenya: { ...other!, income } }
}

const nav = (tab: string) => fireEvent.click(within(screen.getByRole('navigation', { name: 'Основная навигация' })).getByRole('button', { name: tab }))
const plain = (text: string | null | undefined) => (text ?? '').replace(/[\u00a0\u202f]/g, ' ')
const shownSlot = () => document.querySelector<HTMLElement>('.page-slot:not([aria-hidden="true"])')!
// «Сохранить 1 005 RSD»: разряды разделены неразрывным пробелом.
const save = (label: string) => fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${label.replace(/ /g, '\\s')}$`) }))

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
  return { card, rows: () => [...card.querySelectorAll('.balance-row')].map((row) => plain(row.textContent)), empty: () => plain(card.querySelector('.balance-empty')?.textContent) }
}

const cached = async (userId: string, workspaceId: string) => (await readCachedBootstrap(userId, workspaceId))?.incomes?.filter((item) => !item.deletedAt).map((item) => [item.amountMinor, item.note, item.pending ?? false])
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
  vi.unstubAllGlobals()
})

describe('the phone of Саша and the server, with Женя in the same workspace', () => {
  it('shows the version of Женя after a conflict of the whole queue and puts the next edit on top of it, keeping her note', async () => {
    const home = await household()
    const pay = await home.zhenya.income(100_00)
    let phone = await openPhone()
    expect(await historyIncomes()).toEqual(['Зарплата+100,00 RSD'])

    // Саша без сети поднимает сумму до 1 005.
    goOnline(false)
    await openIncome(/Зарплата/)
    fireEvent.click(screen.getByRole('button', { name: '5' }))
    save('Сохранить 1 005 RSD')
    await waitFor(async () => expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([['updateIncome', 'queued', 1_005_00]]), WAIT)
    // А Женя тем временем — до 200, с заметкой.
    await home.zhenya.call('PATCH', `/incomes/${pay.id}`, { amountMinor: 200_00, note: 'от Жени', version: 1 })

    // Саша открывает приложение с сетью: сервер отказывает всей очереди.
    phone = await restart(phone)
    await waitFor(async () => expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([['updateIncome', 'conflict', 1_005_00]]), WAIT)
    await waitFor(async () => expect(await historyIncomes()).toEqual(['Зарплатаот Жени+200,00 RSD']), WAIT)
    expect(await cached(home.sasha.userId, home.workspaceId)).toEqual([[200_00, 'от Жени', false]])
    expect(screen.getByRole('button', { name: 'Не отправлено: 1. Открыть список' })).not.toBeNull()

    // Следующая правка — поверх версии Жени: Саша дописывает 7, сервер принимает 2 007, заметка на месте.
    await openIncome(/Зарплата/)
    fireEvent.click(screen.getByRole('button', { name: '7' }))
    save('Сохранить 2 007 RSD')
    await waitFor(async () => expect(await home.zhenya.call('GET', `/incomes/${pay.id}`)).toMatchObject({ amountMinor: 2_007_00, note: 'от Жени', version: 3 }), WAIT)
    await waitFor(async () => expect(await cached(home.sasha.userId, home.workspaceId)).toEqual([[2_007_00, 'от Жени', false]]), WAIT)
    // Своя версия Саши ждёт в «Не отправлено», пока он сам не решит, что с ней делать.
    expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([['updateIncome', 'conflict', 1_005_00]])
    phone.unmount()
  })

  it('takes a refused new income off the screen and out of «Итог»', async () => {
    const home = await household()
    let phone = await openPhone()
    // Без сети Саша записывает первый доход, 5 RSD «Зарплатой».
    goOnline(false)
    await writeIncome('5', /Зарплата/)
    await waitFor(async () => expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([['createIncome', 'queued', 5_00]]), WAIT)
    expect(await historyIncomes()).toEqual(['Зарплата+5,00 RSD'])
    const offline = await balanceRows()
    expect(offline.rows()[0]).toBe('Пришло · Зарплата+5 RSD')
    // Женя тем временем скрывает «Зарплату».
    await home.zhenya.call('PATCH', '/income-categories/salary', { archivedAt: new Date().toISOString(), version: 1 })

    // С сетью сервер отказывает: дохода нет ни в «Истории», ни в «Итоге», ни в кэше — только в «Не отправлено».
    phone = await restart(phone)
    await waitFor(async () => expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([['createIncome', 'failed', 5_00]]), WAIT)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Не отправлено: 1. Открыть список' })).not.toBeNull(), WAIT)
    await waitFor(async () => expect(await cached(home.sasha.userId, home.workspaceId)).toEqual([]), WAIT)
    nav('История')
    expect(shownSlot().querySelectorAll('.history-row')).toHaveLength(0)
    nav('Аналитика')
    await waitFor(() => expect(plain(shownSlot().textContent)).not.toContain('Пришло'), WAIT)
    expect(await home.zhenya.call('GET', '/incomes')).toMatchObject({ incomes: [] })
    phone.unmount()
  })

  it('keeps what was created, changed and deleted while a snapshot made before it was on its way', async () => {
    const home = await household()
    const pay = await home.zhenya.income(100_00, 'salary', 2)
    const side = await home.zhenya.income(50_00, 'side-job', 1)
    let phone = await openPhone()
    expect(await historyIncomes()).toEqual(['Подработка+50,00 RSD', 'Зарплата+100,00 RSD'])

    // Приложение открывается заново из кэша, а снимок сервера, собранный в эту минуту, задерживается в пути.
    const late = holdOnce(isSnapshot)
    phone = await restart(phone)
    await late.arrived
    const snapshots = net.calls.filter((call) => call.path.includes('/bootstrap?'))
    const lateTime = (JSON.parse(snapshots[snapshots.length - 1]!.body) as { serverTime: string }).serverTime
    // Пока он идёт, Саша правит «Зарплату», удаляет «Подработку» и записывает кэшбэк — сервер всё принимает.
    await openIncome(/Зарплата/)
    fireEvent.click(screen.getByRole('button', { name: '7' }))
    save('Сохранить 1 007 RSD')
    await waitFor(async () => expect(await home.zhenya.call('GET', `/incomes/${pay.id}`)).toMatchObject({ amountMinor: 1_007_00 }), WAIT)
    await openIncome(/Подработка/)
    fireEvent.click(screen.getByRole('button', { name: 'Удалить доход' }))
    await waitFor(async () => expect((await home.zhenya.call('GET', `/incomes/${side.id}`) as Income).deletedAt).not.toBeNull(), WAIT)
    await writeIncome('9', /Кэшбэк/)
    await waitFor(async () => expect((await home.zhenya.call('GET', '/incomes') as { incomes: Income[] }).incomes.map((item) => item.amountMinor)).toEqual([9_00, 1_007_00]), WAIT)
    expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([])

    // Снимок без этих изменений приходит последним: на экране и в кэше они остаются.
    late.release()
    await waitFor(async () => expect((await readCachedBootstrap(home.sasha.userId, home.workspaceId))?.serverTime).toBe(lateTime), WAIT)
    expect(await historyIncomes()).toEqual(['Кэшбэк и проценты+9,00 RSD', 'Зарплата+1 007,00 RSD'])
    expect(await cached(home.sasha.userId, home.workspaceId)).toEqual([[9_00, null, false], [1_007_00, null, false]])
    phone.unmount()
  })

  describe('«Итог» after 503', () => {
    // Доходы — в евро, валюте пространства, а «Итог» у Саши — в динарах. Курса сегодняшнего дня в снимке без сегодняшних
    // записей нет: доход, записанный без сети, телефон перевести не может, и с сетью такой итог считает сервер.
    const euroHome = async () => {
      const home = await household('EUR')
      await home.sasha.call('PATCH', '/me/settings', { settings: { analyticsCurrency: 'RSD' } })
      return home
    }

    it('counts on the server when the first send of the queue got 503 and the next income took the queue with it', async () => {
      const home = await euroHome()
      let phone = await openPhone()
      goOnline(false)
      await writeIncome('5', /Зарплата/)
      await waitFor(async () => expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([['createIncome', 'queued', 5_00]]), WAIT)
      const offline = await balanceRows()
      expect(offline.rows()[0]).toBe('Пришло+0 RSD')
      expect(plain(offline.card.querySelector('.balance-note')?.textContent)).toBe('Не все суммы удалось перевести в RSD')

      // С сетью первая отправка очереди получает 503: доход ждёт, и «Итог» говорит, что посчитает после отправки.
      failOnce(isSync)
      phone = await restart(phone)
      const waiting = await balanceRows()
      await waitFor(() => expect(waiting.empty()).toBe('Посчитаем, когда записи уйдут на сервер'), WAIT)
      expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([['createIncome', 'queued', 5_00]])

      // Следующий доход уносит очередь с собой, сервер принимает оба — и считает итог: 14 EUR по 117.
      await writeIncome('9', /Зарплата/)
      await waitFor(async () => expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([]), WAIT)
      const counted = await balanceRows()
      await waitFor(() => expect(counted.rows()[0]).toBe('Пришло · Зарплата+1 638 RSD'), WAIT)
      expect(await cached(home.sasha.userId, home.workspaceId)).toEqual([[9_00, null, false], [5_00, null, false]])
      phone.unmount()
    })

    it('opens from the cache with the accepted income when the next load got 503, and counts on the server after reconnecting', async () => {
      const home = await euroHome()
      let phone = await openPhone()
      goOnline(false)
      await writeIncome('5', /Зарплата/)
      await waitFor(async () => expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([['createIncome', 'queued', 5_00]]), WAIT)

      // С сетью очередь уходит, и итог считает сервер.
      phone = await restart(phone)
      await waitFor(async () => expect(await queue(home.sasha.userId, home.workspaceId)).toEqual([]), WAIT)
      const online = await balanceRows()
      await waitFor(() => expect(online.rows()[0]).toBe('Пришло · Зарплата+585 RSD'), WAIT)

      // Следующая загрузка получает 503: приложение открывается из кэша, где доход уже серверный, а «Итог» — расчёт
      // телефона с пометкой, что он неполный, а не вечное «Считаем…».
      failOnce(isSnapshot)
      phone = await restart(phone)
      await waitFor(() => expect(screen.getByRole('button', { name: /^Нет связи с сервером/ })).not.toBeNull(), WAIT)
      expect(await historyIncomes()).toEqual(['Зарплата+5,00 €'])
      expect(await cached(home.sasha.userId, home.workspaceId)).toEqual([[5_00, null, false]])
      const fallback = await balanceRows()
      expect(fallback.rows()[0]).toBe('Пришло+0 RSD')
      expect(plain(fallback.card.querySelector('.balance-note')?.textContent)).toBe('Не все суммы удалось перевести в RSD')

      // Связь проверена — снимок свежий, итог снова с сервера.
      fireEvent.click(screen.getByRole('button', { name: /^Нет связи с сервером/ }))
      await waitFor(() => expect(fallback.rows()[0]).toBe('Пришло · Зарплата+585 RSD'), WAIT)
      expect(fallback.card.querySelector('.balance-note')).toBeNull()
      phone.unmount()
    })
  })
})
