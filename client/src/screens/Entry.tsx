import { countsInTotals } from '../../../server/src/shared/debts'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import { WorkspaceApiError as ApiError, changeStillQueued, saveMemberSettings, submitExpenseOperation } from '../workspace-api'
import { removeExpense } from '../expense-removal'
import { getWorkspacePreference, setWorkspacePreference } from '../app-state'
import { patchSettings } from '../settings'
import type { SettingsPatch } from '../settings'
import type { AccountSettings, BlockLayout, Category, Currency, Expense, Income, IncomeCategory, RateSnapshot, RecordKind, ScreenOrder, Tag, WorkspaceOutboxItem, WorkspaceSummary } from '../types'
import { amountToMinor, appTimeZone, applyKeypad, cachedNumberFormat, formatAmountInput, isoToLocalInput, localDateKey, localInputToIso, monthDateRange, swipeDirection, workspaceCurrency } from '../utils'
import { CategoryMark, CheckIcon, ChevronIcon, CurrencySheet, EditBlock, GlideSlot, GridIcon, KeypadIcon, KindSwitch, MoreSheet, RemoveBadge, SignIcon, Toast, TrashIcon, animateFrames, prefersReducedMotion, tap, trackEasing, useConfirm, useDialog, useDragOrder, useFlip, useHold, useToast } from '../ui'
import type { Notify } from '../ui'
import { amountSize, formatAnalyticsAmount, formatEntryDate, formatShortDate, formatShortWeekday, inputFromExpense, money, pluralRu } from '../format'
import { historyTotals } from '../history'
import { entryGeometry, entryLayouts, type EntryUnit } from '../entry-layout'
import { sharedMonth, weekLine } from '../money-math'
import { WeekButton, WeekSheet } from './Week'
import { CalendarGrid } from './History'
import type { Bootstrap } from '../format'
import { ExtrasRow, NoteSheet, TAG_COLORS, createTagOrReuse, tagStyle } from '../tags'
import type { Layout } from '../screen-order'
import { DEBT_CATEGORY, entryTiles, type TileCategory, categoryLayout, incomeLayout, moveToMore, moveToShown, reorderGroup, tagLayout, toScreenOrder } from '../screen-order'
import { hideBlock, isShown, readyBlocks, reorderBlocks, screenBlocks, showBlock, toBlockLayout } from '../screen-blocks'
import type { BlockScreen, Blocks } from '../screen-blocks'

export const EMPTY_FORM = { amount: '', currency: 'RSD', note: '', occurredAt: '', tagIds: [] as string[], categoryId: '', returnedOn: null as string | null }

// Черновик считается непустым, если в нём есть что угодно, а не только сумма: категория и теги теперь тоже выбираются до сохранения.
export const formHasContent = (form: typeof EMPTY_FORM) => Boolean(form.amount || form.note || form.occurredAt || form.tagIds.length || form.categoryId)

export const SWIPE_START = 14

export const SWIPE_COMMIT = 64

export const CARD_GAP = 18

// Вид карточки задаётся её содержимым, а не состоянием экрана: соседняя карточка сохранённого расхода
// рисуется теми же правилами, что и живая, и в момент подмены ничего не меняет цвет и не сдвигается.
export type CardFace = { kind: 'new' | 'edit'; title: string; date: React.ReactNode; amount: string; currency: string; record?: RecordKind
  /** Переключатель «Расход · Доход» на новой карточке. Без категорий доходов записать доход нечем — он не нужен. */
  switchable?: boolean }

/** Запись на карточке: расход или доход. У дохода свои категории, тегов нет. */
export type EntryRecord = Expense | Income

/** Плитка категории: у расходов и доходов списки разные, а плитке нужны только имя, значок и цвет. */

export const RECORD_OPERATIONS: Record<RecordKind, { create: WorkspaceOutboxItem['type']; update: WorkspaceOutboxItem['type'] }> = {
  expense: { create: 'createExpense', update: 'updateExpense' },
  income: { create: 'createIncome', update: 'updateIncome' },
}

export const recordsOf = (data: Bootstrap, kind: RecordKind): EntryRecord[] => kind === 'income' ? data.incomes ?? [] : data.expenses

/** Меняет список записей нужного вида и не трогает другой. */
export function patchRecords(data: Bootstrap, kind: RecordKind, update: (items: EntryRecord[]) => EntryRecord[]): Bootstrap {
  return kind === 'income' ? { ...data, incomes: update(data.incomes ?? []) as Income[] } : { ...data, expenses: update(data.expenses) as Expense[] }
}

// Время пустой карточки — «сейчас». Подпись читает часы при каждой своей перерисовке, а «Расход» не перерисовывается
// вместе с приложением, поэтому она ещё и сама перерисовывается, когда к приложению возвращаются (страница снова видна);
// поминутно она не тикает, как и раньше. Перерисовывается только она. Время сохранения берётся в момент сохранения.
const subscribeReturn = (notify: () => void) => {
  const visible = () => { if (document.visibilityState === 'visible') notify() }
  document.addEventListener('visibilitychange', visible)
  window.addEventListener('pageshow', notify)
  return () => { document.removeEventListener('visibilitychange', visible); window.removeEventListener('pageshow', notify) }
}

function NowLabel() {
  const [, refresh] = useReducer((count: number) => count + 1, 0)
  useEffect(() => subscribeReturn(refresh), [])
  return formatEntryDate(isoToLocalInput(new Date().toISOString()))
}

export function EntryCard({ face, onDate, onCurrency, onKind, limitHit = 0 }: { face: CardFace; onDate?: () => void; onCurrency?: () => void; onKind?: (kind: RecordKind) => void; limitHit?: number }) {
  const inert = onCurrency ? undefined : -1
  const income = face.record === 'income'
  return <>
    <header className={`topline${face.kind === 'edit' ? ' topline-edit' : ''}`}>
      <div>
        {face.kind === 'new' && face.switchable ? <KindSwitch value={face.record ?? 'expense'} onChange={onKind}/>
          : <p className="eyebrow">{face.title}</p>}
        <button type="button" className="date-chip" onClick={onDate} tabIndex={inert}><span>{face.date}</span><ChevronIcon/></button>
      </div>
    </header>
    <div className="amount-row">
      <output key={limitHit} className={`amount-value${face.amount ? '' : ' empty'}${limitHit ? ' limit' : ''}${income ? ' income' : ''}`} data-size={amountSize(face.amount)} aria-label={income ? 'Сумма дохода' : 'Сумма'}>{income && <span className="amount-sign" aria-hidden="true">+</span>}{formatAmountInput(face.amount) || '0'}</output>
      <button type="button" onClick={onCurrency} tabIndex={inert}>{face.currency}<ChevronIcon/></button>
    </div>
  </>
}

// Блок действий над расходом («новый» и «удалить») проявляется и гаснет вместе с карточкой, а не скачком при подмене.
export const ENTRY_ACTIONS_HIDDEN: React.CSSProperties = { opacity: 0, transform: 'scale(.82)' }

function styleEntryActions(node: HTMLElement | null, presence: number) {
  if (!node) return
  node.style.opacity = String(presence)
  node.style.transform = `scale(${0.82 + presence * 0.18})`
}

export function DateSheet({ value, onClose, onPick }: { value: string; onClose: () => void; onPick: (value: string) => void }) {
  const now = () => isoToLocalInput(new Date().toISOString())
  const [draft, setDraft] = useState(value || now())
  const [calendar, setCalendar] = useState<string | null>(null)
  const calendarDate = (draft || now()).slice(0, 10)
  const [validation, setValidation] = useState('')
  const dialogRef = useDialog(onClose)
  const choose = (value: string) => {
    setValidation('')
    setDraft(value)
    if (calendar && value) setCalendar(monthDateRange(value.slice(0, 10)).from)
  }
  const chooseDay = (day: string) => choose(day + (draft || now()).slice(10))
  const shift = (days: number) => {
    const date = new Date()
    date.setDate(date.getDate() - days)
    const local = isoToLocalInput(date.toISOString())
    if (days) chooseDay(local.slice(0, 10))
    else choose(local)
  }
  const valid = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(draft)
  return <div className="sheet-backdrop" onMouseDown={onClose}>
    <form ref={dialogRef as React.Ref<HTMLFormElement>} className="bottom-sheet editor" role="dialog" aria-modal="true" aria-labelledby="date-title" noValidate onSubmit={(event) => { event.preventDefault(); if (!valid) { setValidation('Выберите дату и время.'); return } onPick(draft) }} onMouseDown={(event) => event.stopPropagation()}>
      <div className="sheet-handle"/>
      <div className="sheet-title"><h2 id="date-title">Когда</h2><button type="button" className="icon-button" data-dialog-initial-focus onClick={onClose} aria-label="Закрыть">×</button></div>
      <div className="sheet-body">
        <p className="date-preview" aria-live="polite">{valid ? formatEntryDate(draft) : 'Дата не выбрана'}</p>
        <div className="date-presets"><button type="button" onClick={() => shift(0)}>Сейчас</button><button type="button" onClick={() => shift(1)}>Вчера</button><button type="button" onClick={() => shift(2)}>Позавчера</button>
          <button type="button" aria-expanded={!!calendar} onClick={() => setCalendar(calendar ? null : monthDateRange(calendarDate).from)}>Другая дата</button>
        </div>
        <GlideSlot className="date-calendar" view={calendar ? 'month' : null}>
          {calendar && <CalendarGrid month={calendar} onMonth={setCalendar} from={calendarDate} to={calendarDate} onPick={chooseDay}/>}
        </GlideSlot>
        <label className="date-field">Дата и время <b className="weekday-badge">{formatShortWeekday(draft)}</b><input type="datetime-local" aria-invalid={Boolean(validation)} value={draft} onChange={(event) => choose(event.target.value)}/></label>
      </div>
      <p className="form-error date-error" role={validation ? 'alert' : undefined}>{validation}</p>
      <button className="primary">Готово</button>
    </form>
  </div>
}

// Переносим местные дату и время, а не длительность месяца в миллисекундах.
function previousMonthInput(value: string, firstDay = Number(value.slice(8, 10))) {
  const previous = monthDateRange(value.slice(0, 10), -1)
  const day = Math.min(firstDay, Number(previous.to.slice(8)))
  return { firstDay, date: previous.from.slice(0, 8) + String(day).padStart(2, '0') + value.slice(10) }
}

export const Keypad = memo(function Keypad({ onKey }: { onKey: (key: string) => void }) {
  const press = (key: string) => { tap(); onKey(key) }
  return <div className="keypad" aria-label="Клавиатура суммы">{['1','2','3','4','5','6','7','8','9',',','0','⌫'].map((key) => <button
    key={key}
    type="button"
    className={key === ',' || key === '⌫' ? 'keypad-aux' : undefined}
    onPointerDown={(event) => event.preventDefault()}
    onPointerUp={() => press(key)}
    onClick={(event) => { if (event.detail === 0) press(key) }}
    aria-label={key === '⌫' ? 'Удалить цифру' : key}
  >{key}</button>)}</div>
})

const tileClass = (category: TileCategory, selectedId?: string | null) =>
  category.id === selectedId ? 'selected' : category.id === DEBT_CATEGORY.id ? 'debt-tile' : undefined

export function CategorySheet<T extends TileCategory>({ categories, selectedId, onClose, onPick }: { categories: T[]; selectedId?: string; onClose: () => void; onPick: (category: T) => void }) {
  const dialogRef = useDialog(onClose)
  return <div className="sheet-backdrop" onMouseDown={onClose}><section ref={dialogRef} className="bottom-sheet" role="dialog" aria-modal="true" aria-labelledby="category-sheet-title" onMouseDown={(e) => e.stopPropagation()}>
    <div className="sheet-handle"/><div className="sheet-title"><h2 id="category-sheet-title">Другие категории</h2><button type="button" className="icon-button" data-dialog-initial-focus onClick={onClose} aria-label="Закрыть">×</button></div>
    <div className="category-grid">{categories.map((category) => <button type="button" key={category.id} aria-pressed={category.id === selectedId} className={tileClass(category, selectedId)} onClick={() => onPick(category)}><CategoryMark category={category}/><span>{category.name}</span></button>)}
    </div>
    {!categories.length && <p className="sheet-empty" role="status">Других категорий пока нет. Их можно добавить в настройках.</p>}
  </section></div>
}

