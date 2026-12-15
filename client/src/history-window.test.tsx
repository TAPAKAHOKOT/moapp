// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { useState } from 'react'
import { HISTORY_FIRST_ROWS, HISTORY_MORE_ROWS, HistoryView, LIGHT_FADE_MS, LIGHT_HOLD_MS, LIGHT_REACH, LIST_FADE_MS, LONG_PRESS_MS, ROW_MOTION_MS, ROW_PRESS_DELAY_MS } from './screens/History'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as workspaceApi from './workspace-api'
import * as format from './format'
import type { Expense, WorkspaceBootstrap } from './types'

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

// Записи по нескольку в день, от свежих к старым: так в окно попадают и целые дни, и последний — частично.
function bootstrapWith(count: number): WorkspaceBootstrap {
  const workspace = { id: 'workspace-a', name: 'Дом', role: 'owner' as const, version: 1, joinedAt: '2026-01-01T00:00:00.000Z' }
  const start = Date.parse('2026-09-20T12:00:00.000Z')
  const expenses: Expense[] = Array.from({ length: count }, (_, index) => {
    const at = new Date(start - Math.floor(index / 3) * 86_400_000 - (index % 3) * 3_600_000).toISOString()
    return { id: `e${index}`, amountMinor: 1_000 + index, currency: 'RSD', categoryId: 'products', note: null, occurredAt: at, createdAt: at, updatedAt: at, version: 1, deletedAt: null }
  })
  return {
    workspaceId: workspace.id,
    workspace,
    categories: [{ id: 'products', name: 'Продукты', color: '#758d69', placement: 'main', sortOrder: 0, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', archivedAt: null, version: 1 }],
    currencies: [{ code: 'RSD', name: 'Сербский динар', symbol: 'дин.', decimals: 2 }],
    rates: { base: 'RSD', date: '2026-09-20', ratesToRsd: { RSD: 1 } },
    tags: [],
    expenses,
    defaultAnalyticsCurrency: 'RSD',
    serverTime: '2026-09-20T14:00:00.000Z',
  }
}

// Обёртки GlideSlot ставят себе прежнюю высоту и трогаются пакетом в микрозадаче — после перерисовки, до кадра.
const glidesStart = () => act(async () => {})
const props = { userId: 'user-a', workspaceId: 'workspace-a', setBootstrap: vi.fn(), edit: vi.fn(), createNew: vi.fn(), refreshPending: vi.fn() }

// Поддельный IntersectionObserver: тест сам решает, когда отступ под нарисованными строками подошёл к экрану.
class FakeObserver {
  static live = new Set<FakeObserver>()
  targets = new Set<Element>()
  constructor(readonly callback: IntersectionObserverCallback, readonly options: IntersectionObserverInit = {}) {}
  observe(target: Element) { this.targets.add(target); FakeObserver.live.add(this) }
  unobserve(target: Element) { this.targets.delete(target) }
  disconnect() { this.targets.clear(); FakeObserver.live.delete(this) }
  takeRecords() { return [] }
}

function stubObserver() {
  FakeObserver.live.clear()
  vi.stubGlobal('IntersectionObserver', FakeObserver)
}

const reachRest = () => act(() => {
  for (const observer of [...FakeObserver.live]) {
    const entries = [...observer.targets].map((target) => ({ target, isIntersecting: true, intersectionRatio: 1, boundingClientRect: target.getBoundingClientRect(), intersectionRect: target.getBoundingClientRect(), rootBounds: null, time: 0 }))
    observer.callback(entries as unknown as IntersectionObserverEntry[], observer as unknown as IntersectionObserver)
  }
})

const rows = (container: HTMLElement) => container.querySelectorAll('.history-expense').length

// Отступ под нарисованными строками оказался в `gap` пикселях выше нижнего края области наблюдения.
const jumpRest = (gap: number) => act(() => {
  for (const observer of [...FakeObserver.live]) {
    const entries = [...observer.targets].map((target) => ({ target, isIntersecting: true, intersectionRatio: 1, boundingClientRect: { top: 1_000 }, intersectionRect: { top: 1_000 }, rootBounds: { bottom: 1_000 + gap }, time: 0 }))
    observer.callback(entries as unknown as IntersectionObserverEntry[], observer as unknown as IntersectionObserver)
  }
})

// jsdom ничего не раскладывает: каждая нарисованная строка — ROW_STRIDE пикселей, дни без заголовков.
const ROW_STRIDE = 62
function layRows() {
  vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('history-rest') ? (this.parentElement?.querySelectorAll('.history-expense').length ?? 0) * ROW_STRIDE : 0
  })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('history-day') ? this.querySelectorAll('.history-expense').length * ROW_STRIDE : 0
  })
}

describe('history window', () => {
  it('draws the first rows, keeps room for the rest and adds more as the rest comes near', () => {
    stubObserver()
    const { container } = render(<HistoryView {...props} bootstrap={bootstrapWith(400)}/>)

    expect(rows(container)).toBe(HISTORY_FIRST_ROWS)
    expect(container.querySelector('.history-rest')).not.toBeNull()
    // Итог и счётчик считаются по всем записям, а не по нарисованным.
    expect(container.querySelector('.history-total-line')?.textContent).toContain('400 записей')

    reachRest()
    expect(rows(container)).toBe(HISTORY_FIRST_ROWS + HISTORY_MORE_ROWS)
    // Порции идут, пока отступ снова и снова подходит к экрану; последняя — остаток, и отступ уходит.
    let portions = 1
    while (container.querySelector('.history-rest') && portions < 100) { reachRest(); portions++ }
    expect(rows(container)).toBe(400)
    expect(portions).toBe(Math.ceil((400 - HISTORY_FIRST_ROWS) / HISTORY_MORE_ROWS))
  })

  // Порция приходит посреди флика и должна уложиться в кадр: она дорисовывает только свои строки, а уже нарисованные
  // React не трогает (мемо-строки со стабильными колбэками). Каждая строка при отрисовке один раз форматирует сумму.
  it('draws a portion of a few screens and only its own rows, not the rows already on screen', () => {
    stubObserver()
    const { container } = render(<HistoryView {...props} bootstrap={bootstrapWith(400)}/>)
    const drawn = vi.spyOn(format, 'money')
    reachRest()
    expect(rows(container)).toBe(HISTORY_FIRST_ROWS + HISTORY_MORE_ROWS)
    expect(drawn).toHaveBeenCalledTimes(HISTORY_MORE_ROWS)
    // Порция — несколько экранов, а не год: 200 строк за раз были рывком посреди флика на iPhone.
    expect(HISTORY_MORE_ROWS).toBeLessThanOrEqual(40)
  })

  it('watches for the rest from the page it scrolls in, two screens ahead', () => {
    stubObserver()
    const { container } = render(<div className="page-slot"><HistoryView {...props} bootstrap={bootstrapWith(300)}/></div>)
    const [observer] = [...FakeObserver.live]
    expect(observer?.options.root).toBe(container.querySelector('.page-slot'))
    expect(observer?.options.rootMargin).toMatch(/ 200% 0px$/)
    expect([...observer!.targets]).toEqual([container.querySelector('.history-rest')])
  })

  it('goes back to the first rows when a filter or the search changes', () => {
    stubObserver()
    const { container } = render(<HistoryView {...props} bootstrap={bootstrapWith(400)}/>)
    reachRest()
    expect(rows(container)).toBe(HISTORY_FIRST_ROWS + HISTORY_MORE_ROWS)

    // Код валюты есть в тексте каждой записи: поиск оставляет все 400, но окно начинается сначала.
    fireEvent.click(screen.getByRole('button', { name: 'Поиск' }))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'rsd' } })
    expect(rows(container)).toBe(HISTORY_FIRST_ROWS)
    expect(container.querySelector('.history-total-line')?.textContent).toContain('400 записей')
  })

  it('при смене фильтра и вида рисует короткое окно, но считает весь день и все подходящие записи', () => {
    stubObserver()
    vi.spyOn(workspaceApi, 'saveMemberSettings').mockImplementation(() => {})
    const data = bootstrapWith(96)
    const first = data.expenses[0]!
    const category = data.categories[0]!
    data.categories.push({ ...category, id: 'other', name: 'Другое' })
    data.tags = [{ ...category, id: 'tag', name: 'Тег' }]
    data.expenses = data.expenses.map((item, i) => ({
      ...item, occurredAt: first.occurredAt, categoryId: i < 80 ? category.id : 'other', tagIds: i < 60 ? ['tag'] : [],
    }))
    data.incomeCategories = [{ ...category, name: 'Доход' }]
    data.incomes = data.expenses.slice(0, 50).map((item) => ({ ...item, id: 'i' + item.id, tagIds: [] }))
    const { container } = render(<HistoryView {...props} bootstrap={data}/>)
    const sum = (count: number, currency = true) => format.money(
      data.expenses.slice(0, count).reduce((total, item) => total + item.amountMinor, 0), 'RSD', data.currencies, currency,
    )
    const check = (count: string, total: string) => {
      expect(rows(container)).toBe(36)
      expect(container.querySelector('.history-total-line')?.textContent).toContain(count)
      expect(container.querySelector('.history-total')?.textContent).toBe(total)
      expect(container.querySelector('.history-date b')?.textContent).toBe(total)
      reachRest()
      expect(rows(container)).toBeGreaterThan(36)
    }
    const pick = (label: string, name: string) => {
      fireEvent.click(screen.getByRole('button', { name: label }))
      fireEvent.click(screen.getByRole('option', { name }))
      fireEvent.click(screen.getByRole('button', { name: 'Готово' }))
    }
    reachRest()
    pick('Категория истории', 'Продукты')
    check('80 из 96 записей', sum(80))
    pick('Тег истории', 'Тег')
    check('60 из 96 записей', sum(60))
    fireEvent.click(screen.getByRole('button', { name: 'Сбросить' }))
    check('96 записей', sum(96))
    fireEvent.click(screen.getByRole('radio', { name: 'Доходы' }))
    check('50 записей', '+' + sum(50))
    fireEvent.click(screen.getByRole('radio', { name: 'Все' }))
    check('146 записей', `+${sum(50, false)} · −${sum(96)}`)
    fireEvent.click(screen.getByRole('radio', { name: 'Расходы' }))
    check('96 записей', sum(96))
  })

  it('при смене фильтра сохраняет место и запас двух экранов даже у коротких строк', () => {
    stubObserver()
    const { container } = render(<div className="page-slot"><HistoryView {...props} bootstrap={bootstrapWith(400)}/></div>)
    const slot = container.querySelector<HTMLElement>('.page-slot')!
    Object.defineProperty(slot, 'clientHeight', { value: 850 })
    reachRest()
    reachRest()
    slot.scrollTop = 2_800
    fireEvent.click(screen.getByRole('button', { name: 'Поиск' }))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'rsd' } })
    expect(slot.scrollTop).toBe(2_800)
    expect(rows(container) * ROW_STRIDE).toBeGreaterThanOrEqual(slot.scrollTop + slot.clientHeight * 3)
    expect(rows(container)).toBeLessThan(96)
  })

  it('fills the whole gap at once when the rest is reached by a jump of the scroll bar', () => {
    stubObserver()
    layRows()
    const { container } = render(<HistoryView {...props} bootstrap={bootstrapWith(1_000)}/>)
    // До экрана 31 000 px пустоты — это 500 строк по 62 px, больше обычной порции.
    jumpRest(500 * ROW_STRIDE)
    expect(rows(container)).toBe(HISTORY_FIRST_ROWS + 500)
    // Отступ рядом, но пустоты мало — дорисовывается обычная порция.
    jumpRest(10 * ROW_STRIDE)
    expect(rows(container)).toBe(HISTORY_FIRST_ROWS + 500 + HISTORY_MORE_ROWS)
  })

  it('goes back to the first rows on «Сбросить» and when the screen is being arranged', () => {
    stubObserver()
    const { container, rerender } = render(<HistoryView {...props} bootstrap={bootstrapWith(400)}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Поиск' }))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'rsd' } })
    reachRest()
    expect(rows(container)).toBe(HISTORY_FIRST_ROWS + HISTORY_MORE_ROWS)
    fireEvent.click(screen.getByRole('button', { name: 'Сбросить' }))
    expect(rows(container)).toBe(HISTORY_FIRST_ROWS)

    reachRest()
    expect(rows(container)).toBe(HISTORY_FIRST_ROWS + HISTORY_MORE_ROWS)
    rerender(<HistoryView {...props} bootstrap={bootstrapWith(400)} editing/>)
    expect(rows(container)).toBe(HISTORY_FIRST_ROWS)
  })

  it('draws every row where IntersectionObserver is missing', () => {
    const { container } = render(<HistoryView {...props} bootstrap={bootstrapWith(400)}/>)
    expect(rows(container)).toBe(400)
    expect(container.querySelector('.history-rest')).toBeNull()
  })

  it('keeps the strip of older records after the rest, seen only at the very end', () => {
    stubObserver()
    const { container } = render(<HistoryView {...props} bootstrap={bootstrapWith(300)} older={{ count: 12, since: '2025-09-01', busy: false, load: vi.fn() }}/>)
    const order = [...container.querySelector('.history-page')!.children].map((node) => node.className)
    expect(order.slice(order.indexOf('history-list'))).toEqual(['history-list', 'history-rest', 'history-older'])
  })

  it('drops the extra rows once the tab is left near its top, and keeps them when left deep in the list', async () => {
    stubObserver()
    vi.useFakeTimers()
    const { container } = render(<div className="pager"><div className="page-slot"><HistoryView {...props} bootstrap={bootstrapWith(400)}/></div></div>)
    const slot = container.querySelector<HTMLElement>('.page-slot')!
    reachRest()
    expect(rows(container)).toBe(HISTORY_FIRST_ROWS + HISTORY_MORE_ROWS)

    // Ушли далеко вниз: окно остаётся, чтобы вернуться на то же место.
    Object.defineProperty(slot, 'scrollTop', { configurable: true, value: 5_000 })
    await act(async () => { slot.setAttribute('inert', '') })
    act(() => vi.advanceTimersByTime(2_000))
    expect(rows(container)).toBe(HISTORY_FIRST_ROWS + HISTORY_MORE_ROWS)

    await act(async () => { slot.removeAttribute('inert') })
    Object.defineProperty(slot, 'scrollTop', { configurable: true, value: 0 })
    await act(async () => { slot.setAttribute('inert', '') })
    // Пока лента вкладок едет, строки не снимаются: перерисовка посреди анимации стоила бы кадра.
    act(() => vi.advanceTimersByTime(300))
    fireEvent.scroll(container.querySelector('.pager')!)
    act(() => vi.advanceTimersByTime(300))
    expect(rows(container)).toBe(HISTORY_FIRST_ROWS + HISTORY_MORE_ROWS)
    act(() => vi.advanceTimersByTime(2_000))
    expect(rows(container)).toBe(HISTORY_FIRST_ROWS)
  })

  it('drops the extra rows when the tab is left within two screens of its top, not further', async () => {
    stubObserver()
    vi.useFakeTimers()
    const { container } = render(<div className="pager"><div className="page-slot"><HistoryView {...props} bootstrap={bootstrapWith(400)}/></div></div>)
    const slot = container.querySelector<HTMLElement>('.page-slot')!
    Object.defineProperty(slot, 'clientHeight', { configurable: true, value: 659 })
    reachRest()
    const leaveAt = async (scrollTop: number) => {
      Object.defineProperty(slot, 'scrollTop', { configurable: true, value: scrollTop })
      await act(async () => { slot.setAttribute('inert', '') })
      act(() => vi.advanceTimersByTime(2_000))
      await act(async () => { slot.removeAttribute('inert') })
    }
    // Два экрана — 1 318 px: с 1 400 px строки остаются, с 1 000 px — снимаются.
    await leaveAt(1_400)
    expect(rows(container)).toBe(HISTORY_FIRST_ROWS + HISTORY_MORE_ROWS)
    await leaveAt(1_000)
    expect(rows(container)).toBe(Math.ceil((1_000 + 659 * 3) / ROW_STRIDE))
  })
})

