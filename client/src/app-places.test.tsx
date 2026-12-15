// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { fallbackAnalytics } from './screens/Analytics'
import * as workspaceApi from './workspace-api'
import * as workspaceOffline from './workspace-offline'
import { patchSettings, queuedMemberSettings } from './settings'
import type { SettingsPatch } from './settings'
import type { AccountSettings, AuthenticatedSession, Expense, MemberSettings, Place, PlaceAmount, WorkspaceBootstrap } from './types'

// Графики «Аналитики» в jsdom не рисуются: холст заменён пустым.
vi.mock('react-chartjs-2', async () => {
  const { createElement } = await import('react')
  const ChartMock = () => createElement('canvas')
  return { Bar: ChartMock, Doughnut: ChartMock, Line: ChartMock }
})

/*
 * Целое приложение в jsdom с настоящими загрузкой пространства, кэшем телефона (IndexedDB в памяти), очередью расходов
 * и отправкой настроек. Сервер — в памяти этого файла; любой его ответ тест может задержать: запрос «дошёл» и ответ
 * сформирован сразу, но вернётся, когда скажет тест (after), или запрос «дошёл» только по команде теста (before). Ответ
 * может и потеряться: сервер всё записал, а телефон получил обрыв связи (lost). Женя — второй участник: его правки
 * идут прямо в сервер. Настройки аккаунта сервер хранит у каждого свои (accounts) и помнит, что ему прислали (accountSaves).
 */
const plain = (text: string | null | undefined) => (text ?? '').replace(/[  ]/g, ' ').replace(/\s+/g, ' ').trim()

const TODAY = '2026-12-13'
const YESTERDAY = '2026-12-12'
// 13 декабря, 10:00 по Белграду (тесты идут в Europe/Belgrade, зимой это UTC+1).
const MORNING = new Date('2026-12-13T09:00:00.000Z')
const at = '2026-12-01T10:00:00.000Z'
const workspace = { id: 'workspace-a', name: 'Дом', role: 'owner' as const, version: 1, joinedAt: at, currency: 'RSD' }
const session: AuthenticatedSession = {
  authenticated: true, user: { id: 'user-a', displayName: 'Аня', recoveryConfigured: true, recoveryGeneration: 1 }, currentSessionId: 'session-a',
  currentSessionExpiresAt: '2030-01-01T00:00:00.000Z', serverTime: at, restrictedToRecovery: false, workspaces: [workspace], legacyWorkspaceId: null,
  settings: { analyticsBlocks: { shown: ['money', 'trend', 'categories'], hidden: [] } },
}
const card: Place = { id: 'card', name: 'Карта', currency: 'RSD', kind: 'sum', sortOrder: 0, version: 1, createdAt: at, createdByUserId: null, archivedAt: null }
const amount = (day: string, major: number): PlaceAmount => ({ placeId: 'card', day, amountMinor: major * 100, scale: 2 })
const otherExpense: Expense = { id: 'other', amountMinor: 50_000, currency: 'RSD', categoryId: 'products', note: 'хлеб', tagIds: [], occurredAt: '2026-12-13T08:00:00.000Z', createdAt: '2026-12-13T08:00:00.000Z', updatedAt: '2026-12-13T08:00:00.000Z', version: 1, deletedAt: null }

type Server = { goal?: WorkspaceBootstrap['goal']; rates?: WorkspaceBootstrap['rates']; places: Place[]; amounts: PlaceAmount[]; expenses: Expense[]; settings: MemberSettings; snapshotFails?: boolean; syncFails?: boolean; created: Map<string, string>
  accounts: Map<string, AccountSettings>; accountSaves: Array<{ userId: string; settings: SettingsPatch<AccountSettings> }> }
let server: Server
let requests: string[]
// Тела правок мест — что именно ушло на сервер (название с версией, сумма).
let sentBodies: Array<{ line: string; body: Record<string, unknown> | undefined }>
type Gate = { match: (method: string, path: string) => boolean; mode: 'before' | 'after' | 'lost'; arrived: Promise<void>; arrive: () => void; release: () => void; released: Promise<void> }
let gates: Gate[]

function snapshot(): WorkspaceBootstrap {
  return structuredClone({
    workspaceId: workspace.id, workspace,
    categories: [{ id: 'products', name: 'Продукты', color: '#758d69', placement: 'main' as const, sortOrder: 0, createdAt: at, updatedAt: at, archivedAt: null, version: 1 }],
    tags: [],
    currencies: [{ code: 'RSD', name: 'сербский динар', symbol: 'RSD', decimals: 2 }, { code: 'EUR', name: 'евро', symbol: '€', decimals: 2 }],
    placeCoins: [{ code: 'ADA', name: 'Cardano' }, { code: 'USDT', name: 'Tether' }],
    goal: server.goal,
    rates: server.rates ?? { base: 'RSD', date: TODAY, ratesToRsd: { RSD: 1, EUR: 117 } },
    // Удалённые места снимок, как настоящий сервер, не отдаёт.
    expenses: server.expenses, places: server.places.filter((place) => !place.archivedAt),
    placeAmounts: server.amounts.filter((item) => server.places.some((place) => place.id === item.placeId && !place.archivedAt)), settings: server.settings,
    defaultAnalyticsCurrency: 'RSD', serverTime: new Date().toISOString(),
  })
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const failure = (status: number, code: string, message: string, details?: unknown) => json({ error: { code, message, ...(details === undefined ? {} : { details }) } }, status)
const latestAmount = (placeId: string) => server.amounts.filter((item) => item.placeId === placeId).sort((left, right) => left.day.localeCompare(right.day)).at(-1) ?? null

// Места — как в server/src/places.ts: создание узнаёт повтор по тем же полям, название — по version, удаление — архив.
function placeAnswer(method: string, path: string, body: Record<string, unknown> | undefined): Response | undefined {
  const one = path.match(/^\/places\/([^/]+)$/)
  if (path === '/places' && method === 'POST') {
    const id = String(body?.id)
    const name = String(body?.name ?? '').trim()
    if (!name || /[\u200B-\u200D\uFEFF]/.test(name)) return failure(400, 'VALIDATION', 'name must contain 1-80 characters')
    const fields = JSON.stringify([name, body?.currency, body?.amountMinor, body?.day])
    const existing = server.places.find((place) => place.id === id)
    if (existing) {
      const current = { place: existing, amount: latestAmount(id) }
      return !existing.archivedAt && server.created.get(id) === fields ? json(current) : failure(409, 'IDEMPOTENCY_CONFLICT', 'Place id already exists with different fields', { current })
    }
    const place: Place = { id, name, currency: String(body?.currency), kind: 'sum', sortOrder: server.places.length, version: 1, createdAt: new Date().toISOString(), createdByUserId: 'user-a', archivedAt: null }
    const first = { placeId: id, day: String(body?.day), amountMinor: Number(body?.amountMinor), scale: 2 }
    server.places = [...server.places, place]
    server.amounts = [...server.amounts, first]
    server.created.set(id, fields)
    return json({ place, amount: first }, 201)
  }
  if (one && method === 'PATCH') {
    const current = server.places.find((place) => place.id === one[1] && !place.archivedAt)
    if (!current) return failure(404, 'NOT_FOUND', 'Place not found')
    if (current.version !== body?.version) return failure(409, 'VERSION_CONFLICT', 'Place was changed', { current })
    const renamed = { ...current, name: String(body?.name ?? current.name).trim(), version: current.version + 1 }
    server.places = server.places.map((place) => (place.id === renamed.id ? renamed : place))
    return json(renamed)
  }
  if (one && method === 'DELETE') {
    const current = server.places.find((place) => place.id === one[1])
    if (!current) return failure(404, 'NOT_FOUND', 'Place not found')
    const archived = current.archivedAt ? current : { ...current, archivedAt: new Date().toISOString(), version: current.version + 1 }
    server.places = server.places.map((place) => (place.id === archived.id ? archived : place))
    return json(archived)
  }
  return undefined
}

const zhenya = {
  rename(placeId: string, name: string) { server.places = server.places.map((place) => (place.id === placeId ? { ...place, name, version: place.version + 1 } : place)) },
  write(placeId: string, day: string, major: number) {
    server.amounts = [...server.amounts.filter((item) => item.placeId !== placeId || item.day !== day), { placeId, day, amountMinor: major * 100, scale: 2 }]
  },
  remove(placeId: string) { server.places = server.places.map((place) => (place.id === placeId ? { ...place, archivedAt: new Date().toISOString(), version: place.version + 1 } : place)) },
  create(placeId: string, name: string, major: number) {
    server.places = [...server.places, { ...card, id: placeId, name, sortOrder: server.places.length, createdAt: new Date().toISOString() }]
    zhenya.write(placeId, TODAY, major)
  },
}

function answer(method: string, url: URL, body: Record<string, unknown> | undefined, userId: string): Response {
  const path = url.pathname.replace('/api/workspaces/workspace-a', '')
  if (url.pathname === '/api/health') return json({ ok: true })
  if (path === '/bootstrap') return server.snapshotFails ? json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'Database unavailable' } }, 503) : json(snapshot())
  const place = placeAnswer(method, path, body)
  if (place) return place
  const amountPath = path.match(/^\/places\/([^/]+)\/amounts\/(\d{4}-\d{2}-\d{2})$/)
  if (amountPath && method === 'PUT') {
    if (!server.places.some((place) => place.id === amountPath[1] && !place.archivedAt)) return json({ error: { code: 'NOT_FOUND', message: 'Place not found' } }, 404)
    const written = { placeId: amountPath[1], day: amountPath[2], amountMinor: Number(body?.amountMinor), scale: 2 }
    server.amounts = [...server.amounts.filter((item) => item.placeId !== written.placeId || item.day !== written.day), written]
    return json(written)
  }
  if (path === '/sync' && method === 'POST') {
    const operations = (body?.operations ?? []) as Array<{ operationId: string; type: string; payload: Expense }>
    if (server.syncFails) return json({ results: operations.map(({ operationId }) => ({ operationId, status: 'error', error: { code: 'VALIDATION', message: 'Сумма не прошла проверку' } })), serverTime: new Date().toISOString(), workspaceId: workspace.id })
    const results = operations.map(({ operationId, payload }) => {
      const expense = { ...payload, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), version: 1, deletedAt: null }
      server.expenses = [expense, ...server.expenses.filter((item) => item.id !== expense.id)]
      return { operationId, status: 'applied', expense }
    })
    return json({ results, serverTime: new Date().toISOString(), workspaceId: workspace.id })
  }
  if (path === '/me/settings' && method === 'PATCH') {
    server.settings = { ...server.settings, ...(body?.settings as MemberSettings) }
    return json({ settings: server.settings })
  }
  if (url.pathname === '/api/me/settings' && method === 'PATCH') {
    const patch = (body?.settings ?? {}) as SettingsPatch<AccountSettings>
    server.accountSaves.push({ userId, settings: patch })
    server.accounts.set(userId, patchSettings(server.accounts.get(userId), patch))
    return json({ settings: server.accounts.get(userId) })
  }
  if (path === '/analytics') {
    const query = url.searchParams
    return json(fallbackAnalytics(snapshot(), query.get('currency')!, query.get('from')!, query.get('to')!,
      query.get('categoryId'), query.get('tagId'), query.get('tz') ?? undefined))
  }
  if (path === '/mods') return json({ mods: [] })
  if (path === '/integrations/card-queue') return json({ pendingCount: 0 })
  return new Response(null, { status: 204 })
}