// Нижняя часть экрана ввода для соседней записи: во время свайпа она проявляется поверх живой, чтобы категория,
// теги, заметка и кнопка сохранения менялись вместе с движением пальца, а не скачком при подмене. Слой чисто декоративный.
export const SETTLE_MS = 80

// В конце полёта новый расход или доход попадает в список.
const FLIGHT_MS = 200
const SAVED: Record<RecordKind, string> = { expense: 'Расход добавлен', income: 'Доход добавлен' }

// `editing` — у сохранённой записи под «Сохранить» стоит ещё «Отменить»; у новой его нет. `record` — расход или доход:
// у дохода свои плитки и нет тегов, а превью улетающей записи лежит поверх новой карточки.
export type LowerPreviewState = { key: string; categoryId: string | null; tagIds: string[]; note: string; saveLabel: string; canSave: boolean; editing: boolean; record?: RecordKind; returnedOn?: string | null }

// Подпись кнопки сохранения сама сообщает, чего не хватает: суммы, категории или изменений.
export function saveButtonLabel({ amount, currency, categoryId, editing, dirty, currencies }: { amount: string; currency: string; categoryId: string | null; editing: boolean; dirty: boolean; currencies: Currency[] }) {
  const ready = Boolean(amount) && Number(amount) > 0
  if (!ready) return { label: 'Введите сумму', canSave: false }
  if (!categoryId) return { label: 'Выберите категорию', canSave: false }
  if (editing && !dirty) return { label: 'Сохранить', canSave: false }
  const decimals = currencies.find((item) => item.code === currency)?.decimals ?? 2
  if (categoryId === DEBT_CATEGORY.id) return { label: `Сохранить ${money(amountToMinor(amount, currency, currencies), currency, currencies)}`, canSave: true }
  return { label: `Сохранить ${cachedNumberFormat('ru-RU', { maximumFractionDigits: decimals }).format(Number(amount))} ${currency}`, canSave: true }
}

// Ряд плиток категорий: плитки, которые человек держит на «Расходе», остальные — за плиткой «Ещё N», которая
// показывает выбранную из них.
export function CategoryTiles<T extends TileCategory>({ main, additional, selectedId, disabled = false, inert = false, onPick, onMore }: { main: T[]; additional: T[]; selectedId: string | null; disabled?: boolean; inert?: boolean; onPick?: (category: T) => void; onMore?: () => void }) {
  const other = additional.find((item) => item.id === selectedId)
  const tabIndex = inert ? -1 : undefined
  return <div className="categories" inert={inert}><div className="tile-frame"><div className="main-categories">
    {main.map((category) => <button type="button" key={category.id} disabled={disabled} tabIndex={tabIndex} aria-pressed={category.id === selectedId} className={tileClass(category, selectedId)} onClick={() => onPick?.(category)}><CategoryMark category={category}/><span>{category.name}</span></button>)}
    {additional.length > 0 && <button type="button" disabled={disabled} tabIndex={tabIndex} aria-pressed={Boolean(other)} className={other ? 'selected' : undefined} onClick={onMore}>{other ? <CategoryMark category={other}/> : <GridIcon/>}<span>{other ? other.name : `Ещё ${additional.length}`}</span></button>}
  </div></div></div>
}

const noop = () => {}

// Неделя есть только у расхода. Для дохода сохраняем её последний замер,
// чтобы при переключении не менялись ни место, ни высота клавиш.
function useEntryLayout(ref: React.RefObject<HTMLElement | null>, editing: boolean, order: string,
  income: boolean, incomeChips: boolean, expenseTiles: number, incomeTiles: number) {
  const layouts = useMemo(() => entryLayouts(order.split(','), incomeChips), [order, incomeChips])
  const weekHeight = useRef(0)
  const resize = useCallback(() => {
    const entry = ref.current
    if (!entry) return
    const week = entry.querySelector<HTMLElement>('.entry-lower-live .entry-week')
    if (week) weekHeight.current = week.getBoundingClientRect().height
    const box = entryGeometry(entry.clientWidth, entry.clientHeight, layouts, expenseTiles, incomeTiles, weekHeight.current)
    entry.dataset.density = box.density
    entry.toggleAttribute('data-side', box.side)
    entry.toggleAttribute('data-short-pad', box.shortPad)
    if (box.weekColumn) entry.dataset.weekColumn = box.weekColumn
    else delete entry.dataset.weekColumn
    entry.style.setProperty('--tile-columns', String(box.columns))
    for (const key of ['head', 'save', 'keypad', 'above', 'below', 'gap', 'padding', 'tile', 'extra'] as const) {
      entry.style.setProperty(`--entry-${key}`, `${box[key]}px`)
    }
    // После перестановки над неделей могут быть другие ряды. Открываем
    // её целиком внутри своей области, не прокручивая страницу.
    const rows = week?.closest<HTMLElement>('.entry-rows')
    if (week && rows && rows.scrollHeight > rows.clientHeight) {
      const area = rows.getBoundingClientRect()
      const row = week.getBoundingClientRect()
      if (row.top < area.top) rows.scrollTop -= Math.ceil(area.top - row.top)
      else if (row.bottom > area.bottom) rows.scrollTop += Math.ceil(row.bottom - area.bottom)
    }
  }, [ref, layouts, expenseTiles, incomeTiles])
  useLayoutEffect(() => {
    const entry = ref.current
    if (!entry) return
    if (editing) {
      delete entry.dataset.density
      entry.removeAttribute('data-side')
      entry.removeAttribute('data-short-pad')
      delete entry.dataset.weekColumn
      return
    }
    resize()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', resize)
      return () => window.removeEventListener('resize', resize)
    }
    const observer = new ResizeObserver(resize)
    observer.observe(entry)
    return () => observer.disconnect()
  }, [ref, editing, resize])
  useLayoutEffect(() => {
    if (editing || income || typeof ResizeObserver === 'undefined') return
    const week = ref.current?.querySelector('.entry-lower-live .entry-week')
    if (!week) return
    const observer = new ResizeObserver(resize)
    observer.observe(week)
    return () => observer.disconnect()
  }, [ref, editing, income, resize])
  return layouts
}

// «Сегодня» — сколько потрачено за сегодня, в валюте итогов, как в истории. Считает экран — один раз на изменение
// данных или дня, — а строка только показывает: она стоит и в живой части, и в превью свайпа.
export type TodayTotal = { count: number; amount: string }

export function todayTotal(expenses: Expense[], today: string, timeZone: string, currencies: Currency[], rates: RateSnapshot, target: string): TodayTotal {
  const items = expenses.filter((expense) => countsInTotals(expense) && !expense.deletedAt && !expense.voidedAt && localDateKey(expense.occurredAt, timeZone) === today)
  const totals = historyTotals(items, currencies, rates, target)
  const amount = totals.byCurrency.length === 1 ? money(totals.byCurrency[0]!.amountMinor, totals.byCurrency[0]!.currency, currencies)
    : totals.converted !== null ? `≈ ${formatAnalyticsAmount(totals.converted, target)}`
    : totals.byCurrency.map((part) => money(part.amountMinor, part.currency, currencies)).join(' + ')
  return { count: items.length, amount }
}

export function TodayLine({ total }: { total: TodayTotal }) {
  return <div className="entry-today">{total.count
    ? <><span>Сегодня</span><b>{total.amount}</b><small>{total.count} {pluralRu(total.count, ['трата', 'траты', 'трат'])}</small></>
    : <span>Сегодня трат ещё нет</span>}</div>
}

export type UsualExpense = { key: string; categoryId: string; amountMinor: number; currency: string; tagIds: string[]; count: number; last: string }

const NO_USUAL: UsualExpense[] = []

const NO_INCOMES: Income[] = []
const NO_INCOME_CATEGORIES: IncomeCategory[] = []

const NO_TAGS: Tag[] = []

// «Как обычно»: траты, которые за последние три месяца повторились хотя бы трижды, — та же категория, сумма, валюта
// и теги. Самые частые первыми, не больше четырёх. Скрытую категорию подставить нельзя (сервер такой расход не
// примет), а удалённые теги просто отпадают.
export function usualExpenses(expenses: Expense[], categories: Category[], tags: Tag[], now = Date.now()): UsualExpense[] {
  const since = now - 90 * 86_400_000
  const live = new Set(categories.filter((category) => !category.archivedAt).map((category) => category.id))
  const known = new Set(tags.map((tag) => tag.id))
  const groups = new Map<string, UsualExpense>()
  for (const expense of expenses) {
    if (!countsInTotals(expense) || expense.deletedAt || expense.voidedAt || !live.has(expense.categoryId) || Date.parse(expense.occurredAt) < since) continue
    const tagIds = [...new Set(expense.tagIds ?? [])].filter((id) => known.has(id)).sort()
    const key = [expense.categoryId, expense.amountMinor, expense.currency, tagIds.join(',')].join('|')
    const group = groups.get(key) ?? { key, categoryId: expense.categoryId, amountMinor: expense.amountMinor, currency: expense.currency, tagIds, count: 0, last: '' }
    group.count += 1
    if (expense.occurredAt > group.last) group.last = expense.occurredAt
    groups.set(key, group)
  }
  return [...groups.values()].filter((group) => group.count >= 3).sort((left, right) => right.count - left.count || right.last.localeCompare(left.last)).slice(0, 4)
}

// По одному чипу на открытую категорию, даже если поступление было одно или очень давно.
export function usualIncomes(incomes: Income[], categories: IncomeCategory[]): UsualExpense[] {
  const live = new Set(categories.filter((category) => !category.archivedAt).map((category) => category.id))
  const latest = new Map<string, UsualExpense>()
  for (const { categoryId, amountMinor, currency, occurredAt, deletedAt } of incomes.filter(countsInTotals)) {
    if (deletedAt || !live.has(categoryId)) continue
    const item = latest.get(categoryId)
    if (item && Date.parse(item.last) >= Date.parse(occurredAt)) item.count++
    else latest.set(categoryId, { key: categoryId, categoryId, amountMinor, currency, tagIds: [], count: (item?.count ?? 0) + 1, last: occurredAt })
  }
  return [...latest.values()].sort((a, b) => Date.parse(b.last) - Date.parse(a.last)).slice(0, 2)
}

// Касание подставляет сумму, валюту, категорию и теги — сохраняет, как всегда, кнопка внизу.
export function UsualChips({ items, categories, tags, currencies, usualCurrency, income = false, inert = false, onPick = noop }: { items: UsualExpense[]; categories: TileCategory[]; tags: Tag[]; currencies: Currency[]; usualCurrency: string; income?: boolean; inert?: boolean; onPick?: (item: UsualExpense) => void }) {
  return <div className="entry-usual" role="group" aria-label="Как обычно">{items.length ? items.map((item) => {
    const category = categories.find((entry) => entry.id === item.categoryId)
    const tag = tags.find((entry) => item.tagIds.includes(entry.id))
    const decimals = currencies.find((currency) => currency.code === item.currency)?.decimals ?? 2
    const amount = `${income ? '+' : ''}${cachedNumberFormat('ru-RU', { maximumFractionDigits: decimals }).format(item.amountMinor / 10 ** decimals)}${item.currency === usualCurrency ? '' : ` ${item.currency}`}`
    const label = tag ? `#${tag.name}` : category?.name ?? ''
    return <button type="button" key={item.key} className="usual-chip" tabIndex={inert ? -1 : undefined} aria-label={`Как обычно: ${amount}, ${label}`} onClick={() => onPick(item)}>{category?.emoji && <span aria-hidden="true">{category.emoji}</span>}<b>{amount}</b><small>{label}</small></button>
  }) : <span className="usual-empty">Здесь появятся траты, которые повторяются</span>}</div>
}

// В превью нужны только группы, в которых меняются плитки, заметка или теги.
function EntryRows({ rows, render, preview }: {
  rows: EntryUnit[]; render: (unit: EntryUnit) => React.ReactNode; preview?: boolean
}) {
  const visible = !preview || rows.some(({ key }) => key === 'tiles' || key.startsWith('extras'))
  return <div className="entry-rows">{visible && rows.map(render)}</div>
}

// Связь браузера: новые теги создаются только онлайн. «Расход» не перерисовывается вместе с приложением, поэтому
// сам узнаёт, что связь пропала или вернулась.
const subscribeOnline = (notify: () => void) => {
  window.addEventListener('online', notify)
  window.addEventListener('offline', notify)
  return () => { window.removeEventListener('online', notify); window.removeEventListener('offline', notify) }
}
const readOnline = () => navigator.onLine

