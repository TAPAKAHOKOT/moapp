// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react'
import type { CanvasHTMLAttributes, ReactNode } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { AnalyticsSlot } from './analytics-visibility'
import { analyticsIdle } from './page-idle'
import * as offline from './workspace-offline'
import AnalyticsChart from './AnalyticsCharts'
import { formatAnalyticsAmount } from './format'
import { AnalyticsView, fallbackAnalytics } from './screens/Analytics'
import * as workspaceApi from './workspace-api'
import type { BlockLayout, Expense, WorkspaceBootstrap } from './types'

type ChartMockProps = CanvasHTMLAttributes<HTMLCanvasElement> & { data: { labels?: unknown; datasets?: unknown }; options?: { animation?: unknown }; fallbackContent?: ReactNode }

// Мок ведёт себя как обёртка react-chartjs-2: она зовёт chart.update() — и Chart.js четверть секунды анимирует
// график, — когда между рендерами сменились options, data.labels или data.datasets. Мок считает свои рендеры
// и такие обновления (по названию графика).
const drawn = vi.hoisted(() => ({ renders: 0, updates: [] as string[], animations: [] as unknown[] }))
vi.mock('react-chartjs-2', async () => {
  const { useEffect, useRef } = await import('react')
  function ChartMock({ data, options, fallbackContent, ...canvas }: ChartMockProps) {
    drawn.renders += 1
    drawn.animations.push(options?.animation)
    const mounted = useRef(false)
    useEffect(() => {
      if (mounted.current) drawn.updates.push(String(canvas['aria-label']))
      mounted.current = true
    }, [options, data.labels, data.datasets])
    return <canvas {...canvas}>{fallbackContent}</canvas>
  }
  return { Bar: ChartMock, Doughnut: ChartMock, Line: ChartMock }
})

const TREND = 'Динамика расходов в валюте RSD'
const DOUGHNUT = 'Расходы по категориям в валюте RSD'

function forget() {
  drawn.renders = 0
  drawn.updates.length = 0
  drawn.animations.length = 0
}

const now = new Date().toISOString()

function spent(id: string, amountMinor: number, categoryId = 'products', tagIds: string[] = [], occurredAt = now): Expense {
  return { id, amountMinor, currency: 'RSD', categoryId, note: null, tagIds, occurredAt, createdAt: occurredAt, updatedAt: occurredAt, version: 1, deletedAt: null }
}

function workspace(expenses: Expense[], overrides: Partial<WorkspaceBootstrap> = {}): WorkspaceBootstrap {
  const at = '2026-08-01T00:00:00.000Z'
  const summary = { id: 'workspace-a', name: 'Дом', role: 'owner' as const, version: 1, joinedAt: at }
  return {
    workspaceId: summary.id,
    workspace: summary,
    categories: [
      { id: 'products', name: 'Продукты', color: '#758d69', placement: 'main', sortOrder: 0, createdAt: at, updatedAt: at, archivedAt: null, version: 1 },
      { id: 'home', name: 'Для дома', color: '#b08a5a', placement: 'main', sortOrder: 1, createdAt: at, updatedAt: at, archivedAt: null, version: 1 },
    ],
    tags: [{ id: 'tag-coffee', name: 'кофе', color: null, sortOrder: 0, createdAt: at, updatedAt: at, version: 1 }],
    currencies: [{ code: 'RSD', name: 'Сербский динар', symbol: 'дин.', decimals: 2 }, { code: 'EUR', name: 'Евро', symbol: '€', decimals: 2 }],
    rates: { base: 'RSD', date: now.slice(0, 10), ratesToRsd: { RSD: 1, EUR: 117 } },
    expenses,
    defaultAnalyticsCurrency: 'RSD',
    serverTime: at,
    ...overrides,
  }
}

const historyFilters = { categoryIds: ['home'], tagIds: [], currencies: [], period: 'all' as const, from: now.slice(0, 8) + '01', to: now.slice(0, 10) }

// Колбэки у приложения стабильны — так же и здесь: иначе экран перерисовывался бы от новых функций.
const props = { userId: 'user-a', workspaceId: 'workspace-a', setBootstrap: () => {}, theme: 'light' as const, online: false, onEditScreen: () => {}, onScreensChange: () => {} }

// Экран читает список расходов на каждом своём рендере: по числу чтений видно, рисовался ли он.
function watched(data: WorkspaceBootstrap) {
  const reads = { count: 0 }
  const { expenses, ...rest } = data
  const bootstrap = Object.defineProperty(rest, 'expenses', { enumerable: true, get() { reads.count += 1; return expenses } }) as WorkspaceBootstrap
  return { bootstrap, reads }
}