/** Задержать следующий подходящий запрос. */
function hold(method: string, path: string, mode: Gate['mode']) {
  let arrive = () => {}
  let release = () => {}
  const arrived = new Promise<void>((resolve) => { arrive = resolve })
  const released = new Promise<void>((resolve) => { release = resolve })
  const gate: Gate = { match: (m, p) => m === method && p.endsWith(path), mode, arrived, arrive, release, released }
  gates.push(gate)
  return gate
}

const aborted = (signal: AbortSignal | null | undefined) => new Promise<never>((_resolve, reject) => {
  if (signal?.aborted) reject(new DOMException('Aborted', 'AbortError'))
  signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
})

async function serve(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input), 'http://localhost')
  const method = init?.method ?? 'GET'
  const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
  if (url.pathname !== '/api/health') requests.push(`${method} ${url.pathname.replace('/api/workspaces/workspace-a', '')}`)
  if (url.pathname.includes('/places')) sentBodies.push({ line: requests.at(-1)!, body })
  const index = gates.findIndex((gate) => gate.match(method, url.pathname))
  const gate = index >= 0 ? gates.splice(index, 1)[0] : undefined
  const wait = async () => { gate!.arrive(); await Promise.race([gate!.released, aborted(init?.signal)]) }
  if (gate?.mode === 'before') await wait()
  const response = answer(method, url, body, new Headers(init?.headers).get('X-Moapp-Expected-User-Id') ?? '')
  if (gate?.mode === 'after') await wait()
  if (gate?.mode === 'lost') { gate.arrive(); throw new TypeError('Load failed') }
  return response
}

async function seedPhone(data: WorkspaceBootstrap) {
  await workspaceOffline.cacheBootstrap('user-a', 'workspace-a', data)
}
const phone = () => workspaceOffline.readCachedBootstrap('user-a', 'workspace-a')

function deleteDatabase(): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(workspaceOffline.WORKSPACE_DB_NAME)
    request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); request.onblocked = () => resolve()
  })
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(MORNING)
  server = { places: [card], amounts: [amount(YESTERDAY, 100)], expenses: [], settings: { analyticsCurrency: 'RSD' }, created: new Map(), accounts: new Map(), accountSaves: [] }
  requests = []
  sentBodies = []
  gates = []
  vi.stubGlobal('fetch', vi.fn(serve))
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }))
  await workspaceApi.probeServer()
  vi.spyOn(workspaceApi, 'getSession').mockResolvedValue(session)
})

afterEach(async () => {
  for (const gate of gates) gate.release()
  cleanup()
  workspaceApi.allowWorkspaceMutations(); workspaceApi.setSessionContext(null)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  localStorage.clear()
  await workspaceOffline.waitForWorkspaceOfflineWrites()
  await deleteDatabase()
  for (const key of ['theme', 'accent', 'textSize', 'input']) delete document.documentElement.dataset[key]
})

async function start() {
  render(<App/>)
  await screen.findByRole('button', { name: 'Настройки' })
  Object.defineProperty(document.querySelector('.pager'), 'clientWidth', { configurable: true, value: 390 })
}

async function goTo(name: string) {
  fireEvent.click(screen.getByRole('button', { name }))
  fireEvent.scroll(document.querySelector('.pager')!)
  await act(() => new Promise((done) => setTimeout(done, 120)))
}

const cardRow = () => document.querySelector('.analytics .money-place')
const cardAmount = () => plain(cardRow()?.querySelector('b')?.textContent)
const placeRow = (name: string) => [...document.querySelectorAll<HTMLElement>('.analytics .money-place')].find((row) => plain(row.querySelector('span')?.textContent) === name)
const placeAmount = (name: string) => plain(placeRow(name)?.querySelector('b')?.textContent)
const field = (sheet: HTMLElement, name: 'Название' | 'Сколько сейчас') => within(sheet).getByRole('textbox', { name })
const pause = (ms = 40) => act(() => new Promise((done) => setTimeout(done, ms)))

async function openPlace(name: string) {
  fireEvent.click(placeRow(name)!)
  return screen.findByRole('dialog', { name })
}

/** Приложение открыто на «Аналитике», первая загрузка пространства легла. */
async function startOnAnalytics() {
  await seedPhone(snapshot())
  await start()
  await goTo('Аналитика')
  await waitFor(() => expect(bootstrapRequests()).toBe(1))
  await pause()
}

/** Приложение вернулось на передний план (или в сеть): сессия и пространство загружаются заново. */
async function foreground() {
  await act(async () => { window.dispatchEvent(new Event('online')) })
}

const amountsOf = async (placeId: string) => (await phone())?.placeAmounts?.filter((item) => item.placeId === placeId)
const historyOf = (sheet: HTMLElement) => [...sheet.querySelectorAll('.place-history-row')].map((line) => plain(line.textContent))

async function saveAmount(value: string) {
  fireEvent.click(cardRow()!)
  const sheet = await screen.findByRole('dialog', { name: 'Карта' })
  fireEvent.change(within(sheet).getByRole('textbox', { name: 'Сколько сейчас' }), { target: { value } })
  fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Карта' })).toBeNull())
}

const bootstrapRequests = () => requests.filter((line) => line === 'GET /bootstrap').length
/** Правки мест, ушедшие на сервер, по порядку. */
const placeChanges = () => requests.filter((line) => /^(POST|PUT|PATCH|DELETE) \/places/.test(line))
/** Что ушло в переименованиях места: название и версия. */
const renames = () => sentBodies.filter((item) => item.line.startsWith('PATCH ')).map((item) => item.body)
const idOf = (name: string) => server.places.find((item) => item.name === name)!.id
const serverPlace = (id: string) => server.places.filter((item) => item.id === id).map((item) => [item.name, item.version, Boolean(item.archivedAt)])
const serverAmounts = (id: string) => server.amounts.filter((item) => item.placeId === id)
const minor = (placeId: string, day: string, major: number): PlaceAmount => ({ placeId, day, amountMinor: major * 100, scale: 2 })
const alertOf = (sheet: HTMLElement) => plain(within(sheet).getByRole('alert').textContent)
const valueOf = (sheet: HTMLElement, name: 'Название' | 'Сколько сейчас') => plain((field(sheet, name) as HTMLInputElement).value)
const press = (sheet: HTMLElement, name: string) => fireEvent.click(within(sheet).getByRole('button', { name }))
/** Связь вернулась: обрыв выключил правки мест, проверка сервера снова их включает. */
const reconnect = () => act(async () => { await workspaceApi.probeServer() })

async function openNewPlace() {
  fireEvent.click(screen.getByRole('button', { name: 'Добавить кошелёк' }))
  return screen.findByRole('dialog', { name: 'Новый кошелёк' })
}

/** «Новый кошелёк» с этими полями; ответ на создание теряется, а сервер место записал. Шторка остаётся с ошибкой. */
async function addLost(name: string, major: number) {
  const sheet = await openNewPlace()
  fireEvent.change(field(sheet, 'Название'), { target: { value: name } })
  fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: String(major) } })
  hold('POST', '/places', 'lost')
  press(sheet, 'Добавить')
  await waitFor(() => expect(alertOf(sheet)).toBe('Не удалось добавить кошелёк. Проверьте связь и повторите.'))
  await reconnect()
  return { sheet, id: idOf(name) }
}

const ADDED = 'Этот кошелёк уже был добавлен. Нажмите «Сохранить», чтобы записать правки.'

it.each([false, true])('при возврате в настройки видит снятую вторым участником цель (pending = %s)', async (pending) => {
  const currency = 'RSD'
  const past = { fromMonth: '0000-01', amountMinor: 10_000, currency }
  server.goal = { plans: [past, { fromMonth: '2026-12', amountMinor: 20_000, currency }], months: [] }
  const rates = snapshot().rates
  if (pending) {
    server.places.push({ ...card, id: 'coin', name: 'Биржа', currency: 'USDT', sortOrder: 1 })
    server.amounts.push({ placeId: 'coin', day: YESTERDAY, amountMinor: 100_000_000, scale: 8 })
    rates.ratesToRsd.USDT = 100
    server.rates = { ...rates, pending: true, quoteDates: { USDT: YESTERDAY } }
  }
  let finish!: (rates: WorkspaceBootstrap['rates']) => void
  const price = new Promise<WorkspaceBootstrap['rates']>((resolve) => { finish = resolve })
  const update = vi.spyOn(workspaceApi, 'getUpdatedRates').mockReturnValue(price)
  await startOnAnalytics()
  await goTo('Настройки')
  const row = () => plain(screen.getByRole('button', { name: /^Цель месяца/ }).textContent)
  expect(row()).toContain('200 RSD')
  expect(update).toHaveBeenCalledTimes(pending ? 1 : 0)

  const visible = vi.spyOn(document, 'visibilityState', 'get')
  const visibility = async (state: 'hidden' | 'visible') => {
    visible.mockReturnValue(state)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange', { bubbles: true })) })
  }
  await visibility('hidden')
  server.goal = { plans: [past, { fromMonth: '2026-12', amountMinor: null, currency }], months: [] }
  server.rates = rates
  await visibility('visible')
  await waitFor(() => expect(row()).toContain('нет'))
  expect(bootstrapRequests()).toBe(2)
  if (pending) {
    expect(update.mock.calls[0]![1].aborted).toBe(true)
    await act(async () => { finish({ ...rates, date: YESTERDAY }) })
    expect(row()).toContain('нет')
  }
  const stored = await phone()
  expect(stored?.goal).toEqual(server.goal)
  expect(stored?.rates.date).toBe(TODAY)
})