export const EntryView = memo(function EntryView({ online: available = true, userId, workspaceId, workspace, bootstrap, timeZone = appTimeZone(), today = localDateKey(new Date(), timeZone), setBootstrap, currentId, setCurrentId, refreshPending, onDraftDirtyChange, onSaving, onEditSaved = () => null, onEditKept = () => {}, onNotice, active, newExpenseRequest = 0, expenseRequest = 0, incomeRequest = 0, onNewIncome, blocks, editing = false, onEditScreen = () => {}, onScreensChange = () => {} }: {
  online?: boolean
  userId: string
  workspaceId: string
  workspace: WorkspaceSummary
  bootstrap: Bootstrap; setBootstrap: React.Dispatch<React.SetStateAction<Bootstrap>>; currentId: string | null; setCurrentId: (id: string | null) => void; refreshPending: () => void; onDraftDirtyChange: (dirty: boolean) => void; active: boolean
  onSaving?: (done: Promise<void>) => void
  /** Правка сохранена. Обещание — приложение само уводит туда, откуда её открыли, и само говорит о сохранении; ответ
   *  сервера ложится в список, когда обещание исполнится (переход закончен). `null` — экран остаётся и говорит сам. */
  onEditSaved?: (id: string) => Promise<void> | null
  /** Сервер отказал правке, и она снова в форме несохранённой: приложение не сменит её пустой карточкой. */
  onEditKept?: (id: string) => void
  /** Уведомление приложения: им «Расход» говорит о позднем ответе сервера, когда сам уже не на экране. */
  onNotice?: Notify
  /** Счётчик просьб «к новому расходу» извне (повторный тап по вкладке «Расход»): каждое увеличение — один переезд к пустой карточке. */
  newExpenseRequest?: number
  /** Счётчик просьб записать именно расход («Добавить первый расход» в «Истории»): пустая карточка встаёт на расход. */
  expenseRequest?: number
  /** Открыть новую запись в режиме «Доход» из другого экрана. */
  incomeRequest?: number
  onNewIncome?: () => void
  /** Пояс и сегодняшний день по календарю телефона для «Сегодня». Их ведёт приложение, вместе: мемоизированный экран
   *  сам после полуночи не перерисуется, и «Сегодня» показывало бы вчерашние траты, а день и пояс из разных мест
   *  после смены пояса до минуты расходились бы. */
  timeZone?: string
  today?: string
  /** Какие блоки «Расхода» человек оставил на экране. Меняет их он сам в режиме «Настройка экрана» (`editing`): его
   *  открывают значок в шапке, удержание плиток или ряда тегов и «Мои экраны» в настройках. */
  blocks?: BlockLayout
  editing?: boolean
  onEditScreen?: (screen: BlockScreen, how?: 'hold' | 'tap') => void
  onScreensChange?: (patch: SettingsPatch<AccountSettings>) => void
}) {
  const activeExpenses = useMemo(() => bootstrap.expenses.filter((item) => !item.deletedAt).sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)), [bootstrap.expenses])
  const incomes = bootstrap.incomes ?? NO_INCOMES
  const activeIncomes = useMemo(() => incomes.filter((item) => !item.deletedAt).sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)), [incomes])
  // Что записывает пустая карточка. Сохранённая запись сама знает свой вид; лента листает записи только этого вида.
  const [blankKind, setBlankKind] = useState<RecordKind>('expense')
  const foundKind: RecordKind | null = !currentId ? null : activeIncomes.some((item) => item.id === currentId) ? 'income' : activeExpenses.some((item) => item.id === currentId) ? 'expense' : null
  // Открытую запись могли удалить в «Истории» или с другого телефона. Карточка тогда становится новой записью того же
  // вида: правленный доход не должен уйти расходом с категорией дохода. Переключатель снова решает вид сам.
  const lastKind = useRef<{ id: string; kind: RecordKind } | null>(null)
  if (currentId && foundKind) lastKind.current = { id: currentId, kind: foundKind }
  const [kindChosenFor, setKindChosenFor] = useState<string | null>(null)
  const vanishedKind = currentId && !foundKind && kindChosenFor !== currentId && lastKind.current?.id === currentId ? lastKind.current.kind : null
  const kind: RecordKind = foundKind ?? vanishedKind ?? blankKind
  const income = kind === 'income'
  const activeRecords: EntryRecord[] = income ? activeIncomes : activeExpenses
  const currentIndex = currentId ? activeRecords.findIndex((item) => item.id === currentId) : -1
  const current = currentIndex >= 0 ? activeRecords[currentIndex] : null
  const incomeCategories = bootstrap.incomeCategories ?? NO_INCOME_CATEGORIES
  const [form, setForm] = useState(EMPTY_FORM)
  // Подставленная дата следующей зарплаты сама по себе не делает пустую карточку черновиком.
  const [backfill, setBackfill] = useState<{ date: string; firstDay: number } | null>(null)
  const entryDate = form.occurredAt || (income && !current ? backfill?.date ?? '' : '')
  const pastIncome = income && !current && Boolean(entryDate) && entryDate.slice(0, 10) < today
  const [categorySheet, setCategorySheet] = useState(false)
  const [currencySheet, setCurrencySheet] = useState(false)
  const [dateSheet, setDateSheet] = useState(false)
  const [weekOpen, setWeekOpen] = useState(false)
  const [noteSheet, setNoteSheet] = useState(false)
  // Сохранённый новый расход уезжает влево, в историю, а на его место приезжает пустая карточка. Пока он едет, слева
  // лежит его карточка, а слой превью держит его категорию и теги — ровно то, что было на экране в момент касания.
  const [flight, setFlight] = useState<{ face: CardFace; lower: LowerPreviewState } | null>(null)
  const { toast, notify, dismiss } = useToast()
  const [announcement, setAnnouncement] = useState('')
  const { confirm, confirmation } = useConfirm()
  const swipe = useRef<{ x: number; y: number; lastX: number; active: boolean; touchId: number | null } | null>(null)
  const suppressTouchPointerUp = useRef(false)
  const entryRef = useRef<HTMLElement | null>(null)
  // У доходов настраиваются только плитки, у расходов — ещё и блоки экрана.
  const holdRef = useHold(editing ? undefined : () => onEditScreen('entry', 'hold'), (target) =>
    Boolean(target.closest(income ? '.categories' : '.categories, .extras-row, .entry-week, .entry-today, .entry-usual')) && !target.closest('.entry-lower-preview'))
  const sectionRef = useCallback((node: HTMLElement | null) => { entryRef.current = node; holdRef(node) }, [holdRef])
  // В настройке блоки, плитки и теги доезжают до новых мест плавно.
  useFlip(entryRef, editing)
  const trackRef = useRef<HTMLDivElement>(null)
  const actionsRef = useRef<HTMLDivElement>(null)
  const lowerLiveRef = useRef<HTMLDivElement>(null)
  const lowerPreviewRef = useRef<HTMLDivElement>(null)
  // Содержимое превью замораживается на момент жеста: после подмены соседи меняются, а слой должен ещё
  // прикрывать живой, пока тот дотягивает свой переход к новой записи.
  const [swipePreview, setSwipePreview] = useState<LowerPreviewState | null>(null)
  const previewTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(previewTimer.current), [])
  const lastFade = useRef(0)
  // Превью непрозрачное и лежит поверх живого слоя: где содержимое совпадает, картинка не меняется вовсе,
  // а различия (выбранная категория, теги, заметка) проявляются пропорционально сдвигу.
  const styleCrossfade = (fade: number) => {
    lastFade.current = fade
    if (lowerPreviewRef.current) lowerPreviewRef.current.style.opacity = String(fade)
  }
  // Ряд тегов в превью прокручен так же, как живой: порядок тегов один, и на первом кадре они не прыгают к началу ряда.
  // Сохранение запоминает прокрутку до того, как форма опустеет.
  const previewScroll = useRef<number | null>(null)
  useLayoutEffect(() => {
    // Слой мог смонтироваться уже после первого сдвига — догоняем текущее значение без перехода.
    const node = lowerPreviewRef.current
    if (!node || !swipePreview) return
    node.style.opacity = String(lastFade.current)
    const scroll = previewScroll.current ?? lowerLiveRef.current?.querySelector('.tag-strip')?.scrollLeft ?? 0
    previewScroll.current = null
    const liveRows = lowerLiveRef.current?.querySelectorAll('.entry-rows')
    node.querySelectorAll<HTMLElement>('.entry-rows').forEach((row, index) => {
      const top = liveRows?.[index]?.scrollTop ?? 0
      if (row.scrollTop !== top) row.scrollTop = top
    })
    const strip = node.querySelector('.tag-strip')
    if (strip && strip.scrollLeft !== scroll) strip.scrollLeft = scroll
  }, [swipePreview])
  const cancelActions = useRef<(() => void) | null>(null)
  const offset = useRef(0)
  const swapped = useRef(false)
  const committing = useRef(false)
  // Текущая анимация ленты (requestAnimationFrame): новый жест или подмена карточки её обрывают. Полёт сохранённой
  // карточки оборванным не остаётся: он сразу приземляется (`landing`), и запись попадает в список.
  const cancelTrack = useRef<(() => void) | null>(null)
  const landing = useRef<(() => void) | null>(null)
  const stopTrack = () => {
    cancelTrack.current?.()
    cancelTrack.current = null
    const land = landing.current
    if (land) { landing.current = null; land() }
  }
  const placeTrack = (node: HTMLElement, dx: number) => { node.style.transform = `translateX(${dx}px)`; offset.current = dx }
  useEffect(() => () => stopTrack(), [])
  // Черновик несохранённого нового расхода, чтобы свайп по истории не стирал набранное, и вид, в котором его набрали.
  const draft = useRef(EMPTY_FORM)
  const draftKind = useRef<RecordKind>('expense')
  // Валюту пустой карточки выбрали руками: она остаётся и при «Расход · Доход», даже если больше ничего не набрано.
  // Сбрасывается, когда на месте карточки встаёт новая пустая.
  const currencyChosen = useRef(false)
  const synced = useRef<{ id: string; form: typeof EMPTY_FORM; version?: number }>({ id: '', form: EMPTY_FORM })
  const formRef = useRef(form)
  formRef.current = form
  // Ответ сервера приходит, когда человек уже мог уйти к другой записи: сверяемся с тем, что открыто сейчас.
  const currentIdRef = useRef(currentId)
  currentIdRef.current = currentId
  // Списки, какими они нарисованы сейчас: отказ сервера сверяется с ними, а не с тем, какими они были при сохранении.
  const latestData = useRef(bootstrap)
  latestData.current = bootstrap
  // Экран закрыли (сменили пространство — новое ещё грузится или уже открыто): поздний ответ сервера касается прежнего
  // пространства, и ни карточку, ни приложение он уже не трогает.
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  // Ответ сервера может прийти, когда «Расход» уже не на экране (правку из «Истории» сохранили и вернулись туда): его
  // уведомление на этой странице не видно, и о нём говорит приложение — на той вкладке, где человек сейчас.
  const activeRef = useRef(active)
  activeRef.current = active
  const notifyLater: Notify = (...args) => (activeRef.current || !onNotice ? notify : onNotice)(...args)

  // Соседняя карточка уже стоит на месте текущей, поэтому ленту возвращаем в ноль синхронно — до кадра, без мигания.
  useLayoutEffect(() => {
    const didSwap = swapped.current
    if (didSwap) {
      swapped.current = false
      committing.current = false
      const node = trackRef.current
      stopTrack()
      if (node) placeTrack(node, 0)
    } else if (landing.current) {
      // Запись открыли посреди полёта (из «Истории»): полёт приземляется до показа новой карточки.
      stopTrack()
    }
    // При свайпе новое состояние уже достигнуто анимацией; при удалении и открытии из истории кнопка мягко гаснет или проявляется сама.
    const actions = actionsRef.current
    const from = Number(actions?.style.opacity ?? 0)
    const to = currentId ? 1 : 0
    if (didSwap || from === to || prefersReducedMotion()) styleEntryActions(actions, to)
    else cancelActions.current = animateFrames(180, (progress) => styleEntryActions(actions, from + (to - from) * trackEasing(progress)))
    clearTimeout(previewTimer.current)
    if (didSwap) {
      // Живой слой получает новую запись следующим рендером; на этот кадр его переходы выключены, чтобы под превью
      // не тянулась анимация от старого состояния, иначе следующий быстрый свайп покажет её.
      const live = lowerLiveRef.current
      live?.classList.add('settling')
      previewTimer.current = setTimeout(() => { styleCrossfade(0); setSwipePreview(null); live?.classList.remove('settling') }, SETTLE_MS)
    } else {
      styleCrossfade(0)
      setSwipePreview(null)
    }
    return () => cancelActions.current?.()
  }, [currentId])

  // Новый расход попадает в список, когда его карточка доехала: перерисовка остальных экранов под новую запись иначе
  // отнимает первые кадры полёта, и карточка прыгает. Если экран закрывают раньше, запись попадает в список сразу.
  const arrival = useRef<(() => void) | null>(null)
  const arrive = () => { const pending = arrival.current; arrival.current = null; pending?.() }
  useEffect(() => () => arrive(), []) // eslint-disable-line react-hooks/exhaustive-deps

  // Полёт сохранённой карточки. До первого кадра лента встаёт так, что на месте текущей — та же карточка с суммой, а
  // превью закрывает нижнюю часть её категорией и тегами: картинка та же, что в момент касания. Дальше лента покадрово
  // едет к пустой карточке, превью гаснет вместе с ней. Живой слой под превью меняется без своих переходов. Время полёта
  // идёт не быстрее кадра за кадр: если телефон задержал кадр, карточка чуть дольше едет, а не перескакивает.
  useLayoutEffect(() => {
    if (!flight) return
    const node = trackRef.current
    const live = lowerLiveRef.current
    // Приземление — то же, обрывают полёт или он доехал: лента на месте, жесты открыты, запись в списке. Обрывают его
    // новый жест, подмена карточки, уход со страницы и закрытие экрана (stopTrack).
    const land = () => {
      landing.current = null
      committing.current = false
      live?.classList.remove('settling')
      if (node) placeTrack(node, 0)
      styleCrossfade(0)
      setSwipePreview(null)
      setFlight(null)
      arrive()
    }
    if (!node) { land(); return }
    const span = node.clientWidth + CARD_GAP
    // Прошлый полёт, если он ещё летит, не приземляется: его запись уже в списке, а превью и полёт теперь новые.
    landing.current = null
    stopTrack()
    clearTimeout(previewTimer.current)
    committing.current = true
    swipe.current = null
    live?.classList.add('settling')
    placeTrack(node, span)
    styleCrossfade(1)
    landing.current = land
    cancelTrack.current = animateFrames(FLIGHT_MS, (progress) => {
      const remaining = 1 - trackEasing(progress)
      placeTrack(node, span * remaining)
      styleCrossfade(remaining)
      if (progress === 1) { cancelTrack.current = null; land() }
    })
  }, [flight]) // eslint-disable-line react-hooks/exhaustive-deps

  // Свёрнутое приложение кадров не рисует: полёт приземляется сразу, иначе запись ждала бы возвращения на экран.
  useEffect(() => {
    const hidden = () => { if (document.visibilityState === 'hidden' && landing.current) stopTrack() }
    const leave = () => { if (landing.current) stopTrack() }
    document.addEventListener('visibilitychange', hidden)
    window.addEventListener('pagehide', leave)
    return () => { document.removeEventListener('visibilitychange', hidden); window.removeEventListener('pagehide', leave) }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Валюта нового расхода: последняя выбранная вручную (её помнит аккаунт), иначе валюта пространства из настроек.
  // Новый доход начинается в валюте последнего дохода: зарплата обычно приходит в одной и той же.
  const usual = workspaceCurrency(bootstrap)
  const lastCurrency = bootstrap.settings?.lastCurrency
  const incomeCurrency = activeIncomes.find(countsInTotals)?.currency
  const defaultCurrencyFor = (recordKind: RecordKind) => recordKind === 'income' ? incomeCurrency || usual : lastCurrency || usual
  const defaultCurrency = () => defaultCurrencyFor(kind)
  const blankForm = () => ({ ...EMPTY_FORM, currency: defaultCurrency() })
  // Черновик другого вида (набрали расход, а пришли к пустому доходу или переключили «Расход · Доход») теряет чужую
  // категорию и теги. Чужая — по виду, а не по id: у стартовых списков трат и доходов есть одна и та же `other`.
  // Черновик своего вида остаётся как есть, как в `main`, — и с категорией, которую тем временем скрыли: её могут вернуть.
  const fitForm = (value: typeof EMPTY_FORM, from: RecordKind, to: RecordKind): typeof EMPTY_FORM => {
    if (from === to) return value
    const tagIds = to === 'income' && value.tagIds.length ? [] : value.tagIds
    return value.categoryId || tagIds !== value.tagIds ? { ...value, categoryId: '', tagIds } : value
  }
  // С какой категорией можно сохранить: с открытой категорией своего вида или с той, что уже стоит у сохранённой записи,
  // — сервер оставляет ей и скрытую. Скрытую категорию черновика плитки не показывают, и кнопка просит выбрать
  // категорию, пока её не вернут.
  const usableCategory = (categoryId: string, recordKind: RecordKind, record: EntryRecord | null) => {
    if (!categoryId || record?.categoryId === categoryId) return categoryId || null
    if (categoryId === DEBT_CATEGORY.id) {
      const hidden = recordKind === 'income' ? bootstrap.settings?.incomeDebtHidden : bootstrap.settings?.expenseDebtHidden
      return hidden ? null : categoryId
    }
    const categories: ReadonlyArray<{ id: string; archivedAt: string | null }> = recordKind === 'income' ? incomeCategories : bootstrap.categories
    return categories.some((item) => item.id === categoryId && !item.archivedAt) ? categoryId : null
  }
  // Пустая новая форма следует за этой валютой без перезахода: сменили валюту пространства в настройках или выбрали
  // валюту на другом устройстве, переключили расход на доход. Набранная сумма, валюта, выбранная руками, и сохранённая
  // запись остаются как есть. Но смена валюты пространства, как в `main`, сбрасывает и ручной выбор на пустой карточке
  // расхода: нетронутая карточка берёт новую валюту, а с набранной суммой остаётся в своей.
  const seenUsual = useRef(usual)
  useEffect(() => {
    if (seenUsual.current !== usual) {
      seenUsual.current = usual
      if (blankKind === 'expense') currencyChosen.current = false
    }
    const preferred = defaultCurrency()
    if (current || currencyChosen.current || formHasContent(formRef.current) || formRef.current.currency === preferred) return
    const next = { ...formRef.current, currency: preferred }
    if (synced.current.id === '') synced.current = { id: '', form: next }
    setForm(next)
  }, [usual, lastCurrency, incomeCurrency, kind]) // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const base = current ? inputFromExpense(current, bootstrap.currencies) : formHasContent(draft.current) ? fitForm(draft.current, draftKind.current, kind) : blankForm()
    // Свежую версию записи подхватываем, только пока пользователь не начал править её сам.
    const sameRecord = synced.current.id === (currentId || '')
    if (sameRecord && JSON.stringify(form) !== JSON.stringify(synced.current.form)) return
    if (!current && !formHasContent(draft.current)) currencyChosen.current = false
    synced.current = { id: currentId || '', form: base, version: current?.version }
    setForm(base)
  }, [currentId, current?.version]) // eslint-disable-line react-hooks/exhaustive-deps

  const [limitHit, setLimitHit] = useState(0)
  const key = useCallback((value: string) => {
    const decimalsFor = (currency: string) => bootstrap.currencies.find((item) => item.code === currency)?.decimals ?? 2
    const latest = formRef.current
    if (applyKeypad(latest.amount, value, decimalsFor(latest.currency)) === latest.amount) {
      // Отклонённая цифра (лимит разрядов или десятичных): без этого клавиатура молчит и кажется сломанной.
      if (value !== '⌫') { tap([10, 40, 10]); setLimitHit((count) => count + 1) }
      return
    }
    setForm((previous) => ({ ...previous, amount: applyKeypad(previous.amount, value, decimalsFor(previous.currency)) }))
  }, [bootstrap.currencies])

  // Запись из формы: у дохода нет тегов, остальное одинаково.
  const buildRecord = (submittedForm: typeof EMPTY_FORM, submittedCurrent: EntryRecord | null, recordKind: RecordKind): EntryRecord => {
    const now = new Date().toISOString()
    // При отметке возврата сохраняем точное время займа, в форме видны только минуты.
    const loan = submittedForm.categoryId === DEBT_CATEGORY.id
    const keepTime = submittedCurrent && (submittedCurrent.categoryId === DEBT_CATEGORY.id || loan)
      && isoToLocalInput(submittedCurrent.occurredAt) === submittedForm.occurredAt
    const record: Income = {
      id: submittedCurrent?.id || crypto.randomUUID(), amountMinor: amountToMinor(submittedForm.amount, submittedForm.currency, bootstrap.currencies), currency: submittedForm.currency,
      categoryId: submittedForm.categoryId, ...(loan && { returnedOn: submittedForm.returnedOn }),
      createdByUserId: submittedCurrent ? submittedCurrent.createdByUserId : loan ? userId : undefined, note: submittedForm.note.trim() || null, occurredAt: keepTime ? submittedCurrent.occurredAt : submittedForm.occurredAt ? localInputToIso(submittedForm.occurredAt) : now,
      createdAt: submittedCurrent?.createdAt || now, updatedAt: now, version: submittedCurrent ? submittedCurrent.version + 1 : 1, deletedAt: null, pending: !navigator.onLine,
    }
    return recordKind === 'income' ? record : { ...record, tagIds: [...submittedForm.tagIds].sort() }
  }

  // Самое первое сохранение в этом пространстве на этом профиле объясняет, куда попала запись и что делать дальше
  // (владельцу — позвать домашних). Дальше новая запись — расход или доход — сохраняется молча: карточка сама уезжает
  // в историю.
  const firstExpenseNotice = () => {
    if (getWorkspacePreference(userId, workspaceId, 'first-expense-toast')) return null
    setWorkspacePreference(userId, workspaceId, 'first-expense-toast', '1')
    return workspace.role === 'owner' ? 'Записано. Домашних можно пригласить в настройках, строка «Участники»' : `Записано. Видно всем в «${workspace.name}»`
  }

  // Сохранение не ждёт сети: запись попадает в очередь телефона раньше запроса, поэтому экран сразу готов к следующей.
  // Ответ сервера только уточняет запись, а отказ возвращает всё как было: новый расход — на пустую карточку, если её
  // ещё не начали заполнять, правку — на экран несохранённой, чтобы не набирать заново.
  const submitExpense = () => {
    const submittedForm = { ...form, occurredAt: entryDate }
    // Версия принадлежит форме. Пока человек правит, в список уже могла прийти чужая заметка.
    // buildExpenseOperation отправляет версию до нашей правки (record.version минус один).
    const submittedBase = synced.current
    const submittedCurrent = current && current.id === submittedBase.id && submittedBase.version !== undefined
      ? { ...current, version: submittedBase.version } : current
    const submittedKind = kind
    if (!submittedForm.amount || Number(submittedForm.amount) <= 0) { notify('Сначала введите сумму'); return }
    if (!usableCategory(submittedForm.categoryId, submittedKind, submittedCurrent)) { notify('Выберите категорию'); return }
    setCategorySheet(false)
    const record = buildRecord(submittedForm, submittedCurrent, submittedKind)
    const previousRecord = recordsOf(bootstrap, submittedKind).find((item) => item.id === record.id)
    const patch = (data: Bootstrap, update: (items: EntryRecord[]) => EntryRecord[]) => patchRecords(data, submittedKind, update)
    // Свой результат у каждого полёта. submitExpenseOperation уже выбрал его по operationId.
    let confirmed: EntryRecord | undefined
    let inserted = false
    let listed = () => {}
    const onList = new Promise<void>((resolve) => { listed = resolve })
    const insert = () => {
      inserted = true
      const arriving = confirmed ?? record
      setBootstrap((data) => {
        // Пока карточка летела, запись могла уже прийти со свежими данными пространства.
        if (!submittedCurrent && recordsOf(data, submittedKind).some((item) => item.id === record.id)) return data
        return patch(data, (items) => submittedCurrent
          ? [arriving, ...items.filter((item) => item.id !== record.id)]
          : [arriving, ...items])
      })
      listed()
    }
    // Правку, открытую из «Истории», приложение уводит обратно туда. Тогда ответ сервера ложится в список, когда лента
    // встала: перерисовка всех экранов на ходу дёргала бы её. Отказ разбирается сразу — правка должна вернуться в форму,
    // пока «Расход» не встал на новый расход.
    let returned: Promise<void> | null = null
    if (submittedCurrent) {
      synced.current = { id: submittedCurrent.id, form: submittedForm, version: record.version }
      returned = onEditSaved(submittedCurrent.id)
      if (!returned) notify('Изменения сохранены')
      insert()
    } else {
      // 31 марта → 28 февраля → 31 января. Явный выбор даты начинает новую серию.
      const next = { ...EMPTY_FORM, currency: submittedForm.currency }
      setBackfill(pastIncome ? previousMonthInput(entryDate, form.occurredAt ? undefined : backfill?.firstDay) : null)
      draft.current = next
      draftKind.current = submittedKind
      currencyChosen.current = false
      synced.current = { id: '', form: next }
      setForm(next)
      setBlankKind(submittedKind)
      // Открытая запись исчезла (её удалили в «Истории» или с другого телефона), и карточка сохранила новую запись её
      // вида. Дальше карточка — обычная пустая: вид больше не держится за исчезнувшую запись, а её id отпускается, когда
      // карточка доехала, — смена записи посреди полёта оборвала бы его.
      const vanished = currentId
      if (vanished) setKindChosenFor(vanished)
      const letGo = () => { if (vanished && currentIdRef.current === vanished) setCurrentId(null) }
      // Карточка уезжает молча; экранному диктору о сохранении говорит скрытая строка.
      const saved = submittedForm.categoryId === DEBT_CATEGORY.id ? 'Займ записан' : SAVED[submittedKind]
      setAnnouncement((said) => said === saved ? `${saved}\u00a0` : saved)
      const reduced = prefersReducedMotion()
      if (!reduced) {
        const lower: LowerPreviewState = { key: `flight:${record.id}`, categoryId: submittedForm.categoryId, tagIds: submittedForm.tagIds, note: submittedForm.note, saveLabel: save.label, canSave: true, editing: false, record: submittedKind }
        // Запись прошлого полёта, если он ещё не закончился, ложится в список первой.
        arrive()
        arrival.current = () => { insert(); letGo() }
        lastFade.current = 1
        previewScroll.current = lowerLiveRef.current?.querySelector('.tag-strip')?.scrollLeft ?? null
        setSwipePreview(lower)
        // Карточка улетает с той же подписью времени, что стояла на экране: «сейчас» поминутно не обновляется, и свежая
        // подпись сменила бы минуту в первом же кадре.
        const shownDate = trackRef.current?.querySelector('.entry-card:not(.aside) .date-chip span')?.textContent
        setFlight({ face: { kind: 'new', title: submittedKind === 'income' ? 'Новый доход' : 'Новый расход', date: formatEntryDate(submittedForm.occurredAt) || shownDate || <NowLabel/>, amount: submittedForm.amount, currency: submittedForm.currency, record: submittedKind, switchable: canEarn }, lower })
      } else { insert(); letGo() }
      // Без движения карточки сохранение видно только по опустевшей форме, поэтому о нём говорит уведомление.
      const notice = firstExpenseNotice() ?? (reduced ? saved : null)
      if (notice) notify(notice)
    }
    // Ответ касается только той версии, что ушла: вторую правку той же записи и удаление, сделанные раньше ответа, он
    // не трогает.
    const sameVersion = (item: EntryRecord) => item.id === record.id && item.version === record.version && item.updatedAt === record.updatedAt && !item.deletedAt
    const operations = RECORD_OPERATIONS[submittedKind]
    const sent = submitExpenseOperation(userId, workspaceId, submittedCurrent ? operations.update : operations.create, record)
    // Ответ разбирается, когда запись уже в списке; отказ, пришедший раньше, ждёт этого и не считается потерянным.
    const storedRecord = (result: Awaited<typeof sent>) => submittedKind === 'income' ? result?.income : result?.expense
    void sent.then((result) => {
      if (inserted || (result?.status !== 'applied' && result?.status !== 'unchanged')) return
      const stored = storedRecord(result)
      if (stored?.id === record.id) confirmed = stored
    }, () => {})
    const reconcile = (stored?: EntryRecord) => setBootstrap((data) => {
      const items = recordsOf(data, submittedKind)
      const index = items.findIndex(sameVersion)
      if (index < 0 || (!stored && items[index]!.pending)) return data
      const next = items.slice()
      next[index] = stored ?? { ...items[index]!, pending: true }
      return patch(data, () => next)
    })
    const answer = (result: Awaited<typeof sent>) => {
      const stored = storedRecord(result)
      // В обычном пути, как и прежде, сверяем отправленную версию в списке.
      if (result?.status === 'conflict' && result.current) {
        reconcile(result.current)
        // Номер у чужой правки может совпасть с нашим предварительным. Тогда эффект по версии
        // не сработает. Нетронутую с отправки форму обновляем, продолженную оставляем на её базе.
        if (submittedCurrent && currentIdRef.current === record.id && synced.current.version === record.version
          && recordsOf(latestData.current, submittedKind).some(sameVersion)) {
          if (JSON.stringify(formRef.current) === JSON.stringify(submittedForm)) {
            const fresh = inputFromExpense(result.current, bootstrap.currencies)
            synced.current = { id: record.id, form: fresh, version: result.current.version }
            setForm(fresh)
          } else synced.current = submittedBase
        }
      } else if (!confirmed && stored) reconcile(stored)
      else if (!result) reconcile()
      if (result?.status === 'conflict') notifyLater('Изменение конфликтует с сервером. Откройте «Не отправлено» вверху.')
      refreshPending()
    }
    const done = onList.then(() => sent).then((result) => returned ? returned.then(() => answer(result)) : answer(result), (error: unknown) => {
      // Изменение ждёт в очереди телефона (вход, обновление приложения) и уйдёт позже: запись остаётся, как сохранили, и
      // на возврате в «Историю» это, как и ответ, ложится в список, когда лента встала.
      if (changeStillQueued(error)) {
        const keep = () => {
          reconcile()
          notifyLater((error as ApiError).message, undefined, true)
          refreshPending()
        }
        if (returned) void returned.then(keep)
        else keep()
        return
      }
      // Отказ касается той версии, что ушла. Вторая правка той же записи, сохранённая раньше ответа, им не отменяется и
      // несохранённой не становится.
      const listed = recordsOf(latestData.current, submittedKind).find((item) => item.id === record.id)
      setBootstrap((data) => {
        const optimistic = recordsOf(data, submittedKind).find((item) => item.id === record.id)
        if (!optimistic || !sameVersion(optimistic)) return data
        return patch(data, (items) => previousRecord
          ? items.map((item) => item.id === record.id ? previousRecord : item)
          : items.filter((item) => item.id !== record.id))
      })
      if (!submittedCurrent) {
        if (!currentIdRef.current && !formHasContent(formRef.current)) {
          // Отказанный новый доход возвращается в форму доходом.
          setBackfill(null)
          draft.current = submittedForm
          draftKind.current = submittedKind
          synced.current = { id: '', form: submittedForm }
          setForm(submittedForm)
          setBlankKind(submittedKind)
        }
      } else if (alive.current && previousRecord && listed && sameVersion(listed)) {
        // Запись вернётся к прежней версии; правка остаётся в форме и снова видна как несохранённая.
        if (currentIdRef.current === submittedCurrent.id) {
          synced.current = submittedBase
          onEditKept(submittedCurrent.id)
        } else if (!currentIdRef.current && !formHasContent(formRef.current)) {
          // Карточку уже сменила пустая (правку сохранили из «Истории», и лента туда вернулась): правка возвращается в
          // неё, как отказанный новый расход, — если пустую ещё не начали заполнять.
          synced.current = submittedBase
          setForm(submittedForm)
          setCurrentId(submittedCurrent.id)
        }
      }
      notifyLater(error instanceof ApiError ? error.message : 'Не удалось сохранить', undefined, true)
      refreshPending()
    })
    onSaving?.(done)
  }

  // Плитка категории только выбирает — и для нового расхода, и для правки. Сохраняет одна кнопка внизу.
  const chooseCategory = (category: TileCategory) => {
    tap(6)
    setForm((value) => ({ ...value, categoryId: category.id }))
    setCategorySheet(false)
  }

  // У нового вида записи свои категории. Выход из серии прошлых доходов возвращает дату «Сейчас».
  const switchKind = (next: RecordKind) => {
    if (current || next === kind) return
    if (currentId) setKindChosenFor(currentId)
    setBlankKind(next)
    if (next === 'expense') setBackfill(null)
    setForm((value) => {
      const fitted = fitForm(value, kind, next)
      return next === 'expense' && fitted.occurredAt ? { ...fitted, occurredAt: '' } : fitted
    })
    setCategorySheet(false)
  }

  // Удаление с «Вернуть» — то же, что в «Истории» (expense-removal.ts): «Вернуть» предлагается сразу, не дожидаясь
  // сервера. Удалённая карточка уезжает влево той же лентой, что и по «Новый», а из списка запись уходит, когда лента
  // встала: иначе карточка пропала бы до переезда. Всё, что удаление меняет до этого (и «Вернуть», нажатое на ходу),
  // ждёт того же момента. Запись, которую сервер удалить отказался, снова открывается, если человек ещё не ушёл к
  // другой и не начал новую. Вернувшуюся запись на «Расходе» не видно, поэтому о возврате говорит уведомление.
  const remove = () => {
    if (!current || jumpingNew) return
    const target = current
    const targetKind = kind
    const reduced = prefersReducedMotion()
    const deferred: (() => void)[] = []
    let sliding = !reduced
    const later = (run: () => void) => { if (sliding) deferred.push(run); else run() }
    removeExpense<EntryRecord>({ userId, workspaceId, kind: targetKind, update: (change) => later(() => setBootstrap((data) => patchRecords(data, targetKind, change))), notify, refreshPending }, target, {
      onRefused: () => later(() => { if (alive.current && !currentIdRef.current && !formHasContent(formRef.current)) setCurrentId(target.id) }),
      announceUndo: true,
    })
    // После удаления остаётся пустая карточка того же вида: человек листал именно эти записи.
    if (reduced) { setBlankKind(targetKind); setCurrentId(null); return }
    removal.current = () => { sliding = false; for (const run of deferred.splice(0)) run() }
    setJumpingNew(true)
  }
  // Отложенное удалением — в список, как только лента встала, экран закрыли или приложение свернули.
  const removal = useRef<(() => void) | null>(null)
  const releaseRemoval = () => { const release = removal.current; removal.current = null; release?.() }
  useEffect(() => {
    const hidden = () => { if (document.visibilityState === 'hidden') releaseRemoval() }
    document.addEventListener('visibilitychange', hidden)
    window.addEventListener('pagehide', releaseRemoval)
    return () => { document.removeEventListener('visibilitychange', hidden); window.removeEventListener('pagehide', releaseRemoval); releaseRemoval() }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Слева от текущей карточки лежит более старый расход, справа — более новый (или карточка нового расхода).
  // Пока идёт переезд по кнопке «Новый», справа лежит пустая карточка, даже если по дате есть записи новее.
  const [jumpingNew, setJumpingNew] = useState(false)
  const olderNeighbour = current ? activeRecords[currentIndex + 1] : activeRecords[0]
  const newerNeighbour = currentIndex > 0 && !jumpingNew ? activeRecords[currentIndex - 1] : undefined
  const canMove = (direction: 'older' | 'newer') => direction === 'older' ? Boolean(olderNeighbour) : currentIndex >= 0

  // Лента едет за пальцем один к одному, поэтому соседняя карточка видна на всём пути. Доводка — тоже покадрово,
  // из requestAnimationFrame, а не CSS-переходом (см. trackEasing); onDone зовётся, когда лента встала.
  const slide = (dx: number, duration: number, onDone?: () => void) => {
    const node = trackRef.current
    if (!node) return
    // Ширину читаем до записи стилей: чтение после записи заставляет браузер синхронно пересчитывать раскладку на каждом движении пальца.
    const span = node.clientWidth + CARD_GAP
    stopTrack()
    cancelActions.current?.()
    clearTimeout(previewTimer.current)
    lowerLiveRef.current?.classList.remove('settling')
    // При откате направление и сосед определяются сдвигом под пальцем: конечная точка уже ноль.
    const from = offset.current
    const direction = swipeDirection(dx || from)
    const preview = canMove(direction) && Boolean(dx || from)
    const sourcePresence = current ? 1 : 0
    const targetPresence = !preview ? sourcePresence : direction === 'older' || newerNeighbour ? 1 : 0
    const target = preview && dx ? previewFor(direction) : null
    if (target) setSwipePreview((previous) => previous?.key === target.key ? previous : target)
    const draw = (position: number) => {
      placeTrack(node, position)
      const fraction = preview ? Math.min(Math.abs(position) / span, 1) : 0
      styleEntryActions(actionsRef.current, sourcePresence + (targetPresence - sourcePresence) * fraction)
      styleCrossfade(fraction)
    }
    if (!duration) {
      draw(dx)
      if (onDone) setTimeout(onDone, 0)
      return
    }
    cancelTrack.current = animateFrames(duration, (progress) => {
      draw(progress < 1 ? from + (dx - from) * trackEasing(progress) : dx)
      if (progress === 1) {
        cancelTrack.current = null
        if (!dx) setSwipePreview(null)
        onDone?.()
      }
    })
  }

  const move = async (direction: 'older' | 'newer') => {
    if (!canMove(direction)) return
    const discarded = dirty
    if (dirty) {
      slide(0, prefersReducedMotion() ? 0 : 180)
      if (!await confirm({
        title: income ? 'Перейти к другому доходу?' : 'Перейти к другому расходу?',
        message: 'Несохранённые изменения будут потеряны. Сохраните их кнопкой ниже или подтвердите переход.',
        confirmLabel: 'Отбросить и перейти',
        danger: true,
      })) return
      draft.current = { ...EMPTY_FORM, currency: form.currency }
    }
    const target = direction === 'older' ? olderNeighbour : newerNeighbour ?? null
    if (!current && !discarded) { draft.current = form; draftKind.current = kind }
    const span = (trackRef.current?.clientWidth ?? 320) + CARD_GAP
    const destination = direction === 'older' ? span : -span
    const reduced = prefersReducedMotion()
    // Чем ближе карточка уже подтянута пальцем, тем короче доводка — быстрый флик не должен ощущаться вязким.
    const duration = reduced ? 0 : Math.min(300, Math.max(150, Math.abs(destination - offset.current) * 0.55))
    committing.current = true
    // Подмену делаем ровно в той точке, где соседняя карточка встала на место текущей: сдвиг снимет useLayoutEffect до отрисовки.
    // Пустая карточка в конце ленты записывает то же, что листали.
    const movingKind = kind
    slide(destination, duration, () => { swapped.current = true; if (!target) setBlankKind(movingKind); setCurrentId(target?.id ?? null) })
    tap(6)
  }

  // «Новый» в углу записи и повторный тап по вкладке «Расход» везут к пустой карточке той же лентой, что и свайп,
  // только сразу, с любой глубины истории. Несохранённые правки — тот же вопрос, что и перед свайпом к соседу.
  const startNew = async () => {
    if (!current || jumpingNew) return
    if (dirty) {
      if (!await confirm({
        title: income ? 'Перейти к новому доходу?' : 'Перейти к новому расходу?',
        message: 'Несохранённые изменения будут потеряны. Сохраните их кнопкой ниже или подтвердите переход.',
        confirmLabel: 'Отбросить и перейти',
        danger: true,
      })) return
      draft.current = { ...EMPTY_FORM, currency: form.currency }
    }
    setJumpingNew(true)
  }
  // Лента едет уже после рендера с пустой карточкой справа: так соседом и в превью нижней части будет она, а не запись новее.
  useEffect(() => {
    if (!jumpingNew) return
    const span = (trackRef.current?.clientWidth ?? 320) + CARD_GAP
    const duration = prefersReducedMotion() ? 0 : Math.min(300, Math.max(150, span * 0.55))
    committing.current = true
    const movingKind = kind
    slide(-span, duration, () => {
      swapped.current = true
      // Пустая карточка встаёт сразу, ещё до отложенного удалением: отказ сервера, пришедший в пути, должен видеть, что
      // открыта уже она, а не удалённая запись, — тогда запись откроется снова. Она того же вида, что листали.
      flushSync(() => { setJumpingNew(false); setBlankKind(movingKind); setCurrentId(null) })
      releaseRemoval()
    })
    tap(6)
  }, [jumpingNew]) // eslint-disable-line react-hooks/exhaustive-deps
  const startNewRef = useRef(startNew)
  startNewRef.current = startNew
  const handledRequest = useRef(newExpenseRequest)
  useEffect(() => {
    if (newExpenseRequest === handledRequest.current) return
    handledRequest.current = newExpenseRequest
    void startNewRef.current()
  }, [newExpenseRequest])
  // «Добавить первый расход» просит расход, даже если на пустой карточке до этого выбрали доход: она переключается,
  // как от переключателя, и набранное остаётся.
  const switchKindRef = useRef(switchKind)
  switchKindRef.current = switchKind
  const handledExpenseRequest = useRef(expenseRequest)
  useEffect(() => {
    if (expenseRequest === handledExpenseRequest.current) return
    handledExpenseRequest.current = expenseRequest
    switchKindRef.current('expense')
  }, [expenseRequest])
  const handledIncomeRequest = useRef(incomeRequest)
  useEffect(() => {
    if (incomeRequest === handledIncomeRequest.current) return
    handledIncomeRequest.current = incomeRequest
    switchKindRef.current('income')
  }, [incomeRequest])

  // Уход и бездействие завершают только пустую карточку. Уже начатый доход сохраняет и вид, и дату.
  const emptyIncome = income && !currentId && !formHasContent(form)
  useEffect(() => {
    if (!emptyIncome) return
    const finish = () => {
      switchKindRef.current('expense')
      setDateSheet(false)
      setCurrencySheet(false)
      setNoteSheet(false)
    }
    if (!active) { finish(); return }
    const timeout = 10 * 60_000
    let deadline: number
    let timer: ReturnType<typeof setTimeout>
    const reset = () => {
      deadline = Date.now() + timeout
      clearTimeout(timer)
      timer = setTimeout(finish, timeout)
    }
    reset()
    // В фоне iOS приостанавливает таймеры.
    const unsubscribe = subscribeReturn(() => { if (Date.now() >= deadline) finish() })
    const events = ['pointerdown', 'keydown', 'click', 'input']
    for (const event of events) window.addEventListener(event, reset, true)
    return () => {
      unsubscribe()
      clearTimeout(timer)
      for (const event of events) window.removeEventListener(event, reset, true)
    }
  }, [emptyIncome, active])

  const swipeStartAt = (clientX: number, clientY: number, touchId: number | null = null) => {
    // Пока лента доезжает до соседа, новый жест перехватывать нельзя: подмена карточки дёрнет её из-под пальца.
    // Пока экран настраивают, расходы не листаются.
    if (editing || committing.current || weekOpen || categorySheet || currencySheet || dateSheet || noteSheet) return false
    swipe.current = { x: clientX, y: clientY, lastX: clientX, active: false, touchId }
    return true
  }

  const swipeMoveTo = (clientX: number, clientY: number) => {
    const start = swipe.current
    if (!start) return false
    // Удержание могло открыть настройку посреди касания: дальше палец расходы не листает.
    if (editing) { swipe.current = null; return false }
    const dx = clientX - start.x
    const dy = clientY - start.y
    start.lastX = clientX
    if (!start.active) {
      // Пока не ясно, горизонтальный это жест или что-то ещё, — не мешаем вертикальному скроллу и нажатию клавиши.
      if (Math.abs(dy) > SWIPE_START && Math.abs(dy) > Math.abs(dx)) { swipe.current = null; return false }
      if (Math.abs(dx) < SWIPE_START || Math.abs(dx) < Math.abs(dy) * 1.5) return false
      start.active = true
    }
    // В тупике (дальше расходов нет) лента почти не поддаётся — это и есть подсказка.
    slide(canMove(swipeDirection(dx)) ? dx : Math.max(-26, Math.min(26, dx * 0.2)), 0)
    return true
  }

  const swipeEndAt = (clientX: number) => {
    const start = swipe.current
    swipe.current = null
    if (!start?.active) return false
    const dx = clientX - start.x
    if (Math.abs(dx) > SWIPE_COMMIT && canMove(swipeDirection(dx))) void move(swipeDirection(dx))
    else slide(0, prefersReducedMotion() ? 0 : 220)
    return true
  }

  const swipeCancelAt = () => {
    const start = swipe.current
    swipe.current = null
    if (!start?.active) return
    // pointercancel/touchcancel means the browser interrupted the gesture
    // (for example for system navigation), so it must never commit a move.
    slide(0, prefersReducedMotion() ? 0 : 220)
  }

  const usesNativeTouch = () => 'ontouchstart' in window

  // Ряд «Дополнительно» листается сам по горизонтали: жест внутри него не должен переключать расходы.
  const insideTagStrip = (target: EventTarget | null) => target instanceof Element && Boolean(target.closest('.tag-strip, .entry-usual'))
  const swipeStart = (event: React.PointerEvent) => {
    if (event.pointerType === 'touch' && usesNativeTouch()) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    if (insideTagStrip(event.target)) return
    swipeStartAt(event.clientX, event.clientY)
  }

  const swipeMove = (event: React.PointerEvent) => {
    if (event.pointerType === 'touch' && usesNativeTouch()) return
    swipeMoveTo(event.clientX, event.clientY)
  }

  const swipeEnd = (event: React.PointerEvent) => {
    if (event.pointerType === 'touch' && usesNativeTouch()) {
      // touchend завершит жест следом; здесь нужно лишь не пропустить pointerup до нажатой клавиши.
      if (suppressTouchPointerUp.current || swipe.current?.active) event.stopPropagation()
      return
    }
    if (!swipe.current?.active) { swipe.current = null; return }
    // Capture-фаза секции срабатывает раньше pointerup клавиши и не даёт свайпу случайно ввести цифру.
    event.stopPropagation()
    swipeEndAt(event.clientX)
  }

  const swipeCancel = (event: React.PointerEvent) => {
    if (event.pointerType === 'touch' && usesNativeTouch()) return
    swipeCancelAt()
  }

  // Слушатели ставятся один раз на всё время жизни экрана: перевешивать четыре touch-обработчика на каждый
  // рендер (а рендеры идут и во время жеста) — лишняя работа посреди свайпа. Актуальные замыкания берём из рефа.
  const touchHandlers = useRef({ swipeStartAt, swipeMoveTo, swipeEndAt, swipeCancelAt })
  touchHandlers.current = { swipeStartAt, swipeMoveTo, swipeEndAt, swipeCancelAt }
  useEffect(() => {
    const node = entryRef.current
    if (!node || !usesNativeTouch()) return
    const findTouch = (touches: TouchList, identifier: number) => Array.from(touches).find((touch) => touch.identifier === identifier)
    const touchStart = (event: TouchEvent) => {
      suppressTouchPointerUp.current = false
      if (event.touches.length !== 1 || insideTagStrip(event.target)) { swipe.current = null; return }
      const touch = event.touches[0]
      if (touch) touchHandlers.current.swipeStartAt(touch.clientX, touch.clientY, touch.identifier)
    }
    const touchMove = (event: TouchEvent) => {
      const start = swipe.current
      if (!start || start.touchId === null) return
      const touch = findTouch(event.touches, start.touchId)
      if (touch && touchHandlers.current.swipeMoveTo(touch.clientX, touch.clientY)) {
        suppressTouchPointerUp.current = true
        event.preventDefault()
      }
    }
    const touchEnd = (event: TouchEvent) => {
      const start = swipe.current
      if (!start || start.touchId === null) return
      const touch = findTouch(event.changedTouches, start.touchId)
      if (touch) touchHandlers.current.swipeEndAt(touch.clientX)
      setTimeout(() => { suppressTouchPointerUp.current = false }, 0)
    }
    const touchCancel = () => {
      touchHandlers.current.swipeCancelAt()
      setTimeout(() => { suppressTouchPointerUp.current = false }, 0)
    }
    node.addEventListener('touchstart', touchStart, { passive: true })
    node.addEventListener('touchmove', touchMove, { passive: false })
    node.addEventListener('touchend', touchEnd, { passive: true })
    node.addEventListener('touchcancel', touchCancel, { passive: true })
    return () => {
      node.removeEventListener('touchstart', touchStart)
      node.removeEventListener('touchmove', touchMove)
      node.removeEventListener('touchend', touchEnd)
      node.removeEventListener('touchcancel', touchCancel)
    }
  }, [])

  const occurredLabel = formatEntryDate(entryDate) || <NowLabel/>
  const savedTitle = income ? 'Сохранённый доход' : 'Сохранённый расход'
  const faceOf = (record: EntryRecord): CardFace => {
    const data = inputFromExpense(record, bootstrap.currencies)
    return { kind: 'edit', title: savedTitle, date: formatEntryDate(data.occurredAt), amount: data.amount, currency: data.currency, record: kind }
  }
  // Доход записать нечем, пока нет ни одной открытой категории доходов: старый кэш или все скрыты. Тогда карточка —
  // просто «Новый расход»; уже включённый доход переключатель всё равно даёт вернуть.
  const canEarn = income || incomeCategories.some((category) => !category.archivedAt)
  const blankFace = (amount: string, currency: string): CardFace => ({ kind: 'new', title: income ? 'Новый доход' : 'Новый расход', date: <NowLabel/>, amount, currency, record: kind, switchable: canEarn })
  const liveFace: CardFace = current
    ? { kind: 'edit', title: savedTitle, date: occurredLabel, amount: form.amount, currency: form.currency, record: kind }
    : { ...blankFace(form.amount, form.currency), date: occurredLabel }
  const olderFace = flight ? flight.face : olderNeighbour ? faceOf(olderNeighbour) : null
  const newerFace = newerNeighbour ? faceOf(newerNeighbour)
    : currentIndex === 0 || jumpingNew ? blankFace(draft.current.amount, draft.current.amount ? draft.current.currency : defaultCurrency())
    : null
  // Плитки и теги у каждого свои (настройки → «Категории» и «Теги»); кто их не трогал, видит общую стартовую раскладку.
  const { categoryOrder, incomeCategoryOrder, expenseDebtHidden, incomeDebtHidden } = bootstrap.settings ?? {}
  const expenseTiles = entryTiles(categoryLayout(bootstrap.categories), categoryOrder, expenseDebtHidden)
  const incomeTiles = useMemo(() => entryTiles(incomeLayout(incomeCategories), incomeCategoryOrder, incomeDebtHidden),
    [incomeCategories, incomeCategoryOrder, incomeDebtHidden])
  const { shown: main, more: additional }: { shown: TileCategory[]; more: TileCategory[] } = income ? incomeTiles : expenseTiles
  const tagOrder = bootstrap.settings?.tagOrder
  // Ряд тегов перемеряет полосу, когда ему дают другие теги, поэтому пустой список — всегда один и тот же.
  const tags = bootstrap.tags ?? NO_TAGS
  // Блоки «Расхода» в порядке человека; заметку и теги можно убрать. Уже записанные у расхода заметка и теги от этого
  // не теряются.
  // Ждущий блок встаёт сам, когда ему есть что показать в этом пространстве (screen-blocks.ts).
  const entryReady = useMemo(() => readyBlocks('entry', bootstrap, today), [bootstrap, today])
  const entryBlocks = screenBlocks('entry', blocks, entryReady)
  // Плитки и теги раскладываются прямо на экране, в настройке; раскладка у каждого своя и живёт в аккаунте.
  const saveOrder = (patch: { categoryOrder: ScreenOrder } | { incomeCategoryOrder: ScreenOrder } | { tagOrder: ScreenOrder }) => {
    setBootstrap((data) => ({ ...data, settings: patchSettings(data.settings, patch) }))
    saveMemberSettings(userId, workspaceId, patch)
  }
  const online = useSyncExternalStore(subscribeOnline, readOnline) && available
  const selectedCategoryId = usableCategory(form.categoryId, kind, current)
  const dirty = current ? JSON.stringify(form) !== JSON.stringify(inputFromExpense(current, bootstrap.currencies)) : formHasContent(form)
  const save = saveButtonLabel({ amount: form.amount, currency: form.currency, categoryId: selectedCategoryId, editing: Boolean(current), dirty, currencies: bootstrap.currencies })
  const usedCurrencies = useMemo(() => [...new Set([usual, ...activeRecords.map((item) => item.currency)])], [activeRecords, usual])
  const cancelEdit = () => {
    if (!current) return
    const original = inputFromExpense(current, bootstrap.currencies)
    synced.current = { id: current.id, form: original, version: current.version }
    setForm(original)
  }
  useEffect(() => { onDraftDirtyChange(dirty) }, [dirty, onDraftDirtyChange])
  useEffect(() => () => onDraftDirtyChange(false), [onDraftDirtyChange])
  const previewFor = (direction: 'older' | 'newer'): LowerPreviewState | null => {
    const neighbour = direction === 'older' ? olderNeighbour : newerNeighbour
    if (direction === 'older' && !neighbour) return null
    if (neighbour) return { key: neighbour.id, categoryId: neighbour.categoryId, returnedOn: neighbour.returnedOn, tagIds: (neighbour as { tagIds?: string[] }).tagIds ?? [], note: neighbour.note ?? '', saveLabel: 'Сохранить', canSave: false, editing: true, record: kind }
    const blank = fitForm(draft.current, draftKind.current, kind)
    const blankCategoryId = usableCategory(blank.categoryId, kind, null)
    const blankSave = saveButtonLabel({ amount: blank.amount, currency: blank.currency, categoryId: blankCategoryId, editing: false, dirty: true, currencies: bootstrap.currencies })
    return { key: 'blank', categoryId: blankCategoryId, tagIds: blank.tagIds, note: blank.note, saveLabel: blankSave.label, canSave: blankSave.canSave, editing: false, record: kind }
  }
  const physicalKey = (event: KeyboardEvent) => {
    if(event.metaKey||event.ctrlKey||event.altKey)return
    if(document.querySelector('[aria-modal="true"]'))return
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement) return
    const value = /^\d$/.test(event.key) ? event.key : event.key === 'Backspace' ? '⌫' : event.key === '.' || event.key === ',' ? ',' : null
    if (!value) return
    event.preventDefault()
    key(value)
  }
  useEffect(()=>{
    if(!active||editing)return
    const handle=(event:KeyboardEvent)=>physicalKey(event)
    window.addEventListener('keydown',handle)
    return()=>window.removeEventListener('keydown',handle)
  },[active,editing,physicalKey])
  const publishTag = (tag: Tag) => setBootstrap((data) => ({ ...data, tags: [tag, ...(data.tags ?? []).filter((item) => item.id !== tag.id)] }))
  const saveRow = <div className="entry-save" inert={editing} data-flip-id="save"><button type="button" className={income ? 'primary income' : 'primary'} disabled={!save.canSave} onClick={submitExpense}>{save.label}</button>{current && <button type="button" className={`sheet-cancel${dirty ? '' : ' ghost'}`} disabled={!dirty} aria-hidden={!dirty} tabIndex={dirty ? undefined : -1} onClick={cancelEdit}>Отменить</button>}</div>
  // Неделя, «Сегодня» и «Как обычно» считаются при изменении данных, а не на каждую цифру и шаг свайпа, и только пока блок
  // стоит на экране. «Сегодня» следует за ключом дня и поясом: новый день приходит от приложения и перерисовывает экран.
  const totalsCurrency = bootstrap.settings?.analyticsCurrency || usual
  const hasWeek = entryReady.includes('week') && isShown(entryBlocks, 'week')
  const week = useMemo(() => hasWeek && !income ? weekLine(bootstrap, usual, today, timeZone, sharedMonth) : null,
    [hasWeek, income, bootstrap.expenses, bootstrap.incomes, bootstrap.categories, bootstrap.incomeCategories,
      bootstrap.goal, bootstrap.currencies, bootstrap.rates, usual, today, timeZone])
  // При смене месяца или удалении цели открытая шторка может лишиться расчёта.
  useEffect(() => {
    if (weekOpen && (!week || week.kind === 'income')) setWeekOpen(false)
  }, [weekOpen, week])
  const showsToday = !income && isShown(entryBlocks, 'today')
  const todaySpent = useMemo(() => showsToday ? todayTotal(bootstrap.expenses, today, timeZone, bootstrap.currencies, bootstrap.rates, totalsCurrency) : null,
    [showsToday, bootstrap.expenses, today, timeZone, bootstrap.currencies, bootstrap.rates, totalsCurrency])
  const showsUsual = !income && isShown(entryBlocks, 'usual')
  const usualSpending = useMemo(() => showsUsual ? usualExpenses(bootstrap.expenses, bootstrap.categories, bootstrap.tags ?? []) : NO_USUAL, [showsUsual, bootstrap.expenses, bootstrap.categories, bootstrap.tags])
  const usualEarning = useMemo(() => income ? usualIncomes(incomes, incomeCategories) : NO_USUAL, [income, incomes, incomeCategories])
  // «＋» запоминает место на всех пространствах. Пока цели нет, сама строка места не занимает.
  const order = entryBlocks.shown.map((block) => block.id).filter((id) => id !== 'week' || hasWeek)
  // Если ряд чипов скрыт, место для отметки в правке нужно ещё до смены категории.
  if (current && !order.includes('note')) {
    const tagsIndex = order.indexOf('tags')
    if (tagsIndex < 0) order.push('extras-return')
    else if (income) order[tagsIndex] = 'extras-return'
  }
  const incomeChips = useMemo(() => {
    const open = new Set(incomeCategories.filter((category) => !category.archivedAt).map((category) => category.id))
    return activeIncomes.some((item) => countsInTotals(item) && open.has(item.categoryId))
  }, [activeIncomes, incomeCategories])
  const layouts = useEntryLayout(entryRef, editing, order.join(), income, incomeChips,
    expenseTiles.shown.length + Number(!!expenseTiles.more.length), incomeTiles.shown.length + Number(!!incomeTiles.more.length))
  const { before, after } = income ? layouts.income : layouts.expense
  const usualItems = income ? usualEarning : usualSpending
  const pickUsual = (item: UsualExpense) => {
    tap(6)
    const decimals = bootstrap.currencies.find((currency) => currency.code === item.currency)?.decimals ?? 2
    setForm((value) => ({ ...value, amount: String(item.amountMinor / 10 ** decimals), currency: item.currency, categoryId: item.categoryId, tagIds: income ? [] : item.tagIds }))
  }
  const openWeek = () => {
    if (week?.kind === 'income') {
      if (onNewIncome) onNewIncome()
      else switchKind('income')
    } else setWeekOpen(true)
  }
  // Эти блоки одинаковы у любой записи. В превью свайпа и настройке экрана — неживые копии.
  const fixedBlock = (id: string, live = true) => id === 'week'
    ? week ? <WeekButton line={week} selected={form.currency} currencies={bootstrap.currencies} onOpen={live ? openWeek : undefined}/> : <div className="entry-week">Неделя до цели</div>
    : id === 'today' ? todaySpent && <TodayLine total={todaySpent}/>
    : id === 'usual' ? <UsualChips items={usualItems} categories={income ? incomeCategories : bootstrap.categories} tags={income ? NO_TAGS : tags} currencies={bootstrap.currencies} usualCurrency={defaultCurrency()} inert={!live} onPick={live ? pickUsual : undefined} income={income}/>
    : null
  // Заметка и теги могут стоять порознь, в любом порядке и по разные стороны клавиатуры.
  const firstExtras = [...before, ...after].find((unit) => unit.key.startsWith('extras'))
  const returnChip = (unit: EntryUnit, preview?: LowerPreviewState) => {
    if (unit !== firstExtras || !(preview ? preview.editing : current)) return null
    const { categoryId, returnedOn } = preview ?? form
    if (categoryId !== DEBT_CATEGORY.id) return null
    return <button type="button" role="switch" className={`tag-add extra-add loan-switch${returnedOn ? ' filled' : ''}`}
      aria-label="Вернули" aria-checked={Boolean(returnedOn)} tabIndex={preview ? -1 : undefined}
      onClick={preview ? undefined : () => setForm((value) => ({ ...value, returnedOn: value.returnedOn ? null : today }))}>
      <span>Вернули</span>
      {returnedOn && <time dateTime={returnedOn}>{formatShortDate(returnedOn, today)}</time>}
      <CheckIcon/>
    </button>
  }
  const liveUnit = (unit: EntryUnit) => unit.key === 'week' || unit.key === 'today' || unit.key === 'usual' ? <div key={unit.key}>{fixedBlock(unit.key)}</div>
    : unit.key === 'tiles' ? <CategoryTiles key="tiles" main={main} additional={additional} selectedId={selectedCategoryId}
      onPick={chooseCategory} onMore={() => setCategorySheet(true)}/>
    : <ExtrasRow key={unit.key} leading={returnChip(unit)} tags={tags} order={tagOrder} showNote={unit.ids.includes('note')} showTags={!income && unit.ids.includes('tags')} tagsFirst={unit.ids[0] === 'tags'} selected={form.tagIds} note={form.note} online={online} onChange={(tagIds) => setForm((value) => ({ ...value, tagIds }))} onNote={() => setNoteSheet(true)} onCreate={(name) => createTagOrReuse(workspaceId, name, TAG_COLORS[tags.length % TAG_COLORS.length] ?? null, publishTag)}/>
  // Превью нижней части рисует свою запись: улетающий доход — плитками доходов.
  const previewKind = swipePreview?.record ?? kind
  const previewTiles: { shown: TileCategory[]; more: TileCategory[] } = previewKind === 'income' ? incomeTiles : expenseTiles
  const previewUnit = (unit: EntryUnit) => unit.key === 'tiles'
    ? <CategoryTiles key="tiles" main={previewTiles.shown} additional={previewTiles.more}
        selectedId={swipePreview!.categoryId} inert/>
    : unit.key.startsWith('extras')
      ? <ExtrasRow key={unit.key} leading={returnChip(unit, swipePreview!)} tags={tags} order={tagOrder} showNote={unit.ids.includes('note')} showTags={previewKind !== 'income' && unit.ids.includes('tags')} tagsFirst={unit.ids[0] === 'tags'} selected={swipePreview!.tagIds} note={swipePreview!.note} inert onChange={noop} onNote={noop}/>
      : <div key={unit.key}>{fixedBlock(unit.key, false)}</div>
  return <section ref={sectionRef} className={`entry-view${current ? ' editing' : ''}${editing ? ' arranging' : ''}${income ? ' income' : ''}`} aria-label="Ввод суммы" onPointerDown={swipeStart} onPointerMove={swipeMove} onPointerUpCapture={swipeEnd} onPointerCancel={swipeCancel}>
    <div className="swipe-area" inert={editing}>
      <div className="entry-track" ref={trackRef}>
        {olderFace && <div className="entry-card aside older" aria-hidden="true"><EntryCard face={olderFace}/></div>}
        <div className="entry-card"><EntryCard face={liveFace} limitHit={limitHit} onDate={() => setDateSheet(true)} onCurrency={() => setCurrencySheet(true)} onKind={switchKind}/></div>
        {newerFace && <div className="entry-card aside newer" aria-hidden="true"><EntryCard face={newerFace}/></div>}
      </div>
    </div>
    <div ref={actionsRef} className="entry-actions" style={ENTRY_ACTIONS_HIDDEN} inert={!current || editing} aria-hidden={!current}>
      <button type="button" className="entry-new" disabled={!current || jumpingNew} onClick={() => void startNew()} aria-label={income ? 'Новый доход' : 'Новый расход'}>Новый</button>
      <button type="button" className="icon-danger entry-delete" disabled={!current || jumpingNew} onClick={remove} aria-label={income ? 'Удалить доход' : 'Удалить расход'}><TrashIcon/></button>
    </div>
    {editing
      ? <>{income
        ? <div className="entry-arrange"><EditBlock name="Плитки" shown live removable={false} className="arrange-tiles">
            <TilesArrange layout={incomeTiles} onChange={(incomeCategoryOrder) => saveOrder({ incomeCategoryOrder })}/>
          </EditBlock></div>
        : <EntryArrange blocks={entryBlocks} onBlocks={(next) => onScreensChange({ entryBlocks: toBlockLayout(next) })} tiles={expenseTiles} tags={tags} tagOrder={tagOrder} onOrder={saveOrder} fixedBody={(id) => fixedBlock(id, false)}/>}{saveRow}</>
      : <div className="entry-lower">
        <div ref={lowerLiveRef} className="entry-lower-live">
          <EntryRows rows={before} render={liveUnit}/>
          <Keypad onKey={key}/>
          <EntryRows rows={after} render={liveUnit}/>
          {saveRow}
        </div>
        {swipePreview && <div ref={lowerPreviewRef} className="entry-lower-preview" aria-hidden="true" inert>
          <EntryRows rows={before} render={previewUnit} preview/>
          <div className="keypad-space"/>
          <EntryRows rows={after} render={previewUnit} preview/>
          <div className="entry-save"><button type="button" className={previewKind === 'income' ? 'primary income' : 'primary'} tabIndex={-1} disabled={!swipePreview.canSave}>{swipePreview.saveLabel}</button>{swipePreview.editing && <button type="button" className="sheet-cancel ghost" tabIndex={-1} disabled aria-hidden>Отменить</button>}</div>
        </div>}
      </div>}
    {weekOpen && week && week.kind !== 'income' && <WeekSheet line={week} selected={form.currency} currencies={bootstrap.currencies} onClose={() => setWeekOpen(false)}/>}
    {dateSheet && <DateSheet value={entryDate} onClose={() => setDateSheet(false)} onPick={(value) => { setForm({ ...form, occurredAt: value }); setDateSheet(false) }}/>}
    {categorySheet && <CategorySheet categories={additional} selectedId={selectedCategoryId ?? undefined} onClose={() => setCategorySheet(false)} onPick={chooseCategory}/>}
    {noteSheet && <NoteSheet value={form.note} onClose={() => setNoteSheet(false)} onSave={(note) => { setForm({ ...form, note }); setNoteSheet(false) }}/>}
    {currencySheet && <CurrencySheet
      currencies={bootstrap.currencies}
      used={usedCurrencies}
      selected={form.currency}
      onClose={() => setCurrencySheet(false)}
      onSelect={(currency) => {
        setForm({ ...form, currency })
        if (!current) currencyChosen.current = true
        // Валюту нового расхода помнит аккаунт; доход её не сбивает — он начинается в валюте прошлого дохода.
        if (!income) {
          setBootstrap((data) => ({ ...data, settings: patchSettings(data.settings, { lastCurrency: currency }) }))
          saveMemberSettings(userId, workspaceId, { lastCurrency: currency })
        }
        setCurrencySheet(false)
      }}
    />}
    {toast && <Toast toast={toast} onDismiss={dismiss}/>}
    <p className="sr-only" role="status" aria-live="polite">{announcement}</p>
    {confirmation}
  </section>
})

