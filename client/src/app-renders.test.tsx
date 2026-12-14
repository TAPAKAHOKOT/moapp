// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { ComponentProps } from 'react'
import App from './App'
import * as screenBlocks from './screen-blocks'
import * as ui from './ui'
import * as utils from './utils'
import * as workspaceApi from './workspace-api'
import * as workspaceOffline from './workspace-offline'
import type { AuthenticatedSession, WorkspaceBootstrap, WorkspaceSummary } from './types'

// «Аналитику» мемоизирует её собственный экран, поэтому здесь вместо неё мемоизированная заглушка: тесты смотрят
// на сторону приложения — сколько оно рендерит и меняются ли пропсы «Аналитики» от переключения вкладок.
const analytics = vi.hoisted(() => ({ renders: 0 }))
vi.mock('./screens/Analytics', async (importOriginal) => {
  const { createElement, memo } = await import('react')
  const AnalyticsView = memo(function AnalyticsView() {
    analytics.renders += 1
    return createElement('section', { className: 'page analytics' })
  })
  return { ...await importOriginal<typeof import('./screens/Analytics')>(), AnalyticsView }
})
// «Расход» настоящий, только обёрнут в счётчик: обёртка мемоизирована так же, как он сам, и считает, когда приложение
// дало ему новые пропсы.
const entry = vi.hoisted(() => ({ renders: 0 }))
vi.mock('./screens/Entry', async (importOriginal) => {
  const { createElement, memo } = await import('react')
  const original = await importOriginal<typeof import('./screens/Entry')>()
  const EntryView = memo(function EntryView(props: ComponentProps<typeof original.EntryView>) {
    entry.renders += 1
    return createElement(original.EntryView, props)
  })
  return { ...original, EntryView }
})

const workspace = { id: 'workspace-a', name: 'Дом', role: 'owner' as const, version: 1, joinedAt: '2026-08-01T00:00:00.000Z' }
const session: AuthenticatedSession = { authenticated: true, user: { id: 'user-a', displayName: 'Аня', recoveryConfigured: true, recoveryGeneration: 1 }, currentSessionId: 'session-a', currentSessionExpiresAt: '2030-01-01T00:00:00.000Z', serverTime: '2026-08-10T14:00:00.000Z', restrictedToRecovery: false, workspaces: [workspace], legacyWorkspaceId: null, settings: {} }
const bootstrap: WorkspaceBootstrap = {
  workspaceId: workspace.id,
  workspace,
  categories: [{ id: 'products', name: 'Продукты', color: '#758d69', placement: 'main', sortOrder: 0, createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z', archivedAt: null, version: 1 }],
  currencies: [{ code: 'RSD', name: 'Сербский динар', symbol: 'дин.', decimals: 2 }],
  rates: { base: 'RSD', date: '2026-08-10', ratesToRsd: { RSD: 1 } },
  tags: [],
  expenses: [{ id: 'a', amountMinor: 1_000, currency: 'RSD', categoryId: 'products', note: null, tagIds: [], occurredAt: '2026-08-09T10:00:00.000Z', createdAt: '2026-08-09T10:00:00.000Z', updatedAt: '2026-08-09T10:00:00.000Z', version: 1, deletedAt: null }],
  defaultAnalyticsCurrency: 'RSD',
  serverTime: '2026-08-10T14:00:00.000Z',
}

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  workspaceApi.allowWorkspaceMutations(); workspaceApi.setSessionContext(null)
  for (const key of ['theme', 'accent', 'textSize', 'input']) delete document.documentElement.dataset[key]
})

