import { useId } from 'react'
import { inMonth, monthOf } from '../balance'
import { money, pluralRu } from '../format'
import type { WeekLine } from '../money-math'
import type { Currency } from '../types'
import { ChevronIcon, ListSheet } from '../ui'

type Calculation = Extract<WeekLine, { weeks: unknown }>
type Amount = (minor: number) => string

const dayCount = (days: number) => `${days} ${pluralRu(days, ['день', 'дня', 'дней'])}`
const amountFor = (line: Calculation, currencies: Currency[], selected = line.currency): Amount =>
  (minor) => money(Math.round(minor), line.currency, currencies, false) + (selected === line.currency ? '' : ` ${line.currency}`)

export const scheduledIncome = (day: number) => `Доход записан на ${day}-е`

function incomeNote({ expectedDays }: Calculation) {
  if (expectedDays.length > 1) return 'если придут доходы'
  return expectedDays.length ? 'если придёт доход' : ''
}

function missHint(line: Calculation, amount: Amount) {
  const limit = amount(line.limitMinor)
  if (line.beforeGoalMinor < 0) return `месяц уже в минус на ${limit}`
  if (line.beforeGoalMinor === 0) return `на остальное до конца ${monthOf(line.month)} — 0`
  return `чтобы не уйти в минус — ${line.days < 7 ? `до конца ${limit}` : `по ${limit} в неделю`}`
}

export function weekCaption(line: WeekLine | null, currencies: Currency[]) {
  if (!line || !('weeks' in line)) return null
  if (line.kind === 'miss') return `в ${inMonth(line.month)} не выйдет`
  const limit = amountFor(line, currencies)(line.limitMinor)
  return line.kind === 'end' ? `до конца ${monthOf(line.month)} можно ${limit}` : `дальше по ${limit} в неделю`
}

export function weekWording(line: WeekLine, currencies: Currency[], selected?: string) {
  const month = monthOf(line.month)
  if (line.kind === 'income') return { title: `Запишите доход ${month}`, hint: '— тогда посчитаю неделю' }
  if (line.kind === 'scheduled') return { title: scheduledIncome(line.scheduledDay), hint: 'учту с этого дня' }
  if (line.kind === 'rates') return { title: 'Неделя до цели', hint: 'не хватает курса' }
  const amount = amountFor(line, currencies, selected)
  if (line.kind === 'miss') return { title: `Цель ${month} не выйдет`, hint: missHint(line, amount) }
  if (line.kind === 'end') return {
    title: `До конца ${month} можно ${amount(line.limitMinor)}`, hint: `${dayCount(line.days)}, включая сегодня`,
  }
  const spent = `тратили по ${amount(line.previousWeeklyMinor)}`
  return { title: `по ${amount(line.limitMinor)} в неделю`, hint: [incomeNote(line), spent].filter(Boolean).join(' · ') }
}

export function WeekButton({ line, currencies, selected, onOpen }: {
  line: WeekLine; currencies: Currency[]; selected: string; onOpen?: () => void
}) {
  const id = useId()
  const { title, hint } = weekWording(line, currencies, selected)
  const text = <span className="week-text" id={id}>
    {line.kind === 'week' && <span>Дальше </span>}
    <b className={line.kind === 'miss' ? 'week-warning' : undefined}>{title}</b>{' '}
    <small className={line.kind === 'miss' && line.beforeGoalMinor < 0 ? 'week-warning' : undefined}>{hint}</small>
  </span>
  const income = line.kind === 'income'
  return onOpen ? <button type="button" className="entry-week" onClick={onOpen}
    aria-label={income ? title : 'Неделя до цели'} aria-describedby={id} aria-haspopup={income ? undefined : 'dialog'}>
    {text}<ChevronIcon/>
  </button> : <div className="entry-week">{text}<ChevronIcon/></div>
}

