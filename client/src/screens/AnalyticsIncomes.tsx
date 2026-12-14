import { useMemo } from 'react'
import { ChartPoints } from '../ChartPoints'
import { BALANCE_MONTHS, balanceCaption, monthName, shortMonth } from '../balance'
import type { BalanceSource } from '../balance'
import { formatAnalyticsAmount, formatCompactNumber, money } from '../format'
import { incomeBreakdown, incomeSourcesByMonth } from '../money-math'
import type { BalanceData } from '../types'

const inMonth = ['январе', 'феврале', 'марте', 'апреле', 'мае', 'июне', 'июле', 'августе', 'сентябре', 'октябре', 'ноябре', 'декабре']

export function IncomesCard({ data, source, timeZone, today, small, onNewIncome }: {
  data: BalanceData; source: BalanceSource; timeZone: string; today: string; small: boolean; onNewIncome?: () => void
}) {
  const { currencies } = source
  const { currency, to, sourcesByMonth, complete } = data
  const decimals = currencies.find((item) => item.code === currency)?.decimals ?? 2
  // До ответа, без сети и при неполном ответе вся карточка берётся из одного набора записей телефона.
  const { rows, months, average, missingRate } = useMemo(() => {
    const series = complete && sourcesByMonth?.length === BALANCE_MONTHS
      ? sourcesByMonth : incomeSourcesByMonth(source, currency, to, timeZone)
    return incomeBreakdown(series, source.incomeCategories, decimals)
  }, [complete, sourcesByMonth, source, currency, to, timeZone, decimals])
  const className = `chart-card incomes-card${small ? ' small' : ''}`
  if (!rows.length) return <button type="button" className={className} onClick={onNewIncome}>
    <h2>Доходы</h2>
    <p>Доходов ещё нет</p>
    <p className="balance-empty">Запишите доход на «Расходе» → «Доход» — покажем, откуда приходит.</p>
  </button>

  const caption = balanceCaption(data, today, false)
  const current = months.at(-1)!
  const absent = `в ${inMonth[Number(to.slice(5, 7)) - 1]} не было`
  const amount = (minor: number) => money(minor, currency, currencies, false)
  if (small) {
    const total = current.totalMinor / 10 ** decimals
    const names = rows.filter((row) => row.current).map((row) => row.name)
    const incomplete = rows.some((row) => row.current?.missingRate)
    const value = total >= 1_000_000 ? formatCompactNumber(total) : amount(current.totalMinor)
    return <div className={className}>
      <h2>Доходы</h2>
      <p>{caption.toLowerCase()}</p>
      <p className={`pace-value small${total ? '' : ' quiet'}`}>{incomplete ? '—' : total ? `+${value}` : '0'}</p>
      <p className="mini-empty">{names.length ? names.join(' · ') : absent}</p>
      {incomplete && <p className="balance-minus">Посчитано не всё</p>}
    </div>
  }

  const top = Math.max(...months.map(({ totalMinor }) => totalMinor))
  return <div className={className}>
    <h2>Доходы</h2>
    <p>{caption} и полгода по источникам</p>
    <div className="balance-rows">
      {rows.map(({ id, name, color, current, day }) => <div className="balance-row" key={id}>
        <i style={{ background: color ?? 'var(--text-tertiary)' }}/>
        <span>{name}{!current ? <small> · {absent}</small> : day && <small> · {day}-го</small>}</span>
        <b className={current ? 'income' : 'quiet'}>{current ? current.missingRate ? '—' : `+${amount(current.amountMinor)}` : '0'}</b>
      </div>)}
    </div>
    <ChartPoints key={current.month} label="Доходы по месяцам" className="balance-months"
      points={months.map(({ month, sources, totalMinor }) => {
        const layers = rows.flatMap(({ id, name, color }) => {
          const item = sources.get(id)
          return item ? [{ ...item, name, color }] : []
        })
        return {
          id: month, label: `${monthName(month)} ${month.slice(0, 4)}`,
          content: <>
            <span className="balance-bars" aria-hidden="true">
              {layers.map(({ categoryId, color, amountMinor }) => amountMinor > 0 && <i key={categoryId}
                style={{ background: color ?? 'var(--text-tertiary)', height: `${amountMinor / top * 100}%` }}/>)}
            </span>
            <small className={month === current.month ? 'current' : undefined}>{shortMonth(month)}</small>
          </>,
          values: layers.length ? layers.map(({ name, amountMinor, missingRate }) => [name, missingRate ? 'Нет курса' : money(amountMinor, currency, currencies)])
            : [['Пришло', money(totalMinor, currency, currencies)]],
        }
      })}/>
    {missingRate ? <p className="balance-note">Не все суммы удалось перевести в {currency}</p>
      : <p>В среднем <b>{formatAnalyticsAmount(average)}</b> в месяц за полгода</p>}
  </div>
}
