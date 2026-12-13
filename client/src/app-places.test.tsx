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
 * сформирован сразу, но вернётся, когда скажет тест (after), или запрос «дошёл» только по команде теста (before). Ответ
 * может и потеряться: сервер всё записал, а телефон получил обрыв связи (lost). Женя — второй участник: его правки
 * идут прямо в сервер.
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

type Server = { places: Place[]; amounts: PlaceAmount[]; expenses: Expense[]; settings: MemberSettings; snapshotFails?: boolean; created: Map<string, string> }
let server: Server
let requests: string[]
type Gate = { match: (method: string, path: string) => boolean; mode: 'before' | 'after' | 'lost'; arrived: Promise<void>; arrive: () => void; release: () => void; released: Promise<void> }
let gates: Gate[]

function snapshot(): WorkspaceBootstrap {
  return structuredClone({
    workspaceId: workspace.id, workspace,
    categories: [{ id: 'products', name: 'Продукты', color: '#758d69', placement: 'main' as const, sortOrder: 0, createdAt: at, updatedAt: at, archivedAt: null, version: 1 }],
    tags: [],
    currencies: [{ code: 'RSD', name: 'сербский динар', symbol: 'RSD', decimals: 2 }, { code: 'EUR', name: 'евро', symbol: '€', decimals: 2 }],
    rates: { base: 'RSD', date: TODAY, ratesToRsd: { RSD: 1, EUR: 117 } },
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
}

function answer(method: string, url: URL, body: Record<string, unknown> | undefined): Response {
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
  server = { places: [card], amounts: [amount(YESTERDAY, 100)], expenses: [], settings: { analyticsCurrency: 'RSD' }, created: new Map() }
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

/** Саша поправил название и сумму «Карты» и нажал «Сохранить»; свежие места после 409 задержаны в пути. */
async function renameAndSaveWithFreshPlacesHeld(name: string, value: string) {
  const sheet = await openPlace('Карта')
  fireEvent.change(field(sheet, 'Название'), { target: { value: name } })
  fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value } })
  const fresh = hold('GET', '/bootstrap', 'after')
  fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))
  await fresh.arrived
  return { sheet, fresh }
}

const amountsOf = async (placeId: string) => (await phone())?.placeAmounts?.filter((item) => item.placeId === placeId)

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

// Ревью круга 3, блокер 1: Женя уже назвал место так же и записал 310; Саша поправил название и сумму. После 409 свежие
// места задержались в пути — пока они не пришли, сумма Саши не уходит, сколько ни нажимай.
describe('a second «Сохранить» right after a conflict', () => {
  it('sends no amount until fresh places come, then shows the other member’s amount instead of writing over it', async () => {
    await startOnAnalytics()
    zhenya.rename('card', 'Общая'); zhenya.write('card', TODAY, 310)
    const { sheet, fresh } = await renameAndSaveWithFreshPlacesHeld('Общая', '222')

    // Шторка ждёт свежие места: кнопка занята, под ней строка ожидания; повторное нажатие ничего не отправляет.
    await waitFor(() => expect(within(sheet).getByText('Смотрим, что уже сохранено…')).not.toBeNull())
    expect((within(sheet).getByRole('button', { name: 'Сохраняем…' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.submit(sheet)
    await pause()
    expect(server.amounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 310)])
    fresh.release()

    await waitFor(() => expect(plain(within(sheet).getByRole('alert').textContent)).toBe('Место уже назвали так же. Сумму уже обновили на другом устройстве: 310 RSD. «Сохранить» ещё раз запишет вашу.'))
    expect(within(sheet).queryByText('Смотрим, что уже сохранено…')).toBeNull()
    expect(server.amounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 310)])
    expect(placeAmount('Общая')).toBe('310')
    await waitFor(async () => expect((await phone())?.placeAmounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 310)]))

    // Теперь записать своё — решение Саши.
    fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(server.amounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 222)])
    expect(placeAmount('Общая')).toBe('222')
  })

  it('keeps the draft when fresh places do not come, and «Сохранить» checks again before sending', async () => {
    await startOnAnalytics()
    zhenya.rename('card', 'Общая'); zhenya.write('card', TODAY, 310)
    server.snapshotFails = true
    const sheet = await openPlace('Карта')
    fireEvent.change(field(sheet, 'Название'), { target: { value: 'Общая' } })
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '222' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))

    await waitFor(() => expect(within(sheet).getByRole('alert').textContent).toBe('Не удалось проверить, что уже сохранено. Правки остались в полях — «Сохранить» проверит ещё раз.'))
    expect(plain((field(sheet, 'Сколько сейчас') as HTMLInputElement).value)).toBe('222')
    expect(server.amounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 310)])

    server.snapshotFails = false
    fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))
    await waitFor(() => expect(plain(within(sheet).getByRole('alert').textContent)).toBe('Сумму уже обновили на другом устройстве: 310 RSD. «Сохранить» ещё раз запишет вашу.'))
    expect(server.amounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 310)])
  })
})

