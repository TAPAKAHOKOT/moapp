// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import * as workspaceApi from './workspace-api'
import * as workspaceOffline from './workspace-offline'
import { queuedMemberSettings } from './settings'
import type { AuthenticatedSession, Expense, MemberSettings, Place, PlaceAmount, WorkspaceBootstrap } from './types'

// Графики «Аналитики» в jsdom не рисуются: холст заменён пустым.
vi.mock('react-chartjs-2', async () => {
  const { createElement } = await import('react')
  const ChartMock = () => createElement('canvas')
  return { Bar: ChartMock, Doughnut: ChartMock, Line: ChartMock }
})

/*
 * Целое приложение в jsdom с настоящими загрузкой пространства, кэшем телефона (IndexedDB в памяти), очередью расходов
 * и отправкой настроек. Сервер — в памяти этого файла; любой его ответ тест может задержать: запрос «дошёл» и ответ
 * сформирован сразу, но вернётся, когда скажет тест (after), или запрос «дошёл» только по команде теста (before).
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

type Server = { places: Place[]; amounts: PlaceAmount[]; expenses: Expense[]; settings: MemberSettings; snapshotFails?: boolean }
let server: Server
let requests: string[]
type Gate = { match: (method: string, path: string) => boolean; mode: 'before' | 'after'; arrived: Promise<void>; arrive: () => void; release: () => void; released: Promise<void> }
let gates: Gate[]

function snapshot(): WorkspaceBootstrap {
  return structuredClone({
    workspaceId: workspace.id, workspace,
    categories: [{ id: 'products', name: 'Продукты', color: '#758d69', placement: 'main' as const, sortOrder: 0, createdAt: at, updatedAt: at, archivedAt: null, version: 1 }],
    tags: [],
    currencies: [{ code: 'RSD', name: 'сербский динар', symbol: 'RSD', decimals: 2 }, { code: 'EUR', name: 'евро', symbol: '€', decimals: 2 }],
    rates: { base: 'RSD', date: TODAY, ratesToRsd: { RSD: 1, EUR: 117 } },
    expenses: server.expenses, places: server.places, placeAmounts: server.amounts, settings: server.settings,
    defaultAnalyticsCurrency: 'RSD', serverTime: new Date().toISOString(),
  })
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function answer(method: string, url: URL, body: Record<string, unknown> | undefined): Response {
  const path = url.pathname.replace('/api/workspaces/workspace-a', '')
  if (url.pathname === '/api/health') return json({ ok: true })
  if (path === '/bootstrap') return server.snapshotFails ? json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'Database unavailable' } }, 503) : json(snapshot())
  const amountPath = path.match(/^\/places\/([^/]+)\/amounts\/(\d{4}-\d{2}-\d{2})$/)
  if (amountPath && method === 'PUT') {
    if (!server.places.some((place) => place.id === amountPath[1] && !place.archivedAt)) return json({ error: { code: 'NOT_FOUND', message: 'Place not found' } }, 404)
    const written = { placeId: amountPath[1], day: amountPath[2], amountMinor: Number(body?.amountMinor), scale: 2 }
    server.amounts = [...server.amounts.filter((item) => item.placeId !== written.placeId || item.day !== written.day), written]
    return json(written)
  }
  if (path === '/sync' && method === 'POST') {
    const operations = (body?.operations ?? []) as Array<{ operationId: string; type: string; payload: Expense }>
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
  if (url.pathname === '/api/me/settings' && method === 'PATCH') return json({ settings: body?.settings ?? {} })
  if (path === '/analytics') {
    const query = url.searchParams
    return json({ currency: query.get('currency'), from: query.get('from'), to: query.get('to'), totalMinor: 0, expenseCount: 0, convertedCount: 0, rateDate: TODAY, missingCurrencies: [], daily: [], categories: [], tags: [], weekdays: [], calendar: [] })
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
  const index = gates.findIndex((gate) => gate.match(method, url.pathname))
  const gate = index >= 0 ? gates.splice(index, 1)[0] : undefined
  const wait = async () => { gate!.arrive(); await Promise.race([gate!.released, aborted(init?.signal)]) }
  if (gate?.mode === 'before') await wait()
  const response = answer(method, url, body)
  if (gate?.mode === 'after') await wait()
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
  server = { places: [card], amounts: [amount(YESTERDAY, 100)], expenses: [], settings: { analyticsCurrency: 'RSD' } }
  requests = []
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

async function saveAmount(value: string) {
  fireEvent.click(cardRow()!)
  const sheet = await screen.findByRole('dialog', { name: 'Карта' })
  fireEvent.change(within(sheet).getByRole('textbox', { name: 'Сколько сейчас' }), { target: { value } })
  fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Карта' })).toBeNull())
}

const bootstrapRequests = () => requests.filter((line) => line === 'GET /bootstrap').length

describe('a workspace snapshot and a place saved while it was on its way', () => {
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
    expect([...document.querySelectorAll('.history-row strong')].map((node) => plain(node.textContent))).toEqual(['1,00 RSD'])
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

    vi.setSystemTime(new Date('2026-12-12T23:00:04.000Z')) // 00:00:04
    await saveAmount('222')
    expect(requests).toContain('PUT /places/card/amounts/2026-12-13')
    expect(cardAmount()).toBe('222')
    expect(plain(cardRow()?.querySelector('small')?.textContent)).toBe('сегодня')
    expect(plain(document.querySelector('.analytics .money-total')?.textContent)).toBe('222 RSD')

    fireEvent.click(cardRow()!)
    const sheet = await screen.findByRole('dialog', { name: 'Карта' })
    expect(plain((within(sheet).getByRole('textbox', { name: 'Сколько сейчас' }) as HTMLInputElement).value)).toBe('222')
    expect([...sheet.querySelectorAll('.place-history-row')].map((line) => plain(line.textContent))).toEqual(['13 декабря222 RSD▲ 122', '12 декабря100 RSD'])
  })
})