describe('a workspace snapshot and a place saved while it was on its way', () => {
  it('shows the last price immediately, then updates only rates and keeps a concurrent edit', async () => {
    server.places.push({ ...card, id: 'coin', name: 'Биржа', currency: 'USDT', sortOrder: 1 })
    server.amounts.push({ placeId: 'coin', day: YESTERDAY, amountMinor: 100_000_000, scale: 8 })
    server.rates = { ...snapshot().rates, pending: true, ratesToRsd: { RSD: 1, USDT: 100 }, quoteDates: { USDT: YESTERDAY } }
    let finish!: (rates: WorkspaceBootstrap['rates']) => void
    const update = vi.spyOn(workspaceApi, 'getUpdatedRates').mockReturnValue(new Promise((resolve) => { finish = resolve }))
    await startOnAnalytics()
    expect(placeAmount('Биржа')).toBe('100')
    expect(screen.getByText('Всё в динарах по курсу на 12 декабря')).toBeTruthy()
    await saveAmount('321')
    finish({ base: 'RSD', date: TODAY, ratesToRsd: { RSD: 1, USDT: 110 } })
    await waitFor(() => expect(placeAmount('Биржа')).toBe('110'))
    expect(cardAmount()).toBe('321')
    expect(screen.getByText('Всё в динарах по курсу на сегодня')).toBeTruthy()
    await waitFor(async () => expect((await phone())?.rates.ratesToRsd.USDT).toBe(110))
    expect(await amountsOf('card')).toContainEqual(amount(TODAY, 321))
    expect(update).toHaveBeenCalledTimes(1)
    expect(bootstrapRequests()).toBe(1)
  })

  it('keeps the saved amount on the screen and on the phone and takes the rest of the snapshot', async () => {
    await seedPhone(snapshot())
    // Второй участник записал трату до снимка; снимок сформирован сразу, но придёт после сохранения суммы.
    server.expenses = [otherExpense]
    const late = hold('GET', '/bootstrap', 'after')
    await start()
    await goTo('Аналитика')
    await late.arrived
    expect(cardAmount()).toBe('100')

    await saveAmount('444')
    expect(cardAmount()).toBe('444')
    late.release()

    // Снимок лёг: трата второго участника видна, а сумма осталась своя — на экране и в кэше телефона.
    await waitFor(async () => expect((await phone())?.expenses.map((item) => item.id)).toEqual(['other']))
    expect(cardAmount()).toBe('444')
    expect((await phone())?.placeAmounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 444)])
    await goTo('История')
    expect(screen.getByText('хлеб')).not.toBeNull()
    expect(bootstrapRequests()).toBe(1)
  })
})

describe('the phone’s copy read while a place is saved', () => {
  it('does not bring the old amount back when the server is unavailable and the copy was read before the save landed', async () => {
    await seedPhone(snapshot())
    server.snapshotFails = true
    // Первое чтение копии — при запуске, второе — когда снимок не пришёл. Второе задерживается до конца сохранения.
    const read = workspaceOffline.readCachedBootstrap
    let reads = 0
    let finishReading = () => {}
    const reading = new Promise<void>((resolve) => { finishReading = resolve })
    let readStarted = () => {}
    const started = new Promise<void>((resolve) => { readStarted = resolve })
    vi.spyOn(workspaceOffline, 'readCachedBootstrap').mockImplementation(async (...args) => {
      const value = await read(...args)
      reads += 1
      if (reads === 2) { readStarted(); await reading }
      return value
    })
    await start()
    await goTo('Аналитика')
    await started
    expect(cardAmount()).toBe('100')

    await saveAmount('444')
    finishReading()

    await waitFor(() => expect(screen.getByText('Офлайн')).not.toBeNull())
    expect(cardAmount()).toBe('444')
    expect((await phone())?.placeAmounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 444)])
  })
})

describe('an expense and a setting confirmed before a late snapshot', () => {
  it('stay on the screen and on the phone, and the snapshot is asked for once', async () => {
    await seedPhone(snapshot())
    // Снимок задерживается в пути: до сервера он дойдёт, когда трата, валюта аналитики и сумма места уже записаны.
    const late = hold('GET', '/bootstrap', 'before')
    await start()

    fireEvent.click(screen.getByRole('button', { name: '1' }))
    fireEvent.click(within(document.querySelector('.entry-view .main-categories')!).getByRole('button', { name: /Продукты/ }))
    fireEvent.click(screen.getByRole('button', { name: /^Сохранить 1/ }))
    await goTo('Аналитика')
    fireEvent.click(document.querySelector('.analytics .currency-choice')!)
    const currencies = screen.getByRole('dialog', { name: 'Валюта' })
    fireEvent.click(within(currencies).getByRole('button', { name: 'Другая валюта…' }))
    fireEvent.click(within(currencies).getByRole('button', { name: /^EUR/ }))
    await saveAmount('444')

    // Сервер подтвердил и трату, и валюту; очередь телефона пуста.
    await waitFor(() => expect([server.expenses.length, server.settings.analyticsCurrency]).toEqual([1, 'EUR']))
    await waitFor(async () => expect(await workspaceOffline.outboxStats('user-a', 'workspace-a')).toMatchObject({ total: 0 }))
    expect(queuedMemberSettings('user-a', 'workspace-a')).toEqual({})
    late.release()

    await waitFor(async () => expect((await phone())?.expenses).toHaveLength(1))
    const stored = await phone()
    expect(stored?.settings?.analyticsCurrency).toBe('EUR')
    expect(stored?.placeAmounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 444)])
    expect(plain(document.querySelector('.analytics .currency-choice')?.textContent)).toBe('EUR')
    expect(cardAmount()).toBe('444')
    await goTo('История')
    expect([...document.querySelectorAll('.history-row strong')].map((node) => plain(node.textContent))).toEqual(['1 RSD'])
    expect(bootstrapRequests()).toBe(1)
  })
})

// Ревью круга 2, блокер 7: шторку открыли до полуночи, сумму сохранили сразу после неё, проверка календаря ещё не прошла.
describe('a save just after midnight', () => {
  it('moves the app to the new day at once: the total, the sheet opened again and «Раньше» show the saved amount', async () => {
    vi.setSystemTime(new Date('2026-12-12T22:59:49.000Z')) // 23:59:49 по Белграду
    await seedPhone(snapshot())
    await start()
    await goTo('Аналитика')
    await waitFor(() => expect(bootstrapRequests()).toBe(1))
    expect(cardAmount()).toBe('100')
    expect(plain(cardRow()?.querySelector('small')?.textContent)).toBe('сегодня')

    fireEvent.click(cardRow()!)
    const open = await screen.findByRole('dialog', { name: 'Карта' })
    fireEvent.change(field(open, 'Сколько сейчас'), { target: { value: '222' } })

    vi.setSystemTime(new Date('2026-12-12T23:00:04.000Z')) // 00:00:04
    fireEvent.click(within(open).getByRole('button', { name: 'Сохранить' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Карта' })).toBeNull())
    expect(server.amounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 222)])
    expect(cardAmount()).toBe('222')
    expect(plain(cardRow()?.querySelector('small')?.textContent)).toBe('сегодня')
    expect(plain(document.querySelector('.analytics .money-total')?.textContent)).toBe('222 RSD')

    fireEvent.click(cardRow()!)
    const sheet = await screen.findByRole('dialog', { name: 'Карта' })
    expect(plain((within(sheet).getByRole('textbox', { name: 'Сколько сейчас' }) as HTMLInputElement).value)).toBe('222')
    expect([...sheet.querySelectorAll('.place-history-row')].map((line) => plain(line.textContent))).toEqual(['13 декабря222 RSD▲ 122', '12 декабря100 RSD'])
  })
})

/*
 * Сумма — последний сохранивший побеждает (00-architecture.md, 08-places.md): «Сохранить» пишет сразу, без сверки с тем,
 * что успел записать другой участник.
 */
describe('two members saving an amount almost at once', () => {
  it('keep the one saved last: the other member’s amount written just before is replaced without a question', async () => {
    await startOnAnalytics()
    const sheet = await openPlace('Карта')
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '222' } })
    zhenya.write('card', TODAY, 310)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(server.amounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 222)])
    expect(placeAmount('Карта')).toBe('222')
    await waitFor(async () => expect(await amountsOf('card')).toEqual([amount(YESTERDAY, 100), amount(TODAY, 222)]))
  })

  it('keep the one saved last when the other member writes right after: the phone shows it with the next load', async () => {
    await startOnAnalytics()
    const sheet = await openPlace('Карта')
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '222' } })
    const answer = hold('PUT', '/places/card/amounts/2026-12-13', 'after')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))
    await answer.arrived
    zhenya.write('card', TODAY, 310)
    answer.release()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(placeAmount('Карта')).toBe('222')

    await foreground()
    await waitFor(() => expect(placeAmount('Карта')).toBe('310'))
    expect(server.amounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 310)])
    await waitFor(async () => expect(await amountsOf('card')).toEqual([amount(YESTERDAY, 100), amount(TODAY, 310)]))
  })
})

/*
 * Название — по версии, как у категорий: 409 приносит нынешнее место, черновик остаётся, следующее «Сохранить» уходит с
 * новой версией. 409 на название сумму не останавливает.
 */
