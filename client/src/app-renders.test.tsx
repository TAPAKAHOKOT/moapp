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

const loaded = vi.hoisted(() => new Set<string>())
vi.mock('./screens/Mods', () => { loaded.add('mods'); return { ModsView: () => null } })
vi.mock('./screens/Review', () => { loaded.add('review'); return { CardReviewView: () => null } })
vi.mock('qrcode.react', () => { loaded.add('qr'); return { QRCodeSVG: () => null } })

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

it('загружает моды, разбор карты и QR только при входе в настройки', async () => {
  await renderApp()
  expect(screen.getByRole('button', { name: '7' })).not.toBeNull()
  expect(loaded.size).toBe(0)
  await tap('Настройки')
  await waitFor(() => expect(loaded).toEqual(new Set(['mods', 'review', 'qr'])))
})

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

    // Палец увёл ленту на страницу вправо. Повторное событие конца не будит приложение.
    appRenders.mockClear()
    const pager = document.querySelector<HTMLElement>('.pager')!
    fireEvent.pointerDown(pager)
    pager.scrollLeft = 390
    fireEvent.scroll(pager)
    fireEvent(pager, new Event('scrollend'))
    fireEvent(pager, new Event('scrollend'))
    expect(screen.getByRole('button', { name: 'История' }).getAttribute('aria-current')).toBe('page')
    expect(appRenders).toHaveBeenCalledTimes(1)
  })

  it('ждёт конца свайпа на привязке, даже при паузе, развороте и прокрутке внутри страницы', async () => {
    await renderApp()
    vi.useFakeTimers()
    const pager = document.querySelector<HTMLElement>('.pager')!
    const scroll = (left: number) => { pager.scrollLeft = left; fireEvent.scroll(pager) }
    const end = (node: Element = pager) => fireEvent(node, new Event('scrollend'))
    const active = (index: number) => {
      for (const [i, slot] of [...pager.children].entries()) {
        expect(slot.hasAttribute('inert')).toBe(i !== index)
        expect(slot.getAttribute('aria-hidden')).toBe(String(i !== index))
      }
    }
    fireEvent.touchStart(pager, { touches: [{ identifier: 1 }] })
    scroll(390)
    fireEvent.pointerCancel(pager)
    end()
    act(() => vi.advanceTimersByTime(150))
    active(0)
    scroll(250)
    fireEvent.touchEnd(pager)
    end()
    // За 150 мс инерции лента ещё сдвинулась. От последнего scroll нет 90 мс тишины.
    act(() => vi.advanceTimersByTime(75))
    scroll(320)
    act(() => vi.advanceTimersByTime(75))
    active(0)
    scroll(389)
    end()
    active(0)
    scroll(389.5)
    end(pager.children[0]!)
    act(() => vi.advanceTimersByTime(48))
    active(0)
    end()
    active(1)
  })

  it.each([true, false])('при дробной ширине сразу открывает нужную страницу для касаний (scrollend: %s)', async (native) => {
    await renderApp()
    vi.useFakeTimers()
    const pager = document.querySelector<HTMLElement>('.pager')!
    Object.defineProperty(pager, 'clientWidth', { value: 433 })
    Object.defineProperty(pager, 'onscrollend', { value: native ? null : undefined })
    vi.spyOn(pager, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 433.33, 844))

    // WebKit при масштабе 90 % округляет координату страницы и ширину ленты независимо.
    for (const [index, left] of [[1, 433], [2, 867], [3, 1300]] as const) {
      fireEvent.touchStart(pager, { touches: [{ identifier: 1 }] })
      pager.scrollLeft = left
      fireEvent.scroll(pager)
      fireEvent.touchEnd(pager)
      if (native) fireEvent(pager, new Event('scrollend'))
      else act(() => vi.advanceTimersByTime(32))
      expect(document.querySelectorAll('.bottom-nav button')[index]?.getAttribute('aria-current')).toBe('page')
      for (const [i, slot] of [...pager.children].entries()) {
        expect(slot.hasAttribute('inert')).toBe(i !== index)
        expect(slot.getAttribute('aria-hidden')).toBe(String(i !== index))
      }
      // После смены вкладки не должно быть обратного сдвига к округлённой ширине.
      expect(pager.scrollLeft).toBe(left)
    }
  })

  it.each([true, false])('после тишины снимает inert, даже если привязка неточна (scrollend: %s)', async (native) => {
    await renderApp()
    vi.useFakeTimers()
    const pager = document.querySelector<HTMLElement>('.pager')!
    Object.defineProperty(pager, 'onscrollend', { value: native ? null : undefined })
    const scroll = (left: number) => { pager.scrollLeft = left; fireEvent.scroll(pager) }
    const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms))
    fireEvent.touchStart(pager, { touches: [{ identifier: 1 }] })
    scroll(382)
    wait(150)
    expect(pager.children[0]!.hasAttribute('inert')).toBe(false)
    fireEvent.touchEnd(pager)
    if (native) fireEvent(pager, new Event('scrollend'))
    wait(60)
    scroll(387)
    wait(89)
    expect(pager.children[0]!.hasAttribute('inert')).toBe(false)
    wait(1)
    expect(pager.children[1]!.hasAttribute('inert')).toBe(false)
    expect(pager.children[1]!.getAttribute('aria-hidden')).toBe('false')
    expect(document.querySelector('.bottom-nav [aria-current]')?.textContent).toBe('История')
  })

  it('без scrollend ждёт два неподвижных кадра после отпускания, отменяет их при движении и тапе по меню', async () => {
    await renderApp()
    vi.useFakeTimers()
    const pager = document.querySelector<HTMLElement>('.pager')!
    Object.defineProperty(pager, 'onscrollend', { value: undefined })
    const frame = () => act(() => vi.advanceTimersToNextFrame())
    const scroll = (left: number) => { pager.scrollLeft = left; fireEvent.scroll(pager) }
    const current = () => document.querySelector('.bottom-nav [aria-current]')?.textContent
    fireEvent.touchStart(pager, { touches: [{ identifier: 1 }] })
    scroll(390)
    frame(); frame()
    expect(current()).toBe('Расход')
    fireEvent.touchCancel(pager)
    frame()
    expect(current()).toBe('Расход')
    scroll(390.5)
    frame()
    expect(current()).toBe('Расход')
    pager.scrollLeft = 390
    frame()
    expect(current()).toBe('Расход')
    scroll(390)
    frame(); frame()
    expect(current()).toBe('История')
    scroll(0)
    frame()
    fireEvent.click(screen.getByRole('button', { name: 'Аналитика' }))
    fireEvent(pager, new Event('scrollend'))
    frame()
    expect(current()).toBe('Аналитика')
    expect(pager.scrollLeft).toBe(780)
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

  it('prepares «Аналитика» and «История» before the first visit without requestIdleCallback', async () => {
    vi.stubGlobal('requestIdleCallback', undefined)
    await renderApp()
    vi.useFakeTimers()
    // Последнее касание — отсюда отсчитывается пауза (часы теста подменены уже после первого рендера).
    tap()
    expect(historyMounted()).toBe(false)

    await pause(1300)
    expect(historyMounted()).toBe(true)
    expect(analyticsMounted()).toBe(true)
    analytics.renders = 0
    const prepared = document.querySelector('.page.analytics')
    fireEvent.click(screen.getByRole('button', { name: 'Аналитика' }))
    expect(document.querySelector('.page.analytics')).toBe(prepared)
    expect(analytics.renders).toBe(0)
  })

  it('opens «Аналитика» on the first pixel of a swipe before idle', async () => {
    await renderApp()
    expect(analyticsMounted()).toBe(false)
    const pager = document.querySelector<HTMLElement>('.pager')!
    pager.scrollLeft = 391
    fireEvent.scroll(pager)
    expect(analyticsMounted()).toBe(true)
    expect(screen.getByRole('button', { name: 'Расход' }).getAttribute('aria-current')).toBe('page')
  })

  it('waits for the save, cancels idle preparation during the next amount and catches up only once', async () => {
    await renderApp()
    vi.useFakeTimers()
    const callbacks = new Map<number, () => void>()
    let next = 0
    vi.stubGlobal('requestIdleCallback', (callback: () => void) => { callbacks.set(++next, callback); return next })
    vi.stubGlobal('cancelIdleCallback', (id: number) => { callbacks.delete(id) })
    const flush = async () => {
      expect(callbacks.size).toBe(1)
      const [callback] = callbacks.values()
      callbacks.clear()
      await act(async () => callback!())
    }
    tap()
    await pause(1500)
    expect(analyticsMounted()).toBe(false)
    await flush()
    expect(analyticsMounted()).toBe(true)
    analytics.renders = 0

    let release!: () => void
    vi.spyOn(workspaceApi, 'submitExpenseOperation').mockResolvedValue(null)
      .mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(null) }))
    const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
    click('7')
    click('Продукты')
    click('Сохранить 7 RSD')
    // Движение отключено, карточка на месте. Отправка ещё не закончилась.
    await pause(2500)
    expect(callbacks.size).toBe(0)
    await act(async () => release())
    await pause(1100)
    expect(callbacks.size).toBe(1)

    click('5')
    expect(callbacks.size).toBe(0)
    await pause(3000)
    expect(callbacks.size).toBe(0)
    expect(analytics.renders).toBe(0)
    click('Продукты')
    click('Сохранить 5 RSD')
    await act(async () => {})
    await pause(1100)
    expect(analytics.renders).toBe(0)
    await flush()
    expect(analytics.renders).toBe(1)
    const pager = document.querySelector<HTMLElement>('.pager')!
    pager.scrollLeft = 391
    fireEvent.scroll(pager)
    await pause(1500)
    expect(callbacks.size).toBe(0)
    expect(analytics.renders).toBe(1)
  })

  it('waits for the last animation frame even if the response is immediate', async () => {
    await renderApp()
    vi.useFakeTimers()
    vi.stubGlobal('requestIdleCallback', undefined)
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
    const frames = new Map<number, FrameRequestCallback>()
    let id = 0
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++id, callback); return id })
    vi.stubGlobal('cancelAnimationFrame', (key: number) => { frames.delete(key) })
    vi.spyOn(workspaceApi, 'submitExpenseOperation').mockResolvedValue(null)
    const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
    click('7')
    click('Продукты')
    click('Сохранить 7 RSD')
    await pause(2000)
    expect(analyticsMounted()).toBe(false)
    for (let time = 0; time < 400; time += 16) {
      const current = [...frames.values()]
      frames.clear()
      await act(async () => { for (const frame of current) frame(time) })
    }
    await pause(1100)
    expect(analyticsMounted()).toBe(true)
  })

  it('puts it off with every touch', async () => {
    await renderApp()
    vi.useFakeTimers()
    tap()
    await pause(800)
    tap()
    // От первого касания прошло больше паузы, но второе отложило установку.
    await pause(900)
    expect(analyticsMounted()).toBe(false)
    await pause(200)
    expect(analyticsMounted()).toBe(true)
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
    await pause(400)
    expect(historyMounted()).toBe(false)
    expect(analyticsMounted()).toBe(false)

    // Медленная протяжка: касание ушло в прокрутку, указатель погас, а палец всё ещё на экране.
    fingers('touchstart', 1)
    fireEvent.pointerDown(pager)
    fireEvent.pointerCancel(pager)
    for (let step = 0; step < 6; step++) { await pause(500); fingers('touchmove', 1) }
    await pause(2000)
    expect(analyticsMounted()).toBe(false)
    fingers('touchend', 0)
    await pause(1300)
    expect(historyMounted()).toBe(true)
    expect(analyticsMounted()).toBe(true)
  })

  it('puts nothing up while the app is in the background, and counts the pause anew once it is back', async () => {
    await renderApp()
    vi.useFakeTimers()
    tap()
    await pause(800)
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
    expect(analyticsMounted()).toBe(false)
    shown(true)
    await pause(900)
    expect(analyticsMounted()).toBe(false)
    await pause(200)
    expect(analyticsMounted()).toBe(true)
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

    // До простоя новую трату подхватит первый кадр свайпа.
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
