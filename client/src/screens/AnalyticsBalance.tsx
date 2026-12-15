import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { AnalyticsActivity } from '../analytics-visibility'
import { getBalance, readReport } from '../workspace-api'
import { readOutbox, subscribeOutbox } from '../workspace-offline'
import type { BalanceData, Currency, IncomeCategory, RateSnapshot, WorkspaceOutboxItem } from '../types'
import { BALANCE_MONTHS, balanceCaption, fallbackBalance, monthOf, monthName, shortMonth } from '../balance'
import type { BalancePeriod, BalanceSource } from '../balance'
import { ChartPoints } from '../ChartPoints'
import { goalReached, goalScore, goalShortfall, leftFor } from '../money-math'
import type { GoalMonth } from '../money-math'
import { ChevronIcon } from '../ui'
import { formatAnalyticsAmount, formatCompactNumber, money } from '../format'
import { cachedNumberFormat } from '../utils'

// Ответа на итог ждут не дольше этого: зависший запрос иначе оставил бы «Считаем…» навсегда.
export const BALANCE_WAIT_MS = 15000

// У каждого объекта курсов — свой номер: свежий снимок пространства всегда приносит новый объект.
const ratesNumbers = new WeakMap<RateSnapshot, number>()
let lastRatesNumber = 0
const ratesNumber = (rates: RateSnapshot) => {
  let number = ratesNumbers.get(rates)
  if (number === undefined) { number = ++lastRatesNumber; ratesNumbers.set(rates, number) }
  return number
}

/*
 * Очередь телефона для «Итога». `queued` — есть ли в ней изменения пространства, которые сервер ещё не подтвердил.
 * Читается сама очередь: операция встаёт в неё раньше, чем уходит на сервер, и покидает её (или становится отказом в
 * «Не отправлено»), когда пришёл ответ. Статистика очереди у приложения обновляется только по ответу сервера и при
 * медленной отправке отстаёт. `null` — очередь ещё не прочитана или с последнего чтения менялась. Без хранилища очереди
 * нет: читать нечего, и ждать некого. А ошибка чтения — не пустая очередь: в ней может ждать то, чего сервер ещё не
 * видел. Так же и исключение при самом обращении к хранилищу. Очередь тогда остаётся неизвестной, и её читают снова —
 * через секунду, потом всё реже (QUEUE_RETRY_MS).
 * `version` растёт с каждой переменой очереди. Ответ сервера, полученный до неё, может не знать, чем она кончилась
 * (повтор отказанной правки принят, изменение ушло), даже если записи и снимок на телефоне всё те же. Пока приложение
 * было в фоне, перемена могла пройти мимо этой вкладки (её сделала другая вкладка — известное ограничение): при
 * возврате на передний план очередь перечитывается, и перемену видно по ней самой.
 * У всех карточек с запросом к /analytics/balance одна проверка очереди при подготовке вкладки.
 * Пока таких карточек нет, очередь неизвестна. При возврате проверяем её до запроса и не берём ответы прежней версии.
 */
export const QUEUE_RETRY_MS = { first: 1000, longest: 30_000 }

