import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { inMonth, monthName, shortMonth } from '../balance'
import { money } from '../format'
import type { Bootstrap } from '../format'
import {
  averageSpending, checkGoal, forOtherSpending, goalEstimate, goalReached, monthsList, obligatoryPlan,
  roundHundreds, sharedGoalFor, sharedMonth, spendingByCategory,
} from '../money-math'
import { categoryLayout, inOrder } from '../screen-order'
import type { Category, Goal } from '../types'
import { CategoryMark, CheckIcon, ConfirmSheetContent, SettingsRow, tap, useDialog } from '../ui'
import { formatAmountInput, localDateKey, workspaceCurrency } from '../utils'
import { deleteGoal, putGoal, WorkspaceApiError } from '../workspace-api'
import type { GoalChanges } from '../workspace-api'

type Months = ReturnType<typeof monthsList>
type Amount = Months[number]['goal']
const title = (month: string) => monthName(month)[0].toUpperCase() + monthName(month).slice(1)
const year = (month: string) => month.slice(0, 4)

function GoalCheck({ bootstrap, today, timeZone, months, amountMinor, compact }: {
  bootstrap: Bootstrap; today: string; timeZone: string; months: Months; amountMinor: number | null; compact: boolean
}) {
  const { results, reached, total } = checkGoal(amountMinor ?? 0, months)
  if (!total) {
    const current = today.slice(0, 7)
    const recorded = (bootstrap.incomes ?? []).filter((item) => !item.deletedAt).map((item) => localDateKey(item.occurredAt, timeZone).slice(0, 7))
    const onlyCurrent = recorded.length > 0 && recorded.every((month) => month === current)
    const missing = months.some((item) => item.closed)
    return <div className="place-history goal-check">
      <h3>Проверить пока не на чем</h3>
      <p className="place-hint">{missing ? 'Нет курсов за прошлые месяцы.'
        : onlyCurrent ? `Доходы есть только за ${monthName(current)}.` : 'Доходов за прошлые месяцы нет.'}</p>
    </div>
  }
  const top = Math.max(amountMinor ?? 0, ...results.map((item) => item.leftMinor), 1)
  const step = 10 ** Math.floor(Math.log10(top))
  const height = (value: number) => (compact ? 34 : 44) * value / (Math.ceil(top / step) * step)
  return <div className="place-history goal-check">
    <div className="goal-result">
      <h3>Прошлые месяцы</h3>
      <p className="place-hint" aria-live="polite">{amountMinor
        ? <>Вышло бы в <b>{reached} из {total}</b></>
        : 'Впишите сумму, чтобы проверить.'}</p>
    </div>
    <div className="balance-months" aria-hidden="true">
      {results.map((item) => <div key={item.month}>
        <span className="balance-bars">
          <i className={amountMinor && item.reached ? 'in' : 'out'} style={{ height: Math.max(3, height(item.leftMinor)) }}/>
          {amountMinor && <i className="goal-line" style={{ bottom: height(amountMinor) }}/>}
        </span>
        <small>{shortMonth(item.month)}</small>
        <span className="goal-mark">{amountMinor && item.reached && '✓'}</span>
      </div>)}
    </div>
  </div>
}

function GoalHistory({ months, currencies }: { months: Months; currencies: Bootstrap['currencies'] }) {
  const past = months.filter((item) => item.closed).reverse()
  return <div className="goal-history">
    {past.length ? <table aria-label="Прошлые месяцы">
      <thead><tr><th>Месяц</th><th>Отложили</th><th>Цель</th></tr></thead>
      <tbody>{past.map((item) => {
        const { month, goal, currency, recordedLeftMinor } = item
        return <tr key={month}>
          <th scope="row">{title(month)} <small>{year(month)}</small></th>
          <td><b>{recordedLeftMinor === null ? '—' : money(recordedLeftMinor, currency, currencies, false).replace(/^-/, '−')}</b>
            {goalReached(item) && <span className="goal-mark"> ✓</span>}</td>
          <td>{goal ? money(goal.amountMinor, goal.currency, currencies, goal.currency !== currency) : '—'}</td>
        </tr>
      })}</tbody>
    </table> : <p className="place-hint">Доходов за прошлые месяцы нет.</p>}
  </div>
}

const Pencil = () => <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
  <path d="M4 20l1-5L16 4a2.8 2.8 0 0 1 4 4L9 19zM14 6l4 4"/>
</svg>

