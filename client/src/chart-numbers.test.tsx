// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AnalyticsView } from './screens/Analytics'
import { record, timeZone } from './test/fixtures/february-2027'
import type { WorkspaceBootstrap } from './types'

// У jsdom нет размеров и рисования. Попадание в точку, столбик или дугу определяет настоящий Chart.js.
beforeEach(() => {
  const reset = document.createElement('style')
  reset.textContent = '* { padding: 0; margin: 0; border: 0; box-sizing: border-box }'
  document.head.append(reset)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 160))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    const context = { canvas: this, measureText: (text: string) => ({ width: text.length * 6 }) }
    return new Proxy(context, { get: (obj, key) => Reflect.get(obj, key) ?? (() => {}) }) as CanvasRenderingContext2D
  })
  return () => reset.remove()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const at = '2027-02-15T09:40:00+01:00'
const data: WorkspaceBootstrap = {
  workspaceId: 'test',
  workspace: { id: 'test', name: 'Дом', role: 'owner', version: 1, joinedAt: at },
  categories: ['Кафе', 'Покупки'].map((name, sortOrder) => ({
    id: String(sortOrder), name, color: '#758d69', placement: 'main', sortOrder, createdAt: at, updatedAt: at, archivedAt: null, version: 1,
  })),
  tags: [{ id: 'tag', name: 'кофе', color: null, sortOrder: 0, createdAt: at, updatedAt: at, version: 1 }],
  expenses: [
    { ...record('2027-02-08', '0', 1000), tagIds: ['tag'] },
    record('2027-02-08', '1', 250),
    record('2027-02-02', '1', 2750),
  ],
  currencies: [{ code: 'RSD', name: 'Динар', symbol: 'дин.', decimals: 2 }, { code: 'EUR', name: 'Евро', symbol: '€', decimals: 2 }],
  rates: { base: 'RSD', date: '2027-02-15', ratesToRsd: { RSD: 1, EUR: 100 } },
  defaultAnalyticsCurrency: 'RSD', settings: { analyticsCurrency: 'EUR' }, serverTime: at,
}

async function show(small: boolean, range?: { from: string; to: string }) {
  const shown = ['trend', 'weekdays', 'calendar', 'categories', 'tags']
  const edit = vi.fn()
  render(<AnalyticsView onEditScreen={edit} userId="test" workspaceId="test" bootstrap={data} theme="light" online={false}
    today="2027-02-15" timeZone={timeZone} period={range ? 'range' : 'month'} range={range}
    blocks={{ shown, hidden: [], small: small ? shown : [] }}/>)
  await screen.findByRole('img', { name: /Динамика/ })
  return edit
}

const card = (name: string) => within(screen.getByRole('heading', { name }).closest<HTMLElement>('.chart-card')!)
const tap = (name: string, x: number, y: number) => fireEvent.click(card(name).getByRole('img'), { clientX: x, clientY: y })
const numbers = (name: string) => card(name).queryByRole('status')?.textContent?.replace(/\s/g, ' ')