export function useQueuedChanges(userId: string, workspaceId: string, enabled: boolean): { queued: boolean | null; version: number } {
  const scope = `${userId}:${workspaceId}`
  const [state, setState] = useState<{ scope: string; queued: boolean | null; version: number }>({ scope: '', queued: null, version: 0 })
  // Пока вкладка скрыта, уведомление только помечает очередь. Читаем её при подготовке
  // в простое либо при раннем открытии. После перемены даже снова пустая очередь
  // требует новой версии «Итога». После возврата в приложение достаточно сверить состав.
  const activity = useContext(AnalyticsActivity)
  const pending = useRef<'check' | 'changed' | null>('check')
  const seen = useRef<string | null>(null)
  useEffect(() => {
    if (!enabled) { pending.current = 'changed'; return }
    let alive = true
    let reads = 0
    let failures = 0
    let retry: ReturnType<typeof setTimeout> | undefined
    const read = (changed: boolean) => {
      clearTimeout(retry)
      const deferred = pending.current !== null
      pending.current = null
      const number = ++reads
      // О перемене сказано: пока очередь не прочитана заново, неизвестно, ждёт ли в ней что-нибудь.
      if (changed) setState((previous) => ({ scope, queued: null, version: previous.version + 1 }))
      else if (deferred) setState((previous) => previous.queued === null ? previous : { ...previous, queued: null })
      // Проверка хранилища и начало чтения — под одним обработчиком: исключение при самом обращении к `indexedDB`
      // (SecurityError) — такой же отказ чтения, как ошибка `readOutbox`, а не падение экрана.
      const outbox = new Promise<WorkspaceOutboxItem[]>((resolve) => resolve(typeof indexedDB === 'undefined' ? [] : readOutbox(userId, workspaceId)))
      outbox.then((items) => {
        // Ответ более раннего чтения, пришедший позже, уже не верен: очередь с тех пор менялась.
        if (!alive || number !== reads) return
        failures = 0
        const contents = items.map((item) => `${item.operationId}:${item.status ?? 'queued'}`).sort().join(' ')
        const moved = !changed && seen.current !== null && contents !== seen.current
        seen.current = contents
        const queued = items.some((item) => !item.status || item.status === 'queued')
        setState((previous) => ({ scope, queued, version: previous.version + (moved ? 1 : 0) }))
      }, () => {
        if (!alive || number !== reads) return
        // Не прочитали — не знаем: карточка показывает расчёт телефона, сервер не спрашивается. Что изменилось за это
        // время, покажет следующее удачное чтение — по сравнению с последним удачным.
        setState((previous) => ({ scope, queued: null, version: previous.version }))
        retry = setTimeout(() => read(false), Math.min(QUEUE_RETRY_MS.longest, QUEUE_RETRY_MS.first * 2 ** failures++))
      })
    }
    read(pending.current === 'changed')
    const defer = () => {
      pending.current ??= 'check'
      reads++
      clearTimeout(retry)
    }
    if (activity) {
      activity.onPrepare = () => { if (pending.current) read(pending.current === 'changed') }
      activity.onHide = defer
    }
    const stop = subscribeOutbox((user, workspace) => {
      if (user !== userId || (workspace !== null && workspace !== workspaceId)) return
      if (activity && !activity.visible) {
        pending.current = 'changed'
        defer()
      } else read(true)
    })
    const back = () => {
      if (document.visibilityState !== 'visible') return
      if (activity && !activity.visible) defer()
      else read(false)
    }
    document.addEventListener('visibilitychange', back)
    window.addEventListener('focus', back)
    window.addEventListener('pageshow', back)
    return () => {
      alive = false
      if (activity) { activity.onPrepare = undefined; activity.onHide = undefined }
      clearTimeout(retry)
      stop()
      document.removeEventListener('visibilitychange', back)
      window.removeEventListener('focus', back)
      window.removeEventListener('pageshow', back)
      setState((previous) => ({ ...previous, queued: null }))
    }
  }, [userId, workspaceId, scope, enabled, activity])
  return { queued: enabled && !pending.current && state.scope === scope ? state.queued : null, version: state.version }
}

/*
 * Карточка «Итог»: пришло, ушло, осталось — и шесть месяцев до этого парами столбиков. Пока сервер считает, показан
 * тот же расчёт по записям на телефоне; ответ сервера запоминается по ключу периода, как у остальной аналитики. В ключе
 * и снимок пространства (`snapshot` — время его ответа), и курсы: свежий снимок мог принести другие курсы и правки
 * записей старше года, которых на телефоне нет, — ответ, полученный до него, тогда спрашивается заново.
 * `waits` — расчёт телефона неполный: у записи нет курса её дня (например, валюту аналитики только что сменили, а её
 * курсы придут со следующим снимком, или запись внесена в день, которого в снимке нет). С сетью такой итог не
 * показывается, его считает сервер — как итог периода старше телефона, с тем же «Повторить»; без сети показан расчёт
 * телефона с пометкой, что он неполный. Без сети карточка всегда показывает расчёт телефона, даже если ответ сервера
 * успел прийти раньше. Пока в очереди телефона есть изменения, которые сервер ещё не подтвердил (useQueuedChanges),
 * ответ сервера не берётся и не спрашивается: в нём их ещё нет. Итог тогда — с телефона, а там, где расчёта телефона
 * нет, сказано, что итог посчитается после отправки (`queued`). Ответ, полученный до перемены очереди, не берётся и
 * после неё: когда очередь опустела, итог спрашивается заново, даже если записи и снимок те же — повтор отказанной
 * правки уже принят, а снимок с ним ещё в пути.
 */