// На iPhone клавиатура сокращает видимую часть экрана, но не высоту окна.
function useGoalKeyboard() {
  const [keyboard, setKeyboard] = useState(0)
  useLayoutEffect(() => {
    const viewport = window.visualViewport
    if (!viewport) return
    const measure = () => {
      const bottom = window.innerHeight - viewport.height - viewport.offsetTop
      setKeyboard(bottom > 80 ? bottom : 0)
    }
    measure()
    viewport.addEventListener('resize', measure)
    viewport.addEventListener('scroll', measure)
    return () => {
      viewport.removeEventListener('resize', measure)
      viewport.removeEventListener('scroll', measure)
    }
  }, [])
  return keyboard
}

type GoalSheetProps = {
  bootstrap: Bootstrap; setBootstrap: React.Dispatch<React.SetStateAction<Bootstrap>>; online: boolean
  today: string; timeZone: string; onClose: () => void
}

// В черновике только правки. Отсутствие ключа сохраняет прежнее значение, null возвращает общую сумму.
type Draft = Partial<Record<string, string | null>>
const shared = 'shared'
function amountMinor(value: string, scale: number) {
  const minor = Number(value) * scale
  return /^\d+$/.test(value) && Number.isSafeInteger(minor) && minor > 0 ? minor : null
}

function goalChanges(draft: Draft, scale: number) {
  const changes: GoalChanges = {}
  for (const [key, value] of Object.entries(draft)) {
    if (value === undefined) continue
    const minor = value === null ? null : amountMinor(value, scale)
    if (key === shared) {
      if (minor === null) return { invalid: key, changes: null }
      changes.amountMinor = minor
    } else {
      if (value !== null && minor === null) return { invalid: key, changes: null }
      changes.months ??= []
      changes.months.push({ month: key, amountMinor: minor })
    }
  }
  return { invalid: null, changes }
}

