import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { formatShortDate, money } from '../format'
import { loansOf, type Loan } from '../loans'
import type { Currency, Expense, WorkspaceBootstrap } from '../types'
import { CheckIcon, ChevronIcon, GlideSlot, ListSheet, Toast, keepLeaving, tap, useToast } from '../ui'
import { localDateKey } from '../utils'
import { submitExpenseOperation, WorkspaceApiError } from '../workspace-api'

type Props = {
  userId: string; bootstrap: WorkspaceBootstrap; today: string; timeZone: string; small: boolean
  setBootstrap: React.Dispatch<React.SetStateAction<WorkspaceBootstrap>>
  refreshPending?: () => void
}

// У уходящей строки остаётся своё место, пока GlideSlot по кадрам уменьшает высоту до нуля.
function Rows<T extends { key: string }>({ items, render }: { items: T[]; render: (item: T) => React.ReactNode }) {
  const previous = useRef<string[]>([])
  const mounted = useRef(false)
  const byKey = new Map(items.map((item) => [item.key, item]))
  const order = keepLeaving(previous.current, [...byKey.keys()])
  useLayoutEffect(() => { previous.current = order; mounted.current = true })
  return <>{order.map((key) => {
    const item = byKey.get(key)
    return <GlideSlot key={key} view={item === undefined ? null : 'shown'} appear={mounted.current} className="loan-slot">
      {item && render(item)}
    </GlideSlot>
  })}</>
}

function totals(group: Map<string, number>, label: string, currencies: Currency[]) {
  const items = [...group].filter(([, value]) => value > 0).sort(([a], [b]) => a.localeCompare(b))
    .map(([unit, value]) => ({ key: label + unit, label, amount: money(value, unit, currencies) }))
  return { items, text: items.length ? label + ' ' + items.map(({ amount }) => amount).join(', ') : '' }
}

export function LoansCard({ bootstrap, userId, today, timeZone, small, setBootstrap, refreshPending }: Props) {
  const { expenses, incomes, workspaceId, currencies } = bootstrap
  const { open, returned, lent, borrowed } = useMemo(() => loansOf({ expenses, incomes }), [expenses, incomes])
  const [sheet, setSheet] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const { toast, notify, dismiss } = useToast()
  const count = open.length + returned.length
  useLayoutEffect(() => { if (small || !count) setSheet(false) }, [small, count])

  const change = async (loan: Loan, returnedOn: string | null) => {
    const { record, borrowed } = loan
    dismiss()
    const next = { ...record, returnedOn, version: record.version + 1, updatedAt: new Date().toISOString() }
    const key = borrowed ? 'incomes' : 'expenses'
    const apply = (saved: Expense) => setBootstrap((data) => {
      if (data.workspaceId !== workspaceId) return data
      const list = data[key] ?? []
      return { ...data, [key]: list.map((item) => item.id === record.id && item.version === record.version ? saved : item) }
    })
    tap(6)
    setBusy(loan.key)
    try {
      const result = await submitExpenseOperation(userId, workspaceId, borrowed ? 'updateIncome' : 'updateExpense', next)
      if (result?.status === 'conflict') {
        if (result.current) apply(result.current)
        notify('Запись уже изменили. Откройте «Не отправлено».', undefined, true)
        return
      }
      const saved = result?.expense ?? result?.income ?? { ...next, pending: true }
      apply(saved)
      if (returnedOn) notify('Займ возвращён', {
        label: 'Отменить', run: () => void change({ ...loan, record: saved }, null),
      })
    } catch (error) {
      notify(error instanceof WorkspaceApiError ? error.message : 'Не удалось изменить отметку.', undefined, true)
    } finally {
      setBusy(null)
      refreshPending?.()
    }
  }

  const sides = [totals(lent, 'вам должны', currencies), totals(borrowed, 'вы должны', currencies)]
  const summary = sides.map(({ text }) => text).filter(Boolean).join(' · ')
  const empty = returned.length ? 'Все займы возвращены' : 'Займов пока нет'
  const row = (loan: Loan) => {
    const { record, key, borrowed } = loan
    const day = localDateKey(record.occurredAt, timeZone)
    const action = record.returnedOn ? 'Не вернули' : borrowed ? 'Вернул' : 'Вернули'
    return <div className="loan-row" data-id={record.id} aria-busy={busy === key}>
      <div className="loan-details">
        <b>{record.note || 'Займ'}</b>
        <small>{borrowed ? 'взял' : 'дал'} · <time dateTime={day}>{formatShortDate(day, today)}</time>
          {record.returnedOn && <> · вернули <time dateTime={record.returnedOn}>{formatShortDate(record.returnedOn, today)}</time></>}
        </small>
      </div>
      <strong>{money(record.amountMinor, record.currency, currencies)}</strong>
      <button type="button" className="loan-action" aria-label={action} disabled={busy !== null}
        onClick={() => void change(loan, record.returnedOn ? null : today)}>
        {record.returnedOn
          ? <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>
          : <CheckIcon/>}
      </button>
    </div>
  }

  const message = toast && <Toast toast={toast} onDismiss={dismiss}/>
  return <>
    <div className={`chart-card loans-card${small ? ' small' : ''}`}>
      <h2>Займы</h2>
      {small ? <>
        <Rows items={sides.flatMap(({ items }) => items)} render={({ label, amount }) => <div className="loan-total"><span>{label}</span> <b>{amount}</b></div>}/>
        <GlideSlot className="loan-slot" view={summary ? null : 'empty'}><p className="mini-empty">{empty}</p></GlideSlot>
      </> : <>
        <p className="loan-summary">{summary || empty}</p>
        <div className="loan-preview"><Rows items={open.slice(0, 3)} render={row}/></div>
        <GlideSlot className="loan-slot" view={count ? 'all' : null}>
          <button className="loans-all" type="button" aria-haspopup="dialog" onClick={() => { dismiss(); setSheet(true) }}>
            Все займы · {count}<ChevronIcon/>
          </button>
        </GlideSlot>
      </>}
    </div>
    {sheet ? <ListSheet title="Все займы" onClose={() => setSheet(false)}>
      <div className="sheet-body loan-list">
        <Rows items={open} render={row}/>
        <GlideSlot className="loan-slot" view={returned.length ? 'returned' : null}><h3>Вернули</h3></GlideSlot>
        <Rows items={returned} render={row}/>
      </div>
      {message}
    </ListSheet> : message}
  </>
}