type BalanceOptions = {
  userId: string; workspaceId: string; online: boolean; shown: boolean; withSources?: boolean; withSplit?: boolean; source: BalanceSource; target: string
  period: BalancePeriod; revision: string; snapshot: string; timeZone: string; changes: ReturnType<typeof useQueuedChanges>
}

export function useBalance(options: BalanceOptions) {
  const { source, target, shown, period: { from, to, seriesFrom }, timeZone, online } = options
  const fallback = useMemo(() => shown ? fallbackBalance(source, target, { from, to, seriesFrom }, timeZone) : null, [shown, source, target, from, to, seriesFrom, timeZone])
  const report = useBalanceReport(options)
  if (!fallback) return null
  return { ...report, data: report.data ?? fallback, local: !report.data,
    waits: !report.data && online && fallback.missingCurrencies.length > 0 }
}

// У каждого периода свой кэш ответов. Год берёт местные суммы из общего расчёта месяца.
export function useBalanceReport({ userId, workspaceId, online, shown, withSources, withSplit, source, target, period, revision, snapshot, timeZone, changes }: BalanceOptions) {
  const { from, to, seriesFrom } = period
  const sources = withSources ? BALANCE_MONTHS : undefined
  const { queued: queue, version: queueVersion } = changes
  const settled = queue === false
  const key = `${userId}:${workspaceId}:${queueVersion}:${ratesNumber(source.rates)}:${snapshot}:${revision}:${from}:${to}:${seriesFrom}:${target}:${timeZone}:${sources ?? 0}:${withSplit ? 1 : 0}`
  // Ответы сервера по ключу — только с последней перемены очереди: прежние не годятся ни для какого периода.
  const cache = useRef({ version: queueVersion, answers: new Map<string, BalanceData>() })
  const [remote, setRemote] = useState<{ key: string; data: BalanceData } | null>(null)
  // Ключ запроса, который не удался: ошибка относится только к нему, другой период спрашивается как обычно.
  const [failure, setFailure] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!shown || !online || !settled) return
    if (cache.current.version !== queueVersion) cache.current = { version: queueVersion, answers: new Map() }
    const answers = cache.current.answers
    const cached = answers.get(key)
    if (cached) { setRemote({ key, data: cached }); return }
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort(); setFailure(key) }, BALANCE_WAIT_MS)
    const load = (afterRates: boolean) => getBalance(workspaceId, { from, to, seriesFrom, sources, withSplit }, target, controller.signal, afterRates)
    readReport(load, controller.signal, (data) => {
      if (!data.ratesPending) answers.set(key, data)
      if (answers.size > 24) answers.delete(answers.keys().next().value!)
      setRemote({ key, data })
    }).catch(() => { if (!controller.signal.aborted) setFailure(key) }).finally(() => clearTimeout(timer))
    return () => { clearTimeout(timer); controller.abort() }
  }, [workspaceId, shown, sources, withSplit, online, settled, key, from, to, seriesFrom, target, attempt, queueVersion])
  const retry = useCallback(() => { setFailure(null); setAttempt((value) => value + 1) }, [])
  const data = shown && online && settled && remote?.key === key ? remote.data : null
  return { data, failed: !data && online && settled && failure === key, queued: online && queue === true, retry }
}

/**
 * «Итог» на экране. `local` — посчитан на телефоне; траты старше `onPhoneFrom` лежат только на сервере, а `waits` —
 * расчёт телефона неполный и ждёт сервера, `queued` — сервер посчитает итог, когда уйдут изменения из очереди
 * телефона (useBalance).
 * Месяц в минус — без красного: «Осталось −8 000 RSD» и подпись «в минус» цветом предупреждения. Без доходов за период
 * карточка, которую человек поставил сам, показывает, что ушло, а в строке «Пришло» — «пока ничего».
 */
