import { useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { assetAmountInput, type Bootstrap } from '../format'
import { positionMinor, stockTotals, stocksOnDay, type StockRow } from '../money-math'
import type { Currency, MoexPaper, Place, PlaceAmount, PlacePosition } from '../types'
import { WorkspaceApiError as ApiError, type CreatedPlace, createPlace, deletePlace, forgetPlace, getSessionContext, isObjectNotFound, isPlaceGone, isSameSession, putPlaceAmount, updatePlace } from '../workspace-api'
import { previewMoex, refreshMoex, searchMoex, type MoexMatch, type SavedPosition } from '../workspace-api'
import { DIRECT_SAVE_MS, saveTimeout, saveStocks, type NewPosition, type PositionChange, type SavedStocks } from '../workspace-api'
import { PINNED_CURRENCIES, amountToMinor, cachedNumberFormat, formatAmountInput, localDateKey, sanitizeAmount, workspaceCurrency } from '../utils'
import { AnalyticsVisible } from '../analytics-visibility'
import { CARD_MOTION_MS, ChevronIcon, ConfirmSheetContent, CurrencySheet, GlideSlot, keepLeaving, prefersReducedMotion, tap, trackEasing, useConfirm, useDialog } from '../ui'
import {
  COIN_SCALE, PLACE_COINS, coinHistory, coinRateDay, currencyInWords, formatPrice, formatPriceChange,
  changeTone, formatChange, formatCompactChange, formatDayMonth, formatDaysAgo, formatMoneyCompact, formatPlaceChange, formatPlaceDelta, formatPlaceMoney,
  formatWhole, isStale, moneySummary, placeDraft, placeHistory, totalCaption, withPlace, withPlaceAmount, withoutPlace,
} from '../places'
import type { ConfirmResult } from '../ui'
import type { MoneyRow } from '../places'

/*
 * Карточка «Деньги»: где сколько лежит. Сверху — всё вместе в валюте пространства по курсу на сегодня и сколько
 * прибавилось с 1-го; ниже — места: сумма в валюте пространства и когда обновляли. Касание по месту — его шторка:
 * новая сумма, «Раньше», название, удаление. Места меняются только при сети, как категории; без сети шторки
 * показывают то, что сохранено на телефоне.
 *
 * Шторки живут не в карточке, а рядом с ней (MoneySheets): экран держит открытую шторку, даже когда карточка сама уходит
 * в пунктир — пропало последнее место. Явно убранная карточка, выход и другое пространство шторку закрывают
 * (Analytics.tsx), и её сохранение останавливается (useOwnSave).
 */

/** Открытая шторка «Денег». `carry` — черновик шторки «Новый кошелёк», которая стала шторкой уже добавленного места. */
export type MoneySheet = { kind: 'new' } | { kind: 'place'; placeId: string; carry?: PlaceCarry }

const nothing = () => {}

function useMoney(bootstrap: Bootstrap, today: string) {
  const currency = workspaceCurrency(bootstrap)
  const places = bootstrap.places
  const amounts = bootstrap.placeAmounts
  const { rates, positions, positionDays } = bootstrap
  const summary = useMemo(() => moneySummary({ places: places ?? [], amounts: amounts ?? [], positions, positionDays, rates, currency, today }),
    [places, amounts, positions, positionDays, rates, currency, today])
  const { rateDay } = summary
  return { currency, summary, rateDay: rateDay && rateDay < today ? formatDayMonth(rateDay, today) : undefined }
}

const tone = (value: number) => `money-${changeTone(value)}`

/** «без GBP: нет курса», «без GBP, CHF: нет курса». */
const missingCaption = (codes: string[]) => (codes.length ? `без ${codes.join(', ')}: нет курса` : null)

type CardProps = {
  bootstrap: Bootstrap
  online: boolean
  /** Сегодняшний день по календарю телефона. */
  today: string
  onOpen: (sheet: MoneySheet) => void
  small?: boolean
  selected?: string
}

// При переходе между одной и двумя колонками соседи могут сменить и ряд, и столбец.
// Снимаем размеры только при касании. В кадре двигаем карточки и границы «Денег», не растягивая текст.
function useMoneyExpansion(canExpand: boolean) {
  const [expanded, setExpanded] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const before = useRef(new Map<HTMLElement, DOMRect>())
  useEffect(() => { if (!canExpand) setExpanded(false) }, [canExpand])
  const toggle = () => {
    tap(4)
    const grid = ref.current?.parentElement
    if (grid && !prefersReducedMotion()) {
      for (const node of grid.children) {
        if (!(node instanceof HTMLElement)) continue
        const rect = node.getBoundingClientRect()
        // Быстрый обратный тап продолжает с видимого размера, пока сетка уже в конечном.
        if (node === ref.current && node.hasAttribute('data-resizing')) {
          rect.width = parseFloat(node.style.getPropertyValue('--money-width'))
          rect.height = parseFloat(node.style.getPropertyValue('--money-height'))
        }
        before.current.set(node, rect)
      }
    }
    setExpanded((value) => !value)
  }
  useLayoutEffect(() => {
    const card = ref.current
    if (!card || !before.current.size) return
    const moves = Array.from(before.current, ([node, from]) => {
      const to = node.getBoundingClientRect()
      return { node, x: from.left - to.left, y: from.top - to.top, from, to }
    })
    before.current.clear()
    const size = moves.find(({ node }) => node === card)
    if (!size) return
    let frame = 0
    let start: number | undefined
    const clear = () => {
      cancelAnimationFrame(frame)
      for (const { node, x, y } of moves) if (x || y) node.style.translate = ''
      card.style.removeProperty('--money-width')
      card.style.removeProperty('--money-height')
      card.removeAttribute('data-resizing')
    }
    const paint = (rest: number) => {
      for (const { node, x, y } of moves) {
        if (x || y) node.style.translate = `${x * rest}px ${y * rest}px`
      }
      for (const side of ['width', 'height'] as const) {
        const value = size.to[side] + (size.from[side] - size.to[side]) * rest
        card.style.setProperty(`--money-${side}`, `${value}px`)
      }
    }
    const step = (time: number) => {
      start ??= time
      const progress = (time - start) / CARD_MOTION_MS
      if (progress >= 1) { clear(); return }
      paint(1 - trackEasing(progress))
      frame = requestAnimationFrame(step)
    }
    card.setAttribute('data-resizing', '')
    paint(1)
    frame = requestAnimationFrame(step)
    return clear
  }, [expanded])
  return { ref, expanded: canExpand && expanded, toggle, setExpanded }
}

// На свайп между вкладками подписана только раскрытая карточка. Подготовленные суммы и строки
// обычной карточки не надо рисовать заново при каждом появлении края «Аналитики».
function FoldOnLeave({ setExpanded }: { setExpanded: (value: boolean) => void }) {
  const visible = useContext(AnalyticsVisible)
  useEffect(() => { if (!visible) setExpanded(false) }, [visible, setExpanded])
  return null
}

export function MoneyCard({ bootstrap, online, today, onOpen, small = false, selected }: CardProps) {
  const { currency, summary, rateDay } = useMoney(bootstrap, today)
  const open = (next: MoneySheet) => { tap(4); onOpen(next) }
  const empty = summary.rows.length === 0
  const missing = missingCaption(summary.missingRates)
  const { ref, expanded, toggle, setExpanded } = useMoneyExpansion(small && !empty)
  const compact = small && !expanded
  const add = compact && empty
  const compactCaption = rateDay ? `курс на ${rateDay}` : 'на сегодня'
  return <div ref={ref} className={compact ? 'chart-card small money-card' : 'chart-card money-card'}>
    {expanded && <FoldOnLeave setExpanded={setExpanded}/>}
    <h2>Деньги</h2>
    {small && <button type="button" className="money-toggle" disabled={add && !online}
      aria-label={add ? 'Добавить первый кошелёк' : expanded ? 'Свернуть кошельки' : 'Показать кошельки'}
      aria-expanded={add ? undefined : expanded} aria-haspopup={add ? 'dialog' : undefined}
      onClick={add ? () => open({ kind: 'new' }) : toggle}><ChevronIcon/></button>}
    <p>{compact ? compactCaption : empty ? 'Где сколько лежит: карты, наличные, крипта, брокер' : totalCaption(currency, rateDay)}</p>
    {compact ? empty ? <p className="mini-empty">Добавьте кошельки</p> : <>
      <p className="money-total small">{formatMoneyCompact(summary.total)}{selected && currency !== selected && <> <small>{currency}</small></>}</p>
      {summary.change !== null && <p className="money-change"><span className={tone(Math.round(summary.change))}>{formatCompactChange(summary.change)}</span> с 1-го</p>}
      {missing && <p className="money-missing">{missing}</p>}
    </> : <GlideSlot view={empty ? 'empty' : 'places'} className="money-body">
      {empty ? <>
        <p className="money-empty">Добавьте кошельки и обновляйте суммы, когда захотите. Траты их не трогают.</p>
        <div className="money-places"><AddPlace label="Добавить первый кошелёк" online={online} onClick={() => open({ kind: 'new' })}/></div>
      </> : <>
        <p className="money-total">{formatWhole(summary.total)} <small>{currency}</small></p>
        {summary.change !== null && <p className="money-change"><span className={tone(Math.round(summary.change))}>{formatChange(summary.change)}</span> с {formatDayMonth(summary.firstDay, today)}</p>}
        {missing && <p className="money-missing">{missing}</p>}
        <div className="money-places">
          <PlaceRows rows={summary.rows} currency={currency} onOpen={(placeId) => open({ kind: 'place', placeId })}/>
          <AddPlace label="Добавить кошелёк" online={online} onClick={() => open({ kind: 'new' })}/>
        </div>
      </>}
    </GlideSlot>}
  </div>
}

type SheetsProps = {
  sheet: MoneySheet
  onSheet: (sheet: MoneySheet | null) => void
  workspaceId: string
  bootstrap: Bootstrap
  setBootstrap: React.Dispatch<React.SetStateAction<Bootstrap>>
  online: boolean
  today: string
  /** Сверить календарь приложения с часами телефона: шторка могла простоять открытой за полночь. */
  checkDay?: () => void
}

/** Открытая шторка «Денег»: «Новый кошелёк» или шторка места. */
export function MoneySheets({ sheet, onSheet, workspaceId, bootstrap, setBootstrap, online, today, checkDay = nothing }: SheetsProps) {
  const { currency, summary } = useMoney(bootstrap, today)
  const close = () => onSheet(null)
  const found = sheet.kind === 'place' ? summary.rows.find((row) => row.place.id === sheet.placeId) : undefined
  // Место, удалённое при открытой шторке (кем-то ещё или на другом устройстве), шторка держит до закрытия: в ней
  // «Кошелёк уже удалён», а не внезапно пропавшая шторка.
  const lastRow = useRef<MoneyRow | undefined>(undefined)
  if (found) lastRow.current = found
  const editing = found ?? (sheet.kind === 'place' && lastRow.current?.place.id === sheet.placeId ? lastRow.current : undefined)
  // Ответы сервера ложатся на данные, какими они стали к приходу ответа (places.ts): удалённое тем временем место не
  // возвращается, новая версия места не сменяется старой. Сумму кладут, только если после отправки не легло ничего новее
  // (`fresh`, workspace-api.ts).
  const savePlace = (place: Place) => setBootstrap((data) => ({ ...data, places: withPlace(data.places, place) }))
  const saveAmount = (amount: PlaceAmount) => setBootstrap((data) => ({ ...data, placeAmounts: withPlaceAmount(data, amount) }))
  // Место из ответа на создание ложится вместе с суммой и акциями, одним обновлением. После отправки легло новее — место ложится,
  // только если его на телефоне нет: иначе человек его не увидит и заведёт второй раз. Место, которое сервер назвал
  // удалённым (свой DELETE или 404), не ложится никогда.
  const applyWallet = (saved: CreatedPlace | SavedStocks, fresh: boolean) => setBootstrap((data) => {
    const { place, positions, positionDays } = saved
    const amount = 'amount' in saved ? saved.amount : null
    if (isPlaceGone(workspaceId, place.id)) return data
    if (!fresh && (data.places ?? []).some((item) => item.id === place.id)) return data
    const next = { ...data, places: withPlace(data.places, place, { add: true }) }
    if (positions && positionDays) {
      const others = withoutPlace(data, place.id)
      next.positions = [...(others.positions ?? []), ...positions]
      next.positionDays = [...(others.positionDays ?? []), ...positionDays]
    }
    return amount ? { ...next, placeAmounts: withPlaceAmount(next, amount) } : next
  })
  const applyPosition = ({ position, day }: SavedPosition) => setBootstrap((data) => ({
    ...data,
    positions: data.positions?.map((item) => item.id === position.id ? position : item),
    positionDays: [...(data.positionDays ?? []).filter((item) => item.positionId !== day.positionId || item.day !== day.day), day],
  }))
  const dropPlace = (placeId: string) => { forgetPlace(workspaceId, placeId); setBootstrap((data) => ({ ...data, ...withoutPlace(data, placeId) })) }
  if (sheet.kind === 'new') {
    return <NewPlaceSheet workspaceId={workspaceId} bootstrap={bootstrap} currency={currency} online={online} today={today} checkDay={checkDay}
      onClose={close} onGone={dropPlace} onAdd={applyWallet} onExisting={(placeId, carry) => onSheet({ kind: 'place', placeId, carry })}/>
  }
  return editing ? <PlaceSheet key={editing.place.id} row={editing} removed={!found} carry={sheet.carry} workspaceId={workspaceId} bootstrap={bootstrap} currency={currency}
    online={online} today={today} checkDay={checkDay} onClose={close} onPlace={savePlace} onStocks={applyWallet} onPosition={applyPosition} onAmount={saveAmount} onGone={dropPlace}/> : null
}

function AddPlace({ label, online, onClick }: { label: string; online: boolean; onClick: () => void }) {
  return <button type="button" className="money-add" disabled={!online} onClick={onClick}>
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M12 6.5v11M6.5 12h11"/></svg>
    {label}
  </button>
}

/*
 * Строки мест приходят и уходят плавно: добавленное место раскрывается на своём месте, удалённое сворачивается там,
 * где стояло, и карточки ниже едут следом, а не прыгают (GlideSlot, как строки легенды).
 */
function PlaceRows({ rows, currency, onOpen }: { rows: MoneyRow[]; currency: string; onOpen: (placeId: string) => void }) {
  const order = useRef<string[]>([])
  const mounted = useRef(false)
  const keys = keepLeaving(order.current, rows.map((row) => row.place.id))
  useLayoutEffect(() => { order.current = keys; mounted.current = true })
  const byId = new Map(rows.map((row) => [row.place.id, row]))
  return <>{keys.map((key) => {
    const row = byId.get(key)
    return <GlideSlot key={key} view={row ? 'shown' : null} appear={mounted.current} className="money-place-slot">
      {row && <PlaceRow row={row} currency={currency} onOpen={() => onOpen(key)}/>}
    </GlideSlot>
  })}</>
}

function PlaceRow({ row, currency, onOpen }: { row: MoneyRow; currency: string; onOpen: () => void }) {
  const { place, amount, value, daysAgo } = row
  const own = amount ? formatPlaceMoney(amount.amountMinor, amount.scale, place.currency) : ''
  const when = daysAgo === null ? '' : formatDaysAgo(daysAgo)
  // В своей валюте сумма стоит справа, если её не перевести: курса нет — в итог место не входит.
  const right = value === null ? (place.kind === 'shares' ? '—' : own) : formatWhole(value)
  const line = place.kind === 'shares' || place.currency === currency || value === null ? when : `${own} · ${when}`
  return <button type="button" className="money-place" onClick={onOpen}>
    <span>{place.name}</span>
    <b>{right}</b>
    <small className={amount?.scale !== COIN_SCALE && isStale(daysAgo) ? 'stale' : undefined}>{line}</small>
  </button>
}

function currencyInfo(bootstrap: Bootstrap, code: string, scale?: number): Currency {
  const fiat = bootstrap.currencies.find((item) => item.code === code)
  if (fiat && scale !== COIN_SCALE) return fiat
  // У места остаются восемь знаков и после удаления монеты из каталога.
  const coin = PLACE_COINS.find((item) => item.code === code) ?? bootstrap.placeCoins?.find((item) => item.code === code)
  return { code, symbol: code, decimals: scale ?? (coin ? COIN_SCALE : 2), name: coin && coin.name !== code ? coin.name : '' }
}

/** Строка поля суммы → минорные единицы; null — поле пустое или сумма не читается. */
function draftMinor(draft: string, currency: Currency) {
  if (!draft) return null
  try {
    const minor = amountToMinor(draft, currency.code, [currency])
    return Number.isSafeInteger(minor) && minor >= 0 ? minor : null
  } catch {
    return null
  }
}

// Сообщения сервера уже переведены; всё остальное — обрыв сети и прочее — своим русским текстом, без «Load failed».
const errorText = (reason: unknown, fallback: string) => (reason instanceof ApiError ? reason.message : fallback)

/** Сегодняшний день телефона в момент действия: шторка могла простоять открытой за полночь. */
const phoneToday = () => localDateKey(new Date())

function placeInput(value: string, currency: Currency) {
  const draft = sanitizeAmount(value, currency.decimals)
  return currency.decimals === COIN_SCALE && Number(draft) > 10_000_000 ? null : draft
}

function AmountField({ label = 'Сколько сейчас', value, currency, description = currency.code, focus = false, disabled, onChange, inline, onCurrency }: {
  label?: string; value: string; currency: Currency; description?: string; focus?: boolean; disabled: boolean; onChange: (value: string) => void
  inline?: boolean; onCurrency?: () => void
}) {
  const unitId = useId()
  const field = <span className={currency.decimals === COIN_SCALE ? 'place-amount coin' : 'place-amount'}>
    <input
      inputMode="decimal"
      autoComplete="off"
      aria-label={label}
      aria-describedby={unitId}
      placeholder="0"
      disabled={disabled}
      {...(focus ? { 'data-dialog-initial-focus': true } : {})}
      value={formatAmountInput(value)}
      onChange={(event) => {
        const next = placeInput(event.target.value, currency)
        if (next !== null) onChange(next)
      }}
    />
    <span hidden id={unitId}>{description}</span>
    {onCurrency
      ? <button className="stock-currency" type="button" aria-label="Валюта" aria-describedby={unitId} aria-haspopup="dialog" disabled={disabled} onClick={onCurrency}>{currency.symbol}</button>
      : <small aria-hidden="true">{currency.symbol}</small>}
  </span>
  return inline ? field : <label>{label}{field}</label>
}

/** Пересчёт в валюту пространства, под ним — изменение с прошлого раза. */
function DraftHint({ place, minor, decimals, bootstrap, currency, today }: { place: Pick<Place, 'id' | 'currency'>; minor: number | null; decimals: number; bootstrap: Bootstrap; currency: string; today: string }) {
  if (minor === null) return null
  const draft = placeDraft({ place, amounts: bootstrap.placeAmounts ?? [], positions: bootstrap.positions, positionDays: bootstrap.positionDays, draftMajor: minor / 10 ** decimals, scale: decimals, rates: bootstrap.rates, currency, today })
  const value = place.currency === currency ? null : draft.value
  const { base } = draft
  const day = decimals === COIN_SCALE ? coinRateDay(bootstrap.rates, place.currency, currency) : null
  if (decimals === COIN_SCALE && value === null) return <>Нет курса {place.currency}</>
  return <>
    {value !== null && <>≈ <b>{formatWhole(value)}</b> {currency}{day && day < today && ` · курс на ${formatDayMonth(day, today)}`}</>}
    {base && <>
      {'\n'}
      {decimals === COIN_SCALE
        ? <span className={tone(base.delta)}>{formatChange(base.delta)} с {formatDayMonth(base.day, today)}</span>
        : <><span className={tone(base.delta)}>{formatPlaceChange(base.delta, decimals, place.currency)}</span> с {formatDayMonth(base.day, today)}</>}
    </>}
  </>
}

function CoinChart({ place, bootstrap, currency, today }: { place: Place; bootstrap: Bootstrap; currency: string; today: string }) {
  const history = useMemo(() => coinHistory(place, bootstrap.placeAmounts ?? [], bootstrap.rates, currency, today),
    [place, bootstrap.placeAmounts, bootstrap.rates, currency, today])
  if (!history) return null
  const { from, values } = history
  const words = currencyInWords(currency)
  const title = `${words[0].toUpperCase()}${words.slice(1)}, с ${formatDayMonth(from, today)}`
  const low = Math.min(...values)
  const high = Math.max(...values)
  const path = values.map((value, i) => {
    const x = 4 + 344 * i / Math.max(1, values.length - 1)
    const y = high === low ? 41 : 6 + 70 * (high - value) / (high - low)
    return `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`
  }).join('')
  return <div className="place-history coin-chart">
    <h3>{title}</h3>
    <svg role="img" aria-label={title} viewBox="0 0 352 80" preserveAspectRatio="none">
      {values.length === 1 ? <circle cx="176" cy="41" r="3" fill="var(--sage)"/> : <>
        <path d={`${path}L348,76L4,76Z`} fill="var(--sage)" fillOpacity=".14"/>
        <path d={path} fill="none" stroke="var(--sage)" strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke"/>
      </>}
    </svg>
  </div>
}

function useWalletMessage(problem: string | null, online: boolean) {
  const id = useId()
  const text = problem || (!online && 'Кошельки можно менять только при подключении к сети.')
  return text ? { id, text, error: !!problem } : null
}

type WalletMessage = ReturnType<typeof useWalletMessage>

// Скрытая подсказка сохраняет высоту даже при переносе суммы или даты.
function WalletHint({ message, withChange, children }: {
  message: WalletMessage; withChange?: boolean; children: React.ReactNode
}) {
  return <p className={withChange ? 'place-hint wallet with-change' : 'place-hint wallet'} role={message ? undefined : 'status'}>
    <span aria-hidden={message ? true : undefined}>{children}</span>
    {message && <span id={message.id} className={message.error ? 'place-error' : 'place-offline'}
      role={message.error ? 'alert' : undefined} aria-live={message.error ? undefined : 'polite'}>{message.text}</span>}
  </p>
}

const amountText = (amount: PlaceAmount | undefined) => (amount ? assetAmountInput(amount.amountMinor, amount.scale) : '')
const nameConflict = (name: string, button = 'Сохранить') => `Название уже меняли на другом устройстве, сейчас — «${name}». «${button}» ещё раз оставит ваше.`

function versionConflict(reason: unknown) {
  return reason instanceof ApiError && reason.code === 'VERSION_CONFLICT' ? (reason.details as { current?: Place } | undefined)?.current : undefined
}

/** Сохранение, которое ещё принадлежит открытой шторке и вошедшему человеку (useOwnSave). */
type Own = { live: () => boolean; signal: AbortSignal }

/**
 * Сохранение принадлежит открытой шторке, вошедшему человеку и пространству, с которыми началось. own() в момент нажатия
 * запоминает их и отдаёт `live()` — проверку после каждого ожидания: шторку закрыли или что-то сменилось — стоп, дальше
 * ничего не уходит и ничего не ложится ни на экран, ни в кэш. Закрытая шторка отменяет и свой запрос (`signal`): его
 * ответ, как и ответ другой сессии, номеров мест не трогает (workspace-api.ts).
 */
function useOwnSave(workspaceId: string): () => Own {
  const state = useRef<{ workspaceId: string; controller: AbortController | null }>({ workspaceId, controller: null })
  state.current.workspaceId = workspaceId
  useEffect(() => {
    const shared = state.current
    const controller = new AbortController()
    shared.controller = controller
    return () => { shared.controller = null; controller.abort() }
  }, [])
  return () => {
    const shared = state.current
    const { controller, workspaceId: workspace } = shared
    const owner = getSessionContext()
    return {
      signal: controller?.signal ?? AbortSignal.abort(),
      live: () => controller !== null && shared.controller === controller && shared.workspaceId === workspace && isSameSession(owner),
    }
  }
}

/** Сумма, которая уже ушла на сервер и могла записаться, и её день: повтор той же суммы идёт за её день. */
type Sent = { minor: number; day: string }

/**
 * Черновик шторки «Новый кошелёк», когда место уже было добавлено одной из прошлых попыток (409): название и сумма — те,
 * что человек поменял после попытки, которая место записала (не поменял — они уже у места, и место показывает своё,
 * даже если его потом поменял кто-то ещё); `sent` — сумма и день той попытки; `note` — строка под полями.
 */
type PlaceCarry = { name: string | null; amount: string | null; sent: Sent | null; note: string }

/*
 * Шторка места. Сумма — последний сохранивший побеждает: «Сохранить» записывает её за день, определённый в момент
 * нажатия, — сегодня телефона (шторка могла простоять за полночь: приложение сразу переходит на этот день), а повтор
 * отправленной суммы — за её день, что бы ни стало с названием. Вторая сумма за день заменяет первую. Подсказка
 * сравнивает сумму с прошлым разом, «Раньше» — дни обновлений, новые сверху.
 *
 * Название — по версии, как у категорий: уходит с версией, от которой человек начал. 409 приносит нынешнее место, оно
 * ложится (телефон мог знать место и новее — тогда берётся его): совпало с введённым — название сохранено, нет — черновик
 * остаётся, а следующее «Сохранить» уйдёт с версией того места, которое человеку показали. 409 сумму не останавливает.
 * Каждый ответ сразу становится основой шторки: сохранённое название и записанная сумма больше не отправляются, а если
 * что-то не дошло, повтор отправит только недошедшее.
 *
 * Нетронутое поле следует за свежими данными: вернулось приложение на передний план, второй участник переименовал место
 * — в поле уже новое. Тронутое хранит ввод. Отправляется только то, что человек поменял. Шторку «Новый кошелёк», которая
 * стала шторкой этого места, человек уже заполнил: её черновик (`carry`) — тронутые поля.
 */
function PlaceSheet({ row, removed, carry, workspaceId, bootstrap, currency, online, today, checkDay, onClose, onPlace, onAmount, onStocks, onPosition, onGone }: {
  onPosition: (saved: SavedPosition) => void
  row: MoneyRow; removed: boolean; carry?: PlaceCarry; workspaceId: string; bootstrap: Bootstrap; currency: string; online: boolean; today: string; checkDay: () => void
  onClose: () => void; onPlace: (place: Place) => void; onStocks: (saved: SavedStocks, fresh: boolean) => void; onAmount: (amount: PlaceAmount) => void; onGone: (placeId: string) => void
}) {
  const { place, cash: shown } = row
  const unit = currencyInfo(bootstrap, place.kind === 'shares' ? currency : place.currency, shown?.scale)
  const coin = unit.decimals === COIN_SCALE
  // Тронутые поля: введённая сумма; название — с именем и версией места, от которых человек начал (с ней уходит PATCH).
  const [amountDraft, setAmountDraft] = useState<string | null>(carry?.amount ?? null)
  const [nameEdit, setNameEdit] = useState<{ draft: string; from: string; version: number } | null>(() => (
    carry?.name != null && carry.name.trim() !== place.name ? { draft: carry.name, from: place.name, version: place.version } : null
  ))
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(carry?.note ?? null)
  // Место, сеть и удаление на сейчас: после ответа сервера и подтверждения шторка сверяется с ними, а не с тем, что было
  // при нажатии.
  const now = useRef({ online, removed, place })
  now.current = { online, removed, place }
  // Повтор отправленной суммы идёт на её день: первая попытка могла дойти, и сумма не должна разъехаться на два дня.
  const sent = useRef<Sent | null>(carry?.sent ?? null)
  const own = useOwnSave(workspaceId)
  const { confirm, prompt, dismiss } = useConfirm()
  // Название, про которое спрашивает открытое подтверждение удаления.
  const asked = useRef<string | null>(null)
  // Подтверждение закрывается, когда удалить нельзя или нечего (нет сети, место удалено) и когда оно спрашивает про
  // прежнее название: место переименовали, пока оно было открыто, — remove() спросит заново.
  useEffect(() => { if (!online || removed || (asked.current !== null && asked.current !== place.name)) dismiss() }, [online, removed, place.name, dismiss])
  const draft = amountDraft ?? amountText(shown)
  const name = nameEdit ? nameEdit.draft : place.name
  const minor = place.kind === 'shares' ? 0 : draftMinor(draft, unit)
  const { placeAmounts, positions, positionDays, rates } = bootstrap
  const stocks = useMemo(() => place.kind === 'shares' ? stocksOnDay({ positions, positionDays, currency, rates }, place.id, today, unit.decimals) : null,
    [place.kind, place.id, positions, positionDays, today, unit.decimals, currency, rates])
  const portfolio = useStockDrafts(bootstrap, currency, () => setProblem(null), stocks?.rows, onPosition)
  const message = useWalletMessage(removed ? 'Кошелёк уже удалён.' : problem, online)
  const history = useMemo(() => stocks ? [] : placeHistory(placeAmounts ?? [], place.id, today, { positions, positionDays }),
    [placeAmounts, positions, positionDays, place.id, today, stocks])
  // Удалённое место держит последнюю историю: шторка не прыгает, пока человек читает «Кошелёк уже удалён».
  const keptHistory = useRef(history)
  if (!removed) keptHistory.current = history
  const shownHistory = removed ? keptHistory.current : history
  const trimmed = name.trim()
  const valid = minor !== null && trimmed.length > 0 && portfolio.valid
  const locked = busy || removed
  // Для выхода сравниваем с тем, что сейчас на экране. Сохранить ту же
  // сумму за новый день по-прежнему можно явным нажатием «Сохранить».
  const dirty = !removed && (trimmed !== place.name || portfolio.dirty ||
    (amountDraft !== null && minor !== (shown?.amountMinor ?? null)))
  const save = async () => {
    if (!valid || busy || !online || removed) return
    // День записи — в момент нажатия, до всякого ожидания.
    const phoneDay = phoneToday()
    if (phoneDay !== today) checkDay()
    const day = sent.current?.minor === minor ? sent.current.day : phoneDay
    // Сумму трогали — она уходит, даже та же самая: «проверили, всё так». С тем, что знает телефон, не сравниваем:
    // другой участник мог записать своё, а последний сохранивший побеждает.
    const putting = !stocks && amountDraft !== null
    // Название поменял человек: ввёл не то, с чего начал, и не то, что уже стоит у места.
    const renaming = nameEdit !== null && trimmed !== nameEdit.from && trimmed !== place.name
    if (!renaming && !putting && !portfolio.changes.length) { onClose(); return }
    const mine = own()
    setProblem(null)
    setBusy(true)
    const deadline = performance.now() + DIRECT_SAVE_MS
    // Место, чьё название человек не видел, когда сохранял (409); null — конфликта названия нет.
    let renamed: Place | null = null
    // Конфликт названия сверяется с местом на экране — телефон мог узнать версию новее. Совпало с введённым — название
    // сохранено; нет — черновик остаётся, и следующее нажатие уйдёт с версией этого места.
    const settle = (current: Place) => {
      const onScreen = now.current.place
      const latest = onScreen.id === current.id && onScreen.version > current.version ? onScreen : current
      if (latest.name === trimmed) { setNameEdit(null); return null }
      setNameEdit({ draft: trimmed, from: latest.name, version: latest.version })
      return latest
    }
    try {
      if (stocks) {
        const saved = await saveStocks(workspaceId, place.id, {
          day: phoneDay, ...(renaming ? { name: trimmed, version: nameEdit.version } : {}), positions: portfolio.changes,
        }, mine.signal)
        if (!mine.live()) return
        onStocks(saved.value, saved.fresh)
        onClose()
        return
      }
      if (renaming) {
        try {
          const saved = await updatePlace(workspaceId, place.id, { name: trimmed, version: nameEdit.version }, mine.signal)
          if (!mine.live()) return
          onPlace(saved)
          // Название сохранено: поле снова идёт за данными, и повтор после сбоя суммы его не отправит.
          setNameEdit(null)
        } catch (reason) {
          const current = versionConflict(reason)
          if (!current || !mine.live()) throw reason
          onPlace(current)
          renamed = settle(current)
        }
      }
      if (putting) {
        // Если перед суммой ушло название, у обоих запросов один предел от нажатия.
        const remaining = deadline - performance.now()
        if (remaining <= 0) throw saveTimeout()
        sent.current = { minor, day }
        const saved = await putPlaceAmount(workspaceId, place.id, day, minor, mine.signal, remaining)
        if (!mine.live()) return
        if (saved.fresh) onAmount(saved.value)
        sent.current = null
        setAmountDraft(null)
      }
      // После всех ожиданий: о конфликте говорим по месту, которое на экране сейчас, — с его версией уйдёт следующее нажатие.
      if (renamed) renamed = settle(renamed)
      if (!renamed) { onClose(); return }
      setProblem(`${putting ? 'Сумма сохранена. ' : ''}${nameConflict(renamed.name)}`)
    } catch (reason) {
      if (!mine.live()) return
      // Место удалили, пока шторка была открыта: оно уходит из карточки, шторка остаётся с «Кошелёк уже удалён».
      if (isObjectNotFound(reason)) { onGone(place.id); return }
      if (stocks && reason instanceof ApiError && reason.code === 'VERSION_CONFLICT') {
        const { current, position } = reason.details as { current?: Place; position?: PlacePosition }
        if (current) {
          onPlace(current)
          settle(current)
          setProblem(nameConflict(current.name))
          return
        }
        if (position) {
          portfolio.edit(position.id, { version: position.version })
          setProblem(nameConflict(position.name))
          return
        }
      }
      if (renamed) renamed = settle(renamed)
      const failed = errorText(reason, 'Не удалось сохранить кошелёк. Проверьте связь и повторите.')
      setProblem(renamed ? `${failed} ${nameConflict(renamed.name)}` : failed)
    } finally {
      setBusy(false)
    }
  }
  const remove = async () => {
    if (busy || !online || removed) return
    const mine = own()
    for (;;) {
      const asking = now.current.place.name
      asked.current = asking
      const yes = await confirm({
        title: `Удалить «${asking}»?`,
        message: 'Кошелёк пропадёт у всех участников, его суммы — и из прошлых месяцев в «Деньгах по месяцам». Записанные траты это не тронет.',
        confirmLabel: 'Удалить',
        danger: true,
      })
      asked.current = null
      if (!mine.live() || now.current.removed) return
      // Подтверждение закрылось само, потому что пропала сеть (эффект выше): говорим, почему место осталось.
      if (!now.current.online) { setProblem('Нет сети — кошелёк не удалён. Удалить можно при подключении.'); return }
      // Место переименовали, пока подтверждение было открыто: спрашиваем заново, уже с нынешним названием.
      if (now.current.place.name !== asking) continue
      if (!yes) return
      break
    }
    setBusy(true); setProblem(null)
    try {
      await deletePlace(workspaceId, place.id, mine.signal)
      if (!mine.live()) return
      onGone(place.id)
      onClose()
    } catch (reason) {
      if (!mine.live()) return
      // Уже удалённое кем-то другим — то, чего и хотели.
      if (isObjectNotFound(reason)) { onGone(place.id); onClose(); return }
      setProblem(errorText(reason, 'Не удалось удалить кошелёк. Проверьте связь и повторите.'))
    } finally {
      setBusy(false)
    }
  }
  const nameField = <label>Название<input maxLength={80} aria-invalid={!trimmed} value={name} disabled={locked}
    onChange={(event) => { const value = event.target.value; setProblem(null); setNameEdit((edit) => ({ draft: value, from: edit ? edit.from : place.name, version: edit ? edit.version : place.version })) }}/></label>
  return <><PlaceEditor title={place.name} busy={busy} dirty={dirty} onClose={onClose} onSave={save}
    submit={<button className="primary" disabled={locked || !valid || !online} aria-describedby={message?.id}>{busy ? 'Сохраняем…' : 'Сохранить'}</button>}
    removal={{ prompt, disabled: locked || !online, ask: remove }}>
    {stocks ? <>
      {nameField}
      <StockFields message={message} portfolio={portfolio} unit={unit} today={today} previousDay={stocks.previousDay} locked={locked} online={online}/>
    </> : <>
      <AmountField value={draft} currency={unit} focus disabled={locked}
        onChange={(value) => { setProblem(null); setAmountDraft(value) }}/>
      <WalletHint message={message} withChange>
        {!removed && <DraftHint place={place} minor={minor} decimals={unit.decimals} bootstrap={bootstrap} currency={currency} today={today}/>}
      </WalletHint>
      {coin && <CoinChart place={place} bootstrap={bootstrap} currency={currency} today={today}/>}
      {shownHistory.length > 0 && <div className={coin ? 'place-history coin' : 'place-history'} role="group" aria-labelledby="place-history-title">
        <h3 id="place-history-title">Раньше</h3>
        {shownHistory.map(({ day, amount, delta }) => <div key={day} className="place-history-row">
          <span>{formatDayMonth(day, today)}{coin && delta === null && (amount.coinBase?.added ?? true) && ' · кошелёк добавлен'}</span>
          <b>{formatPlaceMoney(amount.amountMinor, amount.scale, place.currency)}</b>
          {delta ? <em className={tone(delta)}>{formatPlaceDelta(delta, amount.scale)}</em> : null}
        </div>)}
      </div>}
      {nameField}
    </>}
  </PlaceEditor>{portfolio.picker}</>
}

/** Попытка «Добавить» без ответа: могла записать место. */
type Attempt = Sent & { name: string; currency: string }

const lastOf = <T,>(list: T[], test: (item: T) => boolean) => [...list].reverse().find(test)

/*
 * Что из «Нового места» переходит в шторку места, которое уже было добавлено (409). Записала его одна из прошлых попыток
 * без ответа — первая дошедшая: повтор с другими полями сервер не пишет. Поле переходит, если человек ввёл не то, что
 * сейчас у места, и поменял его после записавшей попытки. Какая попытка записала, видно по сохранённому: попытка с тем
 * же значением в этом поле. Такой нет — поле после записи поменял кто-то ещё: значение, которое уже уходило, тогда не
 * переходит (шторка показывает то, что у места), а новое — переходит.
 */
function carryOver(earlier: Attempt[], place: Place, amount: PlaceAmount | null, typed: { name: string; currency: string; minor: number; draft: string }): PlaceCarry {
  const changed = <T,>(value: T, saved: T, sent: T[]) => value !== saved && (sent.includes(saved) || !sent.includes(value))
  const same = place.currency === typed.currency
  // Сумма записывается в валюте места: попытки в другой валюте её не записали.
  const here = earlier.filter((item) => item.currency === place.currency)
  const saved = amount?.amountMinor ?? null
  const wrote = lastOf(here, (item) => item.minor === saved) ?? here.at(-1)
  return {
    name: changed(typed.name.trim(), place.name, earlier.map((item) => item.name)) ? typed.name : null,
    amount: same && changed<number | null>(typed.minor, saved, here.map((item) => item.minor)) ? typed.draft : null,
    sent: wrote ? { minor: wrote.minor, day: wrote.day } : null,
    note: `Этот кошелёк уже был добавлен${same ? '' : ` в ${place.currency} — валюту кошелька не поменять`}. Нажмите «Сохранить», чтобы записать правки.`,
  }
}

const placeTypes = [
  { value: 'sum', label: 'Валюта' },
  { value: 'crypto', label: 'Крипта' },
  { value: 'shares', label: 'Акции' },
] as const

/*
 * «Новый кошелёк»: название, валюта (та же шторка валют, что на «Расходе») и сколько там сейчас. Один id на шторку и
 * один день на одну и ту же сумму: повтор после сбоя сети — тот же запрос, и сервер узнаёт его (200 с тем, что
 * сохранено); день суммы, которая уже ушла, остаётся её днём, что бы ни стало с названием. Если человек после сбоя
 * что-то поправил, а прошлая попытка всё-таки дошла, сервер отвечает 409 с сохранённым местом: оно ложится, и шторка
 * становится обычной шторкой этого места с тем, что человек поменял (carryOver). Ничего не уходит до следующего
 * нажатия — дальше всё как у шторки места (PlaceSheet). Историю, которая успела появиться у места на сервере, приносит
 * следующая загрузка.
 */
function NewPlaceSheet({ workspaceId, bootstrap, currency, online, today, checkDay, onClose, onGone, onAdd, onExisting }: {
  workspaceId: string; bootstrap: Bootstrap; currency: string; online: boolean; today: string; checkDay: () => void
  onClose: () => void; onGone: (placeId: string) => void
  /** Место из ответа сервера вместе с суммой; `fresh` — после отправки не легло ничего новее. */
  onAdd: (created: CreatedPlace, fresh: boolean) => void
  /** Открыть уже добавленное место (409) с черновиком. */
  onExisting: (placeId: string, carry: PlaceCarry) => void
}) {
  const id = useRef('')
  if (!id.current) id.current = crypto.randomUUID()
  // Попытки без ответа — каждая могла записать место.
  const attempts = useRef<Attempt[]>([])
  const [name, setName] = useState('')
  const [type, setType] = useState<typeof placeTypes[number]['value']>('sum')
  const shares = type === 'shares'
  const coin = type === 'crypto'
  const available = bootstrap.placeCoins ?? PLACE_COINS
  // Имя общее. Количество монет не переносим в деньги и наоборот.
  const [fields, setFields] = useState(() => {
    const fiat = currencyInfo(bootstrap, currency)
    const firstCoin = PLACE_COINS.find((item) => available.some(({ code }) => code === item.code)) ?? available[0] ?? PLACE_COINS[0]
    return {
      sum: { unit: fiat, draft: '' },
      crypto: { unit: currencyInfo(bootstrap, firstCoin.code, COIN_SCALE), draft: '' },
    }
  })
  const initialFields = useRef(fields).current
  const { unit, draft } = shares ? { unit: currencyInfo(bootstrap, currency), draft: '' } : fields[type]
  const { code } = unit
  const unitLabel = coin ? 'Монета' : 'Валюта'
  const [currencyOpen, setCurrencyOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const message = useWalletMessage(problem, online)
  const portfolio = useStockDrafts(bootstrap, currency, () => setProblem(null))
  const own = useOwnSave(workspaceId)
  const listed = !coin || available.some((item) => item.code === code)
  const minor = shares ? 0 : listed ? draftMinor(draft, unit) : null
  const trimmed = name.trim()
  const valid = minor !== null && trimmed.length > 0 && (!shares || portfolio.valid)
  // Переключение типа оставляет ввод и в других разделах.
  const dirty = !!trimmed || type !== 'sum' || portfolio.dirty || !!fields.sum.draft || !!fields.crypto.draft ||
    fields.sum.unit.code !== initialFields.sum.unit.code || fields.crypto.unit.code !== initialFields.crypto.unit.code
  // Место из прошлой попытки уже удалили: на телефоне его больше нет, «Добавить» заведёт новое с новым id.
  const startOver = (placeId: string) => {
    onGone(placeId)
    id.current = crypto.randomUUID()
    attempts.current = []
    portfolio.renewIds()
    setProblem('Этот кошелёк уже успели удалить. «Добавить» заведёт его заново.')
  }
  const submit = async () => {
    if (!valid || busy || !online) return
    // Шторка могла простоять за полночь: место заводится с суммой на сегодня телефона, и приложение сразу на этом дне.
    const phoneDay = phoneToday()
    if (phoneDay !== today) checkDay()
    const earlier = attempts.current
    const day = lastOf(earlier, (item) => item.minor === minor && item.currency === code)?.day ?? phoneDay
    attempts.current = [...earlier, { name: trimmed, currency: code, minor, day }]
    const mine = own()
    setBusy(true); setProblem(null)
    try {
      const created = await createPlace(workspaceId, {
        id: id.current, name: trimmed, currency: code, day,
        ...(shares ? { kind: 'shares', positions: portfolio.additions } : { amountMinor: minor }),
      }, mine.signal)
      if (!mine.live()) return
      const { place, amount, conflict } = created.value
      if (place.archivedAt) { startOver(place.id); return }
      onAdd(created.value, created.fresh)
      if (shares && conflict) {
        setProblem('Кошелёк уже добавлен с другими данными. Закройте шторку и откройте его для правки.')
        return
      }
      if (!conflict) { onClose(); return }
      // Место добавила прошлая попытка, эта ничего не записала: шторка становится шторкой места с тем, что человек
      // поменял. Сумма в другой валюте к месту не перейдёт — валюту кошелька не поменять.
      onExisting(place.id, carryOver(earlier, place, amount, { name, currency: code, minor, draft }))
    } catch (reason) {
      if (!mine.live()) return
      // Отказ ничего не записал: могли записаться только прежние попытки.
      if (reason instanceof ApiError && reason.status >= 400 && reason.status < 500) attempts.current = earlier
      setProblem(errorText(reason, 'Не удалось добавить кошелёк. Проверьте связь и повторите.'))
    } finally {
      setBusy(false)
    }
  }
  return <>
    <PlaceEditor title="Новый кошелёк" dirty={dirty} busy={busy} onClose={onClose} onSave={submit}
      submit={<button className="primary" disabled={busy || !valid || !online} aria-describedby={message?.id}>{busy ? 'Добавляем…' : 'Добавить'}</button>}>
      <p className="sheet-copy">Карта, наличные, крипта, брокер. Кошелёк видят все участники.</p>
      <label>Название<input data-dialog-initial-focus maxLength={80} value={name} disabled={busy} onChange={(event) => { setProblem(null); setName(event.target.value) }}/></label>
      <div className="segmented" role="group" aria-label="Тип кошелька">
        {placeTypes.map(({ value, label }) => <button key={value} type="button" disabled={busy} aria-pressed={type === value}
          className={type === value ? 'selected' : ''} onClick={() => { setProblem(null); setType(value) }}>{label}</button>)}
      </div>
      {!shares && <CurrencyField label={unitLabel} unit={unit} open={currencyOpen} busy={busy} onOpen={() => setCurrencyOpen(true)}/>}
      {shares
        ? <StockFields message={message} portfolio={portfolio} unit={unit} today={today} locked={busy} online={online}/>
        : <>
          <AmountField label={coin ? 'Сколько монет' : undefined} value={draft} currency={unit} disabled={busy}
            onChange={(value) => { setProblem(null); setFields({ ...fields, [type]: { unit, draft: value } }) }}/>
          <WalletHint message={message}>
            <DraftHint place={{ id: id.current, currency: code }} minor={minor} decimals={unit.decimals} bootstrap={bootstrap} currency={currency} today={today}/>
          </WalletHint>
        </>}
    </PlaceEditor>
    {shares && portfolio.picker}
    {currencyOpen && <CurrencySheet currencies={bootstrap.currencies} used={['RSD', 'EUR', 'RUB', 'USD']}
        coins={coin ? { pinned: PLACE_COINS, all: available } : undefined} selected={code} onClose={() => setCurrencyOpen(false)}
        onSelect={(next) => {
          setCurrencyOpen(false)
          if (next === code) return
          setProblem(null)
          const unit = currencyInfo(bootstrap, next, coin ? COIN_SCALE : undefined)
          setFields({ ...fields, [type]: { unit, draft: placeInput(draft, unit) ?? '' } })
        }}/>}
  </>
}

const exitQuestion = { title: 'Выйти без сохранения?', message: 'Правки не сохранятся.', confirmLabel: 'Выйти', danger: true }

/** И выход, и удаление на время заменяют содержимое формы. Черновик живёт у родителя. */
function PlaceEditor({ title, busy, dirty, removal, onClose, onSave, submit, children }: {
  title: string; busy: boolean; dirty: boolean; submit: React.ReactNode; onClose: () => void; onSave: () => void; children: React.ReactNode
  removal?: { prompt: ReturnType<typeof useConfirm>['prompt']; disabled: boolean; ask: () => void }
}) {
  const [exiting, setExiting] = useState(false)
  const height = useRef(0)
  const prompt = exiting ? {
    options: exitQuestion,
    onResult: (answer: ConfirmResult) => {
      if (answer === 'confirm') onClose()
      else setExiting(false)
    },
  } : removal?.prompt
  const close = () => {
    if (busy) return
    if (prompt) prompt.onResult(false)
    else if (!dirty) onClose()
    else {
      height.current = dialogRef.current?.offsetHeight ?? 0
      setExiting(true)
    }
  }
  const dialogRef = useDialog(close, !busy, prompt?.options)
  const titleId = useId()
  return <div className="sheet-backdrop" onMouseDown={close}>
    <form ref={dialogRef as React.Ref<HTMLFormElement>} className={prompt ? 'bottom-sheet confirm-sheet place-confirm' : 'bottom-sheet editor place-sheet'}
      style={prompt ? { height: height.current } : undefined} role={prompt ? 'alertdialog' : 'dialog'} aria-modal="true"
      aria-labelledby={prompt ? 'confirm-title' : titleId} aria-describedby={prompt ? 'confirm-message' : undefined} noValidate
      onSubmit={(event) => { event.preventDefault(); if (!prompt) onSave() }} onMouseDown={(event) => event.stopPropagation()}>
      {prompt ? <ConfirmSheetContent {...prompt}/> : <>
        <div className="sheet-handle"/>
        <div className="sheet-title"><h2 id={titleId}>{title}</h2><button type="button" className="icon-button" disabled={busy} aria-label="Закрыть" onClick={close}>×</button></div>
        <div className="sheet-body">{children}</div>
        {submit}
        {removal && <button type="button" className="danger-link" disabled={removal.disabled} onClick={() => {
          height.current = dialogRef.current?.offsetHeight ?? 0
          removal.ask()
        }}>Удалить кошелёк</button>}
      </>}
    </form>
  </div>
}

function CurrencyField({ label, unit, open, busy, onOpen }: {
  label: string; unit: Currency; open: boolean; busy: boolean; onOpen?: () => void
}) {
  const unitId = useId()
  return <label>{label}<button type="button" className="select-trigger" aria-label={label} aria-describedby={unitId} disabled={busy || !onOpen}
    aria-haspopup={onOpen ? 'dialog' : undefined} aria-expanded={onOpen && open} onClick={onOpen}>
    <span id={unitId}>{unit.code}{unit.name ? ` · ${unit.name}` : ''}</span>{onOpen && <ChevronIcon/>}
  </button></label>
}

function StockTotal({ stocks, unit, today }: {
  stocks: ReturnType<typeof stockTotals> & { previousDay?: string }; unit: Currency; today: string
}) {
  const { totalMinor: total, changeMinor: change, previousDay, missingRates } = stocks
  if (total === null) return <>Нет курса {missingRates.join(', ')}</>
  const display = (minor: bigint) => {
    const value = Number(minor) / 10 ** unit.decimals
    return value < 1 ? cachedNumberFormat('ru-RU', { maximumFractionDigits: unit.decimals }).format(value) : formatWhole(value)
  }
  return <>
    Всего ≈ <b>{display(total)}</b> {unit.code}
    {previousDay && change !== null && change !== 0n && <>{'\n'}<span className={tone(Number(change))}>{change > 0n ? '▲' : '▼'} ≈ {display(change < 0n ? -change : change)} {unit.code}</span> с {formatDayMonth(previousDay, today)}</>}
  </>
}

type StockEdit = {
  moex?: (MoexPaper & { priceDay: string; priceE4: number; currency: string }) | null
  name?: string; version?: number; shares?: string; price?: string; removed?: boolean
  /** Указана только у добавленных на телефоне строк, пока кошелёк не сохранён. */
  currency?: string
}

// Введённые строки остаются в шторке, в том числе пустые и дробные с запятой на конце.
// Нетронутые поля берём из последнего ответа сервера, а на запись отправляем только изменения.
function useStockDrafts(bootstrap: Bootstrap, currency: string, onEdit: () => void, saved: StockRow[] = [],
  onPosition?: (saved: SavedPosition) => void) {
  const [linking, setLinking] = useState(false)
  const [edits, setEdits] = useState<Record<string, StockEdit>>({})
  const [open, setOpen] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)
  const edit = (id: string, fields: StockEdit) => {
    onEdit()
    setEdits((all) => ({ ...all, [id]: { ...all[id], ...fields } }))
  }
  const originals = new Map(saved.map((row) => [row.position.id, row]))
  const ids = [...originals.keys(), ...Object.keys(edits).filter((id) => edits[id].currency && !originals.has(id))]
  const additions: NewPosition[] = []
  const changes: PositionChange[] = []
  const rows = ids.map((id) => {
    const original = originals.get(id)
    const draft = edits[id] ?? {}
    const unit = currencyInfo(bootstrap, draft.moex?.currency ?? original?.position.currency ?? draft.currency!)
    const name = draft.name ?? original?.position.name ?? ''
    const shares = draft.shares ?? (original ? assetAmountInput(original.current.sharesE6, 6) : '')
    const moex = draft.moex === undefined ? original?.position.moex : draft.moex
    const priceDay = draft.moex?.priceDay ?? original?.current.priceDay ?? original?.current.day
    const price = draft.moex ? assetAmountInput(draft.moex.priceE4, 4)
      : draft.price ?? (original ? assetAmountInput(original.current.priceE4, 4) : '')
    const previous = original?.position.currency === unit.code ? original?.previous : undefined
    const quantityUnit = { ...unit, decimals: 6, symbol: 'шт.' }
    const priceUnit = { ...unit, decimals: 4 }
    const sharesE6 = draftMinor(shares, quantityUnit)
    const priceE4 = draftMinor(price, priceUnit)
    const current = sharesE6 !== null && priceE4 !== null ? { sharesE6, priceE4 } : null
    const invalid = (shares !== '' && sharesE6 === null) || (price !== '' && priceE4 === null)
    const trimmed = name.trim()
    if (draft.removed) {
      if (original) changes.push({ id, removed: true })
    } else if (current && trimmed) {
      const values = { shares: assetAmountInput(current.sharesE6, 6), price: assetAmountInput(current.priceE4, 4) }
      const paper = draft.moex && { secid: draft.moex.secid, board: draft.moex.board }
      if (!original) {
        const added = { id, name: trimmed, currency: unit.code, ...values, ...(paper ? { moex: paper } : {}) }
        additions.push(added)
        changes.push(added)
      } else {
        const rename = trimmed !== original.position.name
        const priced = sharesE6 !== original.current.sharesE6 || priceE4 !== original.current.priceE4
        const linkChanged = !!paper || (paper === null && !!original.position.moex)
        const numbers = moex ? { shares: values.shares } : values
        if (rename || priced || linkChanged) changes.push({
          id, ...(rename ? { name: trimmed, version: draft.version ?? original.position.version } : {}),
          ...(priced || linkChanged ? numbers : {}),
          ...(linkChanged ? { moex: paper } : {}),
        })
      }
    }
    return { id, original, previous, moex, priceDay, name, shares, price, unit, priceUnit, quantityUnit, priceE4, current, invalid,
      version: draft.version ?? original?.position.version, removed: draft.removed, valid: !!draft.removed || (!!trimmed && !!current) }
  })
  const add = () => {
    const id = crypto.randomUUID()
    edit(id, { currency: lastOf(rows, (row) => !row.removed)?.unit.code ?? currency })
    setOpen(id)
  }
  const renewIds = () => {
    setEdits(Object.fromEntries(Object.values(edits).map((draft) => [crypto.randomUUID(), draft])))
    setOpen(null)
  }
  const selected = picking && open ? edits[open]?.currency : null
  const picker = selected && open && <CurrencySheet currencies={bootstrap.currencies} used={PINNED_CURRENCIES}
    selected={selected} onClose={() => setPicking(false)} onSelect={(next) => { edit(open, { currency: next }); setPicking(false) }}/>
  const valid = rows.every((row) => row.valid)
  // В changes нет недописанных строк. При выходе их тоже нужно защитить.
  return { workspaceId: bootstrap.workspaceId, onPosition, linking, setLinking,
    rows, changes, additions, valid: valid && !linking, dirty: !valid || changes.length > 0, open, setOpen, edit, add, renewIds,
    picker, pick: () => setPicking(true), rates: bootstrap.rates }
}

type Portfolio = ReturnType<typeof useStockDrafts>
type InlineStock = Portfolio['rows'][number]

function StockFields({ message, portfolio, unit, today, previousDay, locked, online }: {
  message: WalletMessage; portfolio: Portfolio; unit: Currency; today: string; previousDay?: string; locked: boolean; online: boolean
}) {
  const { rows, open, setOpen, edit, add, rates } = portfolio
  const disabled = locked || portfolio.linking
  const held = rows.flatMap((row) => !row.removed && row.current
    ? [{ position: { currency: row.unit.code }, current: row.current, previous: row.previous }] : [])
  const totals = stockTotals(held, today, unit.decimals, { currency: unit.code, rates })
  return <div className="stock-fields">
    <GlideSlot className="stock-group" view={rows.length ? 'stocks' : null}>
      <div className="place-history stocks">
        {rows.map((row, index) => {
          const expanded = open === row.id
          const view = row.removed ? 'removed' : expanded ? 'editor' : 'summary'
          return <GlideSlot key={row.id} className="stock-slot" view={view} appear={index > 0 && !row.original}>
            {row.removed
              ? <div className="stock-removed"><span>{row.name.trim() || 'Акция'} убрана · </span>
                <button type="button" className="text-button" disabled={disabled || !online} onClick={() => edit(row.id, { removed: false })}>Вернуть</button>
              </div>
              : <PositionRow row={row} portfolio={portfolio} today={today} expanded={expanded} locked={disabled} online={online} onToggle={() => setOpen(expanded ? null : row.id)}
                  onCurrency={portfolio.pick} onChange={(patch) => edit(row.id, patch)}
                  onRemove={() => { edit(row.id, { removed: true }); setOpen(null) }}/>}
          </GlideSlot>
        })}
      </div>
    </GlideSlot>
    <button type="button" className="sheet-cancel add-position" disabled={disabled || !online} onClick={add}>＋ Акция или фонд</button>
    <WalletHint message={message} withChange={previousDay !== undefined}>
      {(rows.length > 0 || previousDay !== undefined) && <StockTotal unit={unit} today={today} stocks={{ ...totals, previousDay }}/>}
    </WalletHint>
  </div>
}

function PositionRow({ row, portfolio, today, expanded, locked, online, onToggle, onChange, onCurrency, onRemove }: {
  portfolio: Portfolio; today: string
  row: InlineStock; expanded: boolean; locked: boolean; online: boolean; onToggle: () => void
  onChange: (patch: StockEdit) => void; onCurrency: () => void; onRemove: () => void
}) {
  const { original, name, shares, unit, current } = row
  const disabled = locked || !online
  const previous = row.previous?.priceE4
  const change = current && formatPriceChange(current.priceE4, previous)
  const total = current && formatPlaceMoney(positionMinor(current.sharesE6, current.priceE4, unit.decimals), unit.decimals, unit.code)
  const header = <>
    <span>{expanded
      ? <label className="stock-name-target"><input className="stock-name" aria-label="Название" placeholder="Название" maxLength={80} value={name}
          autoFocus={!original} disabled={disabled} onChange={(event) => onChange({ name: event.target.value, version: row.version })}/></label>
      : <><b className="stock-name">{name.trim() || 'Акция или фонд'}</b>
        <small>{current && name.trim() ? `${formatAmountInput(shares)} шт. × ${formatPrice(current.priceE4, unit.code)}` : 'Заполните строку'}</small></>}
    </span>
    <b>{total ?? '—'}</b>
    <em className={tone(current && previous !== undefined ? current.priceE4 - previous : 0)}>
      {expanded
        ? <button type="button" className="stock-fold" aria-label="Свернуть акцию" aria-expanded="true" disabled={locked} onClick={onToggle}><ChevronIcon/></button>
        : <>{change}<ChevronIcon/></>}
    </em>
  </>
  if (!expanded) return <button type="button" className="place-history-row position" aria-expanded="false"
    disabled={locked} onClick={onToggle}>{header}</button>
  return <div className="stock-editor" role="group" aria-label="Акция или фонд">
    <div className="place-history-row position">{header}</div>
    <StockEditor row={row} portfolio={portfolio} today={today} locked={locked} online={online} onChange={onChange}
      onCurrency={onCurrency} onRemove={onRemove}>
      {row.invalid && 'Проверьте количество и цену.'}
      {current && <>= <b>{total}</b>
        {change && previous !== undefined && <> · <span className={tone(current.priceE4 - previous)}>{change}</span></>}</>}
    </StockEditor>
  </div>
}

const unavailable = 'Мосбиржа не отвечает. Цену можно вписать руками.'

function StockEditor({ row, portfolio, today, locked, online, onChange, onCurrency, onRemove, children }: {
  row: InlineStock; portfolio: Portfolio; today: string; locked: boolean; online: boolean
  onChange: (patch: StockEdit) => void; onCurrency: () => void; onRemove: () => void; children: React.ReactNode
}) {
  const { id, original, name, moex, priceDay, unit } = row
  const { workspaceId, onPosition, linking, setLinking } = portfolio
  const [searching, setSearching] = useState(false)
  const [problem, setProblem] = useState('')
  const disabled = locked || !online
  const own = useOwnSave(workspaceId)
  const savedLink = !!moex && moex === original?.position.moex
  const lost = moex && 'lost' in moex && moex.lost
  const warning = problem && !searching ? problem
    : lost ? `Мосбиржа больше не знает ${moex.secid} — выберите заново или отвяжите` : ''

  // При раскрытии показываем сохранённую цену сразу. Обновление не меняет черновик количества.
  useEffect(() => {
    if (!online || !savedLink || !onPosition) return
    const controller = new AbortController()
    void refreshMoex(workspaceId, id, controller.signal).then(onPosition).catch((reason) => {
      if (!controller.signal.aborted) setProblem(errorText(reason, unavailable))
    })
    return () => controller.abort()
  }, [workspaceId, id, online, savedLink])

  const select = async (match: MoexMatch) => {
    const paper = { secid: match.secid, board: match.board }
    const mine = own()
    setProblem('')
    setLinking(true)
    try {
      const quote = await previewMoex(workspaceId, paper, mine.signal)
      if (!mine.live()) return
      onChange({
        moex: { ...paper, ...quote },
        ...(!name.trim() ? { name: match.shortname, version: row.version } : {}),
        ...(!original ? { currency: quote.currency } : {}),
      })
      setSearching(false)
    } catch (reason) {
      if (mine.live()) setProblem(errorText(reason, unavailable))
    } finally {
      setLinking(false)
    }
  }
  const unlink = () => {
    setProblem('')
    // При отмене предпросмотра в другой валюте возвращаем прежнюю ручную цену.
    const restore = original && original.position.currency !== unit.code
    onChange(restore ? { moex: null } : { moex: null, price: row.price })
  }
  const find = <button type="button" className="text-button moex-link" disabled={locked}
    onClick={() => { setProblem(''); setSearching(true) }}>Найти на Мосбирже ›</button>
  return <div className="moex-panel">
    <div className="moex-fields" inert={searching}>
      {moex && priceDay && row.priceE4 !== null
        ? <div className="moex-price"><span>{formatPrice(row.priceE4, unit.code)} · с Мосбиржи, {formatDayMonth(priceDay, today)}</span></div>
        : find}
      <StockPrice row={row} disabled={disabled} onChange={onChange} onCurrency={onCurrency} onUnlink={unlink}/>
      <p className={warning ? 'place-hint stock-value moex-warning' : 'place-hint stock-value'} role="status" aria-label="Стоимость акции">
        {warning || children}
      </p>
      <div className="moex-actions">
        {lost && find}
        <button type="button" className="danger-link" disabled={disabled} onClick={onRemove}>Убрать акцию</button>
      </div>
    </div>
    {searching && <MoexSearch workspaceId={workspaceId} online={online} busy={linking} problem={problem}
      onProblem={setProblem} onSelect={select} close={() => { setSearching(false); setProblem('') }}/>}
  </div>
}

function MoexSearch({ workspaceId, online, busy, problem, onProblem, onSelect, close }: {
  workspaceId: string; online: boolean; busy: boolean; problem: string
  onProblem: (problem: string) => void; onSelect: (match: MoexMatch) => void; close: () => void
}) {
  const [query, setQuery] = useState('')
  const [matches, setMatches] = useState<MoexMatch[]>([])
  const [message, setMessage] = useState('')
  const q = query.trim()
  useEffect(() => {
    setMatches([])
    if (!online || q.length < 2) { setMessage(''); return }
    setMessage('Ищем…')
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const { securities } = await searchMoex(workspaceId, q, controller.signal)
        if (controller.signal.aborted) return
        setMatches(securities)
        setMessage(securities.length ? '' : 'Ничего не нашли')
      } catch (reason) {
        if (!controller.signal.aborted) {
          setMessage('')
          onProblem(errorText(reason, unavailable))
        }
      }
    }, 300)
    return () => { clearTimeout(timer); controller.abort() }
  }, [workspaceId, online, q, onProblem])
  return <div className="moex-search">
    <div className="moex-query">
      <input autoFocus type="search" aria-label="Поиск на Мосбирже" placeholder="Название или код" autoComplete="off"
        maxLength={80} value={query} disabled={!online || busy} onChange={(event) => { onProblem(''); setQuery(event.target.value) }}
        onKeyDown={(event) => { if (event.key === 'Enter') event.preventDefault() }}/>
      <button type="button" className="text-button moex-link" disabled={busy} onClick={close}>Назад</button>
    </div>
    <div className="moex-results" aria-live="polite">
      {online ? message : 'Нет сети'}
      {online && matches.map((match) => <button key={match.secid} type="button" className="text-button" disabled={busy}
        onClick={() => onSelect(match)}>{match.shortname} · {match.secid}</button>)}
    </div>
    <p className="place-hint moex-warning" role="status" aria-label="Выбор бумаги">{online && (busy ? 'Ищем…' : problem)}</p>
  </div>
}