describe('a place renamed elsewhere while its sheet was open', () => {
  it('shows the current name after the conflict, saves the changed amount anyway, and the next press keeps the person’s name', async () => {
    await startOnAnalytics()
    const sheet = await openPlace('Карта')
    zhenya.rename('card', 'Общая')
    fireEvent.change(field(sheet, 'Название'), { target: { value: 'Наличные' } })
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '222' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))

    await waitFor(() => expect(plain(within(sheet).getByRole('alert').textContent)).toBe('Сумма сохранена. Название уже меняли на другом устройстве, сейчас — «Общая». «Сохранить» ещё раз оставит ваше.'))
    expect(server.places.map((item) => [item.name, item.version])).toEqual([['Общая', 2]])
    expect(server.amounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 222)])
    expect(screen.getByRole('dialog', { name: 'Общая' })).toBe(sheet)
    expect((field(sheet, 'Название') as HTMLInputElement).value).toBe('Наличные')
    expect(placeAmount('Общая')).toBe('222')
    await waitFor(async () => expect(await phone()).toMatchObject({ places: [expect.objectContaining({ name: 'Общая', version: 2 })], placeAmounts: [amount(YESTERDAY, 100), amount(TODAY, 222)] }))

    fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(server.places.map((item) => [item.name, item.version])).toEqual([['Наличные', 3]])
    expect(requests.filter((line) => line.startsWith('PUT '))).toHaveLength(1)
    expect(placeAmount('Наличные')).toBe('222')
    await waitFor(async () => expect((await phone())?.places?.map((item) => item.name)).toEqual(['Наличные']))
  })

  it('counts the name as saved when the place already has it', async () => {
    await startOnAnalytics()
    const sheet = await openPlace('Карта')
    zhenya.rename('card', 'Общая')
    fireEvent.change(field(sheet, 'Название'), { target: { value: 'Общая' } })
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '222' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(server.places.map((item) => [item.name, item.version])).toEqual([['Общая', 2]])
    expect(server.amounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 222)])
    expect(placeAmount('Общая')).toBe('222')
  })

  // Ревью круга 4, блокер 4: загрузка ушла до переименования и пришла после 409. Нынешнее название остаётся в шторке, в
  // подтверждении удаления, на экране и в копии телефона.
  it('keeps the name it learned from the conflict when an older load comes after it, even in the delete confirmation', async () => {
    await startOnAnalytics()
    server.expenses = [otherExpense]
    const late = hold('GET', '/bootstrap', 'after')
    await foreground()
    await late.arrived
    zhenya.rename('card', 'Общая')
    const sheet = await openPlace('Карта')
    fireEvent.change(field(sheet, 'Название'), { target: { value: 'Новая' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))
    await waitFor(() => expect(within(sheet).getByRole('alert').textContent).toBe('Название уже меняли на другом устройстве, сейчас — «Общая». «Сохранить» ещё раз оставит ваше.'))
    fireEvent.click(within(sheet).getByRole('button', { name: 'Удалить кошелёк' }))
    expect(screen.getByRole('alertdialog', { name: 'Удалить «Общая»?' })).toBeTruthy()
    late.release()

    // Загрузка легла: трата второго участника из неё уже в копии телефона.
    await waitFor(async () => expect((await phone())?.expenses.map((item) => item.id)).toEqual(['other']))
    await pause()
    expect(screen.getByRole('alertdialog', { name: 'Удалить «Общая»?' })).toBeTruthy()
    // Вопрос заменил содержимое той же шторки. По отмене имя осталось свежим.
    expect(screen.getByRole('alertdialog')).toBe(sheet)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Отмена' }))
    expect(screen.getByRole('dialog', { name: 'Общая' })).toBe(sheet)
    expect(plain(sheet.querySelector('h2')?.textContent)).toBe('Общая')
    expect(placeRow('Общая')).toBeTruthy()
    expect((await phone())?.places?.map((item) => [item.name, item.version])).toEqual([['Общая', 2]])
  })
})

/*
 * Сохранение принадлежит открытой шторке и вошедшему человеку (ревью круга 4, блокеры 1 и 2): после каждого ожидания
 * шторка проверяет, что она открыта и что человек, сессия и пространство те же. Нет — дальше ничего не уходит и не
 * ложится ни на экран, ни в копию телефона, и порядок загрузок не сдвигается.
 */
describe('a save the sheet no longer owns', () => {
  async function renameAndSaveWithRenameHeld() {
    const sheet = await openPlace('Карта')
    fireEvent.change(field(sheet, 'Название'), { target: { value: 'Новая' } })
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '222' } })
    const rename = hold('PATCH', '/places/card', 'after')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))
    await rename.arrived
    return rename
  }
  const sentAmounts = () => requests.filter((line) => line.startsWith('PUT '))

  it('stops when the sheet closes in the middle: the amount is not sent, nothing lands', async () => {
    await startOnAnalytics()
    const rename = await renameAndSaveWithRenameHeld()
    // Блок «Деньги» убрали с экрана на другом телефоне — карточка и шторка уходят.
    vi.mocked(workspaceApi.getSession).mockResolvedValue({ ...session, settings: { analyticsBlocks: { shown: ['trend', 'categories'], hidden: ['money'] } } })
    await foreground()
    await waitFor(() => expect(document.querySelector('.analytics .money-card')).toBeNull())
    rename.release()

    await pause()
    expect(sentAmounts()).toEqual([])
    expect(server.amounts).toEqual([amount(YESTERDAY, 100)])
    expect(await amountsOf('card')).toEqual([amount(YESTERDAY, 100)])
  })

  it('stops when another person signs in in the middle: the amount is not sent, nothing lands on the phone', async () => {
    await startOnAnalytics()
    const rename = await renameAndSaveWithRenameHeld()
    vi.mocked(workspaceApi.getSession).mockResolvedValue({ ...session, user: { ...session.user, id: 'user-b', displayName: 'Гость' }, currentSessionId: 'session-b' })
    await foreground()
    await waitFor(() => expect(screen.getByText('Вход истёк')).not.toBeNull())
    rename.release()

    await pause()
    expect(sentAmounts()).toEqual([])
    expect(server.amounts).toEqual([amount(YESTERDAY, 100)])
    expect(await phone()).toMatchObject({ places: [expect.objectContaining({ name: 'Карта', version: 1 })], placeAmounts: [amount(YESTERDAY, 100)] })
  })

  it('stops when the session changes in the middle, and the load of the new session lands', async () => {
    await startOnAnalytics()
    const rename = await renameAndSaveWithRenameHeld()
    zhenya.write('card', TODAY, 310)
    vi.mocked(workspaceApi.getSession).mockResolvedValue({ ...session, currentSessionId: 'session-b' })
    const late = hold('GET', '/bootstrap', 'after')
    await foreground()
    await late.arrived
    rename.release()
    await pause()
    late.release()

    await waitFor(() => expect(placeAmount('Новая')).toBe('310'))
    expect(sentAmounts()).toEqual([])
    expect(server.amounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 310)])
    await waitFor(async () => expect(await amountsOf('card')).toEqual([amount(YESTERDAY, 100), amount(TODAY, 310)]))
  })
})

/*
 * Ответ на сумму потерялся в 23:59, повтор — уже после полуночи. Повтор той же суммы идёт за её день: если первая попытка
 * дошла, вторая записи не добавит, и сумма не разъедется на два дня.
 */
describe('a lost save repeated after midnight', () => {
  it('goes on its own day: yesterday on the server, on the screen and on the phone', async () => {
    server.amounts = [amount('2026-12-11', 100)]
    vi.setSystemTime(new Date('2026-12-12T22:59:40.000Z')) // 23:59:40 по Белграду, 12 декабря
    await startOnAnalytics()
    const sheet = await openPlace('Карта')
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '222' } })
    hold('PUT', '/places/card/amounts/2026-12-12', 'lost')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))
    await waitFor(() => expect(within(sheet).getByRole('alert').textContent).toBe('Не удалось сохранить кошелёк. Проверьте связь и повторите.'))
    // Обрыв связи выключил правки мест; связь вернулась — проверка сервера снова их включает.
    await act(async () => { await workspaceApi.probeServer() })

    vi.setSystemTime(new Date('2026-12-12T23:00:10.000Z')) // 00:00:10, 13 декабря
    fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(requests.filter((line) => line.startsWith('PUT '))).toEqual(['PUT /places/card/amounts/2026-12-12', 'PUT /places/card/amounts/2026-12-12'])
    expect(server.amounts).toEqual([amount('2026-12-11', 100), amount(YESTERDAY, 222)])
    expect(placeAmount('Карта')).toBe('222')
    expect(plain(placeRow('Карта')?.querySelector('small')?.textContent)).toBe('вчера')
    await waitFor(async () => expect(await amountsOf('card')).toEqual([amount('2026-12-11', 100), amount(YESTERDAY, 222)]))
  })
})

it('три возврата на открытую «Аналитику» с теми же расходами и курсами не повторяют запросы отчётов', async () => {
  server.expenses = [otherExpense]
  await startOnAnalytics()
  const reports = () => requests.filter((line) => line === 'GET /analytics').length
  expect(reports()).toBe(2)
  for (let i = 1; i <= 3; i++) {
    vi.setSystemTime(new Date(MORNING.getTime() + i * 60_000))
    await foreground()
    await waitFor(() => expect(bootstrapRequests()).toBe(i + 1))
    await waitFor(async () => expect((await phone())?.serverTime).toBe(new Date().toISOString()))
    await pause()
    expect(reports()).toBe(2)
  }
  server.expenses = [{ ...otherExpense, amountMinor: 77_700 }]
  await foreground()
  await waitFor(() => expect(reports()).toBe(3))
})

it('после applied заменяет ответ без задержанной траты, повторяя только её период', async () => {
  server.expenses = [otherExpense]
  await startOnAnalytics()
  await goTo('Расход')
  const sync = hold('POST', '/sync', 'before')
  const reports = vi.spyOn(workspaceApi, 'getAnalytics')
  const total = () => plain(document.querySelector('.analytics-title h1')?.textContent)
  for (let i = 0; i < 3; i++) fireEvent.click(screen.getByRole('button', { name: '7' }))
  fireEvent.click(within(document.querySelector('.entry-view .main-categories')!).getByRole('button', { name: /Продукты/ }))
  fireEvent.click(screen.getByRole('button', { name: /^Сохранить 777/ }))
  await sync.arrived
  try {
    // Истекает только ожидание перед GET. POST ещё не дошёл до сервера.
    vi.useRealTimers()
    vi.useFakeTimers({ now: MORNING, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    fireEvent.click(screen.getByRole('button', { name: 'Аналитика' }))
    await act(async () => {})
    expect(total()).toBe('1 277')
    await act(async () => { await vi.advanceTimersByTimeAsync(workspaceApi.SEND_WAIT_MS + 1) })
    expect(total()).toBe('500')
    expect(reports).toHaveBeenCalledTimes(1)
  } finally {
    vi.useRealTimers()
    vi.useFakeTimers({ now: MORNING.getTime() + 7_000, toFake: ['Date'] })
    sync.release()
  }
  await waitFor(() => expect(server.expenses).toHaveLength(2))
  await waitFor(() => expect(total()).toBe('1 277'))
  expect(reports.mock.calls.map((call) => call.slice(1, 3))).toEqual([
    ['2026-12-07', TODAY], ['2026-12-07', TODAY],
  ])
  await goTo('Расход')
  await goTo('Аналитика')
  expect(total()).toBe('1 277')
  expect(reports).toHaveBeenCalledTimes(2)
})

// Ревью круга 4, блокер 7: загрузка ждала, пока уйдёт трата, а за это время Саша сохранил 222, а Женя — 310. Номер
// загрузка берёт, когда уходит сама — после траты, поэтому ложится с 310.
describe('a load that waited for an expense on its way', () => {
  it('lands with what the server has when it finally leaves, though a place save was confirmed while it waited', async () => {
    await seedPhone(snapshot())
    await start()
    await waitFor(() => expect(bootstrapRequests()).toBe(1))
    await pause()
    const sync = hold('POST', '/sync', 'before')
    fireEvent.click(screen.getByRole('button', { name: '1' }))
    fireEvent.click(within(document.querySelector('.entry-view .main-categories')!).getByRole('button', { name: /Продукты/ }))
    fireEvent.click(screen.getByRole('button', { name: /^Сохранить 1/ }))
    await sync.arrived
    await goTo('Аналитика')
    await foreground()
    await pause()
    // Загрузка ждёт трату и ещё не ушла.
    expect(bootstrapRequests()).toBe(1)
    await saveAmount('222')
    expect(server.amounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 222)])
    zhenya.write('card', TODAY, 310)
    sync.release()

    await waitFor(() => expect(placeAmount('Карта')).toBe('310'))
    await waitFor(async () => expect(await amountsOf('card')).toEqual([amount(YESTERDAY, 100), amount(TODAY, 310)]))
    expect(server.expenses).toHaveLength(1)
  })
})