// Режим «Настройка экрана» на «Расходе»: блоки стоят в рамках по порядку. ≡ в правом углу переставляет блок, «−» в левом
// убирает его (клавиатура и плитки только переставляются), убранные ждут внизу пунктиром. Клавиатура на время
// настройки свёрнута в плашку, а плитки и теги раскладываются прямо здесь.
export function EntryArrange({ blocks, onBlocks, tiles, tags, tagOrder, onOrder, fixedBody = () => null }: {
  blocks: Blocks; onBlocks: (next: Blocks) => void
  tiles: Layout<TileCategory>; tags: Tag[]; tagOrder?: ScreenOrder
  onOrder: (patch: { categoryOrder: ScreenOrder } | { tagOrder: ScreenOrder }) => void
  /** Как выглядят неделя, «Сегодня» и «Как обычно» — их показывает экран. */
  fixedBody?: (id: string) => React.ReactNode
}) {
  const drag = useDragOrder({ items: blocks.shown, onReorder: (ids) => onBlocks(reorderBlocks(blocks, ids)) })
  const body = (id: string) => id === 'keypad' ? <div className="keypad-plate"><KeypadIcon/><span>Клавиатура</span></div>
    : id === 'tiles' ? <TilesArrange layout={tiles} onChange={(order) => onOrder({ categoryOrder: order })}/>
    : id === 'tags' ? <TagsArrange tags={tags} order={tagOrder} onChange={(order) => onOrder({ tagOrder: order })}/>
    : id === 'note' ? <span className="tag-add extra-add">＋ Заметка</span>
    : fixedBody(id)
  return <div className="entry-arrange">
    <div ref={drag.listRef} className="arrange-list">{drag.shown.map((block) => <div key={block.id} data-drag-id={block.id} data-flip-id={block.id} className={`arrange-slot${drag.lifted === block.id ? ' lifted' : ''}`}>
      <EditBlock name={block.name} shown removable={!block.fixed} live={block.id === 'tiles' || block.id === 'tags'} className={`arrange-${block.id}`} onToggle={() => onBlocks(hideBlock(blocks, block.id))}
        move={blocks.shown.length > 1 ? { ...drag.handle(block.id), onKeyDown: (event) => drag.keyMove(event, block.id) } : undefined}>{body(block.id)}</EditBlock>
    </div>)}</div>
    {blocks.hidden.map((block) => <EditBlock key={block.id} name={block.name} hint={block.hint} shown={false} flipId={block.id} onToggle={() => onBlocks(showBlock(blocks, block.id))}/>)}
  </div>
}