// Целое приложение в jsdom: сеть и офлайн-хранилище подменены. Рендеры считаются по вызовам изнутри тела компонента:
// useInputModality зовёт только App, hiddenBlockCount — только «Настройки».
async function renderApp({ workspaces = [workspace] as WorkspaceSummary[] } = {}) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })))
  // Без анимаций лента встаёт на вкладку сразу — как в браузере к концу плавной прокрутки.
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduced-motion'), media: query, addEventListener() {}, removeEventListener() {} }))
  await workspaceApi.probeServer()
  vi.spyOn(workspaceApi, 'getSession').mockResolvedValue({ ...session, workspaces })
  vi.spyOn(workspaceApi, 'getBootstrap').mockImplementation(async (id) => {
    const summary = workspaces.find((item) => item.id === id)!
    return { data: { ...bootstrap, workspaceId: summary.id, workspace: summary }, offline: false, ticket: 0 }
  })
  vi.spyOn(workspaceApi, 'syncAllWorkspaces').mockResolvedValue(undefined)
  vi.spyOn(workspaceApi, 'listMods').mockResolvedValue([])
  vi.spyOn(workspaceApi, 'getCardQueueStatus').mockResolvedValue({ pendingCount: 0 })
  vi.spyOn(workspaceApi, 'listMembers').mockResolvedValue({ members: [] })
  vi.spyOn(workspaceApi, 'listSessions').mockResolvedValue({ sessions: [] })
  vi.spyOn(workspaceApi, 'listInvitations').mockResolvedValue({ invitations: [] })
  vi.spyOn(workspaceOffline, 'cacheProfile').mockResolvedValue(undefined)
  vi.spyOn(workspaceOffline, 'cacheBootstrap').mockResolvedValue(undefined)
  vi.spyOn(workspaceOffline, 'cachePlaces').mockResolvedValue(undefined)
  vi.spyOn(workspaceOffline, 'readCachedBootstrap').mockResolvedValue(undefined)
  vi.spyOn(workspaceOffline, 'readCachedProfile').mockResolvedValue(undefined)
  vi.spyOn(workspaceOffline, 'outboxStats').mockResolvedValue({ total: 0, conflicts: 0, failed: 0 })
  vi.spyOn(workspaceOffline, 'waitForWorkspaceOfflineWrites').mockResolvedValue(undefined)
  const appRenders = vi.spyOn(ui, 'useInputModality')
  const settingsRenders = vi.spyOn(screenBlocks, 'hiddenBlockCount')
  render(<App/>)
  await screen.findByRole('button', { name: 'Настройки' })
  // jsdom не раскладывает страницу: ширину ленты задаём сами, иначе обработчик прокрутки ничего не делает.
  Object.defineProperty(document.querySelector('.pager'), 'clientWidth', { configurable: true, value: 390 })
  return { appRenders, settingsRenders }
}

// Нажатие на вкладку: лента встаёт на её место, браузер присылает scroll, через 90 мс таймер проверяет, где она стоит.
async function tap(name: string) {
  fireEvent.click(screen.getByRole('button', { name }))
  fireEvent.scroll(document.querySelector('.pager')!)
  await act(() => new Promise((done) => setTimeout(done, 120)))
}

const TABS = ['История', 'Аналитика', 'Настройки', 'Расход']