// Каждый проход по расходам читает дату каждой записи: по числу чтений видно, сколько проходов было.
function dated(list: Expense[]) {
  const reads = { count: 0 }
  const expenses = list.map(({ occurredAt, ...rest }) => Object.defineProperty(rest, 'occurredAt', { enumerable: true, get() { reads.count += 1; return occurredAt } }) as Expense)
  return { expenses, reads }
}

// Кадры анимации идут только по команде теста: так видно, что рисуется на каждом из них.
const frames = new Map<number, FrameRequestCallback>()
let lastFrame = 0
let elapsed = 0

function nextFrame() {
  elapsed += 16
  const due = [...frames.values()]
  frames.clear()
  act(() => { for (const callback of due) callback(performance.now() + elapsed) })
}

beforeAll(async () => {
  // Графики грузятся отдельным куском: один раз дождавшись его, дальше экран рисует их сразу.
  render(<AnalyticsView {...props} bootstrap={workspace([spent('warm-up', 100_000)])}/>)
  await screen.findAllByRole('img', { name: TREND })
  cleanup()
})

beforeEach(() => {
  forget()
  frames.clear()
  elapsed = 0
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++lastFrame, callback); return lastFrame })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id) })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('chart redraws', () => {
  const line = { kind: 'line' as const, labels: ['пн', 'вт'], values: [1200, 350], color: '#758d69', fillColor: 'rgba(117,141,105,.12)', pointRadius: 3, target: 'RSD', textColor: '#73776f', gridColor: 'rgba(32,37,31,.06)', maxTicksLimit: 7 }
  const doughnut = { kind: 'doughnut' as const, labels: ['Продукты', 'Для дома'], values: [100, 50], colors: ['#758d69', '#b08a5a'], target: 'RSD' }
  const bar = { kind: 'bar' as const, labels: ['Пн', 'Вт'], values: [50, 75], color: '#758d69', target: 'RSD', textColor: '#73776f', gridColor: 'rgba(32,37,31,.06)' }

  it('keeps a chart as it is when the same numbers come in new arrays', () => {
    const first = render(<AnalyticsChart {...line}/>)
    const second = render(<AnalyticsChart {...doughnut}/>)
    const third = render(<AnalyticsChart {...bar}/>)
    forget()
    first.rerender(<AnalyticsChart {...line} labels={[...line.labels]} values={[...line.values]}/>)
    second.rerender(<AnalyticsChart {...doughnut} labels={[...doughnut.labels]} values={[...doughnut.values]} colors={[...doughnut.colors]}/>)
    third.rerender(<AnalyticsChart {...bar} labels={[...bar.labels]} values={[...bar.values]}/>)
    expect(drawn.renders).toBe(0)
    expect(drawn.updates).toEqual([])
  })

  it('updates a chart once for new numbers, a new colour or another currency', () => {
    const { rerender } = render(<AnalyticsChart {...line}/>)
    forget()
    rerender(<AnalyticsChart {...line} values={[1200, 400]}/>)
    expect(drawn.updates).toEqual([TREND])
    rerender(<AnalyticsChart {...line} values={[1200, 400]} color="#b1cfa3"/>)
    expect(drawn.updates).toEqual([TREND, TREND])
    rerender(<AnalyticsChart {...line} values={[1200, 400]} color="#b1cfa3" target="EUR"/>)
    expect(drawn.updates).toEqual([TREND, TREND, 'Динамика расходов в валюте EUR'])
    expect(drawn.renders).toBe(3)
  })

  it('redraws no chart when «Аналитика» renders again with the same numbers', () => {
    const bootstrap = workspace([spent('a', 100_000), spent('b', 50_000, 'home', ['tag-coffee'])])
    const { rerender } = render(<AnalyticsView {...props} bootstrap={bootstrap}/>)
    // Линия, круг категорий и круг тегов.
    expect(screen.getAllByRole('img')).toHaveLength(3)
    forget()
    rerender(<AnalyticsView {...props} bootstrap={bootstrap}/>)
    // Фильтр «Истории» живёт в тех же данных пространства, но аналитики не касается.
    rerender(<AnalyticsView {...props} bootstrap={{ ...bootstrap, settings: { historyFilters } }}/>)
    expect(drawn.renders).toBe(0)
    expect(drawn.updates).toEqual([])
  })

  it('updates the charts for new expenses, another theme, accent or currency — and only those that change', () => {
    const bootstrap = workspace([spent('a', 100_000), spent('b', 50_000, 'home', ['tag-coffee'])])
    const { rerender } = render(<AnalyticsView {...props} bootstrap={bootstrap}/>)
    forget()
    const more = { ...bootstrap, expenses: [spent('c', 30_000), ...bootstrap.expenses] }
    rerender(<AnalyticsView {...props} bootstrap={more}/>)
    expect(drawn.updates.sort()).toEqual([TREND, DOUGHNUT, DOUGHNUT])

    // Цвет линии и тегов без своего цвета идёт от темы и акцента; у категорий цвет свой, и их круг не трогается.
    forget()
    rerender(<AnalyticsView {...props} bootstrap={more} theme="dark"/>)
    expect(drawn.updates.sort()).toEqual([TREND, DOUGHNUT])
    forget()
    rerender(<AnalyticsView {...props} bootstrap={more} theme="dark" accent="blue"/>)
    expect(drawn.updates.sort()).toEqual([TREND, DOUGHNUT])

    forget()
    rerender(<AnalyticsView {...props} bootstrap={{ ...more, settings: { analyticsCurrency: 'EUR' } }} theme="dark" accent="blue"/>)
    expect(drawn.updates.sort()).toEqual(['Динамика расходов в валюте EUR', 'Расходы по категориям в валюте EUR', 'Расходы по категориям в валюте EUR'])
  })
})