describe.each([false, true])('цифры на графиках, маленькая карточка — %s', (small) => {
  it('находит ближайший день и без видимых точек, повторное касание и касание мимо убирают сумму', async () => {
    await show(small)
    const pick = () => tap('Динамика', small ? 160 : 172, 80)
    pick()
    expect(numbers('Динамика')).toBe('8 февр. 2027Ушло12,50 €')
    pick()
    expect(numbers('Динамика')).toBeUndefined()
    pick()
    fireEvent.pointerDown(screen.getByRole('heading', { name: 'Динамика' }))
    expect(numbers('Динамика')).toBeUndefined()
  })

  it('различает вторник и воскресенье и показывает среднее, в том числе ноль', async () => {
    await show(small)
    const name = 'По дням недели'
    tap(name, small ? 68 : 90, 60)
    expect(numbers(name)).toBe('ВторникВ среднем14 €')
    tap(name, 295, 60)
    expect(numbers(name)).toBe('ВоскресеньеВ среднем0 €')
    tap(name, 295, 60)
    expect(numbers(name)).toBeUndefined()
  })

  it('выбирает день в нижнем ряду подписей и у левого края холста', async () => {
    await show(small)
    // Холст 320 × 160. Внизу тот же день, что и над подписью, на оси Y — первый.
    tap('Динамика', small ? 160 : 172, 159)
    expect(numbers('Динамика')).toBe('8 февр. 2027Ушло12,50 €')
    tap('Динамика', 1, 80)
    expect(numbers('Динамика')).toMatch(/^1 февр\./)
    tap('Динамика', 1, 159)
    expect(numbers('Динамика')).toBeUndefined()

    const name = 'По дням недели'
    tap(name, small ? 68 : 90, 159)
    expect(numbers(name)).toBe('ВторникВ среднем14 €')
    tap(name, 1, 80)
    expect(numbers(name)).toMatch(/^Понедельник/)
    tap(name, 1, 159)
    expect(numbers(name)).toBeUndefined()
  })

  it('показывает сумму двух трат в валюте аналитики, на пустых и будущих днях — ноль', async () => {
    await show(small)
    const day = (n: number) => card('Календарь').getByRole('button', { name: `${n} февр. 2027` })
    fireEvent.click(day(8))
    expect(day(8).getAttribute('aria-pressed')).toBe('true')
    expect(numbers('Календарь')).toBe('8 февр. 2027Ушло12,50 €')
    fireEvent.click(day(8))
    expect(numbers('Календарь')).toBeUndefined()
    for (const n of [10, 20]) {
      fireEvent.click(day(n))
      expect(numbers('Календарь')).toBe(`${n} февр. 2027Ушло0 €`)
    }
    fireEvent.click(screen.getByRole('heading', { name: 'Календарь' }))
    expect(numbers('Календарь')).toBeUndefined()
  })
})

it.each([['Категории', 'Кафе'], ['Теги', '#кофе']])('показывает сумму и долю на круге «%s», не раскрывая список', async (name, label) => {
  await show(false)
  // Верхняя правая четверть — 10 из 40 евро. Слева — остальные три четверти.
  tap(name, 208, 32)
  expect(numbers(name)).toBe(`${label}Ушло10 €Доля25%`)
  expect(card(name).getByRole('button', { name: new RegExp(label) }).getAttribute('aria-expanded')).toBe('false')
  tap(name, 92, 80)
  expect(numbers(name)).toContain('Ушло30 €Доля75%')
  tap(name, 92, 80)
  expect(numbers(name)).toBeUndefined()
  tap(name, 208, 32)
  tap(name, 160, 80)
  expect(numbers(name)).toBeUndefined()
})

it('в длинных «Датах» различает день в сетке месяца и сумму недели на линии', async () => {
  await show(true, { from: '2026-12-01', to: '2027-02-14' })
  fireEvent.click(card('Календарь').getByRole('button', { name: '8 февр. 2027' }))
  expect(numbers('Календарь')).toBe('8 февр. 2027Ушло12,50 €')
  tap('Динамика', 315, 70)
  expect(numbers('Календарь')).toBeUndefined()
  expect(numbers('Динамика')).toMatch(/^8–14 февр.*Ушло12,50 €$/)
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(numbers('Динамика')).toBeUndefined()
})

it('отдаёт свайп и прокрутку браузеру, за удержанием не следует выбор точки', async () => {
  const edit = await show(false)
  vi.useFakeTimers()
  const canvas = card('Динамика').getByRole('img')
  const start = () => fireEvent.touchStart(canvas, { touches: [{ clientX: 172, clientY: 80 }] })
  for (const [clientX, clientY] of [[50, 80], [172, 30]]) {
    expect(start()).toBe(true)
    expect(fireEvent.touchMove(canvas, { touches: [{ clientX, clientY }] })).toBe(true)
    act(() => vi.advanceTimersByTime(600))
    fireEvent.touchEnd(canvas)
    expect(edit).not.toHaveBeenCalled()
    expect(numbers('Динамика')).toBeUndefined()
  }
  start()
  act(() => vi.advanceTimersByTime(600))
  fireEvent.touchEnd(canvas)
  tap('Динамика', 172, 80)
  expect(edit).toHaveBeenCalledWith('analytics', 'hold')
  expect(numbers('Динамика')).toBeUndefined()
})