// Невидимая сетка с такими же цифрами и полями всегда в две колонки.
// Её ширина не зависит от переноса, поэтому на границе нет переключений туда-обратно.
function StockPrice({ row, disabled, onChange, onCurrency, onUnlink }: {
  onUnlink: () => void
  row: InlineStock; disabled: boolean; onChange: (patch: StockEdit) => void; onCurrency: () => void
}) {
  const { original, shares, price, quantityUnit, priceUnit } = row
  const grid = useRef<HTMLDivElement>(null)
  const measure = useRef<HTMLDivElement>(null)
  const [stacked, setStacked] = useState(false)
  useLayoutEffect(() => {
    const area = grid.current, sample = measure.current
    if (!area || !sample) return
    const fit = () => setStacked(sample.offsetWidth > area.clientWidth)
    fit()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(fit)
    observer.observe(area)
    observer.observe(sample)
    return () => observer.disconnect()
  }, [])
  return <div className="stock-numbers" ref={grid}>
    <div className="stock-measure" ref={measure} aria-hidden="true">
      <span>{formatAmountInput(shares) || '0'}</span>×<span>{formatAmountInput(price) || '0'}</span>
    </div>
    <GlideSlot className={stacked ? 'stock-price stacked' : 'stock-price'} view={stacked ? 'stacked' : 'pair'}>
      <AmountField inline label="Сколько штук" description="штук" value={shares} currency={quantityUnit} disabled={disabled} onChange={(shares) => onChange({ shares })}/>
      <span aria-hidden="true" className={row.moex ? 'moex-spacer' : undefined}>×</span>
      {row.moex
        ? <button type="button" className="text-button moex-link" disabled={disabled} onClick={onUnlink}>Отвязать</button>
        : <AmountField inline label="Цена за штуку" value={price} currency={priceUnit} disabled={disabled} onChange={(price) => onChange({ price })}
            onCurrency={original ? undefined : onCurrency}/>}
    </GlideSlot>
  </div>
}
