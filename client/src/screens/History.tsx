import { DEBT_CATEGORY } from '../../../server/src/shared/debts'
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { WorkspaceApiError as ApiError, includeExpense, saveMemberSettings } from '../workspace-api'
import { removeExpense, removeExpenses } from '../expense-removal'
import { patchSettings } from '../settings'
import type { SettingsPatch } from '../settings'
import type { AccountSettings, BlockLayout, Category, Currency, Expense, Income, IncomeCategory, RecordKind } from '../types'
import { appTimeZone, cachedDateTimeFormat, localDateKey, monthDateRange, shiftDateKey, weekdayFromDateKey, workspaceCurrency } from '../utils'
import { HISTORY_PERIOD_LABELS, combinedHistoryTotals, defaultHistoryPreferences, expenseTagNames, filterHistoryExpenses, historyTotals, parseHistoryPreferences } from '../history'
import type { HistoryPeriod, HistoryPreferences } from '../history'
import { CardMark, CategoryMark, ChevronIcon, EditBlock, GlideSlot, HOLD_MS, KindSwitch, LockIcon, MultiSelect, SearchIcon, Toast, TrashIcon, animateFrames, prefersReducedMotion, tap, trackEasing, useDialog, useDragOrder, useFlip, useHold, useOverflowHint, useToast } from '../ui'
import { formatAnalyticsAmount, formatDateRange, formatHistoryDate, formatShortDate, money, pluralRu } from '../format'
import type { Bootstrap } from '../format'
import { sortTags } from '../tags'
import { categoryLayout, incomeLayout, inOrder } from '../screen-order'
import { blockInfo, isShown, readyBlocks, reorderBlocks, screenBlocks, toBlockLayout, toggleBlock } from '../screen-blocks'
import type { BlockScreen } from '../screen-blocks'