// Ревью круга 3, блокер 6: свежие места после 409 задержались, а более поздняя загрузка уже легла.
describe('loads of places that come back in reverse order', () => {
  it('keep what the later load brought, on the screen and on the phone', async () => {
    await startOnAnalytics()
    zhenya.rename('card', 'Общая'); zhenya.write('card', TODAY, 310)
    const { sheet, fresh } = await renameAndSaveWithFreshPlacesHeld('Общая', '222')
    zhenya.write('card', TODAY, 400)
    await foreground()
    await waitFor(() => expect(placeAmount('Общая')).toBe('400'))
    fresh.release()

    await waitFor(() => expect(plain(within(sheet).getByRole('alert').textContent)).toBe('Место уже назвали так же. Сумму уже обновили на другом устройстве: 400 RSD. «Сохранить» ещё раз запишет вашу.'))
    await pause()
    expect(placeAmount('Общая')).toBe('400')
    expect((await phone())?.placeAmounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 400)])
  })

  it('do not bring back a place the second member deleted while fresh places were on their way', async () => {
    await startOnAnalytics()
    zhenya.rename('card', 'Общая'); zhenya.write('card', TODAY, 310)
    const { sheet, fresh } = await renameAndSaveWithFreshPlacesHeld('Общая', '222')
    zhenya.remove('card')
    await foreground()
    await waitFor(() => expect(within(sheet).getByRole('alert').textContent).toBe('Место уже удалено.'))
    await waitFor(async () => expect(await phone()).toMatchObject({ places: [], placeAmounts: [] }))
    fresh.release()

    await pause()
    expect(cardRow()).toBeNull()
    expect(within(sheet).getByRole('alert').textContent).toBe('Место уже удалено.')
    expect(await phone()).toMatchObject({ places: [], placeAmounts: [] })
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
    fireEvent.click(screen.getByRole('button', { name: 'Добавить место' }))
    const sheet = await screen.findByRole('dialog', { name: 'Новое место' })
    fireEvent.change(field(sheet, 'Название'), { target: { value: 'Касса\u200B' } })
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '50' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' }))
    await waitFor(() => expect(within(sheet).getByRole('alert')).not.toBeNull())
    expect(server.places).toHaveLength(1)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Закрыть' }))
    late.release()

    await waitFor(() => expect(placeAmount('Карта')).toBe('310'))
    await waitFor(async () => expect((await phone())?.placeAmounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 310)]))
  })
})

/*
 * Ответ на сохранение суммы потерялся, а сервер её записал. Снимок, ушедший раньше этого сохранения, несёт 310 Жени,
 * которые сумма Саши уже заменила: он не ложится, и повтор Саши не встречает ложного «уже обновили».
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
    await waitFor(() => expect(within(sheet).getByRole('alert').textContent).toBe('Не удалось сохранить место. Проверьте связь и повторите.'))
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

// Ревью круга 3, блокер 5: ответ сервера пришёл, когда телефон уже получил данные новее.
describe('a late answer', () => {
  it('to a saved amount does not replace the other member’s amount the phone already got, and the sheet says so', async () => {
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

    await waitFor(() => expect(plain(within(sheet).getByRole('alert').textContent)).toBe('Сумму уже обновили на другом устройстве: 310 RSD. «Сохранить» ещё раз запишет вашу.'))
    expect(placeAmount('Карта')).toBe('310')
    expect(server.amounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 310)])
    await waitFor(async () => expect((await phone())?.placeAmounts).toEqual([amount(YESTERDAY, 100), amount(TODAY, 310)]))
  })

  it('to a new place keeps what the phone already got from the server: the other member’s name and amount', async () => {
    await startOnAnalytics()
    fireEvent.click(screen.getByRole('button', { name: 'Добавить место' }))
    const sheet = await screen.findByRole('dialog', { name: 'Новое место' })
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

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Новое место' })).toBeNull())
    expect(placeRow('Сейф')).toBeUndefined()
    expect(placeAmount('Общая')).toBe('900')
    await waitFor(async () => expect(await amountsOf(id)).toEqual([{ placeId: id, day: TODAY, amountMinor: 90_000, scale: 2 }]))
  })

  it('to a new place does not bring it back when the phone saw it deleted meanwhile', async () => {
    await startOnAnalytics()
    fireEvent.click(screen.getByRole('button', { name: 'Добавить место' }))
    const sheet = await screen.findByRole('dialog', { name: 'Новое место' })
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

    await waitFor(() => expect(within(sheet).getByRole('alert').textContent).toBe('Это место уже успели удалить. «Добавить» заведёт его заново.'))
    expect(placeRow('Сейф')).toBeUndefined()
    expect((await phone())?.places?.map((item) => item.name)).toEqual(['Карта'])
  })
})

/*
 * Ревью круга 3, блокер 8: 12 декабря место добавлено с 800, ответ потерялся; 13-го Женя записал 900, и сервер узнал
 * повтор. Место ложится сразу со всей историей — на экран и в копию телефона, и без связи читается так же.
 */