describe('renders on a tab switch', () => {
  it('renders the app once per tap, and the pager settling on that tab adds nothing', async () => {
    const { appRenders } = await renderApp()
    // Первое открытие страницы — второй рендер: она монтируется в transition, не задерживая нажатие.
    for (const name of TABS) await tap(name)

    for (const name of TABS) {
      appRenders.mockClear()
      await tap(name)
      expect(appRenders, name).toHaveBeenCalledTimes(1)
    }
  })

  it('renders the app once when a swipe of the pager lands on the next tab', async () => {
    const { appRenders } = await renderApp()
    for (const name of TABS) await tap(name)
    expect(screen.getByRole('button', { name: 'Расход' }).getAttribute('aria-current')).toBe('page')

    // Палец увёл ленту на страницу вправо: браузер присылает scroll, через 90 мс таймер смотрит, где она встала.
    appRenders.mockClear()
    const pager = document.querySelector<HTMLElement>('.pager')!
    fireEvent.pointerDown(pager)
    pager.scrollLeft = 390
    fireEvent.scroll(pager)
    await act(() => new Promise((done) => setTimeout(done, 120)))
    expect(screen.getByRole('button', { name: 'История' }).getAttribute('aria-current')).toBe('page')
    expect(appRenders).toHaveBeenCalledTimes(1)
  })

  it('leaves «Настройки» and «Аналитика» alone while other tabs are picked', async () => {
    const { settingsRenders } = await renderApp()
    for (const name of TABS) await tap(name)
    expect(settingsRenders).toHaveBeenCalled()
    expect(analytics.renders).toBeGreaterThan(0)

    settingsRenders.mockClear(); analytics.renders = 0
    for (const name of [...TABS, 'История']) await tap(name)
    expect(settingsRenders).not.toHaveBeenCalled()
    expect(analytics.renders).toBe(0)
  })

  it('does not redraw the app when a return to it finds the same day and time zone', async () => {
    const { appRenders } = await renderApp()
    for (const name of TABS) await tap(name)
    await tap('История')

    appRenders.mockClear()
    for (const type of ['visibilitychange', 'focus', 'pageshow']) {
      act(() => { (type === 'visibilitychange' ? document : window).dispatchEvent(new Event(type)) })
    }
    expect(appRenders).not.toHaveBeenCalled()
  })

  it('shows the current time on the blank card of «Расход» again when the app comes back, without redrawing the app', async () => {
    // Понедельник, 10:00 по Белграду (тесты идут в Europe/Belgrade, летом UTC+2).
    vi.setSystemTime(new Date('2026-08-10T08:00:00.000Z'))
    const { appRenders } = await renderApp()
    const time = () => document.querySelector('.entry-card:not(.aside) .date-chip span')?.textContent
    expect(time()).toBe('пн · 10 августа 2026, 10:00')

    // Приложение два часа пролежало в фоне; его снова открыли — страница видна.
    vi.setSystemTime(new Date('2026-08-10T10:00:00.000Z'))
    appRenders.mockClear()
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(time()).toBe('пн · 10 августа 2026, 12:00')
    expect(appRenders).not.toHaveBeenCalled()
  })

  it('closes the screen setup when its workspace goes away while it is open', async () => {
    const family = { ...workspace, id: 'workspace-b', name: 'Семья', role: 'member' as const }
    await renderApp({ workspaces: [workspace, family] })
    fireEvent.click(screen.getByRole('button', { name: 'Настроить экран' }))
    expect(screen.getByText('Настройка экрана')).not.toBeNull()

    // Пока настройка открыта, «Дом» пропал: телефон сменил пояс, пространство перезагружается, а сервер его уже не знает.
    vi.spyOn(workspaceOffline, 'clearWorkspaceOfflineData').mockResolvedValue(undefined)
    vi.mocked(workspaceApi.getBootstrap).mockImplementation(async (id) => {
      if (id === workspace.id) throw new workspaceApi.WorkspaceApiError(404, 'WORKSPACE_NOT_FOUND', 'Пространство не найдено')
      return { data: { ...bootstrap, workspaceId: family.id, workspace: family }, offline: false, ticket: 0 }
    })
    vi.spyOn(utils, 'appTimeZone').mockReturnValue('Asia/Tokyo')
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })

    await waitFor(() => expect(screen.getByRole('button', { name: 'Семья' })).not.toBeNull())
    expect(screen.queryByText('Настройка экрана')).toBeNull()
  })

  it('still shows a new theme and colour in the memoized «Настройки» right away', async () => {
    await renderApp()
    await tap('Настройки')
    const row = within(screen.getByRole('group', { name: 'Профиль' })).getByRole('button', { name: /^Внешний вид/ })
    expect(row.textContent).toBe('Внешний видшалфейный цвет, Как в системе')

    fireEvent.click(row)
    const sheet = screen.getByRole('dialog', { name: 'Внешний вид' })
    fireEvent.click(within(within(sheet).getByRole('group', { name: 'Тема' })).getByRole('button', { name: 'Тёмная' }))
    expect(row.textContent).toBe('Внешний видшалфейный цвет, Тёмная')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Цвет: голубой' }))
    expect(row.textContent).toBe('Внешний видголубой цвет, Тёмная')
  })
})