describe('history rows at rest', () => {
  // Мышью: строку тянут и отпускают, клик следом за жестом строка гасит сама.
  const drag = (row: Element, from: number, to: number) => {
    fireEvent.pointerDown(row, { pointerType: 'mouse', button: 0, clientX: from, clientY: 20 })
    fireEvent.pointerMove(row, { pointerType: 'mouse', clientX: to, clientY: 20 })
    fireEvent.pointerUp(row, { pointerType: 'mouse', clientX: to, clientY: 20 })
    fireEvent.click(row.querySelector('.history-row')!)
  }
  const tapRow = (row: Element) => {
    fireEvent.pointerDown(row, { pointerType: 'mouse', button: 0, clientX: 150, clientY: 20 })
    fireEvent.pointerUp(row, { pointerType: 'mouse', clientX: 150, clientY: 20 })
    fireEvent.click(row.querySelector('.history-row')!)
  }
  const later = (time: number) => act(() => vi.advanceTimersByTime(time))
  const shift = (row: Element) => parseFloat(row.querySelector<HTMLElement>('.history-swipe')!.style.transform.slice('translateX('.length)) || 0
  const deleteOf = (row: Element) => row.querySelector('.history-swipe-delete')
  const deletes = (container: HTMLElement) => container.querySelectorAll('.history-swipe-delete')
  const is = (row: Element, name: string) => row.classList.contains(name)

  it('не передаёт сдвиг карточек и строк CSS-переходам', () => {
    const root = dirname(fileURLToPath(import.meta.url))
    const styles = readFileSync(resolve(root, 'styles.css'), 'utf8')
    const layout = readFileSync(resolve(root, 'workspace-layout.css'), 'utf8')
    expect(styles + layout).not.toMatch(/transition(?:-property)?\s*:[^;{}]*\b(?:transform|translate|all)\b/)
    expect(styles).not.toMatch(/\.keypad button:active\s*\{[^}]*scale\(/)
  })

  it('мгновенно уменьшает нажатые кнопки и вкладки, у клавиш меняет только фон', () => {
    const root = dirname(fileURLToPath(import.meta.url))
    const css = ['styles.css', 'workspace-layout.css'].map((file) => readFileSync(resolve(root, file), 'utf8')).join('\n')
    const rule = (selector: string) => css.split('}')
      .map((block) => block.split('{'))
      .find(([selectors]) => selectors.split(',').some((part) => part.trim() === selector))?.[1]
    for (const [selector, scale] of [
      ['.entry-new:active:not(:disabled)', '.96'], ['.category-grid button:active', '.96'],
      ['.primary:active:not(:disabled)', '.97'], ['.bottom-nav button:active span', '.86'],
      ['.period-sheet button:not(.icon-button):active', '0.97'], ['.calendar-grid button:active', '0.94'],
    ]) {
      expect(rule(selector)).toContain(`transform: scale(${scale})`)
      expect(rule(selector)).not.toContain('opacity:')
    }
    expect(rule('.keypad button:active')).toContain('background: var(--soft)')
  })

  it('draws resting rows without the delete button and with their plain class', () => {
    const { container } = render(<HistoryView {...props} bootstrap={bootstrapWith(5)}/>)
    expect(deletes(container)).toHaveLength(0)
    expect([...container.querySelectorAll('.history-expense')].map((row) => row.className)).toEqual(Array(5).fill('history-expense'))
    // Чекбокс выбора остаётся у каждой строки: его появление анимировано.
    expect(container.querySelectorAll('.history-expense .expense-check')).toHaveLength(5)
  })

  it('keeps the delete button under a row that is dragged, open and sliding back after a tap', () => {
    vi.useFakeTimers()
    const { container } = render(<HistoryView {...props} bootstrap={bootstrapWith(5)}/>)
    const [row, other] = container.querySelectorAll('.history-expense')

    fireEvent.pointerDown(row!, { pointerType: 'mouse', button: 0, clientX: 300, clientY: 20 })
    fireEvent.pointerMove(row!, { pointerType: 'mouse', clientX: 220, clientY: 20 })
    expect(row!.classList.contains('dragging')).toBe(true)
    expect(deleteOf(row!)).not.toBeNull()
    fireEvent.pointerUp(row!, { pointerType: 'mouse', clientX: 220, clientY: 20 })
    fireEvent.click(row!.querySelector('.history-row')!)
    expect(is(row!, 'open')).toBe(true)
    expect(screen.getByRole('button', { name: 'Удалить' })).toBe(deleteOf(row!))
    // Строка доехала до открытого положения — это не конец закрытия, кнопка на месте.
    later(260)
    expect(deleteOf(row!)).not.toBeNull()

    tapRow(row!)
    expect(is(row!, 'closing')).toBe(true)
    expect(is(row!, 'open')).toBe(false)
    expect(deleteOf(row!)).not.toBeNull()
    later(64)
    expect(shift(row!)).toBeGreaterThan(-84)
    expect(shift(row!)).toBeLessThan(0)
    expect(deleteOf(row!)).not.toBeNull()
    later(260)
    expect(deleteOf(row!)).toBeNull()
    expect(row!.className).toBe('history-expense')
    expect(other!.className).toBe('history-expense')
    expect(deletes(container)).toHaveLength(0)
  })

  it('перехватывает строку в пути и отсчитывает жест от видимого сдвига', () => {
    vi.useFakeTimers()
    const { container } = render(<HistoryView {...props} bootstrap={bootstrapWith(5)}/>)
    const row = container.querySelector('.history-expense')!
    drag(row, 300, 250)
    later(48)
    const shown = shift(row)
    expect(shown).toBeLessThan(-50)
    expect(shown).toBeGreaterThan(-84)
    const point = { pointerType: 'mouse', button: 0, clientX: 180, clientY: 20 }
    fireEvent.pointerDown(row, point)
    later(300)
    expect(shift(row)).toBe(shown)
    const end = { ...point, clientX: 180 - shown - 40 }
    fireEvent.pointerMove(row, end)
    expect(shift(row)).toBeCloseTo(-40)
    fireEvent.pointerUp(row, end)
    expect(is(row, 'closing')).toBe(true)
    expect(deleteOf(row)).not.toBeNull()
    later(260)
    expect(shift(row)).toBe(0)
    expect(deleteOf(row)).toBeNull()
  })

  it('lets the open row slide home with its button when another row opens', () => {
    vi.useFakeTimers()
    const { container } = render(<HistoryView {...props} bootstrap={bootstrapWith(5)}/>)
    const [first, second] = container.querySelectorAll('.history-expense')
    drag(first!, 300, 200)
    drag(second!, 300, 200)
    expect(is(second!, 'open')).toBe(true)
    expect(is(first!, 'closing')).toBe(true)
    expect(is(first!, 'open')).toBe(false)
    expect(deleteOf(first!)).not.toBeNull()
    later(260)
    expect(deleteOf(first!)).toBeNull()
    expect(deletes(container)).toHaveLength(1)
  })

  it('does not wait for a slide when the released row never left its place', () => {
    const { container } = render(<HistoryView {...props} bootstrap={bootstrapWith(5)}/>)
    const [row] = container.querySelectorAll('.history-expense')
    // Вправо закрытая строка не едет: сдвиг остаётся нулевым, и ехать на место нечему.
    fireEvent.pointerDown(row!, { pointerType: 'mouse', button: 0, clientX: 100, clientY: 20 })
    fireEvent.pointerMove(row!, { pointerType: 'mouse', clientX: 160, clientY: 20 })
    expect(row!.classList.contains('dragging')).toBe(true)
    fireEvent.pointerUp(row!, { pointerType: 'mouse', clientX: 160, clientY: 20 })
    expect(row!.className).toBe('history-expense')
    expect(deleteOf(row!)).toBeNull()
  })

  it('при сокращённом движении ставит строку сразу', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    const { container } = render(<HistoryView {...props} bootstrap={bootstrapWith(5)}/>)
    const row = container.querySelector('.history-expense')!
    drag(row, 300, 246)
    expect(shift(row)).toBe(-84)
    tapRow(row)
    expect(shift(row)).toBe(0)
    expect(deleteOf(row)).toBeNull()
  })

  it('keeps the old layers for a row whose payment did not go through', () => {
    const bootstrap = bootstrapWith(3)
    bootstrap.expenses[1] = { ...bootstrap.expenses[1]!, voidedAt: '2026-09-20T12:00:00.000Z', voidReason: null }
    const { container } = render(<HistoryView {...props} bootstrap={bootstrap}/>)
    expect([...container.querySelectorAll('.history-expense')].map((row) => row.className)).toEqual(['history-expense', 'history-expense voided', 'history-expense'])
    expect(deletes(container)).toHaveLength(0)
  })

  it('still deletes a record from its swipe button', async () => {
    const submit = vi.spyOn(workspaceApi, 'submitExpenseOperation').mockResolvedValue(null)
    const { container } = render(<HistoryView {...props} bootstrap={bootstrapWith(5)}/>)
    drag(container.querySelector('.history-expense')!, 300, 200)
    fireEvent.click(screen.getByRole('button', { name: 'Удалить' }))
    await waitFor(() => expect(submit).toHaveBeenCalledWith('user-a', 'workspace-a', 'deleteExpense', expect.objectContaining({ id: 'e0' }), expect.any(String)))
    expect(await screen.findByText('Расход удалён')).not.toBeNull()
  })

  it('offers «Вернуть» before the server answers the deletion and decides the return by that deletion', async () => {
    let answer!: (value: null) => void
    const submit = vi.spyOn(workspaceApi, 'submitExpenseOperation').mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    const undo = vi.spyOn(workspaceApi, 'undoExpenseDeletion').mockImplementation(async (_userId, _workspaceId, deletion, _operationId, original, updatedAt) => {
      await deletion
      return { restored: { ...original, deletedAt: null, version: original.version + 2, updatedAt }, result: null }
    })
    const { container } = render(<HistoryView {...props} bootstrap={bootstrapWith(5)}/>)
    drag(container.querySelector('.history-expense')!, 300, 200)
    fireEvent.click(screen.getByRole('button', { name: 'Удалить' }))
    expect(screen.getByText('Расход удалён')).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Вернуть' }))
    expect(undo).toHaveBeenCalledWith('user-a', 'workspace-a', expect.any(Promise), submit.mock.calls[0]?.[4], expect.objectContaining({ id: 'e0', version: 1 }), expect.any(String))
    await act(async () => { answer(null) })
    await waitFor(() => expect(undo.mock.results[0]?.value).resolves.toMatchObject({ restored: { id: 'e0', deletedAt: null, version: 3 } }))
  })
})