export function GoalSheet({ bootstrap, setBootstrap, online, today, timeZone, onClose }: GoalSheetProps) {
  const { currencies } = bootstrap
  const currency = workspaceCurrency(bootstrap)
  const scale = 10 ** (currencies.find((item) => item.code === currency)?.decimals ?? 2)
  const months = useMemo(() => monthsList(bootstrap, currency, today, timeZone, sharedMonth), [bootstrap, currency, today, timeZone])
  const upcoming = months.filter((item) => !item.closed)
  const current = upcoming[0]
  const saved = sharedGoalFor(current.month, bootstrap, currency, today)
  const [draft, setDraft] = useState<Draft>({})
  const [selection, setSelection] = useState<Set<string> | null>(null)
  const [choosing, setChoosing] = useState(false)
  const [firstHeight, setFirstHeight] = useState<number>()
  const [selected, setSelected] = useState<string | null>(null)
  const [history, setHistory] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | { closed: string }>('')
  const [prompt, setPrompt] = useState<{ action: 'remove' | 'exit'; height: number } | null>(null)
  const unitId = useId()
  const categoryButton = useRef<HTMLButtonElement>(null)
  const back = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const grid = useRef<HTMLDivElement>(null)
  const keyboard = useGoalKeyboard()
  // Первая шторка растёт на высоту клавиатуры, в планировщике на столько же сжимается сетка.
  // Для переходов запоминаем высоту без этой прибавки, даже если клавиатура ещё уходит.
  const extraHeight = saved ? 0 : keyboard
  const fixedHeight = prompt?.height ?? (saved ? undefined : firstHeight)
  // Отмеченные при открытии идут первыми. Во время выбора строки не переставляем.
  const ordered = useMemo(() => inOrder(categoryLayout(bootstrap.categories, bootstrap.settings?.categoryOrder))
    .sort((a, b) => Number(!!b.obligatory) - Number(!!a.obligatory)), [bootstrap.categories, bootstrap.settings?.categoryOrder])
  const categories = selection ? ordered.map((item) => ({ ...item, obligatory: selection.has(item.id) })) : ordered
  const marked = categories.filter((item) => item.obligatory)
  const spending = useMemo(() => spendingByCategory(bootstrap, currency, today, timeZone, sharedMonth), [bootstrap, currency, today, timeZone])
  const total = obligatoryPlan(current.month, spending, marked)
  const approximate = (amount: number) => `≈ ${money(roundHundreds(amount, scale), currency, currencies, false)}`
  const marksChanged = selection !== null && ordered.some((item) => selection.has(item.id) !== !!item.obligatory)
  const amountsChanged = Object.keys(draft).length > 0
  const dirty = amountsChanged || marksChanged
  const { changes, invalid } = goalChanges(draft, scale)
  if (changes && marksChanged) changes.obligatoryCategoryIds = marked.map((item) => item.id)
  const canSave = online && !busy && dirty && changes !== null
  const close = () => {
    if (busy) return
    if (prompt) setPrompt(null)
    else if (dirty) ask('exit')
    else onClose()
  }
  // Открытая шторка может пережить смену месяца. Неверную сумму сервер
  // никогда не получит, а её плитки уже нет, чтобы исправить ввод.
  useLayoutEffect(() => {
    if (!invalid || invalid === shared || invalid >= current.month) return
    setDraft((previous) => {
      const next = { ...previous }
      delete next[invalid]
      return next
    })
    if (selected === invalid) setSelected(null)
    setProblem({ closed: invalid })
  }, [invalid, current.month, selected])
  const dialogRef = useDialog(close, !busy, prompt)
  useEffect(() => { if (!online && prompt?.action === 'remove') setPrompt(null) }, [online, prompt])

  function ask(action: 'remove' | 'exit') {
    const form = dialogRef.current
    if (form) setPrompt({ action, height: form.offsetHeight - extraHeight })
  }

  const display = (amount: Amount) => amount ? money(amount.amountMinor, amount.currency, currencies, amount.currency !== currency) : '—'
  const initial = (amount: Amount) => amount?.currency === currency ? String(Math.round(amount.amountMinor / scale)) : ''
  const common = draft[shared] ?? initial(saved)
  const formatted = (value: string) => /^\d*$/.test(value) ? formatAmountInput(value) : value
  const commonText = draft[shared] === undefined ? display(saved) : formatted(common) || '—'
  const own = (item: Months[number]) => draft[item.month] === undefined ? item.own : draft[item.month] !== null
  const currentEdit = draft[own(current) ? current.month : shared]
  const editedMinor = currentEdit == null ? null : amountMinor(currentEdit, scale)
  const target = currentEdit == null ? (own(current) ? current.goal : saved) : editedMinor ? { amountMinor: editedMinor, currency } : null
  const remaining = forOtherSpending({ ...current, goal: target }, total)
  const month = upcoming.find((item) => item.month === selected)
  const editing = !saved || selected === shared || Boolean(month)
  const original = month && own(month) ? month.goal : saved
  const value = month && own(month) ? draft[month.month] ?? initial(month.goal) : common
  const estimate = month && goalEstimate(months, scale)

  function edit(next: string | null) {
    if (!online || busy) return
    const key = month?.month ?? shared
    const before = month ? (month.own ? initial(month.goal) : null) : initial(saved)
    const updated = { ...draft }
    if (next === before) delete updated[key]
    else updated[key] = next
    setDraft(updated)
    setProblem('')
  }

  function showCategories() {
    // У первой цели высота зависит от проверки под полем. Держим её до следующего ввода.
    if (!saved && dialogRef.current) setFirstHeight(dialogRef.current.offsetHeight - extraHeight)
    flushSync(() => setChoosing(true))
    back.current?.focus({ preventScroll: true })
  }

  function returnToGoal() {
    flushSync(() => setChoosing(false))
    categoryButton.current?.focus({ preventScroll: true })
  }

  function toggle(id: string) {
    tap(4)
    const ids = new Set(marked.map((item) => item.id))
    if (ids.has(id)) ids.delete(id)
    else ids.add(id)
    setSelection(ids)
    setProblem('')
  }

  function select(key: string) {
    // На iOS переводим фокус в поле в самом обработчике касания.
    flushSync(() => {
      setHistory(false)
      setChoosing(false)
      setSelected(key)
    })
    input.current?.focus({ preventScroll: true })
    input.current?.select()
  }

  useLayoutEffect(() => {
    const node = grid.current
    const tile = node?.querySelector<HTMLElement>('[aria-pressed="true"]')
    if (!node || !tile) return
    const reveal = () => {
      const bottom = tile.offsetTop + tile.offsetHeight
      if (tile.offsetTop < node.scrollTop) node.scrollTop = tile.offsetTop
      else if (bottom > node.scrollTop + node.clientHeight) node.scrollTop = bottom - node.clientHeight
    }
    reveal()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(reveal)
    observer.observe(node)
    return () => observer.disconnect()
  }, [selected, history, prompt, choosing])

  async function save(action: GoalChanges | 'remove') {
    if (!online || busy) return
    setBusy(true)
    setProblem('')
    try {
      const { categories, ...goal }: Goal & { categories?: Category[] } = action === 'remove'
        ? await deleteGoal(bootstrap.workspaceId, timeZone) : await putGoal(bootstrap.workspaceId, action, timeZone)
      setBootstrap((data) => ({ ...data, goal, categories: categories ?? data.categories }))
      onClose()
    } catch (error) {
      if (error instanceof WorkspaceApiError && error.code === 'SAVE_TIMEOUT') {
        setProblem(saved ? error.message : 'Нет ответа. Попробуйте ещё раз.')
      } else if (error instanceof WorkspaceApiError && error.code === 'GOAL_MONTH_CLOSED') {
        const closed = (error.details as { month: string } | undefined)?.month ?? current.month
        const remaining = { ...draft }
        delete remaining[closed]
        setDraft(remaining)
        if (selected === closed) setSelected(null)
        setProblem({ closed })
      } else {
        const message = action === 'remove' ? 'Не удалось убрать цель.'
          : amountsChanged ? 'Не удалось сохранить цель.' : 'Не удалось сохранить обязательные траты.'
        // До первой цели в шторке отведена одна строка, в сетке месяцев — две.
        setProblem(saved ? message + ' Попробуйте ещё раз.' : message)
      }
      setBusy(false)
    }
  }

  const confirmation = prompt?.action === 'remove'
    ? { title: 'Убрать цель?', message: `Свои суммы с текущего месяца исчезнут. Отметки ✓ у прошлых месяцев останутся.${dirty ? ' Правки не сохранятся.' : ''}`, confirmLabel: 'Убрать', danger: true }
    : { title: 'Выйти без сохранения?', message: 'Правки не сохранятся.', confirmLabel: 'Выйти', danger: true }
  const closed = typeof problem === 'string' || invalid ? null : problem.closed
  const targetKey = closed ?? (online ? invalid : null)
  const jump = targetKey && (targetKey === shared || upcoming.some((item) => item.month === targetKey))
  const failure = typeof problem === 'string' ? problem : closed ? `${title(closed)} уже закончился.` : ''
  const notice = failure || (!online ? (choosing ? 'Без сети категории не меняются' : 'Без сети цель не меняется.')
    : invalid && invalid !== shared ? `${title(invalid)} · нужна целая сумма больше нуля`
    : invalid ? 'Укажите целую сумму больше нуля.'
    : !choosing && editing && original && original.currency !== currency ? `Сейчас цель — ${display(original)}. Нет курса для пересчёта в ${currency}.` : '')
  const fieldLabel = month ? `Только на ${monthName(month.month)} ${year(month.month)}` : 'Откладывать каждый месяц'
  const field = <label>{fieldLabel}
    <span className="place-amount">
      <input ref={input} aria-label={fieldLabel} aria-describedby={unitId} inputMode="numeric" autoComplete="off" placeholder="0" readOnly={!online} disabled={busy}
        autoFocus={!saved && online && !firstHeight} data-dialog-initial-focus={!saved && online && !firstHeight || undefined}
        onFocus={() => setFirstHeight(undefined)} value={formatted(value)}
        aria-invalid={invalid === (month?.month ?? shared) || (Boolean(value) && !amountMinor(value, scale))}
        onChange={(event) => edit(event.target.value.replace(/\s/g, '').replace(/^0+(?=\d+$)/, ''))}/>
      <small id={unitId}>{currency}</small>
    </span>
  </label>
  const check = <GoalCheck bootstrap={bootstrap} today={today} timeZone={timeZone} months={months}
    amountMinor={amountMinor(common, scale)} compact={Boolean(saved)}/>

  return <div className="sheet-backdrop goal-backdrop" onMouseDown={close}>
    <form ref={dialogRef as React.Ref<HTMLFormElement>} aria-modal="true" role={prompt ? 'alertdialog' : 'dialog'}
      aria-labelledby={prompt ? 'confirm-title' : 'goal-title'} aria-describedby={prompt ? 'confirm-message' : undefined}
      style={{ '--goal-keyboard': `${keyboard}px`, height: fixedHeight === undefined ? undefined : fixedHeight + extraHeight } as React.CSSProperties}
      className={prompt ? 'bottom-sheet confirm-sheet' : `bottom-sheet editor place-sheet goal-sheet${saved ? ' goal-planner' : ''}${keyboard ? ' typing' : ''}`}
      onMouseDown={(event) => event.stopPropagation()}
      onSubmit={(event) => { event.preventDefault(); if (!prompt && canSave) void save(changes) }}>
      {prompt ? <ConfirmSheetContent options={confirmation} onResult={(result) => {
        setPrompt(null)
        if (result === 'confirm') {
          if (prompt.action === 'remove') void save('remove')
          else onClose()
        }
      }}/> : <>
        <div className="sheet-handle"/>
        <div className="sheet-title">
          {choosing && <button type="button" className="sheet-cancel" disabled={busy} ref={back} onClick={returnToGoal}>
            <span aria-hidden="true">‹ </span>К цели
          </button>}
          <h2 id="goal-title">{choosing ? 'Обязательные траты' : 'Цель месяца'}</h2>
          <button type="button" className="icon-button" aria-label="Закрыть" disabled={busy} onClick={close}>×</button>
        </div>
        {saved && !choosing && <div className="analytics-period" role="group" aria-label="Цель месяца">
          <button type="button" className={!history ? 'selected' : ''} aria-pressed={!history} onClick={() => setHistory(false)}>Цели</button>
          <button type="button" className={history ? 'selected' : ''} aria-pressed={history} onClick={() => setHistory(true)}>Прошлые месяцы</button>
        </div>}
        {choosing ? <>
          <div className="category-scroll category-list obligatory-list">
            {categories.map((category) => {
              const average = averageSpending(current.month, spending.get(category.id))
              return <button key={category.id} type="button" className="drag-row" role="checkbox" aria-checked={!!category.obligatory}
                disabled={!online || busy} onClick={() => toggle(category.id)}>
                <CategoryMark category={category}/>
                <span className="category-name">{category.name}</span>
                <small>{average == null ? '—' : approximate(average)}</small>
                <span className="obligatory-check">{category.obligatory && <CheckIcon/>}</span>
              </button>
            })}
            {!categories.length && <p className="sheet-copy">Категорий пока нет.</p>}
          </div>
          <p className="place-hint" aria-live="polite">{total === null ? 'Не хватает курсов для расчёта.' : <><b>{approximate(total)}</b> в месяц.
            {remaining !== null && <> На остальное остаётся <b>{approximate(remaining)}</b>.</>}</>}</p>
        </> : !saved ? <>{field}{check}</> : history ? <GoalHistory months={months} currencies={currencies}/> : <>
          <div className="goal-spot">
            {editing ? field : <>
              <span>Пока отложили в {inMonth(current.month)}</span>
              <strong>{current.recordedLeftMinor === null ? '—' : <>{money(current.recordedLeftMinor, currency, currencies, false)} <small>{currency}</small></>}</strong>
            </>}
          </div>
          <div ref={grid} className="goal-grid" role="group" aria-label="По месяцам">
            <button type="button" className="major" aria-pressed={selected === shared} disabled={busy} onClick={() => select(shared)}>
              <span>Каждый месяц<Pencil/></span><b>{commonText}</b>
            </button>
            {upcoming.map((item, index) => {
              const { month: key, goal } = item
              const custom = own(item)
              const edited = draft[key]
              const amount = !custom ? commonText : edited == null ? display(goal) : formatted(edited) || '—'
              const showYear = !index || key.endsWith('-01') || year(key) !== year(current.month)
              return <button key={key} type="button" className={`${index ? '' : 'major'}${custom ? ' own' : ''}`}
                aria-label={`${title(key)} ${year(key)}, ${custom ? 'своя цель' : 'общая цель'} ${amount}`}
                aria-pressed={selected === key} disabled={busy} onClick={() => select(key)}>
                <span>{title(key)}{showYear && (index ? <small> {year(key)}</small> : ` ${year(key)}`)}{!index && <Pencil/>}</span>
                {(!index || custom || (selected === shared && draft[shared] !== undefined)) && <b>{amount}</b>}
              </button>
            })}
          </div>
          <div className="goal-advice">
            {selected === shared && check}
            {month && <>
              {estimate && <p className="place-hint">В среднем оставалось <b>{money(estimate.averageMinor, currency, currencies, false)}</b>, больше всего — <b>{money(estimate.bestMinor, currency, currencies, false)}</b> в {inMonth(estimate.month)}.</p>}
              {own(month) && <button type="button" className="sheet-cancel" disabled={!online || busy} onClick={() => edit(null)}>
                Как в остальные месяцы — {commonText}
              </button>}
            </>}
          </div>
        </>}
        {!choosing && !history && <div className="settings-rows">
          <SettingsRow ref={categoryButton} label="Обязательные траты" disabled={busy} onClick={showCategories}
            value={!marked.length ? 'не отмечены' : total === null ? '—' : approximate(total)}/>
        </div>}
        <div className="goal-actions">
          <p className="place-error" role={notice ? 'alert' : undefined}>{jump
            ? <button type="button" className="goal-jump" onClick={() => select(targetKey)}>{notice}</button>
            : notice}</p>
          <button className="primary" disabled={!canSave}>{busy ? 'Сохраняем…' : 'Сохранить'}</button>
          {saved && <div className="goal-remove">
            {!history && !choosing && <button type="button" className="danger-link" disabled={!online || busy} onClick={() => ask('remove')}>Убрать цель</button>}
          </div>}
        </div>
      </>}
    </form>
  </div>
}