/*
 * Ревью круга 4, блокер 6: две загрузки разошлись. Раньше ушедшая дошла до сервера позже и уже знает «Сейф» Жени, позже
 * ушедшая сформирована до него. Отсутствие в одной загрузке место не хоронит: следующая загрузка его возвращает.
 */
describe('a place missing from one of two overlapping loads', () => {
  it('comes back with the next load, on the screen and on the phone', async () => {
    // Трата, которую сервер не принял: её отмена загружает пространство отдельно от обычной загрузки.
    server.syncFails = true
    await seedPhone(snapshot())
    await start()
    await waitFor(() => expect(bootstrapRequests()).toBe(1))
    await pause()
    fireEvent.click(screen.getByRole('button', { name: '1' }))
    fireEvent.click(within(document.querySelector('.entry-view .main-categories')!).getByRole('button', { name: /Продукты/ }))
    fireEvent.click(screen.getByRole('button', { name: /^Сохранить 1/ }))
    await screen.findByRole('button', { name: /^Не отправлено: 1/ })
    await goTo('Аналитика')

    const early = hold('GET', '/bootstrap', 'before')
    await foreground()
    await early.arrived
    const late = hold('GET', '/bootstrap', 'after')
    fireEvent.click(screen.getByRole('button', { name: /^Не отправлено: 1/ }))
    const list = await screen.findByRole('dialog', { name: 'Не отправлено' })
    fireEvent.click(await within(list).findByRole('button', { name: 'Отменить' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Отменить изменение' }))
    await late.arrived
    zhenya.create('safe', 'Сейф', 800)
    early.release()
    await waitFor(() => expect(placeRow('Сейф')).toBeTruthy())
    late.release()

    await waitFor(() => expect(bootstrapRequests()).toBe(4))
    await waitFor(() => expect(placeAmount('Сейф')).toBe('800'))
    await waitFor(async () => expect((await phone())?.places?.map((item) => item.name)).toEqual(['Карта', 'Сейф']))
  })
})

// Ревью круга 3, блокер 9: сервер отказал (400) — ничего не записано, и снимок, который был в пути, ложится.
describe('a place change the server refused', () => {
  it('does not hold back a fresh snapshot that was on its way', async () => {
    await startOnAnalytics()
    zhenya.write('card', TODAY, 310)
    const late = hold('GET', '/bootstrap', 'after')
    await foreground()
    await late.arrived
    fireEvent.click(screen.getByRole('button', { name: 'Добавить кошелёк' }))
    const sheet = await screen.findByRole('dialog', { name: 'Новый кошелёк' })
    fireEvent.change(field(sheet, 'Название'), { target: { value: 'Касса​' } })
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '50' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' }))
    await waitFor(() => expect(within(sheet).getByRole('alert')).not.toBeNull())
    expect(server.places).toHaveLength(1)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Закрыть' }))
    fireEvent.click(within(screen.getByRole('alertdialog', { name: 'Выйти без сохранения?' })).getByRole('button', { name: 'Выйти' }))
    late.release()

    await waitFor(() => expect(placeAmount('Карта')).toBe('310'))
    await waitFor(async () => expect((await phone())?.placeAmounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 310)]))
  })
})

/*
 * Ответ на сохранение суммы потерялся, а сервер её записал. Снимок, ушедший раньше этого сохранения, несёт 310 Жени,
 * которые сумма Саши уже заменила: он не ложится, а повтор Саши записывает ту же сумму ещё раз.
 */
describe('a saved amount whose answer was lost', () => {
  it('is not overridden by a snapshot that left before it, and the repeat writes it once', async () => {
    await startOnAnalytics()
    zhenya.write('card', TODAY, 310)
    const late = hold('GET', '/bootstrap', 'after')
    await foreground()
    await late.arrived
    const sheet = await openPlace('Карта')
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '222' } })
    hold('PUT', '/places/card/amounts/2026-12-13', 'lost')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))
    await waitFor(() => expect(within(sheet).getByRole('alert').textContent).toBe('Не удалось сохранить кошелёк. Проверьте связь и повторите.'))
    expect(server.amounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 222)])
    late.release()
    await pause()
    expect(placeAmount('Карта')).toBe('100')

    fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(server.amounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 222)])
    expect(placeAmount('Карта')).toBe('222')
    await waitFor(async () => expect((await phone())?.placeAmounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 222)]))
  })
})

// Ревью круга 3, блокер 5: ответ сервера пришёл, когда телефон уже получил загрузку, ушедшую после отправки, — он не
// ложится (тот же порядок номеров, что у загрузок).
describe('a late answer', () => {
  it('to a saved amount does not replace what the phone got from a load sent after it', async () => {
    await startOnAnalytics()
    const sheet = await openPlace('Карта')
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '222' } })
    const answer = hold('PUT', '/places/card/amounts/2026-12-13', 'after')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))
    await answer.arrived
    zhenya.write('card', TODAY, 310)
    await foreground()
    await waitFor(() => expect(placeAmount('Карта')).toBe('310'))
    answer.release()

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(placeAmount('Карта')).toBe('310')
    expect(server.amounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 310)])
    await waitFor(async () => expect(await amountsOf('card')).toEqual([amount(YESTERDAY, 100), amount(TODAY, 310)]))
  })

  it('to a new place keeps what the phone got from a load sent after it: the other member’s name and amount', async () => {
    await startOnAnalytics()
    fireEvent.click(screen.getByRole('button', { name: 'Добавить кошелёк' }))
    const sheet = await screen.findByRole('dialog', { name: 'Новый кошелёк' })
    fireEvent.change(field(sheet, 'Название'), { target: { value: 'Сейф' } })
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '800' } })
    const answer = hold('POST', '/places', 'after')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' }))
    await answer.arrived
    const id = server.places.find((item) => item.name === 'Сейф')!.id
    zhenya.rename(id, 'Общая'); zhenya.write(id, TODAY, 900)
    await foreground()
    await waitFor(() => expect(placeAmount('Общая')).toBe('900'))
    answer.release()

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Новый кошелёк' })).toBeNull())
    expect(placeRow('Сейф')).toBeUndefined()
    expect(placeAmount('Общая')).toBe('900')
    await waitFor(async () => expect(await amountsOf(id)).toEqual([{ placeId: id, day: TODAY, amountMinor: 90_000, scale: 2 }]))
  })

  // Ревью круга 5, ограничение 2: ответ на создание кладёт место, которого на телефоне нет, даже если после отправки
  // уже легла загрузка. Удалённым место считается только по слову сервера (свой DELETE или 404), а не по загрузке без
  // него: место видно, пока следующая загрузка его не уберёт.
  it('to a new place brings it though a load sent after it no longer has it: only the server’s word deletes a place, the next load takes it away', async () => {
    await startOnAnalytics()
    fireEvent.click(screen.getByRole('button', { name: 'Добавить кошелёк' }))
    const sheet = await screen.findByRole('dialog', { name: 'Новый кошелёк' })
    fireEvent.change(field(sheet, 'Название'), { target: { value: 'Сейф' } })
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '800' } })
    const answer = hold('POST', '/places', 'after')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' }))
    await answer.arrived
    await foreground()
    await waitFor(() => expect(placeRow('Сейф')).toBeTruthy())
    zhenya.remove(server.places.find((item) => item.name === 'Сейф')!.id)
    await foreground()
    await waitFor(() => expect(placeRow('Сейф')).toBeUndefined())
    answer.release()

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Новый кошелёк' })).toBeNull())
    await waitFor(() => expect(placeRow('Сейф')).toBeTruthy())
    await waitFor(async () => expect((await phone())?.places?.map((item) => item.name)).toEqual(['Карта', 'Сейф']))
    await foreground()
    await waitFor(() => expect(placeRow('Сейф')).toBeUndefined())
    await waitFor(async () => expect((await phone())?.places?.map((item) => item.name)).toEqual(['Карта']))
  })

  // Ревью круга 5, ограничение 2: создание ещё не дошло до сервера, а загрузка без нового места уже легла. Ответ кладёт
  // место — иначе человек его не увидит и заведёт второй раз.
  //
  // Ревью круга 6, замечание 10: что загрузка легла, видно по экрану — по другому месту из неё же (Женя обновил «Карту»
  // со 100 на 333). Трата из загрузки в копии телефона — не признак: копия пишется раньше, чем места ложатся на экран.
  it('to a new place puts it on the screen and the phone though a load without it landed after the place was sent', async () => {
    await startOnAnalytics()
    const sheet = await openNewPlace()
    fireEvent.change(field(sheet, 'Название'), { target: { value: 'Сейф' } })
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '800' } })
    const create = hold('POST', '/places', 'before')
    press(sheet, 'Добавить')
    await create.arrived
    zhenya.write('card', TODAY, 333)
    expect(placeAmount('Карта')).toBe('100')
    await foreground()
    await waitFor(() => expect(placeAmount('Карта')).toBe('333'))
    expect(placeRow('Сейф')).toBeUndefined()
    create.release()

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(placeAmount('Сейф')).toBe('800'))
    expect(placeAmount('Карта')).toBe('333')
    await waitFor(async () => expect((await phone())?.places?.map((item) => item.name)).toEqual(['Карта', 'Сейф']))
    expect(await amountsOf(idOf('Сейф'))).toEqual([minor(idOf('Сейф'), TODAY, 800)])
    await waitFor(async () => expect(await amountsOf('card')).toEqual([amount(YESTERDAY, 100), amount(TODAY, 333)]))
  })
})