// Плитки в настройке: плитку можно перетащить, «−» уносит её за «Ещё», «＋ Ещё» открывает то, что можно поставить обратно.
export function TilesArrange({ layout, onChange }: { layout: Layout<TileCategory>; onChange: (order: ScreenOrder) => void }) {
  const [more, setMore] = useState(false)
  const drag = useDragOrder({ items: layout.shown, axis: 'grid', onReorder: (ids) => onChange(toScreenOrder(reorderGroup(layout, 'shown', ids))) })
  return <div className="categories arranging">
    <div ref={drag.listRef} className="main-categories">
      {drag.shown.map((category) => <div key={category.id} data-drag-id={category.id} data-flip-id={`tile:${category.id}`} className={`tile-slot${drag.lifted === category.id ? ' lifted' : ''}`}>
        <button type="button" className={category.id === DEBT_CATEGORY.id ? 'tile-grab debt-tile' : 'tile-grab'} aria-label={`Переставить плитку «${category.name}»`} {...drag.handle(category.id)} onKeyDown={(event) => drag.keyMove(event, category.id)}><CategoryMark category={category}/><span>{category.name}</span></button>
        <RemoveBadge name={category.name} label={`Убрать «${category.name}» за «Ещё»`} onRemove={() => onChange(toScreenOrder(moveToMore(layout, category.id)))}/>
      </div>)}
      {layout.more.length > 0 && <button type="button" className="tile-more" data-flip-id="tile:more" onClick={() => { tap(4); setMore(true) }}><span className="edit-sign" aria-hidden="true"><SignIcon plus/></span><span>Ещё {layout.more.length}</span></button>}
    </div>
    {more && <MoreSheet title="За плиткой «Ещё»" items={layout.more.map((category) => ({ id: category.id, name: category.name, mark: <CategoryMark category={category}/> }))} onAdd={(id) => onChange(toScreenOrder(moveToShown(layout, id)))} onClose={() => setMore(false)}/>}
  </div>
}