describe('a place added again after its answer was lost', () => {
  it('lands with its whole history at once, on the screen and on the phone, and reads the same without a connection', async () => {
    vi.setSystemTime(new Date('2026-12-12T09:00:00.000Z'))
    await startOnAnalytics()
    fireEvent.click(screen.getByRole('button', { name: 'Добавить место' }))
    const sheet = await screen.findByRole('dialog', { name: 'Новое место' })
    fireEvent.change(field(sheet, 'Название'), { target: { value: 'Копилка' } })
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '800' } })
    hold('POST', '/places', 'lost')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' }))
    await waitFor(() => expect(within(sheet).getByRole('alert').textContent).toBe('Не удалось добавить место. Проверьте связь и повторите.'))
    const id = server.places.find((item) => item.name === 'Копилка')!.id
    // Обрыв связи выключил правки мест; связь вернулась — проверка сервера снова их включает.
    await act(async () => { await workspaceApi.probeServer() })

    vi.setSystemTime(MORNING)
    zhenya.write(id, TODAY, 900)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Новое место' })).toBeNull())
    expect(placeAmount('Копилка')).toBe('900')
    const history = ['13 декабря900 RSD▲ 100', '12 декабря800 RSD']
    const placeSheet = await openPlace('Копилка')
    expect([...placeSheet.querySelectorAll('.place-history-row')].map((line) => plain(line.textContent))).toEqual(history)
    const both = [{ placeId: id, day: YESTERDAY, amountMinor: 80_000, scale: 2 }, { placeId: id, day: TODAY, amountMinor: 90_000, scale: 2 }]
    await waitFor(async () => expect(await amountsOf(id)).toEqual(both))
    await pause()
    expect(await amountsOf(id)).toEqual(both)

    // Приложение открыто заново без связи: всё — с телефона.
    cleanup()
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Load failed') }))
    await start()
    await goTo('Аналитика')
    const offline = await openPlace('Копилка')
    expect([...offline.querySelectorAll('.place-history-row')].map((line) => plain(line.textContent))).toEqual(history)
  })
})

/*
 * Ревью круга 3, блокер 7: пока шли свежие места после узнанного повтора, сервер подтвердил трату и валюту аналитики.
 * Свежие места приносят только места: трата и валюта остаются и на экране, и в копии телефона.
 */
describe('an expense and a setting confirmed while fresh places were on their way', () => {
  it('stay on the screen and on the phone', async () => {
    await seedPhone(snapshot())
    await start()
    await waitFor(() => expect(bootstrapRequests()).toBe(1))
    await pause()
    // Трата и валюта отправлены, но сервер возьмётся за них, только когда свежие места уже сформированы.
    const sync = hold('POST', '/sync', 'before')
    const setting = hold('PATCH', '/me/settings', 'before')
    fireEvent.click(screen.getByRole('button', { name: '1' }))
    fireEvent.click(within(document.querySelector('.entry-view .main-categories')!).getByRole('button', { name: /Продукты/ }))
    fireEvent.click(screen.getByRole('button', { name: /^Сохранить 1/ }))
    await goTo('Аналитика')
    fireEvent.click(document.querySelector('.analytics .currency-choice')!)
    const currencies = screen.getByRole('dialog', { name: 'Валюта' })
    fireEvent.click(within(currencies).getByRole('button', { name: 'Другая валюта…' }))
    fireEvent.click(within(currencies).getByRole('button', { name: /^EUR/ }))

    fireEvent.click(screen.getByRole('button', { name: 'Добавить место' }))
    const sheet = await screen.findByRole('dialog', { name: 'Новое место' })
    fireEvent.change(field(sheet, 'Название'), { target: { value: 'Копилка' } })
    fireEvent.change(field(sheet, 'Сколько сейчас'), { target: { value: '800' } })
    hold('POST', '/places', 'lost')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' }))
    await waitFor(() => expect(within(sheet).getByRole('alert')).not.toBeNull())
    await act(async () => { await workspaceApi.probeServer() })
    const fresh = hold('GET', '/bootstrap', 'after')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' }))
    await fresh.arrived

    await sync.arrived; await setting.arrived
    sync.release(); setting.release()
    await waitFor(() => expect([server.expenses.length, server.settings.analyticsCurrency]).toEqual([1, 'EUR']))
    await waitFor(async () => expect(await workspaceOffline.outboxStats('user-a', 'workspace-a')).toMatchObject({ total: 0 }))
    expect(queuedMemberSettings('user-a', 'workspace-a')).toEqual({})
    fresh.release()

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Новое место' })).toBeNull())
    expect(placeAmount('Копилка')).toBe('800')
    expect(plain(document.querySelector('.analytics .currency-choice')?.textContent)).toBe('EUR')
    await pause()
    const stored = await phone()
    expect(stored?.expenses).toHaveLength(1)
    expect(stored?.settings?.analyticsCurrency).toBe('EUR')
    expect(stored?.places?.map((item) => item.name)).toEqual(['Карта', 'Копилка'])
    await goTo('История')
    expect([...document.querySelectorAll('.history-row strong')].map((node) => plain(node.textContent))).toEqual(['1,00 RSD'])
  })
})