describe('history row press', () => {
  // На телефоне жест строки ведут touch-события: строка слушает их, если у окна есть ontouchstart.
  const touch = (node: Element, type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel', x = 150, y = 20) => {
    const point = { identifier: 1, clientX: x, clientY: y }
    const event = new Event(type, { bubbles: true, cancelable: true })
    const lifted = type === 'touchend' || type === 'touchcancel'
    Object.defineProperties(event, { touches: { value: lifted ? [] : [point] }, changedTouches: { value: [point] } })
    act(() => { node.dispatchEvent(event) })
  }
  const later = (ms: number) => act(() => vi.advanceTimersByTime(ms))
  const pressed = (row: Element) => row.classList.contains('pressed')
  const onPhone = (edit = vi.fn()) => {
    vi.stubGlobal('ontouchstart', null)
    vi.useFakeTimers()
    const view = render(<HistoryView {...props} edit={edit} bootstrap={bootstrapWith(5)}/>)
    return { ...view, row: view.container.querySelector('.history-expense')!, edit }
  }

  it.each(['отмена', 'второй палец на строке', 'второй палец вне строки'])('%s завершает свайп', (reason) => {
    const { row, edit } = onPhone()
    touch(row, 'touchstart', 250)
    touch(row, 'touchmove', 195)
    expect(row.classList.contains('dragging')).toBe(true)
    if (reason === 'отмена') touch(row, 'touchcancel')
    else fireEvent.touchStart(reason === 'второй палец на строке' ? row : document.body, { touches: [{ identifier: 1 }, { identifier: 2 }] })
    touch(row, 'touchend', 195)
    later(260)
    expect(row.className).toBe('history-expense')
    expect(row.querySelector<HTMLElement>('.history-swipe')!.style.transform).toBe('')
    expect(row.querySelector('.history-swipe-delete')).toBeNull()
    expect(edit).not.toHaveBeenCalled()
  })

  it('lights a touched row only once the finger has stayed still for a moment', () => {
    const { row } = onPhone()
    touch(row, 'touchstart')
    expect(pressed(row)).toBe(false)
    later(ROW_PRESS_DELAY_MS - 1)
    // Палец дрогнул в пределах порога — это ещё касание, а не прокрутка.
    touch(row, 'touchmove', 155, 26)
    expect(pressed(row)).toBe(false)
    later(1)
    expect(pressed(row)).toBe(true)
    touch(row, 'touchend', 155, 26)
    expect(pressed(row)).toBe(false)
  })

  it('does not light a row the finger scrolls or swipes past', () => {
    const { row } = onPhone()
    touch(row, 'touchstart')
    later(50)
    touch(row, 'touchmove', 150, 32)
    later(200)
    expect(pressed(row)).toBe(false)
    touch(row, 'touchend', 150, 32)

    touch(row, 'touchstart', 300)
    later(50)
    touch(row, 'touchmove', 288)
    later(200)
    expect(pressed(row)).toBe(false)
    touch(row, 'touchend', 288)
  })

  it('drops the light when the finger moves on or the touch is cancelled', () => {
    const { row } = onPhone()
    touch(row, 'touchstart')
    later(ROW_PRESS_DELAY_MS)
    expect(pressed(row)).toBe(true)
    touch(row, 'touchmove', 150, 32)
    expect(pressed(row)).toBe(false)
    touch(row, 'touchend', 150, 32)

    touch(row, 'touchstart')
    later(ROW_PRESS_DELAY_MS)
    expect(pressed(row)).toBe(true)
    touch(row, 'touchcancel')
    expect(pressed(row)).toBe(false)
  })

  it('keeps the tap, the long press and the swipe of a touched row', () => {
    const { row, edit } = onPhone()
    touch(row, 'touchstart')
    later(60)
    touch(row, 'touchend')
    fireEvent.click(row.querySelector('.history-row')!)
    expect(edit).toHaveBeenCalledWith('e0')

    touch(row, 'touchstart')
    later(LONG_PRESS_MS)
    expect(row.classList.contains('selected')).toBe(true)
    expect(pressed(row)).toBe(true)
    touch(row, 'touchend')
    expect(pressed(row)).toBe(false)
    // Клик следом за долгим нажатием гасится, выбор остаётся; следующий тап снимает его.
    fireEvent.click(row.querySelector('.history-row')!)
    expect(row.classList.contains('selected')).toBe(true)
    touch(row, 'touchstart')
    touch(row, 'touchend')
    fireEvent.click(row.querySelector('.history-row')!)
    expect(row.classList.contains('selected')).toBe(false)

    touch(row, 'touchstart', 300)
    touch(row, 'touchmove', 220)
    expect(row.classList.contains('dragging')).toBe(true)
    touch(row, 'touchend', 220)
    expect(row.classList.contains('open')).toBe(true)
  })

  it('leaves the mouse to CSS :active: a mouse press sets no class and listens to nothing outside the row', () => {
    const listen = vi.spyOn(window, 'addEventListener')
    vi.useFakeTimers()
    const { container } = render(<HistoryView {...props} bootstrap={bootstrapWith(5)}/>)
    const row = container.querySelector('.history-expense')!
    listen.mockClear()
    fireEvent.pointerDown(row, { pointerType: 'mouse', button: 0, clientX: 150, clientY: 20 })
    later(ROW_PRESS_DELAY_MS)
    expect(pressed(row)).toBe(false)
    expect(listen.mock.calls.map(([type]) => type)).not.toContain('pointerup')
    fireEvent.pointerUp(row, { pointerType: 'mouse', clientX: 150, clientY: 20 })
    expect(pressed(row)).toBe(false)
  })

  // Браузер без touch-событий (jsdom их объявляет): касание приходит только pointer-событиями.
  const withoutTouchEvents = () => {
    let owner: object | null = window
    while (owner && !Object.prototype.hasOwnProperty.call(owner, 'ontouchstart')) owner = Object.getPrototypeOf(owner)
    if (!owner) return
    const descriptor = Object.getOwnPropertyDescriptor(owner, 'ontouchstart')!
    delete (owner as { ontouchstart?: unknown }).ontouchstart
    onTestFinished(() => { Object.defineProperty(owner, 'ontouchstart', descriptor) })
  }

  it('lights a row touched through pointer events alone the same way as through touch events', () => {
    withoutTouchEvents()
    expect('ontouchstart' in window).toBe(false)
    vi.useFakeTimers()
    const { container } = render(<HistoryView {...props} bootstrap={bootstrapWith(5)}/>)
    const row = container.querySelector('.history-expense')!
    const finger = { pointerType: 'touch', button: 0, clientX: 150, clientY: 20 }
    fireEvent.pointerDown(row, finger)
    later(ROW_PRESS_DELAY_MS - 1)
    expect(pressed(row)).toBe(false)
    later(1)
    expect(pressed(row)).toBe(true)
    fireEvent.pointerUp(row, finger)
    expect(pressed(row)).toBe(false)

    // Браузер забрал палец листать список — pointercancel гасит плашку; сдвиг дальше порога — тоже.
    fireEvent.pointerDown(row, finger)
    later(ROW_PRESS_DELAY_MS)
    fireEvent.pointerCancel(row, finger)
    expect(pressed(row)).toBe(false)
    fireEvent.pointerDown(row, finger)
    later(ROW_PRESS_DELAY_MS)
    fireEvent.pointerMove(row, { ...finger, clientY: 32 })
    expect(pressed(row)).toBe(false)
  })
})