export function WeekBars({ weeks, day, amount }: { weeks: Calculation['weeks']; day?: number; amount: Amount }) {
  const peak = Math.max(1, ...weeks.map((week) => week.spentMinor + (week.availableMinor ?? 0)))
  const height = (value: number) => value ? Math.max(1, 61 * value / peak) : 0
  return <div className="week-bars" role="group" aria-label="Остальные траты по неделям">
    {weeks.map(({ from, to, current, spentMinor, availableMinor }) => {
      const started = day === undefined || from < day || spentMinor > 0
      return <div key={from}>
        <span className="week-label">
          {started && <b>{amount(spentMinor)}</b>}
          {availableMinor !== null && <span>{started ? 'можно ещё' : 'можно'} {amount(availableMinor)}</span>}
        </span>
        <span className="week-bar" aria-hidden="true">
          {availableMinor !== null && <i className="week-available" style={{ height: height(availableMinor) }}/>}
          {spentMinor > 0 && <i style={{ height: height(spentMinor) }}/>}
        </span>
        <span className={current ? 'current' : undefined}>{from === to ? from : `${from}–${to}`}{current && ' · эта'}</span>
      </div>
    })}
  </div>
}

export function WeekSheet({ line, currencies, selected, onClose }: {
  line: Exclude<WeekLine, { kind: 'income' }>; currencies: Currency[]; selected: string; onClose: () => void
}) {
  if (line.kind === 'scheduled') return <ListSheet title="Неделя до цели" onClose={onClose}>
    <p className="sheet-copy">{scheduledIncome(line.scheduledDay)}. С этого дня посчитаю неделю.</p>
  </ListSheet>
  if (line.kind === 'rates') return <ListSheet title="Неделя до цели" onClose={onClose}>
    <p className="sheet-copy">Не хватает курса для пересчёта сумм.</p>
  </ListSheet>
  const { month, days, lastDay, obligatoryCount, remainingMinor } = line
  const name = monthOf(month)
  const amount = amountFor(line, currencies)
  const { title, hint } = weekWording(line, currencies, selected)
  const due = [...new Set(line.expectedDays)].sort((a, b) => a - b).map((day) => `${day}-го`).join(', ')
  return <ListSheet title="Неделя до цели" onClose={onClose}>
    <div className="week-sheet">
      {line.kind === 'week' ? <>
        <p className="week-value">по {amountFor(line, currencies, selected)(line.limitMinor)} <small>в неделю</small></p>
        <p className="place-hint">до {lastDay} {name}, чтобы отложить {amount(line.goalMinor)}. Тратили по {amount(line.previousWeeklyMinor)}.</p>
      </> : <>
        <p className={line.kind === 'miss' ? 'week-value week-warning' : 'week-value'}>{title}</p>
        <p className={line.beforeGoalMinor < 0 ? 'place-hint week-warning' : 'place-hint'}>{hint}</p>
      </>}
      <div className="balance-rows">
        {line.receivedMinor > 0 && <div className="balance-row">
          <i className="in"/><span>Пришло{line.receivedDay && <small> · {line.receivedDay}-го</small>}</span>
          <b className="income">+{amount(line.receivedMinor)}</b>
        </div>}
        {due && <div className="balance-row">
          <i className="ring"/><span>Ждём <small>· {due}</small></span>
          <b>+{amount(line.incomeMinor - line.receivedMinor)}</b>
        </div>}
        {obligatoryCount > 0 && <div className="balance-row">
          <i className="out"/><span>Обязательные <small>· {obligatoryCount} {pluralRu(obligatoryCount, ['категория', 'категории', 'категорий'])}</small></span>
          <b>−{amount(line.obligatoryMinor)}</b>
        </div>}
        <div className="balance-row"><i className="ring"/><span>Цель {name}</span><b>−{amount(line.goalMinor)}</b></div>
        <div className="balance-row"><i className="out"/><span>Остальные траты <small>· с 1 {name}</small></span><b>−{amount(line.spentMinor)}</b></div>
        <div className="balance-row net">
          <span>{line.kind === 'miss' ? 'До цели не хватает' : `На ${dayCount(days)}`}</span>
          <b>{money(Math.round(Math.abs(remainingMinor)), line.currency, currencies)}
            {line.kind === 'week' && <small>÷ {days} × 7 = {amount(line.limitMinor)} в неделю</small>}
          </b>
        </div>
      </div>
      {line.scheduledDay && <p className="place-hint">{scheduledIncome(line.scheduledDay)}. Учту с этого дня.</p>}
      <div className="place-history week-history">
        <h3>Остальные траты по неделям</h3>
        <WeekBars weeks={line.weeks} day={line.day} amount={amount}/>
      </div>
    </div>
  </ListSheet>
}