describe('analytics screen redraws', () => {
  // Вкладка смонтирована всё время, пока открыто пространство, а приложение перерисовывается от каждого касания.
  it('does not render again when the app renders with the same props', () => {
    const { bootstrap, reads } = watched(workspace([spent('a', 100_000)]))
    const { rerender } = render(<AnalyticsView {...props} bootstrap={bootstrap}/>)
    reads.count = 0
    rerender(<AnalyticsView {...props} bootstrap={bootstrap}/>)
    expect(reads.count).toBe(0)
    rerender(<AnalyticsView {...props} bootstrap={bootstrap} theme="dark"/>)
    expect(reads.count).toBeGreaterThan(0)
  })
})

const header = (container: HTMLElement) => ({
  total: () => container.querySelector('.analytics-title h1')!.textContent!.replace(/\s/g, ' '),
  perDay: () => container.querySelector('.analytics-comparison')!.textContent!.replace(/\s/g, ' '),
})

describe('analytics total animation', () => {
  it('начинает с видимой суммы и ограничивает шаг после задержки и смены периода', () => {
    const view = (minor: number) => <AnalyticsView {...props} bootstrap={workspace([spent('a', minor)])}/>
    const { container, rerender } = render(view(10_000))
    const { total } = header(container)
    rerender(view(30_000))
    elapsed += 500
    nextFrame()
    expect(total()).toBe('100')
    elapsed += 300
    nextFrame()
    const shown = Math.round(100 + 200 * (1 - (1 - 40 / 250) ** 3))
    expect(total()).toBe(String(shown))
    rerender(view(5_000))
    elapsed += 500
    nextFrame()
    expect(total()).toBe(String(shown))
    nextFrame()
    expect(Number(total())).toBeLessThan(shown)
    for (let step = 0; step < 20; step++) nextFrame()
    expect(total()).toBe('50')
  })

  it('moves only the numbers on each frame, while the screen and its charts draw once', () => {
    const first = workspace([spent('a', 100_000)])
    const { container, rerender } = render(<AnalyticsView {...props} bootstrap={first}/>)
    const { total, perDay } = header(container)
    // Первое значение — сразу, без анимации.
    expect(total()).toBe('1 000')
    const { bootstrap, reads } = watched({ ...first, expenses: [spent('b', 100_000), ...first.expenses] })
    forget()
    rerender(<AnalyticsView {...props} bootstrap={bootstrap}/>)
    const charts = drawn.renders
    expect(charts).toBeGreaterThan(0)
    reads.count = 0
    const totals = new Set<string>()
    const perDays = new Set<string>()
    for (let frame = 0; frame < 40 && frames.size; frame += 1) {
      nextFrame()
      totals.add(total())
      perDays.add(perDay())
    }
    // Сумма и строка «в день» доезжали кадр за кадром, а не прыгнули.
    expect(totals.size).toBeGreaterThan(5)
    expect(perDays.size).toBeGreaterThan(5)
    const days = (new Date().getDay() + 6) % 7 + 1
    expect(total()).toBe('2 000')
    expect(perDay()).toBe(`${formatAnalyticsAmount(2_000 / days, 'RSD')} в день · 2 операции`.replace(/\s/g, ' '))
    // На кадрах не рисовались ни экран, ни графики.
    expect(reads.count).toBe(0)
    expect(drawn.renders).toBe(charts)
  })

  it('shows the new total at once when the phone asks for less motion', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), media: query, addEventListener: () => {}, removeEventListener: () => {} }))
    const first = workspace([spent('a', 100_000)])
    const { container, rerender } = render(<AnalyticsView {...props} bootstrap={first}/>)
    rerender(<AnalyticsView {...props} bootstrap={{ ...first, expenses: [spent('b', 100_000), ...first.expenses] }}/>)
    expect(header(container).total()).toBe('2 000')
    expect(frames.size).toBe(0)
  })
})