describe('history cards above the list', () => {
  // jsdom ничего не раскладывает: обёртка карточки в покое высотой 76 px, а в движении — какую ей поставили.
  const CARD_HEIGHT = 76
  const measureCards = () => vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const height = this.classList.contains('history-card') ? (this.style.height ? parseFloat(this.style.height) : CARD_HEIGHT) : 0
    return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: height, width: 0, height, toJSON: () => ({}) } as DOMRect
  })
  const inbox = { count: 3, onOpen: vi.fn() }
  const reminder = { onSave: vi.fn(), onLater: vi.fn(), compact: false }
  const slots = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>('.history-card')]
  const height = (slot: HTMLElement) => slot.style.height === '' ? null : parseFloat(slot.style.height)
  const frames = (ms: number) => act(() => vi.advanceTimersByTime(ms))
  const view = (cards: { inbox?: typeof inbox | null; reminder?: typeof reminder | null }) => <HistoryView {...props} bootstrap={bootstrapWith(5)} {...cards}/>

  it('shows the cards that are ready with the screen at once, in their final layout', () => {
    measureCards()
    vi.useFakeTimers()
    const { container } = render(view({ inbox, reminder }))
    const [first, second] = slots(container)
    expect(first!.querySelector('.history-reminder')).not.toBeNull()
    expect(second!.querySelector('.history-inbox:not(.history-reminder)')?.textContent).toContain('3 операции с карты ждут разбора')
    for (const slot of [first!, second!]) {
      expect(slot.getAttribute('style')).toBeNull()
      expect(slot.hasAttribute('inert')).toBe(false)
    }
    // Карточки стоят между панелью фильтров (в своей обёртке) и списком, как и раньше.
    const order = [...container.querySelector('.history-page')!.children].map((node) => node.className)
    expect(order.slice(0, 4)).toEqual(['history-toolbar-slot', 'history-card', 'history-card', 'history-list'])
  })

  it('unfolds a card that comes to a shown screen and folds one that goes away', async () => {
    measureCards()
    vi.useFakeTimers()
    const { container, rerender } = render(view({ inbox: null }))
    expect(slots(container)).toHaveLength(0)

    rerender(view({ inbox }))
    await glidesStart()
    const [slot] = slots(container)
    // До первого кадра карточка уже в DOM, но закрыта: высота 0, содержимое обрезано.
    expect(height(slot!)).toBe(0)
    expect(slot!.style.overflow).toBe('hidden')
    frames(100)
    expect(height(slot!)).toBeGreaterThan(CARD_HEIGHT / 2)
    expect(height(slot!)).toBeLessThan(CARD_HEIGHT)
    frames(150)
    expect(slot!.getAttribute('style')).toBe('')
    expect(slot!.textContent).toContain('3 операции с карты ждут разбора')

    rerender(view({ inbox: null }))
    await glidesStart()
    // Уходящая карточка ещё видна и сворачивается, но уже не нажимается.
    expect(slots(container)).toEqual([slot])
    expect(slot!.hasAttribute('inert')).toBe(true)
    expect(slot!.textContent).toContain('3 операции с карты ждут разбора')
    expect(height(slot!)).toBe(CARD_HEIGHT)
    frames(100)
    expect(height(slot!)).toBeGreaterThan(0)
    expect(height(slot!)).toBeLessThan(CARD_HEIGHT / 2)
    frames(150)
    expect(slots(container)).toHaveLength(0)
  })

  it('turns a folding card back from where it is when it returns', async () => {
    measureCards()
    vi.useFakeTimers()
    const { container, rerender } = render(view({ reminder }))
    rerender(view({ reminder: null }))
    await glidesStart()
    frames(100)
    const [slot] = slots(container)
    const folded = height(slot!)!
    rerender(view({ reminder }))
    await glidesStart()
    expect(slots(container)).toEqual([slot])
    expect(slot!.hasAttribute('inert')).toBe(false)
    expect(height(slot!)).toBe(folded)
    frames(250)
    expect(slot!.getAttribute('style')).toBe('')
  })

  it('stays put when a card goes and comes back before the screen is drawn', async () => {
    measureCards()
    vi.useFakeTimers()
    const { container, rerender } = render(view({ inbox }))
    const [slot] = slots(container)
    // Две перерисовки подряд, без кадра между ними: ушедшую и вернувшуюся карточку никто не видел свёрнутой.
    rerender(view({ inbox: null }))
    rerender(view({ inbox }))
    await glidesStart()
    expect(slots(container)).toEqual([slot])
    expect([slot!.getAttribute('style'), slot!.hasAttribute('inert')]).toEqual([null, false])
  })

  it('folds the cards away while records are selected', async () => {
    measureCards()
    vi.useFakeTimers()
    const { container } = render(view({ inbox, reminder }))
    expect(slots(container)).toHaveLength(2)
    const row = container.querySelector('.history-expense')!
    fireEvent.pointerDown(row, { pointerType: 'mouse', button: 0, clientX: 150, clientY: 20 })
    frames(LONG_PRESS_MS)
    fireEvent.pointerUp(row, { pointerType: 'mouse', clientX: 150, clientY: 20 })
    await glidesStart()
    expect(slots(container).every((slot) => slot.hasAttribute('inert'))).toBe(true)
    frames(250)
    expect(slots(container)).toHaveLength(0)
  })

  it('shows and hides cards at once when motion is reduced', () => {
    measureCards()
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), media: query, addEventListener() {}, removeEventListener() {} }))
    vi.useFakeTimers()
    const { container, rerender } = render(view({ inbox: null }))
    rerender(view({ inbox }))
    expect(slots(container)).toHaveLength(1)
    expect(slots(container)[0]!.getAttribute('style')).toBeNull()
    rerender(view({ inbox: null }))
    expect(slots(container)).toHaveLength(0)
  })

  it('shows and hides cards at once on a tab that is out of sight', () => {
    measureCards()
    vi.useFakeTimers()
    const hidden = (cards: Parameters<typeof view>[0]) => <div className="page-slot" inert><HistoryView {...props} bootstrap={bootstrapWith(5)} {...cards}/></div>
    const { container, rerender } = render(hidden({ reminder: null }))
    rerender(hidden({ reminder }))
    expect(slots(container)[0]!.getAttribute('style')).toBeNull()
    rerender(hidden({ reminder: null }))
    expect(slots(container)).toHaveLength(0)
  })
})