export function BalanceCard({ data, goals = [], weekHint, onGoal, local, failed = false, waits = false, queued = false, onRetry = () => {}, onPhoneFrom, online, small, today, currencies, categories }: {
  data: BalanceData; local: boolean; failed?: boolean; waits?: boolean; queued?: boolean; onRetry?: () => void; onPhoneFrom: string | null; online: boolean; small: boolean; today: string
  currencies: Currency[]; categories: IncomeCategory[]; goals?: GoalMonth[]; weekHint?: string | null; onGoal?: () => void
}) {
  const divisor = 10 ** (currencies.find((currency) => currency.code === data.currency)?.decimals ?? 2)
  const target = data.currency
  const income = data.incomeMinor / divisor
  const expense = data.expenseMinor / divisor
  // Остаток вычитается в целых минимальных единицах и делится один раз: разность дробных сумм теряет точность на
  // границе округления (1 000,04 − 499,54 = 500,4999… — показалось бы 500 вместо 501).
  const netMinor = leftFor(data)
  const net = netMinor / divisor
  const hasIncome = data.incomeCount > 0
  const minus = hasIncome && netMinor < 0
  const current = data.from.slice(0, 7)
  const ongoing = current === today.slice(0, 7)
  const selected = goals.find((item) => item.month === current)
  const goal = selected?.goal
  const goalAmount = goal && money(goal.amountMinor, goal.currency, currencies)
  const smallGoal = goal && (weekHint ?? `цель ${goal.currency === target ? money(goal.amountMinor, target, currencies, false) : goalAmount}`)
  const shortfall = selected && goalShortfall(selected)
  const caption = balanceCaption(data, today, !small)
  const lower = caption.toLowerCase()
  const number = cachedNumberFormat('ru-RU', { maximumFractionDigits: 0 })
  // Доходы телефон хранит все, а траты — за последний год. Итог периода старше года без сервера был бы «всё пришло,
  // ничего не ушло»: такой не показываем, а пока сервер считает, говорим об этом. Так же — неполный итог телефона,
  // пока есть сеть: его столбики и пометка о курсах тоже ждут сервера.
  const incompleteHere = local && waits
  const notOnPhone = incompleteHere || (local && Boolean(onPhoneFrom) && data.from < onPhoneFrom!)
  // Сервер не ответил — вместо вечного «Считаем…» сказано, что итог не посчитан, и его можно спросить ещё раз. «Считаем…»
  // — только пока запрос и правда идёт: пока изменения ждут в очереди телефона, его нет, и карточка говорит почему.
  const retry = <button type="button" className="text-button balance-retry" onClick={onRetry}>Повторить</button>
  const waitText = !online ? 'Записи этого периода ещё не загружены на телефон — их можно подгрузить в конце «Истории»' : failed ? <>Не удалось посчитать итог за этот период. {retry}</> : queued ? 'Посчитаем, когда записи уйдут на сервер' : 'Считаем…'
  // Записи без курса в итог не вошли: маленькая карточка тоже говорит, что он неполный.
  const incomplete = data.missingCurrencies.length > 0 && <p className="mini-empty balance-minus">Посчитано не всё</p>
  if (small) return <div className="chart-card small balance-card">
    <h2>Итог</h2>
    {notOnPhone ? <p className="mini-empty">{!online ? 'Не загружено' : failed ? <>Не посчитано. {retry}</> : queued ? 'Ждёт отправки' : 'Считаем…'}</p> : <>{hasIncome
      ? <>
        <p className={minus ? 'balance-minus' : undefined}>{minus ? 'в минус' : ongoing ? 'пока осталось' : 'осталось'}</p>
        <p className="pace-value small">{minus ? '−' : ''}{Math.abs(net) >= 1_000_000 ? formatCompactNumber(Math.abs(net)) : number.format(Math.abs(net))}</p>
        <p className="mini-empty">{smallGoal ?? `${ongoing && !minus ? 'осталось ' : ''}${lower}`}</p>
      </>
      : <>
        <p className="mini-empty">{data.expenseCount ? `Доходов ${lower} нет` : 'Пока пусто'}</p>
        {smallGoal && <p className="mini-empty">{smallGoal}</p>}
      </>}{incomplete}</>}
  </div>
  const sources = data.incomeCategories.filter((item) => item.amountMinor > 0)
  const months = data.months.filter((month) => !local || !onPhoneFrom || month.month >= onPhoneFrom.slice(0, 7)).slice(-BALANCE_MONTHS)
  const top = Math.max(0, ...months.flatMap((month) => [month.incomeMinor, month.expenseMinor]))
  const filled = months.filter((month) => month.incomeMinor || month.expenseMinor).length
  const score = goalScore(goals, current)
  const goalHint = ongoing ? weekHint ?? 'месяц ещё идёт' : score.total ? `вышла в ${score.reached} из ${score.total} ${score.total === 1 ? 'месяца' : 'месяцев'}` : ''
  const marks = goals.filter((item) => item.goal && months.some(({ month }) => item.month === month))
  const reached = new Set(marks.filter(goalReached).map((item) => item.month))
  const goalRow = onGoal && <button type="button" className="balance-row balance-goal" aria-haspopup="dialog" onClick={onGoal}>
    <i aria-hidden="true"/>
    {goal ? <>
      <span>Цель {monthOf(current)}<small className="goal-caption">{goalHint}</small></span>
      <b>{goalAmount}<ChevronIcon/></b>
    </> : <>
      <span>Цель <small>· сколько откладывать в месяц</small></span>
      <b className="set-goal">Поставить<ChevronIcon/></b>
    </>}
  </button>
  const share = hasIncome && netMinor > 0 ? Math.round(netMinor * 100 / data.incomeMinor) : 0
  const bar = (value: number) => ({ height: `${value ? Math.max(4, value / top * 100) : 0}%` })
  // Имя и значок — из нынешнего списка категорий: переименованная категория не ждёт нового ответа сервера.
  const sourceName = (item: BalanceData['incomeCategories'][number]) => {
    const category = categories.find((candidate) => candidate.id === item.categoryId)
    const emoji = category ? category.emoji : item.emoji
    return `${emoji ? `${emoji} ` : ''}${category?.name || item.name || 'Скрытая категория'}`
  }
  const amount = (minor: number) => money(minor, target, currencies)
  const netHint = shortfall != null
    ? <>{minus && <small className="balance-minus">в минус</small>}
      <small>{shortfall === 0 ? 'цель вышла ✓' : `до цели не хватило ${money(shortfall, target, currencies, false)}`}</small></>
    : minus ? <small className="balance-minus">в минус{ongoing && ' · месяц ещё идёт'}</small>
    : ongoing ? <small>месяц ещё идёт</small> : share > 0 && <small>{share}% дохода</small>
  return <div className="chart-card balance-card">
    <div><h2>Итог</h2><p>{caption}</p></div>
    {notOnPhone ? <div className="balance-empty">{waitText}</div> : hasIncome || data.expenseCount
      ? <div className="balance-rows">
        <div className="balance-row"><i className="in" /><span>Пришло{sources.length === 1 && <small> · {sourceName(sources[0]!)}</small>}</span><b className={hasIncome ? 'income' : 'quiet'}>{hasIncome ? `+${formatAnalyticsAmount(income, target)}` : 'пока ничего'}</b></div>
        {sources.length > 1 && <div className="balance-sources">{sources.slice(0, 5).map((item) => <div key={item.categoryId}><span>{sourceName(item)}</span><b>{number.format(item.amountMinor / divisor)}</b></div>)}{sources.length > 5 && <small>и ещё {sources.length - 5}</small>}</div>}
        <div className="balance-row"><i className="out" /><span>Ушло</span><b>{expense ? `−${formatAnalyticsAmount(expense, target)}` : formatAnalyticsAmount(0, target)}</b></div>
        {hasIncome && <div className="balance-row net"><span>{ongoing ? 'Пока осталось' : 'Осталось'}</span><b>{minus ? `−${formatAnalyticsAmount(Math.abs(net), target)}` : formatAnalyticsAmount(net, target)}{netHint}</b></div>}
        {goalRow}
      </div>
      : <><div className="balance-empty">В этом месяце ещё нет записей</div>{goalRow}</>}
    {!incompleteHere && filled > 1 && <ChartPoints key={current} label="По месяцам" className="balance-months"
      points={months.map(({ month, incomeMinor, expenseMinor }) => ({
        id: month, label: `${monthName(month)} ${month.slice(0, 4)}`,
        ariaNote: reached.has(month) ? 'цель вышла' : undefined,
        content: <>
          <span className="balance-bars" aria-hidden="true"><i className="in" style={bar(incomeMinor)}/><i className="out" style={bar(expenseMinor)}/></span>
          <small className={month === current ? 'current' : undefined}>{shortMonth(month)}</small>
          {marks.length > 0 && <span className="goal-mark">{reached.has(month) && '✓'}</span>}
        </>,
        values: [
          ['Пришло', amount(incomeMinor)],
          ['Ушло', amount(expenseMinor)],
          ['Осталось', amount(incomeMinor - expenseMinor)],
        ],
      }))}/>}
    {!notOnPhone && data.missingCurrencies.length > 0 && <p className="balance-note">Не все суммы удалось перевести в {target}</p>}
  </div>
}