describe('tabs put up ahead of time', () => {
  const historyMounted = () => document.querySelectorAll('.page-slot')[1]!.childElementCount > 0
  const analyticsMounted = () => document.querySelector('.page.analytics') !== null
  const pause = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  // Касание и движения пальца — по body: до обработчиков жестов страницы они не доходят, а приложение их всё равно слышит.
  const tap = () => { fireEvent.pointerDown(document.body); fireEvent.pointerUp(document.body) }
  const fingers = (type: 'touchstart' | 'touchmove' | 'touchend', count: number) => {
    const event = new Event(type, { bubbles: true, cancelable: true })
    const touches = Array.from({ length: count }, (_, identifier) => ({ identifier, clientX: 100, clientY: 300 }))
    Object.defineProperties(event, { touches: { value: touches }, changedTouches: { value: touches.length ? touches : [{ identifier: 0, clientX: 100, clientY: 300 }] } })
    act(() => { document.body.dispatchEvent(event) })
  }

  it('prepares only «История» at idle and opens «Аналитика» on the first pixel of a swipe', async () => {
    await renderApp()
    vi.useFakeTimers()
    // Последнее касание — отсюда отсчитывается пауза (часы теста подменены уже после первого рендера).
    tap()
    expect(historyMounted()).toBe(false)

    await pause(1300)
    expect(historyMounted()).toBe(true)
    expect(analyticsMounted()).toBe(false)

    await pause(3000)
    expect(analyticsMounted()).toBe(false)
    const pager = document.querySelector<HTMLElement>('.pager')!
    pager.scrollLeft = 391
    fireEvent.scroll(pager)
    expect(analyticsMounted()).toBe(true)
    expect(screen.getByRole('button', { name: 'Расход' }).getAttribute('aria-current')).toBe('page')
  })

  it('puts it off with every touch', async () => {
    await renderApp()
    vi.useFakeTimers()
    tap()
    await pause(1000)
    tap()
    // От первого касания прошло больше паузы, но второе отложило установку.
    await pause(1100)
    expect(historyMounted()).toBe(false)
    await pause(200)
    expect(historyMounted()).toBe(true)
  })

  it('puts nothing up while a finger rests on the screen or drags across it, and counts the pause from the lift', async () => {
    await renderApp()
    vi.useFakeTimers()
    const pager = document.querySelector('.pager')!
    fireEvent.pointerDown(pager)
    await pause(3000)
    expect(historyMounted()).toBe(false)
    fireEvent.pointerUp(pager)
    await pause(1100)
    expect(historyMounted()).toBe(false)
    await pause(200)
    expect(historyMounted()).toBe(true)

    // Медленная протяжка: касание ушло в прокрутку, указатель погас, а палец всё ещё на экране.
    fingers('touchstart', 1)
    fireEvent.pointerDown(pager)
    fireEvent.pointerCancel(pager)
    for (let step = 0; step < 6; step++) { await pause(500); fingers('touchmove', 1) }
    await pause(2000)
    expect(analyticsMounted()).toBe(false)
    fingers('touchend', 0)
    await pause(1300)
    expect(analyticsMounted()).toBe(false)
  })

  it('puts nothing up while the app is in the background, and counts the pause anew once it is back', async () => {
    await renderApp()
    vi.useFakeTimers()
    tap()
    await pause(1000)
    onTestFinished(() => { Reflect.deleteProperty(document, 'hidden'); Reflect.deleteProperty(document, 'visibilityState') })
    const shown = (visible: boolean) => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: !visible })
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: visible ? 'visible' : 'hidden' })
      act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    }
    shown(false)
    // В фоне страница ещё может прокрутиться (подстройка прокрутки) — это не значит, что телефон снова в руках.
    fireEvent.scroll(window)
    await pause(5000)
    expect(historyMounted()).toBe(false)
    shown(true)
    await pause(1100)
    expect(historyMounted()).toBe(false)
    await pause(200)
    expect(historyMounted()).toBe(true)
  })

  it('puts nothing up while an amount is being typed', async () => {
    await renderApp()
    fireEvent.click(screen.getByRole('button', { name: '5' }))
    vi.useFakeTimers()
    await pause(5000)
    expect(historyMounted()).toBe(false)
    expect(analyticsMounted()).toBe(false)
  })
})

describe('a filter tap on «История»', () => {
  it('reaches the workspace data but redraws neither «Расход» nor «Аналитика» nor «Настройки»', async () => {
    const { settingsRenders } = await renderApp()
    for (const name of TABS) await tap(name)
    await tap('История')
    settingsRenders.mockClear(); analytics.renders = 0; entry.renders = 0

    fireEvent.click(screen.getByRole('button', { name: 'Период истории' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Период' })).getByRole('button', { name: 'Сегодня' }))
    await act(async () => {})
    expect(vi.mocked(workspaceOffline.cacheBootstrap)).toHaveBeenLastCalledWith('user-a', 'workspace-a', expect.objectContaining({ settings: expect.objectContaining({ historyFilters: expect.objectContaining({ period: 'today' }) }) }))
    expect(entry.renders).toBe(0)
    expect(analytics.renders).toBe(0)
    expect(settingsRenders).not.toHaveBeenCalled()

    // Новую трату «Аналитика» получит только на первом кадре свайпа, даже после прогрева.
    vi.spyOn(workspaceApi, 'submitExpenseOperation').mockResolvedValue(null)
    await tap('Расход')
    fireEvent.click(screen.getByRole('button', { name: '7' }))
    fireEvent.click(screen.getByRole('button', { name: 'Продукты' }))
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить 7 RSD' }))
    await act(async () => {})
    expect(analytics.renders).toBe(0)
    expect(settingsRenders).toHaveBeenCalled()
    const pager = document.querySelector<HTMLElement>('.pager')!
    pager.scrollLeft = 391
    fireEvent.scroll(pager)
    expect(analytics.renders).toBe(1)
    pager.scrollLeft = 390
    fireEvent.scroll(pager)
    pager.scrollLeft = 400
    fireEvent.scroll(pager)
    expect(analytics.renders).toBe(1)
  })
})