describe('history toolbar entering and leaving selection', () => {
  // jsdom ничего не раскладывает: обёртка панели в покое высотой со своё содержимое (отступ сверху 14, полосы через 10),
  // а в движении — какую ей поставили.
  const PART: Record<string, number> = { 'history-selectbar': 36, 'history-chips': 38, search: 44, 'history-total-line': 24 }
  const natural = (toolbar: Element | null) => {
    const parts = toolbar ? [...toolbar.children].map((child) => PART[child.classList[0] ?? ''] ?? 0).filter(Boolean) : []
    return 14 + parts.reduce((sum, part) => sum + part, 0) + 10 * Math.max(0, parts.length - 1)
  }
  const measure = () => vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const height = !this.classList.contains('history-toolbar-slot') ? 0 : this.style.height ? parseFloat(this.style.height) : natural(this.firstElementChild)
    return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: height, width: 0, height, toJSON: () => ({}) } as DOMRect
  })
  // Поддельный ResizeObserver: после каждого «кадра» сообщает нынешние размеры, как настоящий после раскладки.
  class FakeResizeObserver {
    static live = new Set<FakeResizeObserver>()
    targets = new Set<Element>()
    constructor(readonly callback: ResizeObserverCallback) {}
    observe(target: Element) { this.targets.add(target); FakeResizeObserver.live.add(this) }
    unobserve(target: Element) { this.targets.delete(target) }
    disconnect() { this.targets.clear(); FakeResizeObserver.live.delete(this) }
  }
  const setup = () => {
    measure()
    FakeResizeObserver.live.clear()
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    vi.useFakeTimers()
  }
  const layout = () => {
    for (const observer of [...FakeResizeObserver.live]) {
      const entries = [...observer.targets].map((target) => ({ target, contentRect: target.getBoundingClientRect() }))
      observer.callback(entries as unknown as ResizeObserverEntry[], observer as unknown as ResizeObserver)
    }
  }
  const frames = (ms: number) => act(() => { vi.advanceTimersByTime(ms); layout() })
  const slot = (container: HTMLElement) => container.querySelector<HTMLElement>('.history-toolbar-slot')
  const height = (node: HTMLElement) => node.style.height === '' ? null : parseFloat(node.style.height)
  const parts = (node: HTMLElement) => [...node.querySelector('.history-toolbar')!.children].map((child) => child.className)
  const hold = (container: HTMLElement) => {
    const row = container.querySelector('.history-expense')!
    fireEvent.pointerDown(row, { pointerType: 'mouse', button: 0, clientX: 150, clientY: 20 })
    act(() => { vi.advanceTimersByTime(LONG_PRESS_MS) })
    fireEvent.pointerUp(row, { pointerType: 'mouse', clientX: 150, clientY: 20 })
  }
  const cancel = () => fireEvent.click(screen.getByRole('button', { name: 'Отмена' }))
  const onlyTotal = { shown: ['total'], hidden: ['filters'] }
  const noToolbar = { shown: [], hidden: ['filters', 'total'] }
  const view = (blocks?: { shown: string[]; hidden: string[] }, extra: { editing?: boolean } = {}) => <HistoryView {...props} bootstrap={bootstrapWith(5)} blocks={blocks} {...extra}/>

  it('grows the toolbar from its old height to the new one as records get selected, then lets it rest', async () => {
    setup()
    const { container } = render(view(onlyTotal))
    const toolbar = slot(container)!
    // Первый рендер — сразу в конечном виде.
    expect(toolbar.getAttribute('style')).toBeNull()
    expect(parts(toolbar)).toEqual(['history-total-line'])
    layout()

    hold(container)
    await glidesStart()
    // Содержимое уже новое, а высота пока прежняя и содержимое обрезано.
    expect(parts(toolbar)).toEqual(['history-selectbar', 'history-total-line'])
    expect(height(toolbar)).toBe(38)
    expect(toolbar.style.overflow).toBe('hidden')
    frames(100)
    expect(height(toolbar)).toBeGreaterThan(38 + 46 / 2)
    expect(height(toolbar)).toBeLessThan(84)
    frames(150)
    expect(toolbar.getAttribute('style')).toBe('')
    expect(slot(container)).toBe(toolbar)
    expect(toolbar.hasAttribute('inert')).toBe(false)
    expect(parts(toolbar)).toEqual(['history-selectbar', 'history-total-line'])
    expect(toolbar.textContent).toContain('Выбрано 1')
  })

  it('shrinks the toolbar back when the selection is cancelled', async () => {
    setup()
    const { container } = render(view(onlyTotal))
    layout()
    hold(container)
    await glidesStart()
    frames(250)
    const toolbar = slot(container)!

    cancel()
    await glidesStart()
    expect(parts(toolbar)).toEqual(['history-total-line'])
    expect(height(toolbar)).toBe(84)
    expect(toolbar.style.overflow).toBe('hidden')
    frames(100)
    expect(height(toolbar)).toBeLessThan(84 - 46 / 2)
    expect(height(toolbar)).toBeGreaterThan(38)
    frames(150)
    expect(toolbar.getAttribute('style')).toBe('')
    expect(container.querySelector('.history-selectbar')).toBeNull()
    expect(container.querySelector('.history-expense.selected')).toBeNull()
  })

  it('unfolds a toolbar that exists only for the selection from zero and folds it away again', async () => {
    setup()
    const { container } = render(view(noToolbar))
    expect(slot(container)).toBeNull()
    layout()

    hold(container)
    await glidesStart()
    const toolbar = slot(container)!
    expect(parts(toolbar)).toEqual(['history-selectbar'])
    expect(height(toolbar)).toBe(0)
    expect(toolbar.style.overflow).toBe('hidden')
    frames(100)
    expect(height(toolbar)).toBeGreaterThan(25)
    expect(height(toolbar)).toBeLessThan(50)
    frames(150)
    expect(toolbar.getAttribute('style')).toBe('')

    cancel()
    await glidesStart()
    // Уходящая панель ещё видна с последним содержимым и сворачивается, но уже не нажимается.
    expect(slot(container)).toBe(toolbar)
    expect(toolbar.hasAttribute('inert')).toBe(true)
    expect(toolbar.textContent).toContain('Выбрано 1')
    expect(height(toolbar)).toBe(50)
    frames(100)
    expect(height(toolbar)).toBeGreaterThan(0)
    expect(height(toolbar)).toBeLessThan(25)
    frames(150)
    expect(slot(container)).toBeNull()
    expect(container.querySelector('.history-expense.selected')).toBeNull()
  })

  it('turns a folding toolbar back from where it is when records are selected again', async () => {
    setup()
    const { container } = render(view(noToolbar))
    layout()
    hold(container)
    await glidesStart()
    frames(250)
    cancel()
    await glidesStart()
    frames(100)
    const toolbar = slot(container)!
    const folded = height(toolbar)!
    expect(folded).toBeGreaterThan(0)
    // Долгое нажатие дольше сворачивания, поэтому запись снова отмечают её флажком.
    fireEvent.click(container.querySelector('.expense-check input')!)
    await glidesStart()
    expect(slot(container)).toBe(toolbar)
    expect(toolbar.hasAttribute('inert')).toBe(false)
    expect(height(toolbar)).toBe(folded)
    frames(250)
    expect(toolbar.getAttribute('style')).toBe('')
  })

  it('changes the toolbar at once when motion is reduced or the tab is out of sight', () => {
    setup()
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), media: query, addEventListener() {}, removeEventListener() {} }))
    const reduced = render(view(onlyTotal))
    layout()
    hold(reduced.container)
    expect(slot(reduced.container)!.getAttribute('style')).toBeNull()
    expect(parts(slot(reduced.container)!)).toEqual(['history-selectbar', 'history-total-line'])
    cancel()
    expect(slot(reduced.container)!.getAttribute('style')).toBeNull()
    reduced.unmount()
    vi.unstubAllGlobals()

    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const hidden = render(<div className="page-slot" inert>{view(noToolbar)}</div>)
    layout()
    hold(hidden.container)
    expect(slot(hidden.container)!.getAttribute('style')).toBeNull()
    fireEvent.click(hidden.container.querySelector('.history-selectbar .text-button')!)
    expect(slot(hidden.container)).toBeNull()
  })

  it('leaves the other changes of the toolbar and the screen setup without motion', async () => {
    setup()
    const { container, rerender } = render(view(undefined))
    const toolbar = slot(container)!
    layout()
    // Поиск открывается скачком, как раньше.
    fireEvent.click(screen.getByRole('button', { name: 'Поиск' }))
    expect(parts(toolbar)).toEqual(['history-chips', 'search', 'history-total-line'])
    expect(toolbar.getAttribute('style')).toBeNull()
    layout()

    // Настройка экрана посреди движения: панель сразу в своём виде, без высоты и обрезки.
    hold(container)
    await glidesStart()
    expect(toolbar.style.overflow).toBe('hidden')
    rerender(view(undefined, { editing: true }))
    expect(slot(container)).toBe(toolbar)
    expect(toolbar.getAttribute('style')).toBe('')
    expect(toolbar.querySelectorAll('.arrange-slot')).toHaveLength(2)
    frames(250)
    expect(toolbar.getAttribute('style')).toBe('')
    rerender(view(undefined))
    expect(toolbar.getAttribute('style')).toBe('')
    expect(parts(toolbar)).toEqual(['history-chips', 'search', 'history-total-line'])
  })

  it('still enters the selection by a long press, cancels it and deletes the selected records', async () => {
    const submit = vi.spyOn(workspaceApi, 'submitExpenseOperations').mockImplementation(async (_user, _workspace, _type, expenses) => expenses.map((expense) => ({ status: 'applied', expense: { ...expense, deletedAt: '2026-09-20T15:00:00.000Z', version: expense.version + 1 } }) as never))
    setup()
    const { container } = render(view(undefined))
    layout()
    hold(container)
    await glidesStart()
    expect(container.querySelector('.history-expense')!.classList.contains('selected')).toBe(true)
    expect(screen.getByRole('toolbar', { name: 'Выбранные расходы' }).textContent).toContain('Выбрано 1')
    cancel()
    await glidesStart()
    expect(container.querySelector('.history-selectbar')).toBeNull()
    expect(container.querySelector('.history-expense.selected')).toBeNull()
    frames(250)

    hold(container)
    await glidesStart()
    frames(250)
    // Ответ сервера приходит позже — дальше настоящие часы.
    vi.useRealTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Удалить выбранные расходы: 1' }))
    expect(container.querySelector('.history-selectbar')).toBeNull()
    // «Вернуть» — сразу, не дожидаясь сервера, и возвращает все удалённые разом.
    expect(screen.getByText('Удалено расходов: 1')).not.toBeNull()
    await waitFor(() => expect(submit).toHaveBeenCalledWith('user-a', 'workspace-a', 'deleteExpense', [expect.objectContaining({ id: 'e0' })]))
    await waitFor(() => expect(slot(container)!.getAttribute('style')).toBe(''))
    const undo = vi.spyOn(workspaceApi, 'undoExpenseDeletions').mockImplementation(async (_userId, _workspaceId, _deletion, originals) => originals.map((original) => ({ kept: original })))
    fireEvent.click(screen.getByRole('button', { name: 'Вернуть' }))
    // Возвращаются все удалённые разом, по ответу на это удаление.
    expect(undo).toHaveBeenCalledWith('user-a', 'workspace-a', submit.mock.results[0]?.value, [expect.objectContaining({ id: 'e0', version: 1 })], expect.any(String))
  })
})