// Теги в настройке — так же, как плитки: перетащить, «−» за «Ещё», «＋ Ещё» — вернуть.
export function TagsArrange({ tags, order, onChange }: { tags: Tag[]; order?: ScreenOrder; onChange: (order: ScreenOrder) => void }) {
  const layout = tagLayout(tags, order)
  const [more, setMore] = useState(false)
  const drag = useDragOrder({ items: layout.shown, axis: 'grid', onReorder: (ids) => onChange(toScreenOrder(reorderGroup(layout, 'shown', ids))) })
  return <div ref={drag.listRef} className="tag-strip arranging">
    {drag.shown.map((tag) => <span key={tag.id} data-drag-id={tag.id} data-flip-id={`tag:${tag.id}`} className={`tag-slot${drag.lifted === tag.id ? ' lifted' : ''}`} style={tagStyle(tag)}>
      <button type="button" className="tag-grab" aria-label={`Переставить тег «${tag.name}»`} {...drag.handle(tag.id)} onKeyDown={(event) => drag.keyMove(event, tag.id)}>{tag.name}</button>
      <button type="button" className="tag-remove" aria-label={`Убрать «${tag.name}» за «Ещё»`} onPointerDown={(event) => event.stopPropagation()} onClick={() => { tap(4); onChange(toScreenOrder(moveToMore(layout, tag.id))) }}><SignIcon/></button>
    </span>)}
    {layout.more.length > 0 ? <button type="button" className="tag-add extra-add" data-flip-id="tag:more" onClick={() => { tap(4); setMore(true) }}>＋ Ещё {layout.more.length}</button>
      : !tags.length && <span className="tag-add extra-add">Тегов пока нет</span>}
    {more && <MoreSheet title="Теги за «Ещё»" items={layout.more.map((tag) => ({ id: tag.id, name: tag.name, mark: <i className="tag-dot" style={tagStyle(tag)}/> }))} onAdd={(id) => onChange(toScreenOrder(moveToShown(layout, id)))} onClose={() => setMore(false)}/>}
  </div>
}