export function CalendarGrid({ month, onMonth, from, to, onPick }: {
  month: string; onMonth: (month: string) => void; from: string; to: string | null; onPick: (day: string) => void
}) {
  const today = localDateKey(new Date())
  const monthLabel = new Date(`${month}T12:00:00Z`).toLocaleDateString('ru-RU', { timeZone: 'UTC', month: 'long', year: 'numeric' }).replace(' г.', '')
  const firstCell = shiftDateKey(month, -weekdayFromDateKey(month))
  const cells = Array.from({ length: 42 }, (_, index) => shiftDateKey(firstCell, index))
  const moveMonth = (offset: number) => { onMonth(monthDateRange(month, offset).from); tap(4) }
  return <>
    <div className="calendar-nav"><button type="button" onClick={() => moveMonth(-1)} aria-label="Предыдущий месяц">‹</button><b data-month={month}>{monthLabel}</b><button type="button" onClick={() => moveMonth(1)} aria-label="Следующий месяц">›</button></div>
    <div className="calendar-grid" role="grid" aria-label={monthLabel}>
      {['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].map((day) => <small key={day} aria-hidden="true">{day}</small>)}
      {cells.map((key) => {
        const inRange = Boolean(from && to && key >= from && key <= to)
        const edge = key === from || key === to
        const classes = [key.slice(0, 7) !== month.slice(0, 7) ? 'other' : '', key === today ? 'today' : '', key > today ? 'future' : '', inRange && !edge ? 'in-week' : ''].filter(Boolean).join(' ')
        return <button type="button" key={key} className={classes || undefined} aria-pressed={edge} aria-label={formatHistoryDate(key)} onClick={() => { tap(4); onPick(key) }}>{Number(key.slice(8))}</button>
      })}
    </div>
  </>
}

// Календарь для фильтра истории: первый тап — начало, второй — конец; один день — два тапа по одной дате.
// Нативный <input type="date"> в iOS Safari закрывался сразу после открытия, поэтому даты выбираются в шите.
export function CalendarSheet({ from, to, onClose, onPick }: { from: string; to: string; onClose: () => void; onPick: (from: string, to: string) => void }) {
  const today = localDateKey(new Date())
  const dialogRef = useDialog(onClose)
  const [month, setMonth] = useState(() => monthDateRange(/^\d{4}-\d{2}-\d{2}$/.test(from) ? from : today).from)
  const [start, setStart] = useState<string | null>(null)
  const pick = (key: string) => {
    if (!start) { setStart(key); return }
    onPick(key < start ? key : start, key < start ? start : key)
  }
  const rangeFrom = start ?? from
  const rangeTo = start ? null : to
  const yesterday = shiftDateKey(today, -1)
  const lastMonth = monthDateRange(today, -1)
  return <div className="sheet-backdrop" onMouseDown={onClose}>
    <section ref={dialogRef} className="bottom-sheet calendar-sheet" role="dialog" aria-modal="true" aria-labelledby="calendar-title" onMouseDown={(event) => event.stopPropagation()}>
      <div className="sheet-handle"/>
      <div className="sheet-title"><h2 id="calendar-title">{start ? 'По какой день' : 'С какого дня'}</h2><button type="button" className="icon-button" data-dialog-initial-focus onClick={onClose} aria-label="Закрыть">×</button></div>
      <CalendarGrid month={month} onMonth={setMonth} from={rangeFrom} to={rangeTo} onPick={pick}/>
      {/* Быстрые даты видны и после первого касания: исчезни они, шторка стала бы ниже, сетка съехала бы вниз и второе
          касание пришлось бы на соседний день. Нажатая посреди выбора, быстрая дата просто выбирается целиком. */}
      <div className="date-presets"><button type="button" onClick={() => { tap(4); onPick(yesterday, yesterday) }}>Вчера</button><button type="button" onClick={() => { tap(4); onPick(lastMonth.from, lastMonth.to) }}>Прошлый месяц</button></div>
    </section>
  </div>
}

export const HISTORY_PERIOD_ORDER: HistoryPeriod[] = ['all', 'today', 'this-week', 'this-month', 'range']

// Период истории: пять вариантов в одном списке; «Выбрать даты» открывает календарь с диапазоном.
export function PeriodSheet({ value, onClose, onSelect }: { value: HistoryPeriod; onClose: () => void; onSelect: (period: HistoryPeriod) => void }) {
  const dialogRef = useDialog(onClose)
  const pick = (period: HistoryPeriod) => { tap(4); onSelect(period) }
  return <div className="sheet-backdrop" onMouseDown={onClose} onClick={(event) => event.preventDefault()}>
    <section ref={dialogRef} className="bottom-sheet period-sheet" role="dialog" aria-modal="true" aria-labelledby="period-title" onMouseDown={(event) => event.stopPropagation()}>
      <div className="sheet-handle"/>
      <div className="sheet-title"><h2 id="period-title">Период</h2><button type="button" className="icon-button" data-dialog-initial-focus onClick={onClose} aria-label="Закрыть">×</button></div>
      <div className="period-all">{HISTORY_PERIOD_ORDER.map((period) => <button type="button" key={period} className={value === period ? 'selected' : undefined} aria-pressed={value === period} onClick={() => pick(period)}>{HISTORY_PERIOD_LABELS[period]}</button>)}</div>
    </section>
  </div>
}

// «до сентября 2025»: месяц в родительном падеже через формат с днём, из которого день убирается.
function formatMonthYear(dateKey: string) {
  return new Date(`${dateKey}T12:00:00Z`).toLocaleDateString('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' }).replace(/^\d+\s/, '').replace(' г.', '')
}

export const ROW_ACTION_WIDTH = 84

export const LONG_PRESS_MS = HOLD_MS

export const ROW_DRAG_START = 8

/** Касание подсвечивает строку, когда палец постоял на месте столько миллисекунд: у пролистывания плашка не мигает. */
export const ROW_PRESS_DELAY_MS = 100

const ROW_SETTLE_MS = 220

// Строка истории: тап открывает запись, долгое нажатие включает выбор нескольких, свайп влево открывает удаление.
// Заголовок — всегда категория; второй строкой — то, что человек написал сам, и теги текстом: «Maxi · #вдвоём».
// На сенсорных экранах жест ведут touch-события с preventDefault: Safari обрывает pointer-события, как только
// решает, что палец листает список, и свайп по строке до него не доходил. Мышь остаётся на pointer-событиях.
// Нарисованных строк сотни, и они остаются в дереве, пока открыто пространство. Мемоизация с колбэками,
// принимающими запись, даёт перерисовку только тех строк, чьё состояние (выбор, открытый свайп) действительно изменилось.
type RowGesture = { base: number; x: number; y: number; touchId: number | null; dragging: boolean; longPress: ReturnType<typeof setTimeout> | undefined }

type RowPress = { x: number; y: number; touchId: number | null; timer: ReturnType<typeof setTimeout> | undefined }

const usesNativeTouch = () => typeof window !== 'undefined' && 'ontouchstart' in window

/** Категория строки и фильтра: у расходов и доходов списки разные, истории хватает имени, значка, цвета и скрытости. */
export type HistoryCategory = Pick<Category, 'id' | 'name' | 'color' | 'emoji' | 'archivedAt'>
const LOAN_CATEGORY: HistoryCategory = { ...DEBT_CATEGORY, archivedAt: null }

const NO_INCOMES: Income[] = []
const NO_INCOME_CATEGORIES: IncomeCategory[] = []

export const HistoryRow = memo(function HistoryRow({ expense, category, tags, currencies, checked, selecting, open, disabled = false, inert = false, income = false, onOpen, onToggle, onEdit, onDelete, onVoided }: {
  expense: Expense; category?: HistoryCategory; tags: ReadonlyMap<string, { name: string; order: number }>; currencies: Currency[]; checked: boolean; selecting: boolean; open: boolean; disabled?: boolean
  /** Строка дохода: сумма с плюсом и зелёная, тегов и отмены банком у дохода нет. */
  income?: boolean
  /** Пока экран настраивают, строки видны, но не нажимаются. */
  inert?: boolean
  onOpen: (id: string | null) => void; onToggle: (id: string) => void; onEdit: (id: string) => void; onDelete: (expense: Expense) => void; onVoided?: (expense: Expense) => void
}) {
  const root = useRef<HTMLDivElement>(null)
  const gesture = useRef<RowGesture | null>(null)
  // Клик приходит следом за жестом (после pointerup или touchend); после свайпа или долгого нажатия он лишний.
  const suppressClick = useRef(false)
  const [dragOffset, setDragOffset] = useState<number | null>(null)
  const swipeDisabled = disabled || selecting
  const layer = useRef<HTMLDivElement>(null)
  const offset = useRef(0)
  const cancelSlide = useRef<(() => void) | null>(null)
  // Слой, обрезка и «Удалить» нужны до последнего кадра закрытия. Остальные строки стоят без них.
  const held = open || dragOffset !== null
  const [closing, setClosing] = useState(false)
  useLayoutEffect(() => {
    const node = layer.current
    if (!node) return
    const place = (x: number) => {
      offset.current = x
      node.style.transform = x ? `translateX(${x}px)` : ''
    }
    const from = offset.current
    const to = dragOffset ?? (open ? -ROW_ACTION_WIDTH : 0)
    if (dragOffset !== null || from === to || prefersReducedMotion()) {
      if (from !== to) place(to)
      if (closing) setClosing(false)
      return
    }
    setClosing(!open)
    cancelSlide.current = animateFrames(ROW_SETTLE_MS, (progress) => {
      place(progress < 1 ? from + (to - from) * trackEasing(progress) : to)
      if (progress === 1) {
        cancelSlide.current = null
        if (!open) setClosing(false)
      }
    })
    return () => { cancelSlide.current?.(); cancelSlide.current = null }
  }, [open, dragOffset])
  useEffect(() => () => clearTimeout(gesture.current?.longPress), [])
  // Плашка нажатия. Под пальцем, листающим список, CSS :active мигал на каждой строке, поэтому касание зажигает её классом,
  // только когда палец постоял на месте ROW_PRESS_DELAY_MS, а гасит сдвиг дальше порога, подъём пальца или отмена касания.
  // Мышь и клавиатуру, как и раньше, ведёт :active — в CSS он оставлен только устройствам с мышью.
  const [pressed, setPressed] = useState(false)
  const press = useRef<RowPress | null>(null)
  const unpress = () => {
    const state = press.current
    if (!state) return
    press.current = null
    clearTimeout(state.timer)
    setPressed(false)
  }
  // Касание touch-событиями узнаётся по touchId; касание одними pointer-событиями (touchId null) до конца жеста
  // принадлежит строке, и его подъём и отмена приходят сюда же.
  const pressAt = (x: number, y: number, touchId: number | null) => {
    unpress()
    const state: RowPress = { x, y, touchId, timer: undefined }
    press.current = state
    state.timer = setTimeout(() => { if (press.current === state) setPressed(true) }, ROW_PRESS_DELAY_MS)
  }
  const pressMove = (x: number, y: number) => {
    const state = press.current
    if (state && Math.max(Math.abs(x - state.x), Math.abs(y - state.y)) > ROW_DRAG_START) unpress()
  }
  useEffect(() => () => { clearTimeout(press.current?.timer); press.current = null }, [])
  const begin = (x: number, y: number, touchId: number | null) => {
    if (disabled) return
    clearTimeout(gesture.current?.longPress)
    suppressClick.current = false
    // Схватили в пути: до порога жеста строка ждёт именно там, где её видели.
    if (cancelSlide.current) {
      cancelSlide.current()
      cancelSlide.current = null
      setDragOffset(offset.current)
    }
    gesture.current = { x, y, touchId, base: offset.current, dragging: false, longPress: selecting || open ? undefined : setTimeout(() => {
      // Долгое нажатие без движения — вход в выбор нескольких записей.
      const state = gesture.current
      if (!state || state.dragging) return
      suppressClick.current = true
      tap(8)
      onToggle(expense.id)
    }, LONG_PRESS_MS) }
  }
  // Возвращает true, пока строка едет за пальцем: в этот момент touchmove гасится, чтобы список не прокручивался.
  const move = (x: number, y: number) => {
    const state = gesture.current
    if (!state) return false
    const dx = x - state.x
    const dy = y - state.y
    if (!state.dragging) {
      if (Math.abs(dy) > ROW_DRAG_START && Math.abs(dy) > Math.abs(dx)) { finish(false); return false }
      if (Math.abs(dx) < ROW_DRAG_START || Math.abs(dx) < Math.abs(dy) * 1.5) return false
      clearTimeout(state.longPress)
      if (swipeDisabled && !open) { finish(false); return false }
      state.dragging = true
      suppressClick.current = true
    }
    setDragOffset(Math.max(-ROW_ACTION_WIDTH * 1.15, Math.min(0, state.base + dx)))
    return true
  }
  const finish = (commit: boolean, x?: number) => {
    const state = gesture.current
    gesture.current = null
    if (!state) return
    clearTimeout(state.longPress)
    setDragOffset(null)
    if (!state.dragging || !commit || x === undefined) return
    const dx = x - state.x + state.base
    onOpen(dx < -ROW_ACTION_WIDTH / 2 ? expense.id : null)
  }
  const pointerDown = (event: React.PointerEvent) => {
    if (event.pointerType === 'touch' && usesNativeTouch()) return
    if (event.button !== 0) return
    if (event.pointerType === 'touch' && gesture.current) { unpress(); finish(false); return }
    if (event.pointerType === 'touch') pressAt(event.clientX, event.clientY, null)
    begin(event.clientX, event.clientY, null)
  }
  const pointerMove = (event: React.PointerEvent) => {
    if (event.pointerType === 'touch' && usesNativeTouch()) return
    if (event.pointerType === 'touch') pressMove(event.clientX, event.clientY)
    const wasDragging = gesture.current?.dragging
    if (move(event.clientX, event.clientY) && !wasDragging) event.currentTarget.setPointerCapture?.(event.pointerId)
  }
  const pointerEnd = (event: React.PointerEvent) => {
    if (event.pointerType === 'touch' && usesNativeTouch()) return
    if (event.pointerType === 'touch') unpress()
    finish(event.type === 'pointerup', event.clientX)
  }
  // Touch-слушатели ставятся один раз на строку; актуальные замыкания берутся из рефа.
  const touch = useRef({ begin, move, finish, pressAt, pressMove, unpress })
  touch.current = { begin, move, finish, pressAt, pressMove, unpress }
  useEffect(() => {
    const node = root.current
    if (!node || !usesNativeTouch()) return
    const find = (touches: TouchList, id: number | null | undefined) => id === null || id === undefined ? undefined : Array.from(touches).find((item) => item.identifier === id)
    const tracked = (touches: TouchList) => find(touches, gesture.current?.touchId)
    // Второй палец может коснуться другой строки или вовсе не попасть в список.
    const touchCancel = () => {
      document.removeEventListener('touchstart', anotherFinger, true)
      touch.current.unpress()
      touch.current.finish(false)
    }
    const anotherFinger = (event: TouchEvent) => { if (event.touches.length > 1) touchCancel() }
    const touchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) { touchCancel(); return }
      document.addEventListener('touchstart', anotherFinger, { capture: true, passive: true })
      const point = event.touches[0]
      if (!point) return
      touch.current.pressAt(point.clientX, point.clientY, point.identifier)
      touch.current.begin(point.clientX, point.clientY, point.identifier)
    }
    const touchMove = (event: TouchEvent) => {
      if (event.touches.length !== 1) { touchCancel(); return }
      // Плашка следит за пальцем и тогда, когда строка его уже отпустила листать список.
      const pressing = find(event.touches, press.current?.touchId)
      if (pressing) touch.current.pressMove(pressing.clientX, pressing.clientY)
      const point = tracked(event.touches)
      if (point && touch.current.move(point.clientX, point.clientY)) event.preventDefault()
    }
    const touchEnd = (event: TouchEvent) => {
      document.removeEventListener('touchstart', anotherFinger, true)
      touch.current.unpress()
      const point = tracked(event.changedTouches)
      if (point) touch.current.finish(true, point.clientX)
    }
    node.addEventListener('touchstart', touchStart, { passive: true })
    node.addEventListener('touchmove', touchMove, { passive: false })
    node.addEventListener('touchend', touchEnd, { passive: true })
    node.addEventListener('touchcancel', touchCancel, { passive: true })
    return () => {
      document.removeEventListener('touchstart', anotherFinger, true)
      node.removeEventListener('touchstart', touchStart)
      node.removeEventListener('touchmove', touchMove)
      node.removeEventListener('touchend', touchEnd)
      node.removeEventListener('touchcancel', touchCancel)
    }
  }, [])
  const click = () => {
    if (suppressClick.current) { suppressClick.current = false; return }
    if (open) { onOpen(null); return }
    if (selecting) onToggle(expense.id)
    else if (expense.voidedAt && onVoided) onVoided(expense)
    else onEdit(expense.id)
  }
  // Сохраняем личный порядок, перебирая только теги этой записи.
  const ids = expense.tagIds
  const tagList = ids?.length ? [...new Set(ids)].map((id) => tags.get(id)).filter((tag) => tag !== undefined)
    .sort((a, b) => a.order - b.order) : []
  const loan = expense.categoryId === DEBT_CATEGORY.id
  const categoryName = loan ? [DEBT_CATEGORY.name, expense.note].filter(Boolean).join(' · ') : category?.name || 'Скрытая категория'
  const subline = loan ? (expense.returnedOn && `вернули ${formatShortDate(expense.returnedOn)}`) : expense.note
  const details = [subline, tagList.map((tag) => `#${tag.name}`).join(' ')].filter(Boolean).join(' · ')
  // У строки отменённого платежа слои прежние: её полупрозрачная метка категории без своего слоя рисуется чуть иначе.
  return <div ref={root} data-id={expense.id} className={`history-expense${checked ? ' selected' : ''}${open ? ' open' : ''}${dragOffset !== null ? ' dragging' : ''}${closing ? ' closing' : ''}${pressed ? ' pressed' : ''}${expense.voidedAt ? ' voided' : ''}`} inert={inert} onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerEnd} onPointerCancel={pointerEnd}>
    <div ref={layer} className="history-swipe">
      <label className="expense-check" aria-label={`Выбрать ${income ? 'доход' : 'расход'} ${categoryName}`}><input type="checkbox" tabIndex={selecting ? 0 : -1} checked={checked} onChange={() => onToggle(expense.id)}/><span/></label>
      <button type="button" className={`history-row${expense.voidedAt ? ' voided' : ''}`} aria-pressed={selecting ? checked : undefined} onClick={click}><CategoryMark category={category}/><span><b>{categoryName}</b>{details && <small>{details}</small>}</span><strong className={loan ? 'debt-muted' : income ? 'income' : undefined}>{income ? '+' : ''}{money(expense.amountMinor,expense.currency,currencies)}</strong>{expense.voidedAt && <em className="voided-badge" aria-label="Платёж не прошёл, не учитывается">{expense.voidReason?.kind === 'reversed' ? 'Возврат' : 'Не прошёл'}</em>}</button>
    </div>
    {(held || closing) && <button type="button" className="history-swipe-delete" tabIndex={open ? 0 : -1} aria-hidden={!open} disabled={disabled} onClick={() => onDelete(expense)}><TrashIcon/><span>Удалить</span></button>}
  </div>
})