describe('rows leaving and coming back', () => {
  const ROW = 50
  const DATE = 20
  // Раскладки в jsdom нет: строка — 50 px, день — дата и его строки, у того, чему высоту поставили, — она.
  const measureRows = () => vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    if (this.style.height) return parseFloat(this.style.height)
    if (this.classList.contains('history-expense')) return ROW
    if (this.classList.contains('history-day')) return DATE + (Array.from(this.children) as HTMLElement[]).filter((node) => node.classList.contains('history-expense')).length * ROW
    return 0
  })
  function StatefulHistory({ initial }: { initial: WorkspaceBootstrap }) {
    const [bootstrap, setBootstrap] = useState(initial)
    return <HistoryView {...props} bootstrap={bootstrap} setBootstrap={setBootstrap}/>
  }
  const frames = (ms: number) => act(() => vi.advanceTimersByTime(ms))
  const openAndDelete = (row: Element) => {
    fireEvent.pointerDown(row, { pointerType: 'mouse', button: 0, clientX: 300, clientY: 20 })
    fireEvent.pointerMove(row, { pointerType: 'mouse', clientX: 200, clientY: 20 })
    fireEvent.pointerUp(row, { pointerType: 'mouse', clientX: 200, clientY: 20 })
    fireEvent.click(row.querySelector('.history-row')!)
    fireEvent.click(screen.getByRole('button', { name: 'Удалить' }))
  }
  const rowOf = (container: HTMLElement, id: string) => container.querySelector<HTMLElement>(`.history-expense[data-id="${id}"]`)
  // Что лежит в дне по порядку: дата, живые строки по id, копии — как «ghost».
  const contents = (day: Element) => (Array.from(day.children) as HTMLElement[]).map((node) => node.classList.contains('history-ghost') ? 'ghost' : node.dataset.id ?? node.className)
  // Дни списка по порядку: живые — датой, копии — как «ghost».
  const days = (container: HTMLElement) => (Array.from(container.querySelector('.history-list')!.children) as HTMLElement[]).map((node) => node.classList.contains('history-ghost') ? 'ghost' : node.dataset.date)
  const ghosts = (container: HTMLElement) => Array.from(container.querySelectorAll<HTMLElement>('.history-ghost'))
  // Выбрать строки долгим нажатием на первую и флажками остальных — и удалить их разом.
  const deleteSelected = (container: HTMLElement, ids: string[]) => {
    const [first, ...rest] = ids
    const row = rowOf(container, first!)!
    fireEvent.pointerDown(row, { pointerType: 'mouse', button: 0, clientX: 150, clientY: 20 })
    act(() => { vi.advanceTimersByTime(LONG_PRESS_MS) })
    fireEvent.pointerUp(row, { pointerType: 'mouse', clientX: 150, clientY: 20 })
    for (const id of rest) fireEvent.click(rowOf(container, id)!.querySelector('.expense-check input')!)
    fireEvent.click(screen.getByRole('button', { name: `Удалить выбранные расходы: ${ids.length}` }))
  }
  // e0…e2 — 20 сентября, дальше по записи в день: e3 — 19-го, e4 — 18-го, e5 — 17-го.
  const singleDays = () => {
    const bootstrap = bootstrapWith(6)
    for (const [index, date] of [[3, '2026-09-19'], [4, '2026-09-18'], [5, '2026-09-17']] as const) bootstrap.expenses[index] = { ...bootstrap.expenses[index]!, occurredAt: `${date}T12:00:00.000Z` }
    return bootstrap
  }

  it('folds a deleted row away in its place, and the rows below follow it up', () => {
    vi.spyOn(workspaceApi, 'submitExpenseOperation').mockImplementation(() => new Promise(() => {}))
    measureRows()
    vi.useFakeTimers()
    const { container } = render(<StatefulHistory initial={bootstrapWith(5)}/>)
    openAndDelete(rowOf(container, 'e1')!)

    const [day] = container.querySelectorAll('.history-day')
    expect(contents(day!)).toEqual(['history-date', 'e0', 'ghost', 'e2'])
    const ghost = day!.querySelector<HTMLElement>('.history-ghost')!
    expect(ghost.getAttribute('aria-hidden')).toBe('true')
    expect(ghost.querySelector('[data-id]')).toBeNull()
    expect(ghost.textContent).toContain('10,01')
    expect(parseFloat(ghost.style.height)).toBe(ROW)
    frames(ROW_MOTION_MS / 2)
    expect(parseFloat(ghost.style.height)).toBeGreaterThan(0)
    expect(parseFloat(ghost.style.height)).toBeLessThan(ROW)
    frames(ROW_MOTION_MS)
    expect(ghost.isConnected).toBe(false)
    expect(contents(day!)).toEqual(['history-date', 'e0', 'e2'])
  })

  it('folds a whole day away when its only row goes, in its place among the days', () => {
    vi.spyOn(workspaceApi, 'submitExpenseOperation').mockImplementation(() => new Promise(() => {}))
    measureRows()
    vi.useFakeTimers()
    // 20 сентября — e0…e2, 19-го — одна e4, 15-го — e3.
    const bootstrap = bootstrapWith(5)
    bootstrap.expenses[3] = { ...bootstrap.expenses[3]!, occurredAt: '2026-09-15T12:00:00.000Z' }
    const { container } = render(<StatefulHistory initial={bootstrap}/>)
    const list = container.querySelector('.history-list')!
    openAndDelete(rowOf(container, 'e4')!)

    const children = Array.from(list.children) as HTMLElement[]
    expect(children.map((node) => node.classList.contains('history-ghost') ? 'ghost' : node.dataset.date)).toEqual(['2026-09-20', 'ghost', '2026-09-15'])
    expect(parseFloat(children[1]!.style.height)).toBe(DATE + ROW)
    frames(ROW_MOTION_MS * 1.5)
    expect(list.querySelector('.history-ghost')).toBeNull()
  })

  it('folds the deleted rows of one day away each in its place when they are not next to each other', () => {
    vi.spyOn(workspaceApi, 'submitExpenseOperations').mockImplementation(() => new Promise(() => {}))
    measureRows()
    vi.useFakeTimers()
    const { container } = render(<StatefulHistory initial={bootstrapWith(5)}/>)
    deleteSelected(container, ['e0', 'e2'])

    const [day] = container.querySelectorAll('.history-day')
    expect(contents(day!)).toEqual(['history-date', 'ghost', 'e1', 'ghost'])
    const [above, below] = ghosts(container)
    expect([above!.textContent, below!.textContent]).toEqual([expect.stringMatching(/10\s*RSD/), expect.stringContaining('10,02')])
    frames(ROW_MOTION_MS * 1.5)
    expect(contents(day!)).toEqual(['history-date', 'e1'])
  })

  it('folds days emptied together away in their order, and a last day at the end of the list', () => {
    vi.spyOn(workspaceApi, 'submitExpenseOperations').mockImplementation(() => new Promise(() => {}))
    vi.spyOn(workspaceApi, 'submitExpenseOperation').mockImplementation(() => new Promise(() => {}))
    measureRows()
    vi.useFakeTimers()
    const { container } = render(<StatefulHistory initial={singleDays()}/>)
    deleteSelected(container, ['e3', 'e4'])
    expect(days(container)).toEqual(['2026-09-20', 'ghost', 'ghost', '2026-09-17'])
    expect(ghosts(container).map((ghost) => ghost.textContent)).toEqual([expect.stringContaining('19 сентября'), expect.stringContaining('18 сентября')])
    frames(ROW_MOTION_MS * 1.5)
    expect(days(container)).toEqual(['2026-09-20', '2026-09-17'])

    openAndDelete(rowOf(container, 'e5')!)
    expect(days(container)).toEqual(['2026-09-20', 'ghost'])
    expect(ghosts(container)[0]!.textContent).toContain('17 сентября')
  })

  it('puts an emptied day above the day that still folds away under it', () => {
    vi.spyOn(workspaceApi, 'submitExpenseOperation').mockImplementation(() => new Promise(() => {}))
    measureRows()
    vi.useFakeTimers()
    const { container } = render(<StatefulHistory initial={singleDays()}/>)
    openAndDelete(rowOf(container, 'e4')!)
    frames(ROW_MOTION_MS / 2)
    openAndDelete(rowOf(container, 'e3')!)
    expect(days(container)).toEqual(['2026-09-20', 'ghost', 'ghost', '2026-09-17'])
    expect(ghosts(container).map((ghost) => ghost.textContent)).toEqual([expect.stringContaining('19 сентября'), expect.stringContaining('18 сентября')])
  })

  it('keeps a day that goes on past the drawn rows, folding away only its deleted row', () => {
    vi.spyOn(workspaceApi, 'submitExpenseOperation').mockImplementation(() => new Promise(() => {}))
    stubObserver()
    measureRows()
    vi.useFakeTimers()
    // По три записи в день. Первую запись предпоследнего дня переносим за край окна, в последний день.
    const moved = HISTORY_FIRST_ROWS - 3
    const bootstrap = bootstrapWith(HISTORY_FIRST_ROWS + 1)
    const last = bootstrap.expenses[HISTORY_FIRST_ROWS]!
    bootstrap.expenses[moved] = { ...bootstrap.expenses[moved]!, occurredAt: new Date(Date.parse(last.occurredAt) - 1_800_000).toISOString() }
    const { container } = render(<StatefulHistory initial={bootstrap}/>)
    const lastDay = container.querySelector('.history-list')!.lastElementChild!
    expect(contents(lastDay)).toEqual(['history-date', `e${HISTORY_FIRST_ROWS}`])

    openAndDelete(rowOf(container, `e${HISTORY_FIRST_ROWS}`)!)
    expect(contents(lastDay)).toEqual(['history-date', 'ghost', `e${moved}`])
    expect(container.querySelector('.history-list')!.lastElementChild).toBe(lastDay)
  })

  it('opens a row back up from nothing when «Вернуть» brings it back', async () => {
    vi.spyOn(workspaceApi, 'submitExpenseOperation').mockImplementation(() => new Promise(() => {}))
    vi.spyOn(workspaceApi, 'undoExpenseDeletion').mockImplementation(() => new Promise(() => {}))
    measureRows()
    vi.useFakeTimers()
    const { container } = render(<StatefulHistory initial={bootstrapWith(5)}/>)
    openAndDelete(rowOf(container, 'e1')!)
    frames(ROW_MOTION_MS * 1.5)
    expect(rowOf(container, 'e1')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Вернуть' }))
    const row = rowOf(container, 'e1')!
    expect(contents(row.parentElement!)).toEqual(['history-date', 'e0', 'e1', 'e2'])
    expect(parseFloat(row.style.height)).toBe(0)
    frames(ROW_MOTION_MS / 2)
    expect(parseFloat(row.style.height)).toBeGreaterThan(0)
    frames(ROW_MOTION_MS)
    expect(row.getAttribute('style')).toBe('')
  })

  it('opens a whole day back up from nothing when «Вернуть» brings back its only row', () => {
    vi.spyOn(workspaceApi, 'submitExpenseOperation').mockImplementation(() => new Promise(() => {}))
    vi.spyOn(workspaceApi, 'undoExpenseDeletion').mockImplementation(() => new Promise(() => {}))
    measureRows()
    vi.useFakeTimers()
    const { container } = render(<StatefulHistory initial={singleDays()}/>)
    openAndDelete(rowOf(container, 'e4')!)
    frames(ROW_MOTION_MS * 1.5)
    expect(days(container)).toEqual(['2026-09-20', '2026-09-19', '2026-09-17'])

    fireEvent.click(screen.getByRole('button', { name: 'Вернуть' }))
    expect(days(container)).toEqual(['2026-09-20', '2026-09-19', '2026-09-18', '2026-09-17'])
    const day = container.querySelector<HTMLElement>('.history-day[data-date="2026-09-18"]')!
    expect(parseFloat(day.style.height)).toBe(0)
    expect(rowOf(container, 'e4')!.getAttribute('style')).toBeNull()
    frames(ROW_MOTION_MS / 2)
    expect(parseFloat(day.style.height)).toBeGreaterThan(0)
    expect(parseFloat(day.style.height)).toBeLessThan(DATE + ROW)
    frames(ROW_MOTION_MS)
    expect(day.getAttribute('style')).toBe('')
  })

  it('lets a row that comes back while it still folds away take the place of its copy, from where the copy was', () => {
    vi.spyOn(workspaceApi, 'submitExpenseOperation').mockImplementation(() => new Promise(() => {}))
    vi.spyOn(workspaceApi, 'undoExpenseDeletion').mockImplementation(() => new Promise(() => {}))
    measureRows()
    vi.useFakeTimers()
    const { container } = render(<StatefulHistory initial={bootstrapWith(5)}/>)
    openAndDelete(rowOf(container, 'e1')!)
    frames(ROW_MOTION_MS / 2)
    const [ghost] = ghosts(container)
    const left = parseFloat(ghost!.style.height)
    expect(left).toBeGreaterThan(0)
    expect(left).toBeLessThan(ROW)

    fireEvent.click(screen.getByRole('button', { name: 'Вернуть' }))
    const row = rowOf(container, 'e1')!
    // Копии больше нет: строка встаёт на её место с той же высотой и прозрачностью и раскрывается дальше.
    expect(ghosts(container)).toEqual([])
    expect(contents(row.parentElement!)).toEqual(['history-date', 'e0', 'e1', 'e2'])
    expect(parseFloat(row.style.height)).toBeCloseTo(left)
    expect(Number(row.style.opacity)).toBeCloseTo(left / ROW)
    frames(ROW_MOTION_MS / 2)
    expect(parseFloat(row.style.height)).toBeGreaterThan(left)
    expect(parseFloat(row.style.height)).toBeLessThan(ROW)
    frames(ROW_MOTION_MS)
    expect(row.getAttribute('style')).toBe('')
  })

  it('lets a whole day that comes back while it still folds away take the place of its copy', () => {
    vi.spyOn(workspaceApi, 'submitExpenseOperation').mockImplementation(() => new Promise(() => {}))
    vi.spyOn(workspaceApi, 'undoExpenseDeletion').mockImplementation(() => new Promise(() => {}))
    measureRows()
    vi.useFakeTimers()
    const { container } = render(<StatefulHistory initial={singleDays()}/>)
    openAndDelete(rowOf(container, 'e4')!)
    frames(ROW_MOTION_MS / 2)
    const [ghost] = ghosts(container)
    const left = parseFloat(ghost!.style.height)
    expect(left).toBeGreaterThan(0)
    expect(left).toBeLessThan(DATE + ROW)

    fireEvent.click(screen.getByRole('button', { name: 'Вернуть' }))
    expect(days(container)).toEqual(['2026-09-20', '2026-09-19', '2026-09-18', '2026-09-17'])
    const day = container.querySelector<HTMLElement>('.history-day[data-date="2026-09-18"]')!
    expect(parseFloat(day.style.height)).toBeCloseTo(left)
    expect(Number(day.style.opacity)).toBeCloseTo(left / (DATE + ROW))
    frames(ROW_MOTION_MS * 1.5)
    expect(day.getAttribute('style')).toBe('')
  })

  it('keeps a copy while some of its rows are still gone, and opens a row that came back from nothing', async () => {
    let answer: (results: unknown[]) => void = () => {}
    vi.spyOn(workspaceApi, 'submitExpenseOperations').mockImplementation(() => new Promise((resolve) => { answer = resolve as (results: unknown[]) => void }))
    measureRows()
    vi.useFakeTimers()
    const { container } = render(<StatefulHistory initial={bootstrapWith(5)}/>)
    deleteSelected(container, ['e0', 'e1'])
    frames(ROW_MOTION_MS / 2)
    const [ghost] = ghosts(container)
    // Сервер отказал в удалении одной из двух строк общей копии, пока та ещё сворачивается: вторая уходит дальше.
    await act(async () => answer([{ status: 'error' }, null]))
    const row = rowOf(container, 'e0')!
    expect(ghost!.isConnected).toBe(true)
    expect(parseFloat(row.style.height)).toBe(0)
    frames(ROW_MOTION_MS * 1.5)
    expect(ghost!.isConnected).toBe(false)
    expect(row.getAttribute('style')).toBe('')
  })

  it('measures all the rows that come back before any of them closes up to open', () => {
    vi.spyOn(workspaceApi, 'submitExpenseOperations').mockImplementation(() => new Promise(() => {}))
    vi.spyOn(workspaceApi, 'undoExpenseDeletions').mockImplementation(() => new Promise(() => {}))
    const height = measureRows()
    const measured = height.getMockImplementation()!
    // Чья высота уже поставлена в момент каждого замера: после такой записи браузеру пришлось бы раскладывать всё заново.
    const clamped: string[] = []
    height.mockImplementation(function (this: HTMLElement) {
      clamped.push(...Array.from(document.querySelectorAll<HTMLElement>('.history-day > .history-expense'), (row) => row.style.height).filter(Boolean))
      return measured.call(this)
    })
    vi.useFakeTimers()
    const { container } = render(<StatefulHistory initial={bootstrapWith(5)}/>)
    deleteSelected(container, ['e0', 'e2'])
    frames(ROW_MOTION_MS * 1.5)
    clamped.length = 0

    fireEvent.click(screen.getByRole('button', { name: 'Вернуть' }))
    expect([rowOf(container, 'e0')!.style.height, rowOf(container, 'e2')!.style.height]).toEqual(['0px', '0px'])
    expect(clamped).toEqual([])
  })

  it('lets rows go and come back at once on a tab that is out of sight', () => {
    vi.spyOn(workspaceApi, 'submitExpenseOperation').mockImplementation(() => new Promise(() => {}))
    vi.spyOn(workspaceApi, 'undoExpenseDeletion').mockImplementation(() => new Promise(() => {}))
    measureRows()
    vi.useFakeTimers()
    const { container } = render(<div className="page-slot" inert><StatefulHistory initial={singleDays()}/></div>)
    const row = rowOf(container, 'e4')!
    fireEvent.pointerDown(row, { pointerType: 'mouse', button: 0, clientX: 300, clientY: 20 })
    fireEvent.pointerMove(row, { pointerType: 'mouse', clientX: 200, clientY: 20 })
    fireEvent.pointerUp(row, { pointerType: 'mouse', clientX: 200, clientY: 20 })
    fireEvent.click(row.querySelector('.history-row')!)
    fireEvent.click(row.querySelector('.history-swipe-delete')!)
    expect(days(container)).toEqual(['2026-09-20', '2026-09-19', '2026-09-17'])
    fireEvent.click(Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Вернуть')!)
    expect(container.querySelector<HTMLElement>('.history-day[data-date="2026-09-18"]')!.getAttribute('style')).toBeNull()
    expect(rowOf(container, 'e4')!.getAttribute('style')).toBeNull()
  })

  it('lets rows go and come back at once when motion is reduced', () => {
    vi.spyOn(workspaceApi, 'submitExpenseOperation').mockImplementation(() => new Promise(() => {}))
    vi.spyOn(workspaceApi, 'undoExpenseDeletion').mockImplementation(() => new Promise(() => {}))
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduced-motion'), media: query, addEventListener() {}, removeEventListener() {} }))
    measureRows()
    const { container } = render(<StatefulHistory initial={bootstrapWith(5)}/>)
    openAndDelete(rowOf(container, 'e1')!)
    expect(container.querySelector('.history-ghost')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Вернуть' }))
    expect(rowOf(container, 'e1')!.getAttribute('style')).toBeNull()
  })
})

describe('the row of a record edited from here', () => {
  const frames = (ms: number) => act(() => vi.advanceTimersByTime(ms))
  // Свежая запись e0 переехала на минуту раньше записи с этим номером — встаёт сразу за ней.
  const movedPast = (bootstrap: WorkspaceBootstrap, index: number) => {
    const at = new Date(Date.parse(bootstrap.expenses[index]!.occurredAt) - 60_000).toISOString()
    return { ...bootstrap, expenses: [{ ...bootstrap.expenses[0]!, occurredAt: at, version: 2 }, ...bootstrap.expenses.slice(1)] }
  }
  const rowOf = (container: HTMLElement, id: string) => container.querySelector<HTMLElement>(`.history-expense[data-id="${id}"]`)
  const strength = (row: HTMLElement) => row.style.getPropertyValue('--lit')

  it('lights the row with the plate of a press, holds it while the tab slides in and then fades it away', () => {
    vi.useFakeTimers()
    const bootstrap = bootstrapWith(5)
    const { container, rerender } = render(<HistoryView {...props} bootstrap={bootstrap}/>)
    rerender(<HistoryView {...props} bootstrap={bootstrap} light={{ id: 'e2' }}/>)
    const row = rowOf(container, 'e2')!
    expect(row.dataset.lit).toBe('')
    expect(strength(row)).toBe('1.000')
    expect(rowOf(container, 'e1')!.dataset.lit).toBeUndefined()

    frames(LIGHT_HOLD_MS - 40)
    expect(strength(row)).toBe('1.000')
    frames(40 + LIGHT_FADE_MS / 2)
    expect(Number(strength(row))).toBeGreaterThan(0.2)
    expect(Number(strength(row))).toBeLessThan(0.8)
    frames(LIGHT_FADE_MS)
    expect(row.dataset.lit).toBeUndefined()
    expect(strength(row)).toBe('')
  })

  it('lights the row anew for the next edit and lets the light of another row go at once', () => {
    vi.useFakeTimers()
    const bootstrap = bootstrapWith(5)
    const { container, rerender } = render(<HistoryView {...props} bootstrap={bootstrap}/>)
    rerender(<HistoryView {...props} bootstrap={bootstrap} light={{ id: 'e1' }}/>)
    frames(LIGHT_HOLD_MS + LIGHT_FADE_MS / 2)
    expect(Number(strength(rowOf(container, 'e1')!))).toBeLessThan(1)
    const next = { id: 'e3' }
    rerender(<HistoryView {...props} bootstrap={bootstrap} light={next}/>)
    expect(rowOf(container, 'e1')!.dataset.lit).toBeUndefined()
    expect(strength(rowOf(container, 'e3')!)).toBe('1.000')
    frames(LIGHT_HOLD_MS + LIGHT_FADE_MS / 2)
    const fading = strength(rowOf(container, 'e3')!)
    expect(Number(fading)).toBeLessThan(1)
    // Новые данные с той же подсветкой (ответ сервера на сохранение) её не начинают заново и не снимают.
    rerender(<HistoryView {...props} bootstrap={{ ...bootstrap, expenses: [...bootstrap.expenses] }} light={next}/>)
    expect(strength(rowOf(container, 'e3')!)).toBe(fading)
    frames(LIGHT_FADE_MS)
    expect(rowOf(container, 'e3')!.dataset.lit).toBeUndefined()
  })

  it('keeps the plate still and takes it away at the end when motion is reduced', () => {
    vi.useFakeTimers()
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduced-motion'), media: query, addEventListener() {}, removeEventListener() {} }))
    const bootstrap = bootstrapWith(5)
    const { container, rerender } = render(<HistoryView {...props} bootstrap={bootstrap}/>)
    rerender(<HistoryView {...props} bootstrap={bootstrap} light={{ id: 'e2' }}/>)
    const row = rowOf(container, 'e2')!
    frames(LIGHT_HOLD_MS + LIGHT_FADE_MS - 20)
    expect(strength(row)).toBe('1.000')
    frames(20)
    expect(row.dataset.lit).toBeUndefined()
  })

  it('brings a row that moved out of sight into the middle of the page, and leaves the page alone otherwise', () => {
    vi.useFakeTimers()
    // Страница видна от 100 до 900 px, снизу 100 px под капсулой вкладок: середина видимого — 450 px. Строка — 50 px.
    const rectOf = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 390, width: 390, x: 0, y: top, toJSON() {} }) as DOMRect
    let rowTop = 1_500
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('page-slot')) return rectOf(100, 800)
      if (this.classList.contains('history-expense')) return rectOf(rowTop, 50)
      return rectOf(0, 0)
    })
    const bootstrap = bootstrapWith(5)
    const { container, rerender } = render(<div className="page-slot" style={{ paddingBottom: '100px' }}><HistoryView {...props} bootstrap={bootstrap}/></div>)
    const slot = container.querySelector<HTMLElement>('.page-slot')!
    slot.scrollTop = 200
    rerender(<div className="page-slot" style={{ paddingBottom: '100px' }}><HistoryView {...props} bootstrap={bootstrap} light={{ id: 'e4' }}/></div>)
    expect(slot.scrollTop).toBe(200 + 1_525 - 450)

    // Строка в видимой части — страница стоит, где стояла. Под капсулой — уже за краем.
    for (const [top, moved] of [[600, false], [760, true], [80, true]] as const) {
      rowTop = top
      slot.scrollTop = 200
      rerender(<div className="page-slot" style={{ paddingBottom: '100px' }}><HistoryView {...props} bootstrap={bootstrap} light={{ id: 'e1' }}/></div>)
      expect(slot.scrollTop !== 200, `row at ${top}`).toBe(moved)
    }
  })

  it('keeps a row under the notice above the tabs out of the visible part', () => {
    vi.useFakeTimers()
    // Страница видна от 100 до 900 px, снизу 100 px под капсулой вкладок. Уведомление приложения — с 700 px.
    const rectOf = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 390, width: 390, x: 0, y: top, toJSON() {} }) as DOMRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('page-slot')) return rectOf(100, 800)
      if (this.classList.contains('history-expense')) return rectOf(680, 50)
      if (this.classList.contains('toast')) return rectOf(700, 40)
      return rectOf(0, 0)
    })
    const bootstrap = bootstrapWith(5)
    const page = (light: { id: string } | null, toast: string) => <div className="app-shell"><div className="page-slot" style={{ paddingBottom: '100px' }}><HistoryView {...props} bootstrap={bootstrap} light={light}/></div><div className={toast}>Изменения сохранены</div></div>
    const { container, rerender } = render(page(null, 'toast'))
    const slot = container.querySelector<HTMLElement>('.page-slot')!
    slot.scrollTop = 200
    rerender(page({ id: 'e4' }, 'toast'))
    // Видимое — от 100 до 688 px (над уведомлением с запасом на его въезд), его середина — 394 px.
    expect(slot.scrollTop).toBe(200 + 705 - 394)

    // Уведомление у верхнего края строку внизу не закрывает.
    slot.scrollTop = 200
    rerender(page({ id: 'e3' }, 'toast toast-top'))
    expect(slot.scrollTop).toBe(200)
  })

  it.each([200, 299])('draws the rows down to position %i, then centers and lights the moved record', (index) => {
    vi.useFakeTimers()
    stubObserver()
    const rectOf = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 390, width: 390, x: 0, y: top, toJSON() {} }) as DOMRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('page-slot')) return rectOf(100, 800)
      if (this.classList.contains('history-expense')) return rectOf(5_000, 50)
      return rectOf(0, 0)
    })
    const bootstrap = bootstrapWith(300)
    const { container, rerender } = render(<div className="page-slot" style={{ paddingBottom: '100px' }}><HistoryView {...props} bootstrap={bootstrap}/></div>)
    expect(rows(container)).toBe(HISTORY_FIRST_ROWS)
    // Нижний край прежней доступной области — трёхсотая запись, даже если первое окно стало короче.
    rerender(<div className="page-slot" style={{ paddingBottom: '100px' }}><HistoryView {...props} bootstrap={movedPast(bootstrap, index)} light={{ id: 'e0' }}/></div>)
    expect(rows(container)).toBe(Math.min(index + HISTORY_MORE_ROWS, 300))
    expect(rowOf(container, 'e0')!.dataset.lit).toBe('')
    expect(container.querySelector<HTMLElement>('.page-slot')!.scrollTop).toBe(5_025 - 450)
  })

  it('leaves a record that moved further than its reach unlit, without drawing the rows down to it', () => {
    stubObserver()
    const bootstrap = bootstrapWith(400)
    const { container, rerender } = render(<HistoryView {...props} bootstrap={bootstrap}/>)
    rerender(<HistoryView {...props} bootstrap={movedPast(bootstrap, 300)} light={{ id: 'e0' }}/>)
    expect(rows(container)).toBe(HISTORY_FIRST_ROWS)
    expect(container.querySelector('[data-lit]')).toBeNull()
  })

  it('counts the reach from the rows already drawn, however far down the list was scrolled', () => {
    stubObserver()
    const bootstrap = bootstrapWith(600)
    const { container, rerender } = render(<HistoryView {...props} bootstrap={bootstrap}/>)
    while (rows(container) < 360) reachRest()
    const drawn = rows(container)
    expect(drawn).toBeGreaterThan(HISTORY_FIRST_ROWS + LIGHT_REACH)
    // Запись переехала на четыре строки за нарисованные — дорисовать до неё всего ничего.
    rerender(<HistoryView {...props} bootstrap={movedPast(bootstrap, drawn + 4)} light={{ id: 'e0' }}/>)
    expect(rows(container)).toBe(drawn + 4 + HISTORY_MORE_ROWS)
    expect(rowOf(container, 'e0')!.dataset.lit).toBe('')
  })

  it('lights nothing when the record is not among the drawn rows', () => {
    const bootstrap = bootstrapWith(5)
    const { container, rerender } = render(<HistoryView {...props} bootstrap={bootstrap}/>)
    rerender(<HistoryView {...props} bootstrap={bootstrap} light={{ id: 'gone' }}/>)
    expect(container.querySelector('[data-lit]')).toBeNull()
  })

  it('does not light again what was lit before the list came up, after another workspace and back', () => {
    const { container } = render(<HistoryView {...props} bootstrap={bootstrapWith(5)} light={{ id: 'e2' }}/>)
    expect(container.querySelector('[data-lit]')).toBeNull()
  })
})

