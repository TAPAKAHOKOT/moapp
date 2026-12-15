import { useMemo } from 'react'
import { ChartPoints } from '../ChartPoints'
import { monthName, shortMonth } from '../balance'
import { formatAnalyticsAmount, formatCompactNumber, money, pluralRu } from '../format'
import { sharedMonth, yearSavings } from '../money-math'
import { GlideSlot } from '../ui'
import type { BalanceData, Currency, WorkspaceBootstrap } from '../types'

export function YearCard({ data, bootstrap, currency, timeZone, today, small }: {
  data: BalanceData | null; bootstrap: WorkspaceBootstrap; currency: string; timeZone: string; today: string; small: boolean
}) {
  const { months, totalMinor, averageMinor, scale, reached, withGoal, missing, onlyCurrent } = useMemo(
    () => yearSavings(data ?? { currency, timeZone }, bootstrap, today, sharedMonth), [data, currency, timeZone, bootstrap, today])
  const count = months.length
  const duration = `${count} ${pluralRu(count, ['месяц', 'месяца', 'месяцев'])}`
  const short = !missing && count > 0 && count < 6
  const score = `${reached} из ${withGoal}`
  const total = totalMinor / scale
  const value = small && Math.abs(total) >= 1_000_000 ? formatCompactNumber(total) : formatAnalyticsAmount(total)
  const view = missing ? 'rates' : !count ? 'empty' : withGoal ? 'goal' : 'sum'

  return <div className={`chart-card year-card${small ? ' small' : ''}`}>
    <h2>{short ? `Отложено за ${duration}` : 'Отложено за год'}</h2>
    <GlideSlot className="analytics-slot" view={view}>
      {missing ? <p className="balance-note">{small ? 'Посчитано не всё' : `Не все суммы удалось перевести в ${currency}`}</p>
        : !count ? <EmptyYear onlyCurrent={onlyCurrent}/>
        : small ? <>
          {!short && <p>{duration}</p>}
          <p className="money-total small">{value.replace(/^-/, '−')}</p>
          {withGoal > 0 && <p className="money-change">цель вышла в {score}</p>}
        </> : <>
          <p>Доход минус все траты{!short && ` · ${duration}`}</p>
          <p className="money-total">{value.replace(/^-/, '−')} <small>{currency}</small></p>
          <p className="money-change">в среднем {formatAnalyticsAmount(averageMinor / scale).replace(/^-/, '−')} в месяц{withGoal > 0 && <> · цель вышла в <b>{score}</b></>}</p>
          <YearChart key={today.slice(0, 7)} months={months} currency={currency} currencies={bootstrap.currencies}/>
        </>}
    </GlideSlot>
  </div>
}

function EmptyYear({ onlyCurrent }: { onlyCurrent: boolean }) {
  const caption = 'Доходы — только за этот месяц'
  const hint = 'Покажем, когда закончится первый месяц с доходом. Прошлые доходы можно внести на «Расходе».'
  if (onlyCurrent) return <><p>{caption}</p><p className="balance-empty">{hint}</p></>
  return <p className="year-empty" data-caption={caption} data-hint={hint}><span>Доходов ещё нет</span></p>
}

function YearChart({ months, currency, currencies }: {
  months: ReturnType<typeof yearSavings>['months']; currency: string; currencies: Currency[]
}) {
  // Как в проверке цели, округляем верх шкалы вверх. Под нулём оставляем место для коротких серых столбиков.
  const top = Math.max(1, ...months.flatMap(({ leftMinor, goalMinor }) => [leftMinor, goalMinor ?? 0]))
  const step = 10 ** Math.floor(Math.log10(top))
  const height = (minor: number) => 78 * minor / (Math.ceil(top / step) * step)
  const hasLine = months.some((item) => item.goalMinor !== null)
  return <>
    <ChartPoints label="Отложено по месяцам" className="balance-months"
      points={months.map(({ month, leftMinor, goal, goalMinor, reached }, index) => {
        const previous = months[index - 1]?.goalMinor
        const values: [string, string][] = [['Отложено', money(leftMinor, currency, currencies).replace(/^-/, '−')]]
        if (goal) values.push(['Цель', money(goal.amountMinor, goal.currency, currencies)])
        return {
          id: month, label: `${monthName(month)} ${month.slice(0, 4)}`, values,
          ariaNote: reached ? 'цель вышла' : undefined,
          content: <>
            <span className="balance-bars" aria-hidden="true">
              {goalMinor !== null && <span className="goal-line" style={{ bottom: height(goalMinor) }}/>}
              {goalMinor !== null && previous != null && previous !== goalMinor && <span className="goal-step"
                style={{ bottom: height(Math.min(previous, goalMinor)), height: height(Math.abs(previous - goalMinor)) }}/>}
              {leftMinor < 0
                ? <i className="out" style={{ height: Math.min(12, Math.max(4, height(-leftMinor))) }}/>
                : <i className={reached ? 'in' : undefined} style={{ height: leftMinor ? Math.max(3, height(leftMinor)) : 0 }}/>}
            </span>
            <small>{shortMonth(month)}</small>
            {hasLine && <span className="goal-mark">{reached && '✓'}</span>}
          </>,
        }
      })}/>
    {hasLine && <p>Пунктир — цель месяца. ✓ — отложили не меньше.</p>}
  </>
}