/** Строка, убранная удалением, сворачивается, а вернувшаяся раскрывается за столько миллисекунд. */
export const ROW_MOTION_MS = 220
/** Подсветка правленой строки держится, пока «История» въезжает, и затем гаснет — за столько миллисекунд. */
export const LIGHT_HOLD_MS = 450
export const LIGHT_FADE_MS = 650
// Для правки сверху сохраняем прежнюю дальность возврата (120 + 180), даже когда первый экран стал короче.
// Глубже дорисовываем не более чем на LIGHT_REACH строк дальше окна, чтобы не задерживать переход.
const LIGHT_FIRST = 300
export const LIGHT_REACH = 180
/** Список, сменённый фильтром, проявляется за столько миллисекунд от такой непрозрачности. */
export const LIST_FADE_MS = 180
const LIST_FADE_FROM = 0.4

// Подсветка строки — та же скруглённая плашка, что у нажатия (styles.css, data-lit); её силу от 1 до 0 ведёт --lit.
// Атрибут и свойство ставятся прямо на узел: строка мемоизирована и о подсветке не знает, а React их не трогает.
// Покадрово, как всё движение экрана; при «уменьшении движения» плашка просто снимается в конце. Возвращает уборку.
function lightRow(row: HTMLElement) {
  const paint = (strength: number) => {
    if (strength > 0) { row.dataset.lit = ''; row.style.setProperty('--lit', strength.toFixed(3)) }
    else { delete row.dataset.lit; row.style.removeProperty('--lit') }
  }
  paint(1)
  let frame = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  if (prefersReducedMotion()) timer = setTimeout(() => paint(0), LIGHT_HOLD_MS + LIGHT_FADE_MS)
  else {
    let started = 0
    const step = (time: number) => {
      started ||= time
      const progress = (time - started - LIGHT_HOLD_MS) / LIGHT_FADE_MS
      if (progress >= 1) { frame = 0; paint(0); return }
      if (progress > 0) paint(1 - progress * progress * (3 - 2 * progress))
      frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
  }
  return () => { cancelAnimationFrame(frame); clearTimeout(timer); paint(0) }
}
// Столько ждут, что убранная строка вернётся («Вернуть», отказ сервера), чтобы раскрыть её, а не поставить рывком.
const RETURN_WATCH_MS = 30_000

// Копия убранных строк (или всего опустевшего дня) для досмотра: она встаёт на их место и сворачивается. Без атрибутов,
// по которым экран находит живые строки и дни; не нажимается и не читается.
function ghostOf(nodes: HTMLElement[]) {
  const ghost = document.createElement('div')
  ghost.className = 'history-ghost'
  ghost.setAttribute('aria-hidden', 'true')
  ghost.setAttribute('inert', '')
  ghost.style.pointerEvents = 'none'
  for (const node of nodes) {
    const copy = node.cloneNode(true) as HTMLElement
    for (const marked of [copy, ...Array.from(copy.querySelectorAll<HTMLElement>('[data-id], [data-date]'))]) { marked.removeAttribute('data-id'); marked.removeAttribute('data-date') }
    ghost.append(copy)
  }
  return ghost
}

const bottomMargin = (node: HTMLElement) => parseFloat(getComputedStyle(node).marginBottom) || 0

// Убранное одним удалением: копия, id строк в ней, её высота и где она встаёт — после строки `after` дня `date` (null —
// сразу под датой) или, для целого дня (`day`), перед тем, что стояло за ним, — `next`: днём или копией прошлого удаления
// (null — в конце).
type LeavingRows = { ghost: HTMLElement; ids: string[]; height: number; date: string; after: string | null } & ({ whole: false } | { whole: true; day: HTMLElement; next: Element | null })


// Панель фильтров едет по высоте, только когда входят в выбор записей или выходят из него. Прочие её перемены (поиск,
// части итога, «Сбросить», появление с первой записью) и настройка экрана — сразу, как и были.
const selectionGlides = (was: string | null, now: string | null) => (was === 'select') !== (now === 'select') && was !== 'editing' && now !== 'editing'

export type HistoryInbox = { count: number; onOpen: () => void }

export type HistoryReminder = { onSave: () => void; onLater: () => void; compact: boolean }

/** Записи старше окна первичной загрузки: сколько их, с какого дня начинается окно и как их подгрузить. */
export type HistoryOlder = { count: number; since: string; busy: boolean; load: () => void }

// Год записей — это десятки тысяч элементов, и Safari платит за них при любой перестройке ленты вкладок. Поэтому
// строки рисуются порциями: сначала столько, сколько хватит на несколько экранов, остальные — когда до конца
// нарисованного останется пара экранов. Итоги, поиск и фильтры по-прежнему считаются по всем записям.
export const HISTORY_FIRST_ROWS = 36
// Синхронизировать с min-height правила .history-row в ../styles.css (строка 1189).
const HISTORY_MIN_ROW_HEIGHT = 62

// При смене фильтра страница остаётся на месте. Закрываем видимую часть и ещё два экрана до порога
// IntersectionObserver даже для самых коротких строк, без учёта высоты дат.
function initialRows(slot: HTMLElement | null | undefined) {
  if (!slot) return HISTORY_FIRST_ROWS
  return Math.max(HISTORY_FIRST_ROWS, Math.ceil((slot.scrollTop + 3 * slot.clientHeight) / HISTORY_MIN_ROW_HEIGHT))
}

// Порция дорисовывается посреди флика одной задачей: новые строки раскладываются тут же (отступ под ними меряется в
// том же коммите), и на раскладку уходят две трети времени, на React — треть. 200 строк стоили в WebKit на Mac 40 мс
// (на iPhone 13 около 70 мс — заметный рывок), 30 строк — около 11 мс (на iPhone около 19 мс, примерно кадр).
// Меньше почти не дешевле: 4–5 мс порции — постоянная часть (перерисовка экрана, раскладка страницы). 30 строк — это
// три с половиной экрана, и порции успевают за самым быстрым фликом: следующая просится за два экрана до конца.
export const HISTORY_MORE_ROWS = 30

type HistoryDay = { date: string; items: Expense[]; total: string | null }

// Первые `limit` строк по дням (последний день может войти не целиком) и сколько строк и дней осталось за окном.
function firstRows(days: HistoryDay[], total: number, limit: number) {
  if (limit >= total) return { days, restRows: 0, restDays: 0 }
  const shown: HistoryDay[] = []
  let count = 0
  for (const day of days) {
    if (count >= limit) break
    const room = limit - count
    shown.push(day.items.length > room ? { ...day, items: day.items.slice(0, room) } : day)
    count += Math.min(room, day.items.length)
  }
  return { days: shown, restRows: total - count, restDays: days.length - shown.length }
}

// Вкладка не размонтируется, пока открыто пространство, поэтому она не должна перерисовываться от чужих
// изменений состояния приложения — только от своих данных и колбэков (все они стабильны у родителя).
export const HistoryView = memo(function HistoryView({ userId, workspaceId, bootstrap, setBootstrap, edit, light = null, createNew, onNewIncome, refreshPending, inbox = null, reminder = null, timeZone = appTimeZone(), today = localDateKey(new Date(), timeZone), older: pendingOlder = null, blocks, editing = false, onEditScreen = () => {}, onScreensChange = () => {} }: {
  userId: string
  workspaceId: string
  bootstrap: Bootstrap
  setBootstrap: React.Dispatch<React.SetStateAction<Bootstrap>>
  edit: (id: string) => void
  /** Запись, которую только что поправили, открыв отсюда: её строка на миг подсвечивается. Новый объект — новая подсветка. */
  light?: { id: string } | null
  createNew: () => void
  onNewIncome?: () => void
  refreshPending: () => void
  inbox?: HistoryInbox | null
  reminder?: HistoryReminder | null
  /** Календарь телефона: дни истории и итоги пересчитываются, когда пояс меняется. */
  timeZone?: string
  /** Сегодняшний день по календарю телефона. Его ведёт приложение: мемоизированный экран сам после полуночи не
   *  перерисуется, и «Сегодня», «Эта неделя» и «Этот месяц» в фильтре остались бы вчерашними. */
  today?: string
  older?: HistoryOlder | null
  /** Какие блоки «Истории» человек оставил на экране. Меняет их он сам в режиме «Настройка экрана» (`editing`): его
   *  открывают значок в шапке и удержание блока над списком или даты дня. */
  blocks?: BlockLayout
  editing?: boolean
  onEditScreen?: (screen: BlockScreen, how?: 'hold' | 'tap') => void
  onScreensChange?: (patch: SettingsPatch<AccountSettings>) => void
}) {
  // Фильтры помнит аккаунт, строка поиска живёт, только пока приложение открыто.
  const [expenseFilters, setExpenseFilters] = useState<HistoryPreferences>(() => parseHistoryPreferences(bootstrap.settings?.historyFilters, today))
  // Даты общие. Вид списка и фильтры «Доходов» и «Всех» живут, пока открыто приложение.
  const [mode, setMode] = useState<RecordKind | 'all'>('expense')
  const [allFilters, setAllFilters] = useState<HistoryPreferences>(() => defaultHistoryPreferences(today))
  const [incomeFilters, setIncomeFilters] = useState<HistoryPreferences>(() => defaultHistoryPreferences(today))
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [openRow, setOpenRow] = useState<string | null>(null)
  const [calendar, setCalendar] = useState(false)
  const [periodOpen, setPeriodOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(() => Boolean(expenseFilters.query))
  const [showParts, setShowParts] = useState(false)
  const [voided, setVoided] = useState<Expense | null>(null)
  const [including, setIncluding] = useState(false)
  const [rowLimit, setRowLimit] = useState(HISTORY_FIRST_ROWS)
  const { toast, notify, dismiss } = useToast()
  const pageRef = useRef<HTMLElement | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const restRef = useRef<HTMLDivElement>(null)
  // Блоки «Истории» у каждого свои. Без блока фильтров фильтры не действуют: иначе убранный блок молча прятал бы
  // расходы. Сами фильтры не теряются и вернутся вместе с блоком.
  const historyReady = useMemo(() => readyBlocks('history', bootstrap, today), [bootstrap, today])
  const historyBlocks = useMemo(() => screenBlocks('history', blocks, historyReady), [blocks, historyReady])
  const showFilters = isShown(historyBlocks, 'filters')
  const showTotal = isShown(historyBlocks, 'total')
  const showDayTotals = isShown(historyBlocks, 'day-totals')
  // Фильтры и «Итог» стоят над списком в порядке человека; суммы по дням живут у дат.
  const toolbarBlocks = historyBlocks.shown.filter((block) => !block.pinned)
  const toolbarDrag = useDragOrder({ items: toolbarBlocks, onReorder: (ids) => onScreensChange({ historyBlocks: toBlockLayout(reorderBlocks(historyBlocks, ids)) }) })
  // До первого дохода переключатель можно убрать вместе с фильтрами. Потом он нужен и без них.
  const allIncomes = bootstrap.incomes ?? NO_INCOMES
  const incomeCategories = bootstrap.incomeCategories ?? NO_INCOME_CATEGORIES
  const hasIncomes = useMemo(() => allIncomes.some((item) => !item.deletedAt), [allIncomes])
  const showKind = hasIncomes || (showFilters && incomeCategories.some((category) => !category.archivedAt))
  const kind = showKind ? mode : 'expense'
  const showingIncomes = kind === 'income'
  const showingAll = kind === 'all'
  const ownFilters = showingAll ? allFilters : showingIncomes ? incomeFilters : expenseFilters
  const filters = useMemo(() => kind === 'expense' ? expenseFilters
    : { ...ownFilters, period: expenseFilters.period, from: expenseFilters.from, to: expenseFilters.to },
  [kind, ownFilters, expenseFilters])
  const setFilters = showingAll ? setAllFilters : showingIncomes ? setIncomeFilters : setExpenseFilters
  const activeFilters = useMemo(() => showFilters ? filters : defaultHistoryPreferences(today), [showFilters, filters, today])
  // Настройка экрана начинается сверху, где стоят блоки; выбор записей, открытый свайп и дальние строки ей не нужны.
  useEffect(() => {
    if (!editing) return
    setSelected(new Set())
    setOpenRow(null)
    setRowLimit(HISTORY_FIRST_ROWS)
    const slot = pageRef.current?.closest<HTMLElement>('.page-slot')
    if (slot) slot.scrollTop = 0
  }, [editing])
  const editBlock = (id: string, withHint = false) => {
    const block = blockInfo('history', id)
    return { name: block.name, hint: withHint ? block.hint : undefined, shown: isShown(historyBlocks, id), flipId: id, onToggle: () => onScreensChange({ historyBlocks: toBlockLayout(toggleBlock(historyBlocks, id)) }) }
  }
  // Всё производное от данных и фильтров считается один раз на их изменение: вкладка остаётся смонтированной,
  // пока открыто пространство, и без мемоизации каждый рендер приложения (например свайп по расходам на экране
  // ввода) заново фильтровал, группировал и форматировал всю историю.
  // Расчёт зависит только от тех частей данных пространства, которые читает. Рядом в них лежат личные настройки, и сама
  // «История» кладёт туда свои фильтры: зависимость от всего bootstrap считала бы год второй раз на каждый фильтр.
  // Теги считаются отдельно: они уходят в каждую строку, и новый массив на каждое сохранение перерисовывал бы весь год.
  const { expenses: allExpenses, categories, currencies, rates } = bootstrap
  const categoryOrder = bootstrap.settings?.categoryOrder
  const incomeOrder = bootstrap.settings?.incomeCategoryOrder
  // Валюта итога, когда фильтр не выбрал одну валюту: валюта аналитики человека, иначе валюта пространства.
  const reportCurrency = bootstrap.settings?.analyticsCurrency || workspaceCurrency(bootstrap)
  const tags = useMemo(() => sortTags(bootstrap.tags ?? [], bootstrap.settings?.tagOrder), [bootstrap.tags, bootstrap.settings?.tagOrder])
  const tagsById = useMemo(() => new Map(tags.map(({ id, name }, order) => [id, { name, order }])), [tags])
  // Правка заменяет объект записи, даже когда локальная версия ещё прежняя. Остальные строки годятся
  // для следующего запроса, пока те же справочники, вид записей и пояс. Ушедшие записи WeakMap не держит.
  const searchTexts = useMemo(() => new WeakMap<Expense, string>(),
    [userId, workspaceId, kind, categories, incomeCategories, tagsById, currencies, timeZone])
  const since = pendingOlder?.since
  const derived = useMemo(() => {
    const incomes = new Set<Expense>(allIncomes)
    const records: Expense[] = showingAll ? [...allExpenses, ...allIncomes] : showingIncomes ? allIncomes : allExpenses
    // У расхода и дохода могут быть разные категории с одинаковым id. Во «Всех» различаем их и при поиске, и в фильтре.
    const key = (id: string, income: boolean) => showingAll ? `${income ? 'income' : 'expense'}:${id}` : id
    const categoryKey = (item: Expense) => item.categoryId === DEBT_CATEGORY.id ? 'debt' : key(item.categoryId, incomes.has(item))
    const activeExpenses: Expense[] = []
    // Выбранные пункты остаются доступны даже после удаления последней подходящей записи.
    const used = new Set(activeFilters.categoryIds)
    const usedTags = new Set(activeFilters.tagIds)
    const usedCurrencies = new Set(activeFilters.currencies)
    // Для карточки займов старые записи уже на телефоне. В истории они
    // появятся вместе с остальными записями за тот же период.
    let deferred = 0
    for (const item of records) {
      if (item.deletedAt) continue
      if (since && item.categoryId === DEBT_CATEGORY.id && localDateKey(item.occurredAt, timeZone) < since) {
        deferred++
        continue
      }
      activeExpenses.push(item)
      used.add(categoryKey(item))
      usedCurrencies.add(item.currency)
      const ids = item.tagIds
      if (ids) for (const id of ids) usedTags.add(id)
    }
    const tagOptions = showingIncomes ? [] : tags.filter((tag) => usedTags.has(tag.id))
    const categoryMap = new Map<string, HistoryCategory>()
    const options = (list: HistoryCategory[], ordered: HistoryCategory[], income: boolean) => {
      const rank = new Map(ordered.map((category, index) => [category.id, index]))
      return list.filter((category) => used.has(key(category.id, income)))
        .sort((left, right) => (rank.get(left.id) ?? Infinity) - (rank.get(right.id) ?? Infinity) || left.name.localeCompare(right.name, 'ru-RU'))
        .map((category) => {
          const value = key(category.id, income)
          categoryMap.set(value, category)
          return { value, label: category.emoji ? `${category.emoji} ${category.name}` : category.name,
            hint: category.archivedAt ? 'скрыта' : undefined, group: showingAll && income ? 'Доходы' : undefined }
        })
    }
    const categoryOptions = [
      ...showingIncomes ? [] : options(categories, inOrder(categoryLayout(categories, categoryOrder)), false),
      ...showingIncomes || showingAll ? options(incomeCategories, inOrder(incomeLayout(incomeCategories, incomeOrder)), true) : [],
      ...(used.has('debt') ? [{ value: 'debt', label: DEBT_CATEGORY.name }] : []),
    ]
    const categoryOf = (item: Expense) => item.categoryId === DEBT_CATEGORY.id ? LOAN_CATEGORY : categoryMap.get(categoryKey(item))
    const currencyOptions = currencies
      .filter((currency) => usedCurrencies.has(currency.code))
      .sort((left, right) => left.code.localeCompare(right.code))
    const normalizedQuery = activeFilters.query.trim().toLocaleLowerCase('ru-RU')
    const expenses = filterHistoryExpenses(activeExpenses, showingIncomes ? { ...activeFilters, tagIds: [] } : activeFilters, today, categoryKey).filter((item) => {
      // Текст для поиска собирается только при непустом запросе: он дорогой, а без запроса не нужен.
      if (!normalizedQuery) return true
      const cached = searchTexts.get(item)
      if (cached !== undefined) return cached.includes(normalizedQuery)
      const dateKey = localDateKey(item.occurredAt, timeZone)
      const date = new Date(item.occurredAt)
      const searchText = [
        categoryOf(item)?.name,
        ...expenseTagNames(item, tagsById),
        item.currency,
        item.note,
        money(item.amountMinor, item.currency, currencies),
        String(item.amountMinor / 10 ** (currencies.find((currency) => currency.code === item.currency)?.decimals ?? 2)).replace('.', ','),
        formatHistoryDate(dateKey),
        cachedDateTimeFormat('ru-RU', { timeZone }).format(date),
      ].filter(Boolean).join(' ').toLocaleLowerCase('ru-RU')
      searchTexts.set(item, searchText)
      return searchText.includes(normalizedQuery)
    })
    const grouped = expenses.reduce<Record<string, Expense[]>>((result, item) => { (result[localDateKey(item.occurredAt, timeZone)] ||= []).push(item); return result }, {})
    // Итог по показанным записям. В одной валюте — точная сумма; в нескольких — пересчёт в валюту аналитики и разбивка.
    const totalsTarget = (activeFilters.currencies.length === 1 ? activeFilters.currencies[0] : null) || reportCurrency
    const sumLabel = (items: Expense[]) => {
      if (showingAll) return combinedHistoryTotals(items, incomes, currencies, rates, totalsTarget)
      const totals = historyTotals(items, currencies, rates, totalsTarget)
      if (!totals.byCurrency.length) return { label: null as string | null, parts: '', missing: totals.missing }
      const sign = showingIncomes ? '+' : ''
      const label = totals.byCurrency.length === 1 ? sign + money(totals.byCurrency[0]!.amountMinor, totals.byCurrency[0]!.currency, currencies)
        : totals.converted !== null ? `≈ ${sign}${formatAnalyticsAmount(totals.converted, totals.target)}` : null
      const parts = totals.byCurrency.length > 1 ? totals.byCurrency.map((part) => money(part.amountMinor, part.currency, currencies)).join(' + ') : ''
      // Без общего курса показываем исходные суммы сразу, как во «Всех».
      if (!label && parts) return { label: sign + parts, parts: '', missing: totals.missing }
      return { label, parts, missing: totals.missing }
    }
    // Заголовок дня показывает сумму дня, а не число записей: по ней читается ритм трат.
    const groups = Object.entries(grouped).map(([date, items]) => ({ date, items, total: sumLabel(items).label }))
    const { label: totalLabel, parts: totalParts, missing } = sumLabel(expenses)
    return { deferred, categoryOf, incomes, activeExpenses, tagOptions, categoryOptions, currencyOptions, normalizedQuery, expenses, groups, missing, totalLabel, totalParts }
  }, [since, allExpenses, allIncomes, showingIncomes, showingAll, categories, incomeCategories, currencies, rates, categoryOrder, incomeOrder, reportCurrency, tags, tagsById, searchTexts, activeFilters, timeZone, today])
  const olderCount = (showingIncomes ? 0 : pendingOlder?.count ?? 0) + derived.deferred
  const older = pendingOlder && olderCount ? { ...pendingOlder, count: olderCount } : null
  const { categoryOf, incomes, activeExpenses, tagOptions, categoryOptions, currencyOptions, normalizedQuery, expenses, groups, missing, totalLabel, totalParts } = derived
  // Выбранная запись могла пропасть из списка: её удалили на другом телефоне, или ушёл последний доход. Выбор её
  // отпускает, иначе полоса выбора считала бы строки, которых нет.
  useEffect(() => {
    setSelected((current) => {
      if (!current.size) return current
      const live = new Set(activeExpenses.map((item) => item.id))
      const next = new Set([...current].filter((id) => live.has(id)))
      return next.size === current.size ? current : next
    })
  }, [activeExpenses])
  // Без IntersectionObserver (старые браузеры, тесты) рисуется весь список, как раньше.
  const windowed = typeof IntersectionObserver === 'function'
  const shown = useMemo(() => firstRows(groups, expenses.length, windowed ? rowLimit : Infinity), [groups, expenses.length, windowed, rowLimit])
  const hasRest = shown.restRows > 0
  // Ниже нарисованного — пустой отступ под остальные строки и дни по средней высоте уже нарисованных: длина прокрутки,
  // полоса прокрутки и дальность флика прежние, а новые строки встают над отступом, и видимое не сдвигается.
  const rest = useRef({ rows: 0, days: 0, stride: 0 })
  const fitRest = useCallback(() => {
    const list = listRef.current
    const spacer = restRef.current
    if (!list || !spacer) return
    let rows = 0
    let rowsHeight = 0
    for (const day of Array.from(list.children) as HTMLElement[]) {
      rows += day.childElementCount - 1
      rowsHeight += day.offsetHeight - ((day.firstElementChild as HTMLElement | null)?.offsetHeight ?? 0)
    }
    if (!rows) return
    const drawn = spacer.offsetTop - list.offsetTop
    const perDay = (drawn - rowsHeight) / list.childElementCount
    rest.current.stride = drawn / rows
    spacer.style.height = `${Math.max(0, Math.round(rest.current.rows * rowsHeight / rows + rest.current.days * perDay))}px`
  }, [])
  useLayoutEffect(() => {
    rest.current.rows = shown.restRows
    rest.current.days = shown.restDays
    fitRest()
  }, [shown, fitRest])
  // Крупный текст или поворот телефона меняют высоту строк — отступ пересчитывается следом.
  useEffect(() => {
    const list = listRef.current
    if (!hasRest || !list || typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(() => fitRest())
    observer.observe(list)
    return () => observer.disconnect()
  }, [hasRest, fitRest])
  // Отступ ближе двух экранов — дорисовывается следующая порция. После каждой порции наблюдатель ставится заново: если
  // отступ всё ещё рядом, первый же ответ попросит ещё. Если к нему прыгнули полосой прокрутки, порция сразу закрывает
  // всю пустоту до экрана.
  useEffect(() => {
    const spacer = restRef.current
    if (!spacer || typeof IntersectionObserver !== 'function') return
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1]
      if (!entry?.isIntersecting) return
      const gap = entry.rootBounds ? entry.rootBounds.bottom - entry.boundingClientRect.top : 0
      const stride = rest.current.stride
      setRowLimit((limit) => limit + Math.max(HISTORY_MORE_ROWS, stride > 0 ? Math.ceil(gap / stride) : 0))
    }, { root: spacer.closest('.page-slot'), rootMargin: '100% 0px 200% 0px' })
    observer.observe(spacer)
    return () => observer.disconnect()
  }, [shown])
  // С «Истории» ушли у самого начала — лишние строки снимаются, пока её не видно: при возвращении на вкладку стили
  // страницы пересчитываются целиком, и несколько экранов обходятся дешевле года. Лента вкладок в этот момент
  // ещё может ехать, поэтому строки снимаются, когда она постоит.
  useEffect(() => {
    const slot = pageRef.current?.closest<HTMLElement>('.page-slot')
    if (!slot || typeof IntersectionObserver !== 'function') return
    let timer: ReturnType<typeof setTimeout> | undefined
    const trim = () => {
      timer = undefined
      if (slot.hasAttribute('inert') && slot.scrollTop <= slot.clientHeight * 2) {
        const keep = initialRows(slot)
        setRowLimit((limit) => Math.min(limit, keep))
      }
    }
    const schedule = () => { clearTimeout(timer); timer = slot.hasAttribute('inert') ? setTimeout(trim, 600) : undefined }
    const postpone = () => { if (timer !== undefined) schedule() }
    const watcher = new MutationObserver(schedule)
    watcher.observe(slot, { attributes: true, attributeFilter: ['inert'] })
    const pager = slot.parentElement
    pager?.addEventListener('scroll', postpone, { passive: true })
    return () => { clearTimeout(timer); watcher.disconnect(); pager?.removeEventListener('scroll', postpone) }
  }, [])
  // Удержание блоков над списком и даты дня открывает настройку; у самих записей удержание — выбор нескольких.
  const holdRef = useHold(!editing && activeExpenses.length > 0 ? () => onEditScreen('history', 'hold') : undefined, (target) => Boolean(target.closest('.history-toolbar, .history-date')))
  const sectionRef = useCallback((node: HTMLElement | null) => { pageRef.current = node; holdRef(node) }, [holdRef])
  // В настройке блоки и всё, что под ними, доезжают до новых мест плавно.
  useFlip(pageRef, editing)
  // Изменённые фильтры трат уходят в аккаунт; то, с чем экран открылся, заново не отправляется.
  const savedFilters = useRef(JSON.stringify({ ...expenseFilters, query: undefined }))
  useEffect(() => {
    const { query: _query, ...historyFilters } = expenseFilters
    const serialized = JSON.stringify({ ...expenseFilters, query: undefined })
    if (serialized === savedFilters.current) return
    savedFilters.current = serialized
    setBootstrap((data) => ({ ...data, settings: patchSettings(data.settings, { historyFilters }) }))
    saveMemberSettings(userId, workspaceId, { historyFilters })
  }, [expenseFilters, setBootstrap, userId, workspaceId])
  // Список, сменённый фильтром, коротко проявляется, а не подменяется рывком (эффект ниже). Набор в поиске — без этого:
  // список мигал бы на каждую букву.
  const fadeList = useRef(false)
  const resetRows = () => setRowLimit(initialRows(pageRef.current?.closest<HTMLElement>('.page-slot')))
  const updateFilters = (patch: Partial<HistoryPreferences>) => {
    if (Object.keys(patch).some((key) => key !== 'query')) fadeList.current = true
    const apply = patch.period ? setExpenseFilters : setFilters
    apply((current) => ({ ...current, ...patch }))
    setSelected(new Set())
    resetRows()
  }
  const toggle = useCallback((id: string) => setSelected((current) => {
    const next = new Set(current)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  }), [])
  const filtersActive = Boolean(normalizedQuery || activeFilters.categoryIds.length || activeFilters.tagIds.length || activeFilters.currencies.length || activeFilters.period !== 'all')
  const chipStrip = useRef<HTMLDivElement>(null)
  const chipsMore = useOverflowHint(chipStrip)
  // Поле поиска получает фокус, только когда его открыли тапом по лупе. Поле монтируется заново и после выбора записей,
  // и после настройки экрана, и autoFocus тогда сам открывал бы клавиатуру.
  const focusSearch = useRef(false)
  const resetFilters = () => {
    fadeList.current = true
    const defaults = defaultHistoryPreferences(today)
    setFilters(defaults)
    if (kind !== 'expense') setExpenseFilters((current) => ({ ...current, period: defaults.period, from: defaults.from, to: defaults.to }))
    setSelected(new Set())
    setSearchOpen(false)
    resetRows()
  }
  // При смене вида выбор, открытая строка и дорисованные строки относятся к прежнему списку. Список мог вернуться к
  // расходам и сам — убрали блок фильтров: выбор, открытая строка и поиск сбрасываются так же, как при переключении вида,
  // иначе выбор считал бы строки, которых не видно.
  const shownKind = useRef(kind)
  useEffect(() => {
    if (shownKind.current === kind) return
    shownKind.current = kind
    if (kind !== mode) { setMode(kind); resetRows() }
    setSelected(new Set())
    setOpenRow(null)
    setShowParts(false)
    setSearchOpen(Boolean(filters.query))
  }, [kind, mode, filters.query])
  const switchKind = (next: RecordKind | 'all') => {
    fadeList.current = true
    // В том же рендере, что смена вида: прежнее окно может содержать сотни строк.
    resetRows()
    setMode(next)
  }

  const includeOne = async (expense: Expense) => {
    if (!navigator.onLine) { notify('Нужно подключение к серверу', undefined, true); return }
    setIncluding(true)
    try {
      const updated = await includeExpense(workspaceId, expense.id, expense.version)
      setBootstrap((data) => ({ ...data, expenses: data.expenses.map((item) => item.id === updated.id ? updated : item) }))
      setVoided(null)
      notify('Расход снова учитывается')
    } catch (reason) {
      notify(reason instanceof ApiError ? reason.message : 'Не удалось обновить расход', undefined, true)
    } finally { setIncluding(false) }
  }
  const describeVoid = (expense: Expense) => {
    const reason = expense.voidReason
    const when = expense.voidedAt ? new Date(expense.voidedAt).toLocaleDateString('ru-RU') : ''
    const what = reason ? `${reason.merchantName ? `${reason.merchantName} · ` : ''}${money(reason.amountMinor, reason.currency, bootstrap.currencies)}` : ''
    return `${reason?.kind === 'reversed' ? 'Банк вернул этот платёж' : 'Этот платёж не прошёл'}${when ? ` ${when}` : ''}${what ? `: ${what}` : ''}. Запись остаётся в истории, но не считается в итогах и аналитике.`
  }
  // Строки, убранные удалением, не пропадают рывком: на их месте встаёт копия (если день опустел — копия всего дня) и
  // сворачивается по высоте, а строки ниже подтягиваются следом. Вернувшаяся строка («Вернуть», отказ сервера)
  // раскрывается с нуля, опустевший было день — вместе с ней. Покадрово и по той же кривой, что обёртки карточек
  // (GlideSlot): CSS-переходов нет — на iPhone ускоренный переход терял содержимое слоя на первом кадре. Копии
  // снимаются до того, как React их заметит: они стоят только в пути. На невидимой вкладке, в фоне и при «уменьшении
  // движения» строки уходят и приходят сразу.
  // returning — строки, убранные отсюда, которые ещё могут вернуться, со сроком; days — дни прошлой отрисовки;
  // ghosts — копии в пути по id строк в них.
  const rowMotion = useRef({ leaving: [] as LeavingRows[], returning: new Map<string, number>(), days: new Set<string>(), frames: new Map<HTMLElement, number>(), ghosts: new Map<string, LeavingRows>() })
  const rowsGlide = () => !prefersReducedMotion() && !document.hidden && !pageRef.current?.closest('.page-slot')?.hasAttribute('inert')
  const glideRows = (node: HTMLElement, height: [number, number], margin: [number, number], done: () => void, fade: [number, number] = height[1] > height[0] ? [0, 1] : [1, 0]) => {
    const frames = rowMotion.current.frames
    cancelAnimationFrame(frames.get(node) ?? 0)
    if (Math.abs(height[1] - height[0]) + Math.abs(margin[1] - margin[0]) < 0.5) { frames.delete(node); done(); return }
    const place = (eased: number) => {
      node.style.height = `${height[0] + (height[1] - height[0]) * eased}px`
      node.style.marginBottom = `${margin[0] + (margin[1] - margin[0]) * eased}px`
      node.style.opacity = String(fade[0] + (fade[1] - fade[0]) * eased)
    }
    node.style.boxSizing = 'border-box'
    node.style.overflow = 'hidden'
    place(0)
    let started = 0
    const step = (time: number) => {
      started ||= time
      const progress = Math.min(1, (time - started) / ROW_MOTION_MS)
      place(trackEasing(progress))
      if (progress < 1) { frames.set(node, requestAnimationFrame(step)); return }
      frames.delete(node)
      done()
    }
    frames.set(node, requestAnimationFrame(step))
  }
  // Зовётся до того, как удаление поменяет список: строки ещё на своих местах, их можно скопировать и измерить.
  const captureLeaving = (ids: Set<string>) => {
    const motion = rowMotion.current
    const until = Date.now() + RETURN_WATCH_MS
    for (const id of ids) motion.returning.set(id, until)
    const list = listRef.current
    if (!list || !rowsGlide()) return
    // Опустеет ли день, решают данные, а не строки на экране: последний нарисованный день входит в окно не всегда целиком.
    const dayItems = new Map(groups.map((day) => [day.date, day.items]))
    for (const day of Array.from(list.children) as HTMLElement[]) {
      const date = day.dataset.date
      if (!date) continue
      const rows = (Array.from(day.children) as HTMLElement[]).filter((node) => node.classList.contains('history-expense'))
      const gone = rows.filter((row) => ids.has(row.dataset.id ?? ''))
      if (!gone.length) continue
      if (dayItems.get(date)?.every((expense) => ids.has(expense.id)) ?? gone.length === rows.length) {
        motion.leaving.push({ ghost: ghostOf([day]), ids: gone.map((row) => row.dataset.id ?? ''), height: day.offsetHeight + bottomMargin(day), date, after: null, whole: true, day, next: day.nextElementSibling })
        continue
      }
      // Подряд убранные строки сворачиваются одной копией — сразу после оставшейся строки над ними.
      let run: HTMLElement[] = []
      let after: string | null = null
      const leave = () => { motion.leaving.push({ ghost: ghostOf(run), ids: run.map((row) => row.dataset.id ?? ''), height: run.reduce((sum, row) => sum + row.offsetHeight, 0), date, after, whole: false }); run = [] }
      for (const row of rows) {
        if (ids.has(row.dataset.id ?? '')) { run.push(row); continue }
        if (run.length) leave()
        after = row.dataset.id ?? null
      }
      if (run.length) leave()
    }
  }
  useLayoutEffect(() => {
    const motion = rowMotion.current
    const list = listRef.current
    const leaving = motion.leaving.splice(0)
    // Вернувшиеся строки ищутся по своим id, а не обходом всего списка: эффект идёт на каждой перерисовке «Истории».
    // Раскрываются они (или их дни) с доли своей высоты: с нуля — или оттуда, где сворачивалась их копия, если вернулись,
    // пока она ещё в пути («Вернуть» сразу, быстрый отказ сервера). Копия тогда уступает им место: иначе на миг на экране
    // две полупрозрачные копии одной записи, а строки ниже подскакивают и опускаются обратно.
    const expanding = new Map<HTMLElement, number>()
    const retired = new Set<LeavingRows>()
    if (list && motion.returning.size) {
      const now = Date.now()
      const glides = rowsGlide()
      const rowOf = (id: string) => list.querySelector<HTMLElement>(`.history-day > .history-expense[data-id="${CSS.escape(id)}"]`)
      for (const [id, until] of motion.returning) {
        const row = rowOf(id)
        if (!row) { if (until < now) motion.returning.delete(id); continue }
        motion.returning.delete(id)
        const day = row.parentElement as HTMLElement
        // Копия уступает место, только когда вернулись все её строки: остальные ещё должны уйти.
        const leaving = motion.ghosts.get(id)
        let from = 0
        if (leaving?.ghost.isConnected && (retired.has(leaving) || leaving.ids.every((other) => other === id || rowOf(other)))) {
          retired.add(leaving)
          from = Math.min(1, (parseFloat(leaving.ghost.style.height) || 0) / leaving.height)
        }
        // Строка вернулась в день, которого прошлая отрисовка не знала, — раскрывается весь день.
        const node = motion.days.has(day.dataset.date ?? '') ? row : day
        if (glides) expanding.set(node, Math.max(expanding.get(node) ?? 0, from))
      }
    }
    // Сначала все замеры, потом все записи: замер после записи заставил бы браузер раскладывать список заново.
    const opening = Array.from(expanding, ([node, from]) => ({ node, from, height: node.offsetHeight, margin: bottomMargin(node) }))
    for (const item of retired) {
      cancelAnimationFrame(motion.frames.get(item.ghost) ?? 0)
      motion.frames.delete(item.ghost)
      item.ghost.remove()
      for (const id of item.ids) if (motion.ghosts.get(id) === item) motion.ghosts.delete(id)
    }
    if (list && leaving.length) {
      const dayOf = (date: string) => (Array.from(list.children) as HTMLElement[]).find((node) => node.dataset.date === date)
      // С конца: копия опустевшего дня встаёт перед тем, что стояло за ним, а если опустел и тот день — перед его копией.
      const wholeGhosts = new Map<Element, HTMLElement>()
      for (const item of leaving.reverse()) {
        if (item.whole) {
          const next = item.next && !item.next.isConnected ? wholeGhosts.get(item.next) ?? null : item.next
          list.insertBefore(item.ghost, next?.parentElement === list ? next : null)
          wholeGhosts.set(item.day, item.ghost)
        } else {
          const day = dayOf(item.date)
          const anchor = !day ? null : item.after === null ? day.firstElementChild : (Array.from(day.children) as HTMLElement[]).find((node) => node.dataset.id === item.after) ?? null
          if (!anchor) continue
          anchor.after(item.ghost)
        }
        for (const id of item.ids) motion.ghosts.set(id, item)
        glideRows(item.ghost, [item.height, 0], [0, 0], () => {
          item.ghost.remove()
          for (const id of item.ids) if (motion.ghosts.get(id) === item) motion.ghosts.delete(id)
        })
      }
    }
    for (const { node, from, height, margin } of opening) {
      glideRows(node, [height * from, height], [margin * from, margin], () => { for (const property of ['height', 'margin-bottom', 'opacity', 'overflow', 'box-sizing']) node.style.removeProperty(property) }, [from, 1])
    }
    motion.days = new Set(shown.days.map((day) => day.date))
  })
  useEffect(() => () => {
    for (const [node, frame] of rowMotion.current.frames) { cancelAnimationFrame(frame); if (node.classList.contains('history-ghost')) node.remove() }
  }, [])
  // Фильтр, после которого на экране те же записи (тот же период ещё раз, категория без трат за период), список не гасит.
  const olderShown = Boolean(older && (activeFilters.period === 'all' || activeFilters.period === 'range') && !selected.size)
  const listBefore = useRef({ expenses, olderShown })
  useLayoutEffect(() => {
    if (!fadeList.current) return
    fadeList.current = false
    const before = listBefore.current
    if (before.olderShown === olderShown && before.expenses.length === expenses.length && before.expenses.every((item, index) => item === expenses[index])) return
    const nodes = [listRef.current, ...pageRef.current?.querySelectorAll<HTMLElement>('.list-empty, .history-older') ?? []].filter((node): node is HTMLElement => Boolean(node))
    if (!nodes.length || !rowsGlide()) return
    const paint = (opacity: string) => { for (const node of nodes) node.style.opacity = opacity }
    paint(String(LIST_FADE_FROM))
    let started = 0
    let frame = 0
    const step = (time: number) => {
      started ||= time
      const progress = Math.min(1, (time - started) / LIST_FADE_MS)
      if (progress >= 1) { frame = 0; paint(''); return }
      paint((LIST_FADE_FROM + (1 - LIST_FADE_FROM) * trackEasing(progress)).toFixed(3))
      frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
    return () => { cancelAnimationFrame(frame); paint('') }
  }, [activeFilters]) // eslint-disable-line react-hooks/exhaustive-deps
  // После проверки выше: в следующем коммите это список «до».
  useLayoutEffect(() => { listBefore.current = { expenses, olderShown } })
  // Правленая запись, с которой вернулись из «Расхода», подсвечивается на миг: видно, что сохранилось и где оно теперь.
  // Переехала за край видимого (сменили дату) — страница встаёт так, чтобы строка была посередине, пока «История» ещё
  // за краем ленты и сдвига не видно. Переехала дальше нарисованных строк — они дорисовываются до неё в том же коммите,
  // в пределах дальности возврата. Подсветка, что была уже при появлении «Истории» (сменили пространство
  // и вернулись), старая: её не повторяют.
  const lightAtMount = useRef(light)
  const lighting = useRef<{ id: string; stop?: () => void } | null>(null)
  const lightUp = () => {
    const target = lighting.current
    if (!target || target.stop) return
    const row = listRef.current?.querySelector<HTMLElement>(`.history-day > .history-expense[data-id="${CSS.escape(target.id)}"]`)
    if (!row) {
      let index = 0
      for (const day of groups) {
        const at = day.items.findIndex((item) => item.id === target.id)
        if (at >= 0) { index += at; break }
        index += day.items.length
      }
      const reach = Math.max(LIGHT_FIRST, rowLimit + LIGHT_REACH)
      if (windowed && index >= rowLimit && index < Math.min(expenses.length, reach)) setRowLimit(index + HISTORY_MORE_ROWS)
      else lighting.current = null
      return
    }
    const slot = row.closest<HTMLElement>('.page-slot')
    if (slot) {
      const view = slot.getBoundingClientRect()
      const box = row.getBoundingClientRect()
      // Низ страницы закрывает капсула вкладок — под неё у страницы запас снизу. Над капсулой может стоять уведомление
      // (приложения — о сохранении, или своё «Вернуть»): строки под ним тоже не видно.
      let bottom = view.bottom - (parseFloat(getComputedStyle(slot).paddingBottom) || 0)
      for (const toast of [document.querySelector('.app-shell > .toast'), pageRef.current?.querySelector('.toast')]) {
        const rect = toast && !toast.classList.contains('toast-top') ? toast.getBoundingClientRect() : null
        // Уведомление ещё въезжает снизу — с запасом на его путь.
        if (rect?.height && rect.top > (view.top + bottom) / 2) bottom = Math.min(bottom, rect.top - 12)
      }
      if (box.top < view.top || box.bottom > bottom) slot.scrollTop += box.top + box.height / 2 - (view.top + bottom) / 2
    }
    target.stop = lightRow(row)
  }
  useLayoutEffect(() => {
    if (!light || light === lightAtMount.current) return
    lighting.current?.stop?.()
    lighting.current = { id: light.id }
    lightUp()
  }, [light]) // eslint-disable-line react-hooks/exhaustive-deps
  // Строки дорисованы до правленой записи — теперь её подсветка.
  useLayoutEffect(lightUp, [shown]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => lighting.current?.stop?.(), [])
  // Удаление с «Вернуть» — то же, что на «Расходе» (expense-removal.ts): оно уже в очереди телефона, поэтому «Вернуть»
  // предлагается сразу, а что отправить на сервер, решается по ответу на удаление. Вернувшаяся строка видна сама.
  // Доход удаляется так же, только из своего списка.
  const removal = (kind: RecordKind) => ({ userId, workspaceId, kind, update: (change: (records: Expense[]) => Expense[]) => setBootstrap((data) => kind === 'income' ? { ...data, incomes: change(data.incomes ?? []) as Income[] } : { ...data, expenses: change(data.expenses) }), notify, refreshPending })
  const removeOne = (expense: Expense) => {
    captureLeaving(new Set([expense.id]))
    setOpenRow(null)
    setSelected((current) => { if (!current.has(expense.id)) return current; const next = new Set(current); next.delete(expense.id); return next })
    tap(8)
    removeExpense(removal(incomes.has(expense) ? 'income' : 'expense'), expense, { onUndo: () => tap(6) })
  }
  const removeSelected = () => {
    const targets = activeExpenses.filter((item) => selected.has(item.id))
    if (!targets.length) return
    captureLeaving(new Set(targets.map((expense) => expense.id)))
    setSelected(new Set())
    tap(8)
    const earned = targets.filter((item) => incomes.has(item))
    const spent = targets.filter((item) => !incomes.has(item))
    if (!earned.length || !spent.length) {
      removeExpenses(removal(earned.length ? 'income' : 'expense'), targets, { onFailed: setSelected, onUndo: () => tap(6) })
      return
    }
    const undo: (() => void)[] = []
    const options = {
      onRemoved: (restore: () => void) => undo.push(restore),
      onFailed: (ids: Set<string>) => setSelected((current) => new Set([...current, ...ids])),
    }
    removeExpenses(removal('expense'), spent, options)
    removeExpenses(removal('income'), earned, options)
    notify(`Удалено записей: ${targets.length}`, { label: 'Вернуть', run: () => { tap(6); undo.forEach((restore) => restore()) } })
  }
  // Удаление и открытие записи замыкаются на актуальные данные, а строкам отдаются неизменные ссылки.
  const latest = useRef({ removeOne, edit })
  latest.current = { removeOne, edit }
  const deleteRow = useCallback((expense: Expense) => void latest.current.removeOne(expense), [])
  const editRow = useCallback((id: string) => latest.current.edit(id), [])
  const periodLabel = filters.period === 'all' ? 'Даты' : filters.period === 'range'
    ? (filters.from && filters.to ? formatDateRange(filters.from, filters.to) : 'Даты')
    : HISTORY_PERIOD_LABELS[filters.period]
  const countLabel = expenses.length !== activeExpenses.length ? `${expenses.length} из ${activeExpenses.length} записей` : `${expenses.length} ${pluralRu(expenses.length, ['запись', 'записи', 'записей'])}`
  const kindSwitch = showKind && <KindSwitch history value={kind} onChange={switchKind}/>
  // В пустом списке остаётся переключатель. Сохранённые фильтры показываем со «Сбросить».
  const bare = !activeExpenses.length && !hasIncomes && !filtersActive
  // Строка чипов и поиск — блок «Фильтры и поиск», сумма и число записей — блок «Итог». В режиме «Настройка экрана»
  // они стоят на своих местах в рамке с «−», а убранные — пунктирными заготовками.
  const chips = <div className={`history-chips${chipsMore ? ' more' : ''}`}>
    <div className="history-chip-strip" ref={chipStrip}>
    <button key="period" type="button" className={`filter-chip${filters.period !== 'all' ? ' active' : ''}`} aria-label="Период истории" aria-haspopup="dialog" aria-expanded={periodOpen} onClick={() => setPeriodOpen(true)}><span>{periodLabel}</span><ChevronIcon/></button>
    <MultiSelect key="category" label="Категория истории" title="Категории" placeholder="Категория" allLabel="Все категории" values={filters.categoryIds} onChange={(values) => updateFilters({ categoryIds: values })} count={(n) => `${n} ${pluralRu(n, ['категория', 'категории', 'категорий'])}`} options={categoryOptions}/>
    {(currencyOptions.length > 1 || filters.currencies.length > 0) && <MultiSelect key="currency" label="Валюта истории" title="Валюты" placeholder="Валюта" allLabel="Все валюты" values={filters.currencies} onChange={(values) => updateFilters({ currencies: values })} count={(n) => `${n} ${pluralRu(n, ['валюта', 'валюты', 'валют'])}`} options={currencyOptions.map((currency) => ({ value: currency.code, label: currency.code, hint: currency.name }))}/>}
    {(tagOptions.length > 0 || filters.tagIds.length > 0) && <MultiSelect key="tag" label="Тег истории" title="Теги" placeholder="Тег" allLabel="Все теги" values={filters.tagIds} onChange={(values) => updateFilters({ tagIds: values })} count={(n) => `${n} ${pluralRu(n, ['тег', 'тега', 'тегов'])}`} options={tagOptions.map((tag) => ({ value: tag.id, label: tag.name }))}/>}
    </div>
    <button type="button" className={`filter-chip chip-icon${searchOpen || filters.query ? ' active' : ''}`} aria-label="Поиск" aria-pressed={searchOpen} onClick={() => { if (searchOpen) updateFilters({ query: '' }); else focusSearch.current = true; setSearchOpen((value) => !value) }}><SearchIcon/></button>
  </div>
  const search = (searchOpen || filters.query) && <input ref={(node) => { if (node && focusSearch.current) { focusSearch.current = false; node.focus() } }} className="search" type="search" placeholder="Поиск" aria-label="Поиск по истории" value={filters.query} onChange={(event) => updateFilters({ query: event.target.value })}/>
  // Без блока «Итог» строка остаётся, только пока фильтр что-то прячет: сколько показано и как сбросить.
  const totalLine = <div className="history-total-line">
    {showTotal && totalLabel && <button type="button" className={`history-total${showingIncomes ? ' income' : ''}`} aria-label={`Сумма показанных ${showingAll ? 'записей' : showingIncomes ? 'доходов' : 'расходов'}: ${totalLabel}`} aria-expanded={totalParts ? showParts : undefined} onClick={() => totalParts && setShowParts((value) => !value)}>{totalLabel}</button>}
    <span>{showTotal && totalLabel ? '· ' : ''}{countLabel}</span>
    {filtersActive && <button type="button" className="history-reset" onClick={resetFilters}>Сбросить</button>}
  </div>
  // Панель над списком: в настройке экрана — блоки в рамках, в выборе записей — полоса выбора, иначе — фильтры и итог, если
  // человек их оставил. Вход в выбор и выход из него панель проходит плавно, по высоте (GlideSlot).
  const toolbarView = editing ? 'editing' : !activeExpenses.length && !showKind ? null : selected.size > 0 ? 'select' : showKind || showFilters || showTotal ? 'rest' : null
  return <section ref={sectionRef} className={`page history-page${editing ? ' arranging' : ''}`}>
    <GlideSlot view={toolbarView} glides={selectionGlides} className="history-toolbar-slot">{toolbarView !== null && (editing
      ? <div ref={toolbarDrag.listRef} className="history-toolbar">
        {hasIncomes && <div inert>{kindSwitch}</div>}
        {toolbarDrag.shown.map((block) => <div key={block.id} data-drag-id={block.id} data-flip-id={block.id} className={`arrange-slot${toolbarDrag.lifted === block.id ? ' lifted' : ''}`}>
          <EditBlock {...editBlock(block.id, true)} flipId={undefined} move={toolbarBlocks.length > 1 ? { ...toolbarDrag.handle(block.id), onKeyDown: (event) => toolbarDrag.keyMove(event, block.id) } : undefined}>{block.id === 'filters' ? <>{!hasIncomes && kindSwitch}{chips}{search}</> : totalLine}</EditBlock>
        </div>)}
        {historyBlocks.hidden.filter((block) => !block.pinned).map((block) => <EditBlock key={block.id} {...editBlock(block.id, true)}/>)}
      </div>
      : <div className="history-toolbar">
        {selected.size > 0 && <div className="history-selectbar" role="toolbar" aria-label={showingAll ? 'Выбранные записи' : showingIncomes ? 'Выбранные доходы' : 'Выбранные расходы'}><span>Выбрано {selected.size}</span><button type="button" className="danger-link" onClick={removeSelected} aria-label={`Удалить выбранные ${showingAll ? 'записи' : showingIncomes ? 'доходы' : 'расходы'}: ${selected.size}`}>Удалить</button><button type="button" className="text-button" onClick={() => setSelected(new Set())}>Отмена</button></div>}
        {!showFilters && selected.size === 0 && kindSwitch}
        {toolbarBlocks.map((block) => block.id === 'filters'
          ? selected.size === 0 && <Fragment key="filters">{kindSwitch}{!bare && <>{chips}{search}</>}</Fragment>
          : !bare && <Fragment key="total">{totalLine}{showParts && totalParts && <p className="history-total-parts">{totalParts}{missing.length ? ` · нет курса: ${missing.join(', ')}` : ''}</p>}</Fragment>)}
        {!showTotal && filtersActive && totalLine}
        {periodOpen && <PeriodSheet value={filters.period} onClose={() => setPeriodOpen(false)} onSelect={(period) => {
          setPeriodOpen(false)
          // Свой период без дат бесполезен, поэтому календарь открывается сразу.
          if (period === 'range') { setCalendar(true); return }
          if (period !== filters.period) updateFilters({ period })
        }}/>}
      </div>)}</GlideSlot>
    <GlideSlot view={reminder && !selected.size ? 'card' : null} className="history-card">{reminder && (reminder.compact
      ? <div className="history-inbox history-reminder compact" inert={editing} data-flip-id="reminder"><span className="reminder-mark"><LockIcon/></span><b>Сохраните ссылку доступа</b><button type="button" className="text-button reminder-save" onClick={reminder.onSave}>Сохранить</button><button type="button" className="text-button reminder-later" onClick={reminder.onLater}>Позже</button></div>
      : <div className="history-inbox history-reminder" inert={editing} data-flip-id="reminder"><span className="reminder-mark"><LockIcon/></span><span><b>Сохраните ссылку доступа</b><small>Иначе без этого телефона расходы не вернуть</small></span><span className="reminder-actions"><button type="button" className="reminder-action" onClick={reminder.onSave}>Сохранить</button><button type="button" className="text-button reminder-later" onClick={reminder.onLater}>Позже</button></span></div>)}</GlideSlot>
    <GlideSlot view={inbox && inbox.count > 0 && !selected.size ? 'card' : null} className="history-card">{inbox && <button type="button" className="history-inbox" inert={editing} data-flip-id="inbox" onClick={inbox.onOpen}><CardMark/><span><b>{inbox.count} {pluralRu(inbox.count, ['операция с карты ждёт', 'операции с карты ждут', 'операций с карты ждут'])} разбора</b><small>Выбрать категории</small></span><ChevronIcon/></button>}</GlideSlot>
    {/* Суммы по дням настраиваются у первого дня: в рамке с «−» или заготовкой на месте суммы. */}
    <div ref={listRef} className={`history-list${selected.size ? ' selecting' : ''}`} data-flip-id="list">{shown.days.map(({ date, items, total }, index) => <div key={date} className="history-day" data-date={date}><div className="history-date"><span>{formatHistoryDate(date)}</span>{editing && index === 0 ? <EditBlock {...editBlock('day-totals')} className="day-totals-block"><b>{total ?? '—'}</b></EditBlock> : showDayTotals && total && <b>{total}</b>}</div>{items.map((expense) => <HistoryRow key={expense.id} expense={expense} category={categoryOf(expense)} tags={tagsById} currencies={bootstrap.currencies} checked={selected.has(expense.id)} selecting={selected.size > 0} open={openRow === expense.id} inert={editing} income={incomes.has(expense)} onOpen={setOpenRow} onToggle={toggle} onEdit={editRow} onDelete={deleteRow} onVoided={setVoided}/>)}</div>)}</div>
    {hasRest && <div ref={restRef} className="history-rest" aria-hidden="true"/>}
    {older && (activeFilters.period === 'all' || activeFilters.period === 'range') && !selected.size && <div className="history-older" inert={editing} data-flip-id="older"><span>{older.count === 1 ? 'Ещё одна запись' : `Ещё ${older.count} ${pluralRu(older.count, ['запись', 'записи', 'записей'])}`} до {formatMonthYear(older.since)}</span><button type="button" className="text-button" disabled={older.busy} onClick={older.load}>{older.busy ? 'Загружаем…' : 'Показать'}</button></div>}
    {!groups.length && <div className="list-empty" role="status" inert={editing}>
      <span>{filtersActive ? 'Ничего не найдено' : showingIncomes ? 'Доходов пока нет' : 'История пока пуста'}</span>
      {filtersActive ? <p>Измените фильтры или сбросьте их.</p> : showingIncomes
        ? <button type="button" className="primary history-empty-action" onClick={onNewIncome}>Записать доход</button>
        : <>
          <p>Добавьте первый расход — он сразу появится здесь.</p>
          <button type="button" className="primary history-empty-action" onClick={createNew}>Добавить первый расход</button>
        </>}
    </div>}
    {calendar && <CalendarSheet
      from={filters.period === 'range' ? filters.from : ''}
      to={filters.period === 'range' ? filters.to : ''}
      onClose={() => setCalendar(false)}
      onPick={(from, to) => { updateFilters({ period: 'range', from, to }); setCalendar(false) }}
    />}
    {voided&&<div className="sheet-backdrop" onMouseDown={()=>{if(!including)setVoided(null)}}><div className="bottom-sheet confirm voided-sheet" role="dialog" aria-modal="true" aria-labelledby="voided-title" onMouseDown={(event)=>event.stopPropagation()}><div className="sheet-handle"/><h2 id="voided-title">{voided.voidReason?.kind==='reversed'?'Платёж возвращён':'Платёж не прошёл'}</h2><p>{describeVoid(voided)}</p><button type="button" className="primary" disabled={including} onClick={()=>void includeOne(voided)}>{including?'Сохраняем…':'Учитывать всё равно'}</button><button type="button" className="sheet-cancel" disabled={including} onClick={()=>{const target=voided;setVoided(null);edit(target.id)}}>Изменить</button><button type="button" className="danger-link" disabled={including} onClick={()=>{const target=voided;setVoided(null);removeOne(target)}}>Удалить</button></div></div>}
    {toast&&<Toast toast={toast} onDismiss={dismiss}/>}
  </section>
})