// Ревью круга 5, блокер 5: подтверждённая правка — с номером отправки; её поздний ответ более свежую загрузку не
// перекрывает.
describe('a late answer to a saved amount', () => {
  it('does not hold back a load that left after the one that landed: the newest amount reaches the screen and the phone', async () => {
    await startOnAnalytics()
    const sheet = await openPlace('Карта')
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '222' } })
    const answer = hold('PUT', '/places/card/amounts/2026-12-13', 'after')
    press(sheet, 'Сохранить')
    await answer.arrived
    zhenya.write('card', TODAY, 310)
    await foreground()
    await waitFor(() => expect(placeAmount('Карта')).toBe('310'))
    zhenya.write('card', TODAY, 400)
    const late = hold('GET', '/bootstrap', 'after')
    await foreground()
    await late.arrived
    answer.release()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(placeAmount('Карта')).toBe('310')
    late.release()

    await waitFor(() => expect(placeAmount('Карта')).toBe('400'))
    await waitFor(async () => expect(await amountsOf('card')).toEqual([amount(YESTERDAY, 100), amount(TODAY, 400)]))
    expect(server.amounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 400)])
  })
})

/*
 * Ревью круга 5, блокер 4 и замечание 9: каждый ответ сразу становится основой шторки места. Сохранённое название
 * больше не отправляется, конфликт названия держит черновик и новую версию, что бы ни случилось с суммой, а говорит о
 * месте, которое на экране после всех ожиданий.
 */
describe('a place sheet whose save went through only partly', () => {
  it('takes a saved name as its base at once: the amount is lost, and changing the name back sends it again', async () => {
    await startOnAnalytics()
    const sheet = await openPlace('Карта')
    fireEvent.change(field(sheet, 'Название'), { target: { value: 'Новая' } })
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '222' } })
    hold('PUT', '/places/card/amounts/2026-12-13', 'lost')
    press(sheet, 'Сохранить')
    await waitFor(() => expect(alertOf(sheet)).toBe('Не удалось сохранить кошелёк. Проверьте связь и повторите.'))
    await reconnect()
    expect(serverPlace('card')).toEqual([['Новая', 2, false]])
    expect(valueOf(sheet, 'Название')).toBe('Новая')

    fireEvent.change(field(sheet, 'Название'), { target: { value: 'Карта' } })
    press(sheet, 'Сохранить')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(renames()).toEqual([{ name: 'Новая', version: 1 }, { name: 'Карта', version: 2 }])
    expect(serverPlace('card')).toEqual([['Карта', 3, false]])
    expect(server.amounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 222)])
    expect(placeAmount('Карта')).toBe('222')
    await waitFor(async () => expect(await phone()).toMatchObject({ places: [expect.objectContaining({ name: 'Карта', version: 3 })], placeAmounts: [amount(YESTERDAY, 100), amount(TODAY, 222)] }))
  })

  it('keeps the draft and the new version after a name conflict though the amount was lost: the next press settles the name at once', async () => {
    await startOnAnalytics()
    const sheet = await openPlace('Карта')
    zhenya.rename('card', 'Общая')
    fireEvent.change(field(sheet, 'Название'), { target: { value: 'Новая' } })
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '222' } })
    hold('PUT', '/places/card/amounts/2026-12-13', 'lost')
    press(sheet, 'Сохранить')
    await waitFor(() => expect(alertOf(sheet)).toBe('Не удалось сохранить кошелёк. Проверьте связь и повторите. Название уже меняли на другом устройстве, сейчас — «Общая». «Сохранить» ещё раз оставит ваше.'))
    await reconnect()
    expect(valueOf(sheet, 'Название')).toBe('Новая')

    press(sheet, 'Сохранить')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(renames()).toEqual([{ name: 'Новая', version: 1 }, { name: 'Новая', version: 2 }])
    expect(serverPlace('card')).toEqual([['Новая', 3, false]])
    expect(placeChanges().filter((line) => line.startsWith('PUT '))).toHaveLength(2)
    expect(server.amounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 222)])
    await waitFor(async () => expect(await phone()).toMatchObject({ places: [expect.objectContaining({ name: 'Новая', version: 3 })], placeAmounts: [amount(YESTERDAY, 100), amount(TODAY, 222)] }))
  })

  it('names the place shown after all waits in the conflict: a rename that came while the amount was on its way', async () => {
    await startOnAnalytics()
    const sheet = await openPlace('Карта')
    zhenya.rename('card', 'Общая')
    fireEvent.change(field(sheet, 'Название'), { target: { value: 'Новая' } })
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '222' } })
    const answer = hold('PUT', '/places/card/amounts/2026-12-13', 'after')
    press(sheet, 'Сохранить')
    await answer.arrived
    zhenya.rename('card', 'Запас')
    await foreground()
    await waitFor(() => expect(plain(sheet.querySelector('h2')?.textContent)).toBe('Запас'))
    answer.release()
    await waitFor(() => expect(alertOf(sheet)).toBe('Сумма сохранена. Название уже меняли на другом устройстве, сейчас — «Запас». «Сохранить» ещё раз оставит ваше.'))

    press(sheet, 'Сохранить')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(renames()).toEqual([{ name: 'Новая', version: 1 }, { name: 'Новая', version: 3 }])
    expect(serverPlace('card')).toEqual([['Новая', 4, false]])
    expect(placeRow('Новая')).toBeTruthy()
  })
})

/*
 * Ревью круга 5, блокеры 1–3, 6, 7: ответ на создание потерялся, человек что-то поправил и нажал «Добавить» ещё раз.
 * Сервер отвечает 409 тем, что сохранено: место ложится по общему порядку, а шторка становится обычной шторкой этого
 * места с тем, что человек поменял, и строкой о том, что место уже было. Ничего не уходит до следующего нажатия, дальше
 * всё — обычные правки места.
 */
