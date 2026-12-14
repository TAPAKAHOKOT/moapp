import { useEffect, useMemo, useState } from 'react'
import { monthName, shortMonth } from '../balance'
import { money } from '../format'
import type { Bootstrap } from '../format'
import { checkGoal, goalFor, goalMonths } from '../money-math'
import { useConfirm, useDialog } from '../ui'
import { formatAmountInput, localDateKey, workspaceCurrency } from '../utils'
import { deleteGoal, putGoal } from '../workspace-api'

const when = ['январе', 'феврале', 'марте', 'апреле', 'мае', 'июне', 'июле', 'августе', 'сентябре', 'октябре', 'ноябре', 'декабре']

function GoalCheck({ bootstrap, today, timeZone, amountMinor }: {
  bootstrap: Bootstrap; today: string; timeZone: string; amountMinor: number | null
}) {
  const currency = workspaceCurrency(bootstrap)
  const months = useMemo(() => goalMonths(bootstrap, currency, today, timeZone), [bootstrap, currency, today, timeZone])
  const { results, reached, total } = checkGoal(amountMinor ?? 0, months)
  if (!total) {
    const current = today.slice(0, 7)
    const recorded = (bootstrap.incomes ?? []).filter((item) => !item.deletedAt).map((item) => localDateKey(item.occurredAt, timeZone).slice(0, 7))
    const onlyCurrent = recorded.length > 0 && recorded.every((month) => month === current)
    const missing = recorded.some((month) => month >= months[0].month && month < current)
    return <div className="place-history goal-check">
      <h3>Проверить пока не на чем</h3>
      {missing ? <p className="place-hint">Не хватает курсов валют за прошлые месяцы.</p>
        : <p className="place-hint">{onlyCurrent && `Доходы записаны только за ${monthName(current)}. `}Прошлые месяцы можно внести на «Расходе»: «Доход» и дата над суммой.</p>}
    </div>
  }
  const top = Math.max(amountMinor ?? 0, ...results.map((item) => item.leftMinor), 1)
  const step = 10 ** Math.floor(Math.log10(top))
  const height = (value: number) => 44 * value / (Math.ceil(top / step) * step)
  const missed = results.filter((item) => !item.reached).map(({ month, leftMinor }) => {
    const amount = money(leftMinor, currency, bootstrap.currencies, false).replace('-', '−')
    return `${when[Number(month.slice(5)) - 1]} (${amount})`
  })
  return <div className="place-history goal-check">
    <h3>Как было бы в прошлые месяцы</h3>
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
      ? <>Вышло бы в <b>{reached} из {total}</b>.{missed.length > 0 && ` Не вышло в ${new Intl.ListFormat('ru').format(missed)}.`}</>
      : 'Впишите сумму, чтобы проверить цель.'}</p>
  </div>
}

export function GoalSheet({ bootstrap, setBootstrap, online, today, timeZone, onClose }: {
  bootstrap: Bootstrap; setBootstrap: React.Dispatch<React.SetStateAction<Bootstrap>>; online: boolean
  today: string; timeZone: string; onClose: () => void
}) {
  const currency = workspaceCurrency(bootstrap)
  const scale = 10 ** (bootstrap.currencies.find((item) => item.code === currency)?.decimals ?? 2)
  const saved = goalFor(today.slice(0, 7), bootstrap, currency, today)
  const [draft, setDraft] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const dialogRef = useDialog(onClose, !busy)
  const { confirm, confirmation, dismiss } = useConfirm()
  useEffect(() => { if (!online) dismiss() }, [online, dismiss])
  const value = draft ?? (saved?.currency === currency ? String(Math.round(saved.amountMinor / scale)) : '')
  const minor = Number(value) * scale
  const valid = /^\d+$/.test(value) && Number.isSafeInteger(minor) && minor > 0
  const save = async (remove: boolean) => {
    if (!online || busy || (!remove && !valid)) return
    if (remove && !await confirm({ title: 'Убрать цель?', message: 'Отметки ✓ у прошлых месяцев останутся.', confirmLabel: 'Убрать', danger: true })) return
    setBusy(true)
    setProblem('')
    try {
      const goal = remove ? await deleteGoal(bootstrap.workspaceId, timeZone) : await putGoal(bootstrap.workspaceId, minor, timeZone)
      setBootstrap((data) => ({ ...data, goal }))
      onClose()
    } catch {
      setProblem(remove ? 'Не удалось убрать цель. Попробуйте ещё раз.' : 'Не удалось сохранить цель. Попробуйте ещё раз.')
      setBusy(false)
    }
  }

  return <><div className="sheet-backdrop" onMouseDown={() => { if (!busy) onClose() }}>
    <form ref={dialogRef as React.Ref<HTMLFormElement>} className="bottom-sheet editor place-sheet goal-sheet"
      role="dialog" aria-modal="true" aria-labelledby="goal-title" onMouseDown={(event) => event.stopPropagation()}
      onSubmit={(event) => { event.preventDefault(); void save(false) }}>
      <div className="sheet-handle"/>
      <div className="sheet-title"><h2 id="goal-title">Цель месяца</h2><button type="button" className="icon-button" aria-label="Закрыть" disabled={busy} onClick={onClose}>×</button></div>
      <p className="sheet-copy">Отложено — это то, что осталось: доход минус все траты. Цель общая: её видят и меняют все участники.</p>
      {saved && saved.currency !== currency && <p className="sheet-copy">Сейчас цель — {money(saved.amountMinor, saved.currency, bootstrap.currencies)}. Нет курса для пересчёта в {currency}.</p>}
      <label>Откладывать каждый месяц<span className="place-amount">
        <input inputMode="numeric" autoComplete="off" placeholder="0" disabled={busy} data-dialog-initial-focus={!saved || undefined}
          value={/^\d*$/.test(value) ? formatAmountInput(value) : value} aria-invalid={Boolean(value) && !valid}
          onChange={(event) => { setDraft(event.target.value.replace(/\s/g, '')); setProblem('') }}/>
        <small aria-hidden="true">{currency}</small>
      </span></label>
      <p className="place-error" style={{ visibility: value && !valid ? 'visible' : 'hidden' }}>Укажите целую сумму больше нуля.</p>
      <GoalCheck bootstrap={bootstrap} today={today} timeZone={timeZone} amountMinor={valid ? minor : null}/>
      {!online && <p className="sheet-copy place-offline">Без сети цель не меняется.</p>}
      {problem && <p className="place-error" role="alert">{problem}</p>}
      <button className="primary" disabled={!online || busy || !valid}>{busy ? 'Сохраняем…' : 'Сохранить'}</button>
      {saved && <button type="button" className="danger-link" disabled={!online || busy} onClick={() => void save(true)}>Убрать цель</button>}
    </form>
  </div>{confirmation}</>
}