describe('analytics recalculation', () => {
  it('applies hidden changes on the first swipe frame if it comes before idle', async () => {
    const first = workspace([spent('a', 100_000)], { incomes: [spent('pay', 500_000)] })
    const get = vi.spyOn(workspaceApi, 'getAnalytics').mockImplementation(async (_, from, to, currency) => fallbackAnalytics(data, currency, from, to, null))
    const balance = vi.spyOn(workspaceApi, 'getBalance').mockRejectedValue(new Error('offline'))
    const read = vi.spyOn(offline, 'readOutbox').mockResolvedValue([])
    vi.stubGlobal('indexedDB', {})
    let data = first
    const idle = analyticsIdle()
    const page = (visible: boolean) => <AnalyticsSlot idle={idle} visible={visible}><AnalyticsView {...props} bootstrap={data} online/></AnalyticsSlot>
    const { rerender, container } = render(page(true))
    await act(async () => {})
    expect(get).toHaveBeenCalledTimes(2)
    expect(balance).toHaveBeenCalledTimes(1)
    rerender(page(false))
    forget()
    get.mockClear(); balance.mockClear(); read.mockClear()
    const { expenses, reads } = dated([spent('new', 200_000)])
    for (let i = 0; i < 5; i++) {
      data = { ...first, expenses: [spent(String(i), 100_000), ...expenses] }
      rerender(page(false))
    }
    act(() => { window.dispatchEvent(new Event('focus')) })
    await act(async () => {})
    expect(reads.count).toBe(0)
    expect(drawn.renders).toBe(0)
    expect(get).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    expect(balance).not.toHaveBeenCalled()
    let release!: () => void
    read.mockReturnValueOnce(new Promise((resolve) => { release = () => resolve([]) }))
    rerender(page(true))
    expect(container.querySelector('.analytics-title h1')?.textContent?.replace(/\s/g, '')).toBe('3000')
    await act(async () => {})
    expect(balance).not.toHaveBeenCalled()
    await act(async () => release())
    expect(balance).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenCalledTimes(1)
    expect(drawn.updates).toEqual([TREND, DOUGHNUT])
    rerender(page(false))
    rerender(page(true))
    await act(async () => {})
    expect(get).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('prepares the latest expenses and charts at idle and reuses them on the first swipe', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.stubGlobal('requestIdleCallback', undefined)
    const idle = analyticsIdle()
    const first = workspace([spent('a', 100_000)])
    const latest = watched({ ...first, expenses: [spent('b', 200_000), ...first.expenses] })
    let data = first
    const get = vi.spyOn(workspaceApi, 'getAnalytics').mockImplementation(async (_, from, to, currency) => fallbackAnalytics(data, currency, from, to, null))
    const page = (visible: boolean) => <AnalyticsSlot idle={idle} visible={visible}><AnalyticsView {...props} bootstrap={data} online/></AnalyticsSlot>
    const { rerender, container } = render(page(false))
    await act(async () => {})
    expect(get).toHaveBeenCalledTimes(2)
    forget()
    get.mockClear()
    data = { ...first, expenses: [spent('b', 50_000), ...first.expenses] }
    rerender(page(false))
    data = latest.bootstrap
    rerender(page(false))
    expect(latest.reads.count).toBe(0)
    await act(async () => { await vi.advanceTimersByTimeAsync(1100) })
    expect(header(container).total()).toBe('3 000')
    expect(get).toHaveBeenCalledTimes(1)
    expect(drawn.updates).toEqual([TREND, DOUGHNUT])
    expect(drawn.animations.every((animation) => animation === false)).toBe(true)
    expect(frames.size).toBe(0)

    forget()
    latest.reads.count = 0
    const changes = new MutationObserver(() => {})
    changes.observe(container, { subtree: true, characterData: true, childList: true })
    rerender(page(true))
    expect(changes.takeRecords()).toHaveLength(0)
    changes.disconnect()
    await act(async () => {})
    expect(header(container).total()).toBe('3 000')
    expect(latest.reads.count).toBe(0)
    expect(drawn.renders).toBe(0)
    expect(frames.size).toBe(0)
    expect(get).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('prepares the balance after a hidden queue change and does not repeat the check on the swipe (year: %s)', async (year) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.stubGlobal('requestIdleCallback', undefined)
    vi.stubGlobal('indexedDB', {})
    const read = vi.spyOn(offline, 'readOutbox').mockResolvedValue([])
    const subscribe = vi.spyOn(offline, 'subscribeOutbox')
    const balance = vi.spyOn(workspaceApi, 'getBalance').mockRejectedValue(new Error('offline'))
    const idle = analyticsIdle()
    const first = workspace([spent('a', 100_000)], { incomes: [spent('pay', 500_000)] })
    const latest = watched({ ...first, expenses: [spent('b', 200_000), ...first.expenses] })
    let data = first
    vi.spyOn(workspaceApi, 'getAnalytics').mockImplementation(async (_, from, to, currency) => fallbackAnalytics(data, currency, from, to, null))
    const blocks = year ? { shown: ['balance', 'year'], hidden: [] } : undefined
    const reports = year ? 2 : 1
    const page = (visible: boolean) => <AnalyticsSlot idle={idle} visible={visible}><AnalyticsView {...props} bootstrap={data} online blocks={blocks}/></AnalyticsSlot>
    const { rerender } = render(page(false))
    await act(async () => {})
    expect(read).toHaveBeenCalledTimes(1)
    expect(balance).toHaveBeenCalledTimes(reports)
    const notify = subscribe.mock.calls.at(-1)![0]
    read.mockClear()
    balance.mockClear()
    act(() => { notify(props.userId, props.workspaceId); notify(props.userId, props.workspaceId) })
    data = latest.bootstrap
    rerender(page(false))
    expect(read).not.toHaveBeenCalled()
    expect(balance).not.toHaveBeenCalled()
    let release!: () => void
    read.mockReturnValueOnce(new Promise((resolve) => { release = () => resolve([]) }))
    await act(async () => { await vi.advanceTimersByTimeAsync(1100) })
    expect(read).toHaveBeenCalledTimes(1)
    expect(balance).not.toHaveBeenCalled()
    await act(async () => release())
    expect(balance).toHaveBeenCalledTimes(reports)
    latest.reads.count = 0
    rerender(page(true))
    await act(async () => {})
    expect(latest.reads.count).toBe(0)
    expect(read).toHaveBeenCalledTimes(1)
    expect(balance).toHaveBeenCalledTimes(reports)
  })

  it('добавляет год к «Итогу» с целью без нового прохода по расходам', () => {
    const at = '2027-01-20T12:00:00Z'
    const { expenses, reads } = dated([spent('a', 100_000, 'products', [], at)])
    const bootstrap = workspace(expenses, { incomes: [spent('pay', 500_000, 'salary', [], at)],
      goal: { plans: [{ fromMonth: '0000-01', currency: 'RSD', amountMinor: 200_000 }], months: [] } })
    const view = (shown: string[]) => <AnalyticsView {...props} today="2027-02-15" timeZone="Europe/Belgrade"
      bootstrap={bootstrap} blocks={{ shown, hidden: [] }}/>
    const { rerender } = render(view(['balance']))
    reads.count = 0
    rerender(view(['balance', 'year']))
    expect(screen.getByRole('heading', { name: 'Отложено за 1 месяц' })).toBeTruthy()
    expect(reads.count).toBe(0)
  })

  it('does not go over the expenses again when only personal settings change', () => {
    const { expenses, reads } = dated([spent('a', 100_000), spent('b', 50_000, 'home', ['tag-coffee']), { ...spent('c', 1_000), currency: 'EUR' }])
    const bootstrap = workspace(expenses)
    const { rerender } = render(<AnalyticsView {...props} bootstrap={bootstrap}/>)
    reads.count = 0
    rerender(<AnalyticsView {...props} bootstrap={{ ...bootstrap, settings: { historyFilters } }}/>)
    rerender(<AnalyticsView {...props} bootstrap={{ ...bootstrap, settings: { historyFilters, lastCurrency: 'EUR' } }}/>)
    expect(reads.count).toBe(0)
  })

  it('goes over the expenses for «Темп» and «Крупные траты» only while they stand on the screen', () => {
    // Траты давние, вне всех периодов: каждый проход читает дату каждой записи ровно раз.
    const old = Array.from({ length: 20 }, (_, index) => spent(`old-${index}`, 1_000 + index, 'products', [], `2020-01-${10 + (index % 9)}T12:00:00.000Z`))
    const reads = (blocks?: BlockLayout) => {
      const { expenses, reads: counted } = dated(old)
      render(<AnalyticsView {...props} bootstrap={workspace(expenses)} blocks={blocks}/>)
      cleanup()
      return counted.count
    }
    const usual = reads()
    expect(reads({ shown: ['trend', 'pace', 'categories', 'tags'], hidden: ['top', 'calendar'] })).toBe(usual + old.length)
    expect(reads({ shown: ['trend', 'categories', 'top', 'tags'], hidden: ['pace', 'calendar'] })).toBe(usual + old.length)
    // Маленькому «Темпу» прошлый период целиком не нужен.
    expect(reads({ shown: ['trend', 'pace', 'categories', 'tags'], hidden: ['top', 'calendar'], small: ['pace'] })).toBe(usual)
  })

  it('asks the server again only when the expenses really change, not for the same list in a new array', async () => {
    const bootstrap = workspace([spent('a', 100_000)])
    const getAnalytics = vi.spyOn(workspaceApi, 'getAnalytics').mockImplementation(async (_workspace, from, to, currency) => fallbackAnalytics(bootstrap, currency, from, to, null))
    const { rerender } = render(<AnalyticsView {...props} online bootstrap={bootstrap}/>)
    await act(async () => {})
    expect(getAnalytics).toHaveBeenCalledTimes(2)
    // Тот же список в новом массиве — так данные приходят после синхронизации — ответ берётся из кэша.
    rerender(<AnalyticsView {...props} online bootstrap={{ ...bootstrap, expenses: bootstrap.expenses.map((expense) => ({ ...expense })) }}/>)
    await act(async () => {})
    expect(getAnalytics).toHaveBeenCalledTimes(2)
    rerender(<AnalyticsView {...props} online bootstrap={{ ...bootstrap, expenses: [{ ...bootstrap.expenses[0]!, amountMinor: 150_000, version: 2 }] }}/>)
    await act(async () => {})
    expect(getAnalytics).toHaveBeenCalledTimes(3)
    // Вернулись к прежнему списку — снова из кэша.
    rerender(<AnalyticsView {...props} online bootstrap={bootstrap}/>)
    await act(async () => {})
    expect(getAnalytics).toHaveBeenCalledTimes(3)
  })
})

it('строит разрезы за одно чтение дат и сохраняет порядок дней, нули, доли тегов и пропуски курсов', () => {
  const day = '2026-03-29T22:30:00Z' // В Белграде уже понедельник 30-го.
  const { reads, expenses } = dated([
    spent('a', 101, 'products', ['tag-coffee', 'gone', 'b', 'b'], day),
    { ...spent('b', 1, 'products', ['gone'], '2026-03-29T12:00:00Z'), currency: 'EUR' },
    { ...spent('c', 20, 'home', [], day), currency: 'XXX' },
    spent('d', 10, 'products', [], day),
    { ...spent('e', 20, 'home', [], day), deletedAt: day },
    { ...spent('f', 20, 'home', [], day), voidedAt: day },
    spent('g', 20, 'home', [], '2026-03-30T22:00:00Z'),
  ])
  const data = workspace(expenses)
  data.tags!.push({ ...data.tags![0]!, id: 'b', name: 'б' })
  const report = (tag: string | null) => fallbackAnalytics(data, 'RSD', '2026-03-29', '2026-03-30', null, tag, 'Europe/Belgrade')
  const result = report(null)
  expect(reads.count).toBe(5)
  expect(result).toMatchObject({
    totalMinor: 228, expenseCount: 4, convertedCount: 3, missingCurrencies: ['XXX'],
    daily: [{ date: '2026-03-30', amountMinor: 111, count: 2 }, { date: '2026-03-29', amountMinor: 117, count: 1 }],
    categories: [{ categoryId: 'products', amountMinor: 228, count: 3 }, { categoryId: 'home', amountMinor: 0, count: 0 }],
    tags: [{ tagId: null, amountMinor: 127, count: 2 }, { tagId: 'tag-coffee', amountMinor: 51, count: 1 }, { tagId: 'b', amountMinor: 51, count: 1 }],
  })
  expect(result.calendar).toEqual(result.daily)
  expect(result.weekdays.map((point) => point.amountMinor)).toEqual([117, 111, 0, 0, 0, 0, 0])
  expect(report('b')).toMatchObject({ totalMinor: 51, expenseCount: 1, tags: [{ tagId: 'b', amountMinor: 51 }] })
  expect(report('none')).toMatchObject({ totalMinor: 127, expenseCount: 3, convertedCount: 2 })
})

describe('expense report periods', () => {
  const today = '2027-02-15'
  const row = spent('feb', 500, 'products', [], '2027-02-10T12:00:00Z')
  const jan = spent('jan', 300, 'products', [], '2027-01-10T12:00:00Z')
  const page = (data: WorkspaceBootstrap, timeZone = 'Europe/Belgrade') =>
    <AnalyticsView {...props} online bootstrap={data} today={today} period="month" timeZone={timeZone}/>

  it('без сети отличает пустой период от отсутствующего и частично загруженного', () => {
    const view = (data: WorkspaceBootstrap) => <AnalyticsView {...props} bootstrap={data} today={today} period="month"/>
    const base = workspace([], { olderExpenses: 1, expensesSince: '2027-03-01' })
    const { container, rerender } = render(view(base))
    const { total, perDay } = header(container)
    expect(total()).toBe('—')
    expect(perDay()).toBe('Не все записи на телефоне')
    expect(container.querySelectorAll('.analytics-comparison')[1]?.textContent?.trim()).toBe('')
    rerender(view({ ...base, expenses: [row], expensesSince: '2027-02-09' }))
    expect(total()).toBe('—')
    rerender(view({ ...base, expensesSince: '2027-02-01' }))
    expect(total()).toBe('0')
    expect(perDay()).toContain('0 операций')
  })

  it('возвращает сумму старого периода с ответом сервера, при ошибке сохраняет прочерк и повтор', async () => {
    const base = workspace([], { olderExpenses: 1, expensesSince: '2027-03-01' })
    const get = vi.spyOn(workspaceApi, 'getAnalytics').mockRejectedValue(new Error())
    const { container } = render(page(base))
    const { total } = header(container)
    expect(total()).toBe('—')
    await act(async () => {})
    expect(total()).toBe('—')
    get.mockImplementation(async (_, from, to, currency) => fallbackAnalytics(workspace([row]), currency, from, to, null))
    await act(async () => screen.getByRole('button', { name: 'Повторить' }).click())
    expect(total()).toBe('5')
    expect(get).toHaveBeenCalledTimes(4)
  })

  it.each([false, true])('при пропуске курса показывает в шапке ту же сумму, что в категориях (сеть — %s)', async (online) => {
    const base = workspace([{ ...row, amountMinor: 150_00 }, { ...row, id: 'foreign', currency: 'EUR' }],
      { rates: { base: 'RSD', date: today, ratesToRsd: { RSD: 1 } } })
    const get = vi.spyOn(workspaceApi, 'getAnalytics').mockImplementation(async (_, from, to, currency) =>
      fallbackAnalytics(base, currency, from, to, null))
    const { container } = render(<AnalyticsView {...props} online={online} bootstrap={base} today={today} period="month"/>)
    await act(async () => {})
    expect(container.querySelector('.analytics-title h1')?.firstChild?.textContent).toBe('150')
    expect(container.querySelector('.donut-wrap > span')?.textContent).toBe('150')
    expect(header(container).perDay()).toBe('10 RSD в день · 2 операции')
    const warning = screen.getByRole('status').textContent
    expect(warning).toContain('Нет курса: EUR — эти расходы не посчитаны')
    if (!online) expect(warning).toContain('Показаны сохранённые данные')
    expect(get).toHaveBeenCalledTimes(online ? 2 : 0)
  })

  it('без курса для всех трат сохраняет прочерк, предупреждение о валюте и дату снимка', () => {
    const base = workspace([{ ...row, currency: 'EUR' }], { rates: { base: 'RSD', date: today, ratesToRsd: { RSD: 1 } } })
    const { container } = render(<AnalyticsView {...props} bootstrap={base} today={today} period="month"/>)
    expect(header(container).total()).toBe('—')
    expect(screen.getByRole('status').textContent).toMatch(/Нет курса: EUR.*Показаны сохранённые данные/)
  })

  it('invalidates only affected dates including moves, tag shares and deletions', async () => {
    const base = workspace([jan])
    const get = vi.spyOn(workspaceApi, 'getAnalytics').mockImplementation(async (_, from, to, currency) => fallbackAnalytics(base, currency, from, to, null))
    const { rerender } = render(page(base))
    const february = ['2027-02-01', '2027-02-15']
    const january = ['2027-01-01', '2027-01-15']
    const asked = async (...periods: string[][]) => {
      await act(async () => {})
      expect(get.mock.calls.map((call) => call.slice(1, 3))).toEqual(periods)
      get.mockClear()
    }
    await asked(february, january)
    rerender(page({ ...base, expenses: [row, jan] }))
    await asked(february)
    rerender(page({ ...base, expenses: [{ ...row, note: 'кофе', version: 2 }, jan] }))
    await asked()
    const tagged = { ...row, tagIds: ['tag-coffee'] }
    rerender(page({ ...base, expenses: [tagged, jan] }))
    await asked(february)
    const moved = { ...tagged, occurredAt: '2027-01-11T12:00:00Z' }
    // До переноса у февраля есть ещё одна трата, поэтому оба результата новые для кэша.
    const extra = { ...row, id: 'another' }
    rerender(page({ ...base, expenses: [extra, tagged, jan] }))
    await asked(february)
    rerender(page({ ...base, expenses: [extra, moved, jan] }))
    await asked(february, january)
    const deleted = { ...base, expenses: [extra, moved, { ...jan, deletedAt: now }] }
    rerender(page(deleted))
    await asked(january)
    rerender(page(deleted, 'Pacific/Kiritimati'))
    await asked(february, january)
    rerender(page({ ...deleted, serverTime: now }, 'Pacific/Kiritimati'))
    await asked()
    rerender(page({ ...deleted, serverTime: now, rates: { ...base.rates } }, 'Pacific/Kiritimati'))
    await asked()
  })

  it('сравнивает курсы по значениям и учитывает изменения дневного курса только в его периоде', async () => {
    const base = workspace([{ ...row, currency: 'EUR' }, { ...jan, currency: 'EUR' }])
    base.rates.daily = { '2027-01-10': { EUR: 115, RSD: 1 }, '2027-02-10': { EUR: 117, RSD: 1 } }
    const get = vi.spyOn(workspaceApi, 'getAnalytics').mockImplementation(async (_, from, to, currency) => fallbackAnalytics(base, currency, from, to, null))
    const { rerender } = render(page(base))
    await act(async () => {})
    expect(get).toHaveBeenCalledTimes(2)
    get.mockClear()
    const copy = structuredClone(base)
    copy.serverTime = now
    copy.rates.ratesToRsd = { EUR: 117, RSD: 1 }
    copy.rates.daily = { '2027-02-10': { RSD: 1, EUR: 117 }, '2027-01-10': { RSD: 1, EUR: 115 } }
    rerender(page(copy))
    await act(async () => {})
    expect(get).not.toHaveBeenCalled()
    const rates = { ...copy.rates, daily: { ...copy.rates.daily, '2027-01-10': { EUR: 116, RSD: 1 } } }
    rerender(page({ ...copy, rates }))
    await act(async () => {})
    expect(get.mock.calls.map((call) => call[1])).toEqual(['2027-01-01'])
    get.mockClear()
    rerender(page({ ...copy, rates: { ...rates, ratesToRsd: { EUR: 119, RSD: 1 } } }))
    await act(async () => {})
    expect(get.mock.calls.map((call) => call[1])).toEqual(['2027-02-01', '2027-01-01'])
  })

  it('сверяет по новому снимку только период, которого нет на телефоне', async () => {
    const base = workspace([row], { olderExpenses: 1, expensesSince: '2027-02-01' })
    const get = vi.spyOn(workspaceApi, 'getAnalytics').mockImplementation(async (_, from, to, currency) => fallbackAnalytics(base, currency, from, to, null))
    const { rerender } = render(page(base))
    await act(async () => {})
    get.mockClear()
    rerender(page({ ...structuredClone(base), serverTime: now }))
    await act(async () => {})
    expect(get.mock.calls.map((call) => call[1])).toEqual(['2027-01-01'])
  })

  it('uses the current answer before a missing previous period arrives and leaves its line blank', async () => {
    const base = workspace([], { olderExpenses: 1, expensesSince: '2027-02-01' })
    let release!: () => void
    vi.spyOn(workspaceApi, 'getAnalytics').mockImplementation(async (_, from, to, currency) => {
      if (from === '2027-01-01') await new Promise<void>((resolve) => { release = resolve })
      return fallbackAnalytics(workspace([row, jan]), currency, from, to, null)
    })
    const { container } = render(page(base))
    await act(async () => {})
    const lines = container.querySelectorAll('.analytics-comparison')
    expect(lines[0]?.textContent).toContain('1 операция')
    expect(lines[1]?.textContent?.trim()).toBe('')
    await act(async () => release())
    expect(lines[1]?.textContent).toContain('+67%')
  })
})