describe('a place added again with other fields after its answer was lost', () => {
  it('becomes the sheet of the saved place; a lost answer to the next edit is repeated, and going back to the first amount sends it too', async () => {
    await startOnAnalytics()
    const { sheet, id } = await addLost('Сейф', 800)
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '875' } })
    press(sheet, 'Добавить')
    const placeSheet = await screen.findByRole('dialog', { name: 'Сейф' })
    expect(alertOf(placeSheet)).toBe(ADDED)
    expect(valueOf(placeSheet, 'Сколько сейчас')).toBe('875')
    await pause()
    expect(placeChanges()).toEqual(['POST /places', 'POST /places'])
    expect(placeAmount('Сейф')).toBe('800')

    hold('PUT', `/places/${id}/amounts/${TODAY}`, 'lost')
    press(placeSheet, 'Сохранить')
    await waitFor(() => expect(alertOf(placeSheet)).toBe('Не удалось сохранить кошелёк. Проверьте связь и повторите.'))
    await reconnect()
    expect(serverAmounts(id)).toEqual([minor(id, TODAY, 875)])

    fireEvent.change(field(placeSheet, 'Сколько сейчас'), { target: { value: '800' } })
    press(placeSheet, 'Сохранить')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(placeChanges()).toEqual(['POST /places', 'POST /places', `PUT /places/${id}/amounts/${TODAY}`, `PUT /places/${id}/amounts/${TODAY}`])
    expect(serverAmounts(id)).toEqual([minor(id, TODAY, 800)])
    expect(placeAmount('Сейф')).toBe('800')
    await waitFor(async () => expect(await amountsOf(id)).toEqual([minor(id, TODAY, 800)]))
  })

  // Записать место могла только первая дошедшая попытка: повтор с другими полями сервер не пишет. Ответ и на второй
  // повтор потерялся — телефон не знает, что тот ничего не записал. Сохранённое совпадает с первой попыткой: сумма,
  // поменянная после неё, не сохранена и переходит в шторку места.
  it('carries the amount typed after the attempt that wrote the place, though the answer to the next attempt was lost too', async () => {
    await startOnAnalytics()
    const { sheet, id } = await addLost('Сейф', 800)
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '875' } })
    hold('POST', '/places', 'lost')
    press(sheet, 'Добавить')
    await waitFor(() => expect(alertOf(sheet)).toBe('Не удалось добавить кошелёк. Проверьте связь и повторите.'))
    await reconnect()
    expect(serverAmounts(id)).toEqual([minor(id, TODAY, 800)])

    press(sheet, 'Добавить')
    const placeSheet = await screen.findByRole('dialog', { name: 'Сейф' })
    expect(alertOf(placeSheet)).toBe(ADDED)
    expect(valueOf(placeSheet, 'Сколько сейчас')).toBe('875')
    press(placeSheet, 'Сохранить')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(placeChanges()).toEqual(['POST /places', 'POST /places', 'POST /places', `PUT /places/${id}/amounts/${TODAY}`])
    expect(serverAmounts(id)).toEqual([minor(id, TODAY, 875)])
    expect(placeAmount('Сейф')).toBe('875')
    await waitFor(async () => expect(await amountsOf(id)).toEqual([minor(id, TODAY, 875)]))
  })

  // Повтор суммы, которая уже уходила, — с её днём, даже если между ними была другая попытка: тогда это тот же запрос,
  // что записал место, и сервер его узнаёт.
  it('repeats the first amount with its day after two lost answers and midnight, and the server knows the request', async () => {
    server.amounts = [amount('2026-12-11', 100)]
    vi.setSystemTime(new Date('2026-12-12T22:59:30.000Z')) // 23:59:30 по Белграду, 12 декабря
    await startOnAnalytics()
    const { sheet, id } = await addLost('Сейф', 800)
    vi.setSystemTime(new Date('2026-12-12T23:00:20.000Z')) // 00:00:20, 13 декабря
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '875' } })
    hold('POST', '/places', 'lost')
    press(sheet, 'Добавить')
    await waitFor(() => expect(alertOf(sheet)).toBe('Не удалось добавить кошелёк. Проверьте связь и повторите.'))
    await reconnect()

    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '800' } })
    press(sheet, 'Добавить')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(sentBodies.filter((item) => item.line === 'POST /places').map((item) => item.body?.day)).toEqual([YESTERDAY, TODAY, YESTERDAY])
    expect(serverAmounts(id)).toEqual([minor(id, YESTERDAY, 800)])
    expect(placeAmount('Сейф')).toBe('800')
    await waitFor(async () => expect(await amountsOf(id)).toEqual([minor(id, YESTERDAY, 800)]))
  })

  it('keeps the day of an amount already sent when only the name changes after midnight', async () => {
    server.amounts = [amount('2026-12-11', 100)]
    vi.setSystemTime(new Date('2026-12-12T22:59:30.000Z')) // 23:59:30 по Белграду, 12 декабря
    await startOnAnalytics()
    const { sheet, id } = await addLost('Сейф', 800)
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '875' } })
    press(sheet, 'Добавить')
    const placeSheet = await screen.findByRole('dialog', { name: 'Сейф' })
    hold('PUT', `/places/${id}/amounts/${YESTERDAY}`, 'lost')
    press(placeSheet, 'Сохранить')
    await waitFor(() => expect(alertOf(placeSheet)).toBe('Не удалось сохранить кошелёк. Проверьте связь и повторите.'))
    await reconnect()

    vi.setSystemTime(new Date('2026-12-12T23:00:20.000Z')) // 00:00:20, 13 декабря
    fireEvent.change(field(placeSheet, 'Название'), { target: { value: 'Сейф общий' } })
    press(placeSheet, 'Сохранить')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(placeChanges().filter((line) => line.startsWith('PUT '))).toEqual([`PUT /places/${id}/amounts/${YESTERDAY}`, `PUT /places/${id}/amounts/${YESTERDAY}`])
    expect(serverAmounts(id)).toEqual([minor(id, YESTERDAY, 875)])
    expect(serverPlace(id)).toEqual([['Сейф общий', 2, false]])
    expect(placeAmount('Сейф общий')).toBe('875')
    expect(plain(placeRow('Сейф общий')?.querySelector('small')?.textContent)).toBe('вчера')
    await waitFor(async () => expect(await amountsOf(id)).toEqual([minor(id, YESTERDAY, 875)]))
  })

  it('sends the name with the version it showed: a rename between the requests brings a new conflict, and a saved amount is not sent again', async () => {
    await startOnAnalytics()
    const { sheet, id } = await addLost('Сейф', 800)
    fireEvent.change(field(sheet, 'Название'), { target: { value: 'Новая' } })
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '875' } })
    // Ответ 409 сформирован с версией 1, а пока он в пути, Женя переименовывает место.
    const conflict = hold('POST', '/places', 'after')
    press(sheet, 'Добавить')
    await conflict.arrived
    zhenya.rename(id, 'Общая')
    conflict.release()
    const placeSheet = await screen.findByRole('dialog', { name: 'Сейф' })
    expect([valueOf(placeSheet, 'Название'), valueOf(placeSheet, 'Сколько сейчас')]).toEqual(['Новая', '875'])

    press(placeSheet, 'Сохранить')
    await waitFor(() => expect(alertOf(placeSheet)).toBe('Сумма сохранена. Название уже меняли на другом устройстве, сейчас — «Общая». «Сохранить» ещё раз оставит ваше.'))
    expect(serverAmounts(id)).toEqual([minor(id, TODAY, 875)])
    // Женя переименовывает ещё раз — телефон этого не знает. Саша правит сумму и подтверждает своё название.
    zhenya.rename(id, 'Запас')
    fireEvent.change(field(placeSheet, 'Сколько сейчас'), { target: { value: '800' } })
    press(placeSheet, 'Сохранить')
    await waitFor(() => expect(alertOf(placeSheet)).toBe('Сумма сохранена. Название уже меняли на другом устройстве, сейчас — «Запас». «Сохранить» ещё раз оставит ваше.'))
    expect(renames()).toEqual([{ name: 'Новая', version: 1 }, { name: 'Новая', version: 2 }])
    expect(serverPlace(id)).toEqual([['Запас', 3, false]])
    expect(serverAmounts(id)).toEqual([minor(id, TODAY, 800)])

    press(placeSheet, 'Сохранить')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(renames()).toEqual([{ name: 'Новая', version: 1 }, { name: 'Новая', version: 2 }, { name: 'Новая', version: 3 }])
    expect(placeChanges().filter((line) => line.startsWith('PUT '))).toHaveLength(2)
    expect(serverPlace(id)).toEqual([['Новая', 4, false]])
    expect(placeAmount('Новая')).toBe('800')
    await waitFor(async () => expect((await phone())?.places?.find((item) => item.id === id)).toMatchObject({ name: 'Новая', version: 4 }))
  })

  it('takes the place off the screen and the phone when it was deleted between the requests, and the sheet says so', async () => {
    await startOnAnalytics()
    const { sheet, id } = await addLost('Сейф', 800)
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '875' } })
    // Ответ 409 сформирован с живым местом, а пока он в пути, Женя место удаляет.
    const conflict = hold('POST', '/places', 'after')
    press(sheet, 'Добавить')
    await conflict.arrived
    zhenya.remove(id)
    conflict.release()
    const placeSheet = await screen.findByRole('dialog', { name: 'Сейф' })
    expect(placeAmount('Сейф')).toBe('800')

    press(placeSheet, 'Сохранить')
    await waitFor(() => expect(alertOf(placeSheet)).toBe('Кошелёк уже удалён.'))
    expect(placeRow('Сейф')).toBeUndefined()
    expect(plain(document.querySelector('.analytics .money-total')?.textContent)).toBe('100 RSD')
    await waitFor(async () => expect((await phone())?.places?.map((item) => item.name)).toEqual(['Карта']))
    expect(await amountsOf(id)).toEqual([])
    expect(serverAmounts(id)).toEqual([minor(id, TODAY, 800)])
  })

  it('is not rolled back by a load that left before the retry: the place keeps what the conflict brought', async () => {
    await startOnAnalytics()
    const { sheet, id } = await addLost('Сейф', 800)
    // Загрузка сформирована с «Сейфом» и 800 и задержана; потом Женя записывает 900 и переименовывает место.
    server.expenses = [otherExpense]
    const late = hold('GET', '/bootstrap', 'after')
    await foreground()
    await late.arrived
    zhenya.write(id, TODAY, 900)
    zhenya.rename(id, 'Общая')
    fireEvent.change(field(sheet, 'Название'), { target: { value: 'Общая' } })
    press(sheet, 'Добавить')
    const placeSheet = await screen.findByRole('dialog', { name: 'Общая' })
    expect(alertOf(placeSheet)).toBe(ADDED)
    expect([valueOf(placeSheet, 'Название'), valueOf(placeSheet, 'Сколько сейчас')]).toEqual(['Общая', '900'])
    expect(placeAmount('Общая')).toBe('900')
    late.release()

    // Загрузка легла: трата из неё уже в копии телефона, а место осталось с тем, что принёс 409.
    await waitFor(async () => expect((await phone())?.expenses.map((item) => item.id)).toEqual(['other']))
    await pause()
    expect(placeAmount('Общая')).toBe('900')
    expect(await amountsOf(id)).toEqual([minor(id, TODAY, 900)])
    // Поправлять нечего: «Сохранить» ничего не отправляет.
    press(placeSheet, 'Сохранить')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(placeChanges()).toEqual(['POST /places', 'POST /places'])
  })
})

/*
 * Ревью круга 3, блокер 8: 12 декабря кошелёк добавлен с 800, ответ потерялся; 13-го Женя записал 900, и сервер узнал
 * повтор. Место ложится сразу с тем, что подтвердил сервер, — последней суммой; всю историю приносит следующая загрузка.
 * Копия телефона идёт за экраном и без связи читается так же.
 */
describe('a place added again after its answer was lost', () => {
  it('lands at once with what the server confirmed, its whole history comes with the next load and reads the same without a connection', async () => {
    vi.setSystemTime(new Date('2026-12-12T09:00:00.000Z'))
    await startOnAnalytics()
    fireEvent.click(screen.getByRole('button', { name: 'Добавить кошелёк' }))
    const sheet = await screen.findByRole('dialog', { name: 'Новый кошелёк' })
    fireEvent.change(field(sheet, 'Название'), { target: { value: 'Копилка' } })
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '800' } })
    hold('POST', '/places', 'lost')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' }))
    await waitFor(() => expect(within(sheet).getByRole('alert').textContent).toBe('Не удалось добавить кошелёк. Проверьте связь и повторите.'))
    const id = server.places.find((item) => item.name === 'Копилка')!.id
    await act(async () => { await workspaceApi.probeServer() })

    vi.setSystemTime(MORNING)
    zhenya.write(id, TODAY, 900)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Новый кошелёк' })).toBeNull())
    expect(placeAmount('Копилка')).toBe('900')
    await waitFor(async () => expect(await amountsOf(id)).toEqual([{ placeId: id, day: TODAY, amountMinor: 90_000, scale: 2 }]))
    let placeSheet = await openPlace('Копилка')
    expect(historyOf(placeSheet)).toEqual(['13 декабря900 RSD'])
    fireEvent.click(within(placeSheet).getByRole('button', { name: 'Закрыть' }))

    await foreground()
    const both = [{ placeId: id, day: YESTERDAY, amountMinor: 80_000, scale: 2 }, { placeId: id, day: TODAY, amountMinor: 90_000, scale: 2 }]
    await waitFor(async () => expect(await amountsOf(id)).toEqual(both))
    const history = ['13 декабря900 RSD▲ 100', '12 декабря800 RSD']
    placeSheet = await openPlace('Копилка')
    expect(historyOf(placeSheet)).toEqual(history)

    // Приложение открыто заново без связи: всё — с телефона.
    cleanup()
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Load failed') }))
    await start()
    await goTo('Аналитика')
    expect(historyOf(await openPlace('Копилка'))).toEqual(history)
  })
})

/*
 * «Деньги» ждут первого места (08-places.md, механизм ждущих блоков — screen-blocks.ts). У того, кто про карточку не
 * решал, она встаёт сама, первой, когда в пространстве появилось живое место; «＋» на пунктире и «−» — решения насовсем.
 * Раскладка аккаунта лежит на сервере этого файла: что телефон прислал, то вернёт следующая сессия. Саша и Женя открывают
 * приложение по очереди; правки участника, которого сейчас нет в приложении, идут прямо в сервер.
 */
