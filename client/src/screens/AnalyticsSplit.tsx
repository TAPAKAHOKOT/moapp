import { balanceCaption, monthOf } from '../balance'
import type { BalancePeriod } from '../balance'
import { formatCompactNumber, money } from '../format'
import type { splitFromMonth } from '../money-math'
import type { Currency } from '../types'
import { ChevronIcon, GlideSlot } from '../ui'
import { scheduledIncome, WeekBars } from './Week'

type Split = ReturnType<typeof splitFromMonth>

type SplitProps = {
  data: Split; small: boolean; period: BalancePeriod; today: string; currency: string; currencies: Currency[]
  onGoal: () => void; pending?: boolean; queued?: boolean; retry?: () => void
}

export function SplitCard(props: SplitProps) {
  const { data, small } = props
  if (small) return <Card {...props}/>
  const view = data?.kind === 'split' && (data.incomeMonth || data.scheduledDay) ? 'income' : data?.kind ?? 'empty'
  return <GlideSlot className="analytics-slot" view={view}><Card {...props}/></GlideSlot>
}

function Card({ data, small, period, today, currency, currencies, onGoal, pending, queued, retry }: SplitProps) {
  const className = `chart-card split-card${small ? ' small' : ''}`
  const heading = <h2>Обязательные и остальные</h2>
  if (!data) return <div className={className}>
    {heading}
    <p>Цели ещё нет</p>
    <p className="balance-empty">Поставьте цель — покажем, сколько можно тратить на остальное.</p>
    <button type="button" className="text-button balance-goal" aria-haspopup="dialog" onClick={onGoal}>
      Поставить цель<ChevronIcon/>
    </button>
  </div>

  const caption = balanceCaption(period, today)
  if (data.kind !== 'split') return <div className={className} aria-busy={pending}>
    {heading}
    <p>{caption}</p>
    <p className="balance-empty">{pending ? queued ? 'Ждёт отправки' : 'Считаем…'
      : data.kind === 'rates' ? 'Нет курса' : 'Не загружено'}
      {retry && <> <button type="button" className="text-button balance-retry" onClick={retry}>Повторить</button></>}
    </p>
  </div>

  const { closed, paidMinor, obligatoryMinor, obligatoryCount, spentMinor, monthlyMinor, incomeMonth, day, weeks, scale } = data
  const amount = (minor: number) => money(Math.round(minor), currency, currencies, false).replace(/^-/, '−')
  const allowed = monthlyMinor === null ? '' : closed ? `можно было ${amount(monthlyMinor)}` : `можно ${amount(monthlyMinor)} за месяц`
  if (small) return <div className={className}>
    {heading}
    <p>остальные</p>
    <p className="pace-value small">{spentMinor / scale >= 1_000_000 ? formatCompactNumber(spentMinor / scale) : amount(spentMinor)}</p>
    <p className="mini-empty">{closed || !allowed ? caption.toLowerCase() : allowed}</p>
  </div>

  return <div className={className}>
    {heading}
    <p>{caption}</p>
    <div className="balance-rows">
      <div className="balance-row">
        <i aria-hidden="true"/>
        <span>Обязательные{!obligatoryCount && <small> · не отмечены</small>}</span>
        {obligatoryCount > 0 && <b>{amount(closed ? paidMinor : obligatoryMinor)}</b>}
      </div>
      <div className="balance-row">
        <i aria-hidden="true"/>
        <span>Остальные{allowed && <small> · {allowed}</small>}</span>
        <b>{amount(spentMinor)}</b>
      </div>
    </div>
    {data.scheduledDay && <p className="balance-empty">{scheduledIncome(data.scheduledDay)}</p>}
    {incomeMonth && <p className="balance-empty">Запишите доход {monthOf(incomeMonth)} — тогда посчитаю</p>}
    <WeekBars weeks={weeks} day={closed ? undefined : day} amount={amount}/>
  </div>
}