describe('the list after a filter tap', () => {
  const frames = (ms: number) => act(() => vi.advanceTimersByTime(ms))
  const opacity = (node: Element | null) => (node as HTMLElement | null)?.style.opacity ?? null

  it('lets the new list come up from faint instead of swapping it at once', () => {
    vi.useFakeTimers()
    const { container } = render(<HistoryView {...props} bootstrap={bootstrapWith(5)}/>)
    const list = container.querySelector('.history-list')!
    fireEvent.click(screen.getByRole('button', { name: 'Период истории' }))
    fireEvent.click(screen.getByRole('button', { name: 'Сегодня' }))
    // Сегодня трат нет: и пустой список, и строка «Ничего не найдено» проявляются вместе.
    const empty = container.querySelector('.list-empty')!
    expect(Number(opacity(list))).toBeCloseTo(0.4)
    expect(Number(opacity(empty))).toBeCloseTo(0.4)
    frames(LIST_FADE_MS / 2)
    expect(Number(opacity(list))).toBeGreaterThan(0.4)
    expect(Number(opacity(list))).toBeLessThan(1)
    frames(LIST_FADE_MS)
    expect([opacity(list), opacity(empty)]).toEqual(['', ''])

    fireEvent.click(screen.getByRole('button', { name: 'Сбросить' }))
    expect(Number(opacity(container.querySelector('.history-list')))).toBeCloseTo(0.4)
  })

  it('leaves the list as it is when the filter keeps the same records on it', () => {
    vi.useFakeTimers()
    const { container } = render(<HistoryView {...props} bootstrap={bootstrapWith(5)} today="2026-09-20"/>)
    // Все пять записей — сентябрьские: «Этот месяц» оставляет на экране тот же список.
    fireEvent.click(screen.getByRole('button', { name: 'Период истории' }))
    fireEvent.click(screen.getByRole('button', { name: 'Этот месяц' }))
    expect(opacity(container.querySelector('.history-list'))).toBe('')
    fireEvent.click(screen.getByRole('button', { name: 'Период истории' }))
    fireEvent.click(screen.getByRole('button', { name: 'Сегодня' }))
    expect(Number(opacity(container.querySelector('.history-list')))).toBeCloseTo(0.4)
  })

  it('changes the list at once while the search is typed and when motion is reduced', () => {
    vi.useFakeTimers()
    const { container } = render(<HistoryView {...props} bootstrap={bootstrapWith(5)}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Поиск' }))
    fireEvent.change(screen.getByRole('searchbox', { name: 'Поиск по истории' }), { target: { value: '10,01' } })
    expect(opacity(container.querySelector('.history-list'))).toBe('')

    cleanup()
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduced-motion'), media: query, addEventListener() {}, removeEventListener() {} }))
    const reduced = render(<HistoryView {...props} bootstrap={bootstrapWith(5)}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Период истории' }))
    fireEvent.click(screen.getByRole('button', { name: 'Сегодня' }))
    expect(opacity(reduced.container.querySelector('.history-list'))).toBe('')
  })
})