describe('«Деньги» waiting for the first place', () => {
  const sasha: AuthenticatedSession = { ...session, user: { ...session.user, displayName: 'Саша' }, settings: {} }
  const zhenyaApp: AuthenticatedSession = { ...session, user: { ...session.user, id: 'user-b', displayName: 'Женя' }, currentSessionId: 'session-b', settings: {} }
  const other = zhenya
  const putWithPlus = { shown: ['money', 'trend', 'categories', 'tags', 'weekdays'], hidden: ['pace', 'top', 'calendar', 'incomes', 'money-months', 'year', 'split'] }
  // Этот же литерал проверяет настоящий сервер: server/test/settings.test.ts.
  const stoodBySelfAndSmall = { shown: ['money', 'trend', 'categories', 'tags', 'weekdays'], hidden: ['pace', 'top', 'calendar', 'incomes', 'money-months', 'year', 'split'], small: ['money'], waiting: ['money'] }
  const layoutSaves = (who: AuthenticatedSession) => server.accountSaves.filter((save) => save.userId === who.user.id).map((save) => save.settings)
  const moneyCard = () => document.querySelector<HTMLElement>('.analytics-cards > .money-card')
  const firstCard = () => document.querySelector('.analytics-cards')?.firstElementChild ?? null

  /** Человек открывает приложение на «Аналитике»; сессия приносит его раскладку с сервера. */
  async function open(who: AuthenticatedSession) {
    vi.spyOn(workspaceApi, 'getSession').mockImplementation(async () => ({ ...who, settings: structuredClone(server.accounts.get(who.user.id) ?? {}) }))
    const loads = bootstrapRequests()
    await start()
    await goTo('Аналитика')
    await waitFor(() => expect(bootstrapRequests()).toBeGreaterThan(loads))
    await waitFor(() => expect(document.querySelector('.analytics-cards')).not.toBeNull())
    await pause()
  }

  /** У каждого свой телефон: приложение закрыто, память телефона (кто входил, кэш, очереди) — чистая. */
  async function otherPhone() {
    cleanup()
    workspaceApi.setSessionContext(null)
    localStorage.clear()
    await workspaceOffline.waitForWorkspaceOfflineWrites()
    await deleteDatabase()
  }

  /** Возврат в приложение: сессия и пространство загружены заново и легли. */
  async function backToApp() {
    const loads = bootstrapRequests()
    await foreground()
    await waitFor(() => expect(bootstrapRequests()).toBeGreaterThan(loads))
    await pause()
  }

  async function arrange(change: () => void) {
    fireEvent.click(await screen.findByRole('button', { name: 'Настроить экран' }))
    change()
    fireEvent.click(screen.getByRole('button', { name: 'Готово' }))
  }

  /** Настройка уходит в аккаунт с задержкой: ждём, пока сервер получит столько сохранений этого человека. */
  const savesOf = (who: AuthenticatedSession, count: number) => waitFor(() => expect(layoutSaves(who)).toHaveLength(count))

  it('Саша ставит её «＋» и добавляет первый кошелёк — у Жени, которая про неё не решала, карточка встаёт сама', async () => {
    server.places = []; server.amounts = []
    await open(zhenyaApp)
    expect(moneyCard()).toBeNull()
    await otherPhone()

    await open(sasha)
    expect(moneyCard()).toBeNull()
    await arrange(() => fireEvent.click(screen.getByRole('button', { name: 'Вернуть «Деньги»' })))
    fireEvent.click(await screen.findByRole('button', { name: 'Добавить первый кошелёк' }))
    const sheet = await screen.findByRole('dialog', { name: 'Новый кошелёк' })
    fireEvent.change(field(sheet, 'Название'), { target: { value: 'Наличные' } })
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '800' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' }))
    await waitFor(() => expect(placeAmount('Наличные')).toBe('800'))
    // «＋» — решение: карточка сохранена стоящей, а не ждущей.
    await savesOf(sasha, 1)
    expect(layoutSaves(sasha)).toEqual([{ analyticsBlocks: putWithPlus }])
    await otherPhone()

    // Женя снова открывает приложение: место есть — карточка стоит сама, первой. Женя ничего не решала, и в её аккаунт
    // ничего не записано.
    await open(zhenyaApp)
    await waitFor(() => expect(firstCard()).toBe(moneyCard()))
    expect(placeAmount('Наличные')).toBe('800')
    await pause(450)
    expect(layoutSaves(zhenyaApp)).toEqual([])
  })

  it('does not come back after «−», even while there are places and new ones appear; only «＋» returns it', async () => {
    await open(sasha)
    expect(firstCard()).toBe(moneyCard())
    expect(placeAmount('Карта')).toBe('100')
    await arrange(() => fireEvent.click(screen.getByRole('button', { name: 'Убрать «Деньги»' })))
    expect(moneyCard()).toBeNull()
    await savesOf(sasha, 1)
    expect(layoutSaves(sasha)).toEqual([{ analyticsBlocks: { shown: ['trend', 'categories', 'tags', 'weekdays'], hidden: ['money', 'pace', 'top', 'calendar', 'incomes', 'money-months', 'year', 'split'] } }])

    // Второй участник добавляет ещё место; Саша возвращается в приложение, потом открывает его заново.
    other.create('safe', 'Сейф', 500)
    await backToApp()
    expect(moneyCard()).toBeNull()
    cleanup()
    await open(sasha)
    expect(moneyCard()).toBeNull()

    await arrange(() => fireEvent.click(screen.getByRole('button', { name: 'Вернуть «Деньги»' })))
    expect(firstCard()).toBe(moneyCard())
    expect(placeAmount('Сейф')).toBe('500')
    await savesOf(sasha, 2)
    expect(layoutSaves(sasha)[1]).toEqual({ analyticsBlocks: putWithPlus })
  })

  it('waits dashed in a workspace without places: the analytics looks as before and nothing is saved; «＋» puts the empty card', async () => {
    server.places = []; server.amounts = []
    await open(sasha)
    expect(moneyCard()).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: 'Настроить экран' }))
    const slot = screen.getByRole('button', { name: 'Вернуть «Деньги»' })
    expect(slot.textContent).toBe('Деньгигде сколько лежит')
    expect(slot.className).toBe('edit-slot edit-card')
    await pause(450)
    expect(layoutSaves(sasha)).toEqual([])

    fireEvent.click(slot)
    fireEvent.click(screen.getByRole('button', { name: 'Готово' }))
    const empty = moneyCard()!
    expect(firstCard()).toBe(empty)
    expect(plain(empty.querySelector('.money-empty')?.textContent)).toBe('Добавьте кошельки и обновляйте суммы, когда захотите. Траты их не трогают.')
    expect(within(empty).getByRole('button', { name: 'Добавить первый кошелёк' })).not.toBeNull()
    await savesOf(sasha, 1)
    expect(layoutSaves(sasha)).toEqual([{ analyticsBlocks: putWithPlus }])
    // Решение помнится: после возврата в приложение пустая карточка на месте.
    await backToApp()
    expect(within(moneyCard()!).getByRole('button', { name: 'Добавить первый кошелёк' })).not.toBeNull()
  })

  it('stands up by itself in an open app once the first place appears; a layout saved then keeps it waiting and passes the server check', async () => {
    server.places = []; server.amounts = []
    await open(zhenyaApp)
    expect(moneyCard()).toBeNull()
    // Саша добавляет первый кошелёк, Женя возвращается в приложение.
    other.create('cash', 'Наличные', 800)
    await backToApp()
    await waitFor(() => expect(firstCard()).toBe(moneyCard()))
    expect(placeAmount('Наличные')).toBe('800')

    // Женя делает карточку маленькой: раскладка запоминает её место и размер, но карточка по-прежнему ждёт — её не ставили.
    await arrange(() => fireEvent.click(screen.getByRole('button', { name: 'Размер «Деньги»: большая, сделать маленькой' })))
    await savesOf(zhenyaApp, 1)
    expect(layoutSaves(zhenyaApp)).toEqual([{ analyticsBlocks: stoodBySelfAndSmall }])
    expect(firstCard()?.className).toBe('chart-card small money-card')

    // Место удалили — показывать нечего, и карточка снова ждёт; с новым местом встаёт на своё место, маленькой.
    other.remove('cash')
    await backToApp()
    expect(document.querySelector('.money-card')).toBeNull()
    other.create('safe', 'Сейф', 500)
    await backToApp()
    await waitFor(() => expect(firstCard()?.className).toBe('chart-card small money-card'))
    expect(layoutSaves(zhenyaApp)).toHaveLength(1)
  })

  // Ревью круга 5, замечание 8: карточка сама уходит в пунктир — пропало последнее место. Открытая шторка остаётся с тем,
  // что в неё ввели; сам человек карточку не убирал.
  it('keeps an open «Новый кошелёк» with what was typed when the card goes back to waiting by itself', async () => {
    await open(sasha)
    expect(firstCard()).toBe(moneyCard())
    fireEvent.click(within(moneyCard()!).getByRole('button', { name: 'Добавить кошелёк' }))
    const sheet = await screen.findByRole('dialog', { name: 'Новый кошелёк' })
    fireEvent.change(field(sheet, 'Название'), { target: { value: 'Сейф' } })
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '800' } })
    other.remove('card')
    await backToApp()
    expect(moneyCard()).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Новый кошелёк' })).toBe(sheet)
    expect([valueOf(sheet, 'Название'), valueOf(sheet, 'Сколько сейчас')]).toEqual(['Сейф', '800'])

    press(sheet, 'Добавить')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(firstCard()).toBe(moneyCard()))
    expect(placeAmount('Сейф')).toBe('800')
    expect(server.places.filter((item) => !item.archivedAt).map((item) => item.name)).toEqual(['Сейф'])
    await pause(450)
    expect(layoutSaves(sasha)).toEqual([])
  })

  it('keeps the sheet of the last place with «Кошелёк уже удалён» when it is deleted elsewhere and the card goes back to waiting', async () => {
    await open(sasha)
    const sheet = await openPlace('Карта')
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '222' } })
    other.remove('card')
    await backToApp()
    expect(moneyCard()).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Карта' })).toBe(sheet)
    expect(alertOf(sheet)).toBe('Кошелёк уже удалён.')
    expect((within(sheet).getByRole('button', { name: 'Сохранить' }) as HTMLButtonElement).disabled).toBe(true)
    press(sheet, 'Закрыть')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(server.amounts).toEqual([amount(YESTERDAY, 100)])
  })
})

it('keeps coins out of the expense picker even with a four-letter place currency', async () => {
  server.places = [{ ...card, currency: 'USDT', name: 'Биржа' }]
  server.amounts = [{ placeId: card.id, day: YESTERDAY, amountMinor: 150_000_000_000, scale: 8 }]
  await seedPhone(snapshot())
  await start()
  fireEvent.click(document.querySelector('.entry-view .entry-card:not(.aside) .amount-row button')!)
  const chooser = within(screen.getByRole('dialog', { name: 'Валюта' }))
  expect(chooser.queryByText('Крипта')).toBeNull()
  fireEvent.click(chooser.getByRole('button', { name: 'Другая валюта…' }))
  expect(chooser.queryByText('USDT')).toBeNull()
  expect(chooser.queryByText('BTC')).toBeNull()
  for (const value of ['ADA', 'Cardano']) {
    fireEvent.change(chooser.getByLabelText('Поиск валюты'), { target: { value } })
    expect(chooser.getByText(/валют не найдено/)).toBeTruthy()
    expect(chooser.queryByText('Крипта')).toBeNull()
  }
})
