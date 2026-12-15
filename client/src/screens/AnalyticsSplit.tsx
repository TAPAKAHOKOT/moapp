import { balanceCaption } from '../balance'
import type { BalancePeriod } from '../balance'
import { formatCompactNumber, money } from '../format'
import type { splitFromMonth } from '../money-math'
import type { Currency } from '../types'
import { ChevronIcon, GlideSlot } from '../ui'
import { WeekBars, weekWording } from './Week'

type Split = ReturnType<typeof splitFromMonth>

function weekText({ line, differenceMinor, day }: Extract<Split, { kind: 'split' }>, currencies: Currency[]) {
  if (!line) return null
  const { title, hint } = weekWording(line, currencies)
  if (line.kind === 'income') return `${title} — тогда посчитаю`
  if (line.kind === 'rates') return 'Нет курса'
  // Разницу показываем с точностью валюты. Меньше половины минимальной единицы даст «на 0».
  const delta = differenceMinor !== null && Math.abs(differenceMinor) >= 0.5 ? differenceMinor : 0
  const start = `К ${day}-му потратили на ${money(Math.abs(delta), line.currency, currencies, false)}`
  const more = delta > 0 ? `${start} больше, чем можно было. ` : ''
  if (line.kind === 'miss') return `${more}${title}. ${hint[0]!.toUpperCase()}${hint.slice(1)}.`
  if (delta < 0) {
    const less = `${start} меньше — дальше можно чуть больше`
    return line.kind === 'week' ? `${less}, ${title}.` : `${less}. ${title}.`
  }
  if (line.kind === 'end') return `${more}${title}.`
  return `${more}${more ? 'Поэтому дальше' : 'Дальше'} — ${title}.`
}

type SplitProps = {
  data: Split; small: boolean; period: BalancePeriod; today: string; currency: string; currencies: Currency[]
  onGoal: () => void; pending?: boolean; queued?: boolean; retry?: () => void
}

export function SplitCard(props: SplitProps) {
  const { data, small } = props
  if (small) return <Card {...props}/>
  const view = data?.kind === 'split' ? data.line?.kind ?? 'past' : data?.kind ?? 'empty'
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

  const { closed, paidMinor, obligatoryMinor, obligatoryCount, spentMinor, monthlyMinor, line, day, weeks, scale } = data
  const amount = (minor: number) => money(Math.round(minor), currency, currencies, false).replace(/^-/, '−')
  const allowed = monthlyMinor === null ? '' : closed ? `можно было ${amount(monthlyMinor)}` : `можно ${amount(monthlyMinor)} за месяц`
  const note = weekText(data, currencies)
  if (small) return <div className={className}>
    {heading}
    <p>остальные</p>
    <p className="pace-value small">{spentMinor / scale >= 1_000_000 ? formatCompactNumber(spentMinor / scale) : amount(spentMinor)}</p>
    <p className="mini-empty">{allowed || note || caption.toLowerCase()}</p>
  </div>

  const paid = !obligatoryCount ? 'не отмечены' : closed ? ''
    : paidMinor === obligatoryMinor ? 'оплачено всё' : `оплачено ${amount(paidMinor)} из `
  return <div className={className}>
    {heading}
    <p>{caption}</p>
    <div className="balance-rows">
      <div className="balance-row">
        <i aria-hidden="true"/>
        <span>Обязательные{paid && <small> · {paid}</small>}</span>
        {obligatoryCount > 0 && <b>{amount(closed ? paidMinor : obligatoryMinor)}</b>}
      </div>
      <div className="balance-row">
        <i aria-hidden="true"/>
        <span>Остальные{allowed && <small> · {allowed}</small>}</span>
        <b>{amount(spentMinor)}</b>
      </div>
    </div>
    {note && <p className={line?.kind === 'miss' ? 'split-note balance-minus' : 'split-note'}>{note}</p>}
    <WeekBars weeks={weeks} day={closed ? undefined : day} amount={amount}/>
  </div>
}
