import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { monthName, shortMonth } from '../balance'
import { money } from '../format'
import type { Bootstrap } from '../format'
import { checkGoal, goalEstimate, goalReached, monthsList, sharedGoalFor } from '../money-math'
import { SettingsRow, useConfirm, useDialog } from '../ui'
import { formatAmountInput, localDateKey, workspaceCurrency } from '../utils'
import { deleteGoal, putGoal, putGoalMonth, WorkspaceApiError } from '../workspace-api'

type Months = ReturnType<typeof monthsList>

function GoalCheck({ bootstrap, today, timeZone, months, amountMinor }: {
  bootstrap: Bootstrap; today: string; timeZone: string; months: Months; amountMinor: number | null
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
  const height = (value: number) => 44 * value / (Math.ceil(top / step) * step)
  return <div className="place-history goal-check">
    <h3>Прошлые месяцы</h3>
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
    <p className="place-hint" aria-live="polite">{amountMinor
      ? <>Вышло бы в <b>{reached} из {total}</b></>
      : 'Впишите сумму, чтобы проверить.'}</p>
  </div>
}

function GoalList({ months, currencies, onSelect }: {
  months: Months; currencies: Bootstrap['currencies']; onSelect: (month: string) => void
}) {
  const list = useRef<HTMLDivElement>(null)
  const current = months.findIndex((item) => !item.closed)
  // При открытии видны два прошлых месяца и четыре следующих. Правка не сбрасывает прокрутку.
  useLayoutEffect(() => {
    const node = list.current
    const first = node?.children[Math.max(0, current - 2)]
    if (node && first instanceof HTMLElement) node.scrollTop = first.offsetTop
  }, [current])

  return <div className="place-history goal-check goal-months">
    <div className="goal-months-header"><h3 id="goal-months-title">По месяцам</h3><span>цель</span><span>отложили</span></div>
    <div ref={list} role="group" aria-labelledby="goal-months-title">
      {months.map((item, index) => {
        const { month, closed, currency, goal, recordedLeftMinor, own } = item
        const name = monthName(month)
        const year = month.slice(0, 4)
        const showYear = index === 0 || month.endsWith('-01')
        const amount = goal ? money(goal.amountMinor, goal.currency, currencies, goal.currency !== currency) : '—'
        const left = recordedLeftMinor === null ? '—' : money(recordedLeftMinor, currency, currencies, false)
        return <SettingsRow key={month} label={<>
          <span>{name[0].toUpperCase() + name.slice(1)}
            {showYear && <span className="goal-month-year"> {year}</span>}
            <span className="sr-only">{!showYear && ` ${year}`}, {own ? 'своя цель' : 'цель'}</span>
          </span>
          <span className="goal-month-amount">{own ? <strong>{amount}</strong> : amount}</span>
        </>} value={closed ? <b>{left}{goalReached(item) && <span className="goal-mark"> ✓</span>}</b>
          : index === current ? `пока ${left}` : undefined}
          onClick={closed ? undefined : () => onSelect(month)}/>
      })}
    </div>
  </div>
}

const inMonth = (month: string) => ['январе', 'феврале', 'марте', 'апреле', 'мае', 'июне', 'июле', 'августе', 'сентябре', 'октябре', 'ноябре', 'декабре'][Number(month.slice(5)) - 1]

type GoalSheetProps = {
  bootstrap: Bootstrap; setBootstrap: React.Dispatch<React.SetStateAction<Bootstrap>>; online: boolean
  today: string; timeZone: string; onClose: () => void
}

export function GoalSheet(props: GoalSheetProps) {
  const { bootstrap, today, timeZone } = props
  const [month, setMonth] = useState<string | null>(null)
  const months = useMemo(() => monthsList(bootstrap, workspaceCurrency(bootstrap), today, timeZone), [bootstrap, today, timeZone])
  const selected = months.find((item) => item.month === month)
  return <>
    <GoalEditor {...props} months={months}>
      <GoalList months={months} currencies={bootstrap.currencies} onSelect={setMonth}/>
    </GoalEditor>
    {selected && <GoalEditor {...props} months={months} selected={selected} onClose={() => setMonth(null)}/>}
  </>
}

function GoalEditor({ bootstrap, setBootstrap, online, today, timeZone, onClose, months, selected, children }: GoalSheetProps & {
  months: Months; selected?: Months[number]; children?: React.ReactNode
}) {
  const currency = workspaceCurrency(bootstrap)
  const scale = 10 ** (bootstrap.currencies.find((item) => item.code === currency)?.decimals ?? 2)
  const month = selected?.month
  const shared = sharedGoalFor(month ?? today.slice(0, 7), bootstrap, currency, today)
  const saved = selected ? selected.goal : shared
  const titleId = month ? 'goal-month-title' : 'goal-title'
  const estimate = month && goalEstimate(months, scale)
  const [draft, setDraft] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const dialogRef = useDialog(onClose, !busy)
  const { confirm, confirmation, dismiss } = useConfirm()
  useEffect(() => { if (!online) dismiss() }, [online, dismiss])
  const initial = saved?.currency === currency ? String(Math.round(saved.amountMinor / scale)) : ''
  const value = draft ?? initial
  const showList = !month && saved !== null && value === initial
  const minor = Number(value) * scale
  const valid = /^\d+$/.test(value) && Number.isSafeInteger(minor) && minor > 0
  const invalid = Boolean(value) && !valid
  const save = async (action: 'save' | 'remove' | 'reset') => {
    if (!online || busy || (action === 'save' && !valid)) return
    const remove = action === 'remove'
    if (remove && !await confirm({ title: 'Убрать цель?', message: 'Отметки ✓ у прошлых месяцев останутся.', confirmLabel: 'Убрать', danger: true })) return
    setBusy(true)
    setProblem('')
    try {
      const goal = month ? await putGoalMonth(bootstrap.workspaceId, month, action === 'reset' ? null : minor, timeZone)
        : remove ? await deleteGoal(bootstrap.workspaceId, timeZone) : await putGoal(bootstrap.workspaceId, minor, timeZone)
      setBootstrap((data) => ({ ...data, goal }))
      onClose()
    } catch (error) {
      setProblem(error instanceof WorkspaceApiError && error.code === 'GOAL_MONTH_CLOSED' ? 'Этот месяц уже закончился.'
        : remove ? 'Не удалось убрать цель. Попробуйте ещё раз.' : 'Не удалось сохранить цель. Попробуйте ещё раз.')
      setBusy(false)
    }
  }

  const preview = <>
    {((!month && !saved) || invalid) && <p className="place-error" style={{ visibility: invalid ? 'visible' : 'hidden' }}>Укажите целую сумму больше нуля.</p>}
    {showList ? children : !month && <GoalCheck bootstrap={bootstrap} today={today} timeZone={timeZone} months={months} amountMinor={valid ? minor : null}/>}
  </>

  return <><div className="sheet-backdrop" onMouseDown={() => { if (!busy) onClose() }}>
    <form ref={dialogRef as React.Ref<HTMLFormElement>} className="bottom-sheet editor place-sheet goal-sheet"
      role="dialog" aria-modal="true" aria-labelledby={titleId} onMouseDown={(event) => event.stopPropagation()}
      onSubmit={(event) => { event.preventDefault(); void save('save') }}>
      <div className="sheet-handle"/>
      <div className="sheet-title"><h2 id={titleId}>{month ? `Цель на ${monthName(month)}` : 'Цель месяца'}</h2><button type="button" className="icon-button" aria-label="Закрыть" disabled={busy} onClick={onClose}>×</button></div>
      {month && <p className="sheet-copy">Только на {monthName(month)} {month.slice(0, 4)}.</p>}
      {saved && saved.currency !== currency && <p className="sheet-copy">Сейчас цель — {money(saved.amountMinor, saved.currency, bootstrap.currencies)}. Нет курса для пересчёта в {currency}.</p>}
      <label>{month ? `Отложить в ${inMonth(month)}` : 'Откладывать каждый месяц'}<span className="place-amount">
        <input inputMode="numeric" autoComplete="off" placeholder="0" disabled={busy} data-dialog-initial-focus={Boolean(month) || !saved || undefined}
          value={/^\d*$/.test(value) ? formatAmountInput(value) : value} aria-invalid={invalid}
          onChange={(event) => { setDraft(event.target.value.replace(/\s/g, '')); setProblem('') }}/>
        <small aria-hidden="true">{currency}</small>
      </span></label>
      {!month && saved ? <div className="goal-preview">{preview}</div> : preview}
      {estimate && <p className="place-hint">В среднем оставалось <b>{money(estimate.averageMinor, currency, bootstrap.currencies, false)}</b>, больше всего — <b>{money(estimate.bestMinor, currency, bootstrap.currencies, false)}</b> в {inMonth(estimate.month)}.</p>}
      {!online && <p className="sheet-copy place-offline">Без сети цель не меняется.</p>}
      {problem && <p className="place-error" role="alert">{problem}</p>}
      <button className="primary" disabled={!online || busy || !valid}>{busy ? 'Сохраняем…' : 'Сохранить'}</button>
      {selected?.own && shared && <button type="button" className="sheet-cancel" disabled={!online || busy} onClick={() => void save('reset')}>
        Как в остальные месяцы — {money(shared.amountMinor, shared.currency, bootstrap.currencies, shared.currency !== currency)}
      </button>}
      {!month && saved && <button type="button" className="danger-link" disabled={!online || busy} onClick={() => void save('remove')}>Убрать цель</button>}
    </form>
  </div>{confirmation}</>
}
