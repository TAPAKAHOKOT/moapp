import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { assetAmountInput, type Bootstrap } from '../format'
import { positionMinor, stocksOnDay, type StockRow } from '../money-math'
import type { Currency, Place, PlaceAmount, PlacePosition, PositionDay } from '../types'
import { WorkspaceApiError as ApiError, createPlace, deletePlace, forgetPlace, getSessionContext, isObjectNotFound, isPlaceGone, isSameSession, putPlaceAmount, updatePlace } from '../workspace-api'
import { createPosition, deletePosition, putPositionDay, updatePosition } from '../workspace-api'
import { amountToMinor, formatAmountInput, localDateKey, workspaceCurrency } from '../utils'
import { ChevronIcon, CurrencySheet, GlideSlot, keepLeaving, tap, useConfirm, useDialog } from '../ui'
import { sanitizeAmount } from './Split'
import {
  COIN_SCALE, PLACE_COINS, coinHistory, convertMajor, currencyInWords, formatPrice, formatPriceChange,
  changeTone, formatChange, formatCompactChange, formatDayMonth, formatDaysAgo, formatMoneyCompact, formatPlaceChange, formatPlaceDelta, formatPlaceMoney,
  formatWhole, isStale, moneySummary, placeDraft, placeHistory, totalCaption, withPlace, withPlaceAmount, withoutPlace,
} from '../places'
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

/** Открытая шторка «Денег». `carry` — черновик шторки «Новое место», которая стала шторкой уже добавленного места. */
export type MoneySheet = { kind: 'new' } | { kind: 'place'; placeId: string; carry?: PlaceCarry }

const nothing = () => {}

function useMoney(bootstrap: Bootstrap, today: string) {
  const currency = workspaceCurrency(bootstrap)
  const places = bootstrap.places
  const amounts = bootstrap.placeAmounts
  const { rates, positions, positionDays } = bootstrap
  const summary = useMemo(() => moneySummary({ places: places ?? [], amounts: amounts ?? [], positions, positionDays, rates, currency, today }),
    [places, amounts, positions, positionDays, rates, currency, today])
  return { currency, summary }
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
}

export function MoneyCard({ bootstrap, online, today, onOpen }: CardProps) {
  const { currency, summary } = useMoney(bootstrap, today)
  const open = (next: MoneySheet) => { tap(4); onOpen(next) }
  const empty = summary.rows.length === 0
  const missing = missingCaption(summary.missingRates)
  return <div className="chart-card money-card">
    <div><h2>Деньги</h2><p>{empty ? 'Где сколько лежит: карты, наличные, крипта, брокер' : totalCaption(currency)}</p></div>
    <GlideSlot view={empty ? 'empty' : 'places'} className="money-body">
      {empty ? <>
        <p className="money-empty">Добавьте места и обновляйте суммы, когда захотите. Траты их не трогают.</p>
        <div className="money-places"><AddPlace label="Добавить первое место" online={online} onClick={() => open({ kind: 'new' })}/></div>
      </> : <>
        <p className="money-total">{formatWhole(summary.total)} <small>{currency}</small></p>
        {summary.change !== null && <p className="money-change"><span className={tone(Math.round(summary.change))}>{formatChange(summary.change)}</span> с {formatDayMonth(summary.firstDay, today)}</p>}
        {missing && <p className="money-missing">{missing}</p>}
        <div className="money-places">
          <PlaceRows rows={summary.rows} currency={currency} onOpen={(placeId) => open({ kind: 'place', placeId })}/>
          <AddPlace label="Добавить место" online={online} onClick={() => open({ kind: 'new' })}/>
        </div>
      </>}
    </GlideSlot>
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

/** Открытая шторка «Денег»: «Новое место» или шторка места. */
export function MoneySheets({ sheet, onSheet, workspaceId, bootstrap, setBootstrap, online, today, checkDay = nothing }: SheetsProps) {
  const { currency, summary } = useMoney(bootstrap, today)
  const close = () => onSheet(null)
  const found = sheet.kind === 'place' ? summary.rows.find((row) => row.place.id === sheet.placeId) : undefined
  // Место, удалённое при открытой шторке (кем-то ещё или на другом устройстве), шторка держит до закрытия: в ней
  // «Место уже удалено», а не внезапно пропавшая шторка.
  const lastRow = useRef<MoneyRow | undefined>(undefined)
  if (found) lastRow.current = found
  const editing = found ?? (sheet.kind === 'place' && lastRow.current?.place.id === sheet.placeId ? lastRow.current : undefined)
  // Ответы сервера ложатся на данные, какими они стали к приходу ответа (places.ts): удалённое тем временем место не
  // возвращается, новая версия места не сменяется старой. Сумму кладут, только если после отправки не легло ничего новее
  // (`fresh`, workspace-api.ts).
  const savePlace = (place: Place) => setBootstrap((data) => ({ ...data, places: withPlace(data.places, place) }))
  const saveAmount = (amount: PlaceAmount) => setBootstrap((data) => ({ ...data, placeAmounts: withPlaceAmount(data, amount) }))
  // Место из ответа на создание ложится вместе с суммой, одним обновлением. После отправки легло новее — место ложится,
  // только если его на телефоне нет: иначе человек его не увидит и заведёт второй раз. Место, которое сервер назвал
  // удалённым (свой DELETE или 404), не ложится никогда.
  const addPlace = (place: Place, amount: PlaceAmount | null, fresh: boolean) => setBootstrap((data) => {
    if (isPlaceGone(workspaceId, place.id)) return data
    if (!fresh && (data.places ?? []).some((item) => item.id === place.id)) return data
    const next = { ...data, places: withPlace(data.places, place, { add: true }) }
    return amount ? { ...next, placeAmounts: withPlaceAmount(next, amount) } : next
  })
  const savePosition: SavePosition = (position, day) => setBootstrap((data) => ({
    ...data,
    positions: position ? [...(data.positions ?? []).filter((item) => item.id !== position.id), position] : data.positions,
    positionDays: day
      ? [...(data.positionDays ?? []).filter((item) => item.positionId !== day.positionId || item.day !== day.day), day]
      : data.positionDays,
  }))
  const dropPlace = (placeId: string) => { forgetPlace(workspaceId, placeId); setBootstrap((data) => ({ ...data, ...withoutPlace(data, placeId) })) }
  if (sheet.kind === 'new') {
    return <NewPlaceSheet workspaceId={workspaceId} bootstrap={bootstrap} currency={currency} online={online} today={today} checkDay={checkDay}
      onClose={close} onGone={dropPlace} onAdd={addPlace} onExisting={(placeId, carry) => onSheet({ kind: 'place', placeId, carry })}/>
  }
  return editing ? <PlaceSheet key={editing.place.id} row={editing} removed={!found} carry={sheet.carry} workspaceId={workspaceId} bootstrap={bootstrap} currency={currency}
    online={online} today={today} checkDay={checkDay} onClose={close} onPlace={savePlace} onPosition={savePosition} onAmount={saveAmount} onGone={dropPlace}/> : null
}

/** Маленький вид: итог коротко и рост с 1-го; места без курса не входят в итог — об этом коротко ниже. */
export function MoneySmallCard({ bootstrap, today }: Pick<CardProps, 'bootstrap' | 'today'>) {
  const { summary } = useMoney(bootstrap, today)
  const missing = missingCaption(summary.missingRates)
  return <div className="chart-card small money-card">
    <h2>Деньги</h2>
    <p>на сегодня</p>
    {summary.rows.length ? <>
      <p className="money-total small">{formatMoneyCompact(summary.total)}</p>
      {summary.change !== null && <p className="money-change"><span className={tone(Math.round(summary.change))}>{formatCompactChange(summary.change)}</span> с 1-го</p>}
      {missing && <p className="money-missing">{missing}</p>}
    </> : <p className="mini-empty">Добавьте места</p>}
  </div>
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
  const right = value === null ? own : formatWhole(value)
  const line = place.currency === currency || value === null ? when : `${own} · ${when}`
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

function AmountField({ label = 'Сколько сейчас', value, currency, focus = false, disabled, onChange }: { label?: string; value: string; currency: Currency; focus?: boolean; disabled: boolean; onChange: (value: string) => void }) {
  return <label>{label}<span className={currency.decimals === COIN_SCALE ? 'place-amount coin' : 'place-amount'}>
    <input
      inputMode="decimal"
      autoComplete="off"
      aria-label={label}
      placeholder="0"
      disabled={disabled}
      {...(focus ? { 'data-dialog-initial-focus': true } : {})}
      value={formatAmountInput(value)}
      onChange={(event) => {
        const next = placeInput(event.target.value, currency)
        if (next !== null) onChange(next)
      }}
    />
    <small aria-hidden="true">{currency.symbol}</small>
  </span></label>
}

/** «≈ 68 855 RSD по курсу на сегодня · ▲ 7 340 ₽ с 6 февраля». */
function DraftHint({ place, minor, decimals, bootstrap, currency, today }: { place: Pick<Place, 'id' | 'currency'>; minor: number | null; decimals: number; bootstrap: Bootstrap; currency: string; today: string }) {
  if (minor === null) return null
  const draft = placeDraft({ place, amounts: bootstrap.placeAmounts ?? [], positions: bootstrap.positions, positionDays: bootstrap.positionDays, draftMajor: minor / 10 ** decimals, scale: decimals, rates: bootstrap.rates, currency, today })
  const converted = place.currency !== currency && draft.value !== null
  if (!converted && !draft.base) return null
  if (decimals === COIN_SCALE) {
    const base = draft.base
    const adding = !bootstrap.places?.some((item) => item.id === place.id)
    return <p className="place-hint" role="status">
      ≈ <b>{formatWhole(draft.value!)} {currency}</b> по курсу на сегодня{base
        ? <> · <span className={tone(base.delta)}>{formatChange(base.delta)} с {formatDayMonth(base.day, today)}</span> — {base.delta > 0 ? 'выросла' : 'упала'} цена {place.currency}</>
        : '.'}
      {adding && ` Дальше сумма ${currencyInWords(currency)} пересчитывается каждый день сама.`}
    </p>
  }
  return <p className="place-hint" role="status">
    {converted && <>≈ <b>{formatWhole(draft.value!)} {currency}</b> по курсу на сегодня</>}
    {draft.base ? <>{converted ? ' · ' : ''}<span className={tone(draft.base.delta)}>{formatPlaceChange(draft.base.delta, decimals, place.currency)}</span> с {formatDayMonth(draft.base.day, today)}</> : '.'}
  </p>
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

/** Без сети места не поменять — это предупреждение, цветом ожидания, а не обычное пояснение. */
function OfflineNote({ online }: { online: boolean }) {
  return online ? null : <p className="sheet-copy place-offline">Места можно менять только при подключении к сети.</p>
}

/** Ошибка, конфликт или «нет сети» в шторке места — цветом ожидания (красное только у самого удаления). */
function ProblemLine({ problem }: { problem: string | null }) {
  return problem ? <p className="place-error" role="alert">{problem}</p> : null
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
 * Черновик шторки «Новое место», когда место уже было добавлено одной из прошлых попыток (409): название и сумма — те,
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
 * — в поле уже новое. Тронутое хранит ввод. Отправляется только то, что человек поменял. Шторку «Новое место», которая
 * стала шторкой этого места, человек уже заполнил: её черновик (`carry`) — тронутые поля.
 */
function PlaceSheet({ row, removed, carry, workspaceId, bootstrap, currency, online, today, checkDay, onClose, onPlace, onAmount, onPosition, onGone }: {
  row: MoneyRow; removed: boolean; carry?: PlaceCarry; workspaceId: string; bootstrap: Bootstrap; currency: string; online: boolean; today: string; checkDay: () => void
  onClose: () => void; onPlace: (place: Place) => void; onPosition: SavePosition; onAmount: (amount: PlaceAmount) => void; onGone: (placeId: string) => void
}) {
  const { place, cash: shown } = row
  const [editing, setEditing] = useState<StockRow | 'new' | null>(null)
  const unit = currencyInfo(bootstrap, place.currency, shown?.scale)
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
  const { confirm, confirmation, dismiss } = useConfirm()
  // Название, про которое спрашивает открытое подтверждение удаления.
  const asked = useRef<string | null>(null)
  // Подтверждение закрывается, когда удалить нельзя или нечего (нет сети, место удалено) и когда оно спрашивает про
  // прежнее название: место переименовали, пока оно было открыто, — remove() спросит заново.
  useEffect(() => { if (!online || removed || (asked.current !== null && asked.current !== place.name)) dismiss() }, [online, removed, place.name, dismiss])
  const draft = amountDraft ?? amountText(shown)
  const name = nameEdit ? nameEdit.draft : place.name
  const minor = draftMinor(draft, unit)
  const { placeAmounts, positions, positionDays } = bootstrap
  const stocks = useMemo(() => place.kind === 'shares' ? stocksOnDay({ positions, positionDays }, place.id, today, unit.decimals) : null,
    [place.kind, place.id, positions, positionDays, today, unit.decimals])
  const history = useMemo(() => stocks ? [] : placeHistory(placeAmounts ?? [], place.id, today, { positions, positionDays }),
    [placeAmounts, positions, positionDays, place.id, today, stocks])
  // Удалённое место держит последнюю историю: шторка не прыгает, пока человек читает «Место уже удалено».
  const keptHistory = useRef(history)
  if (!removed) keptHistory.current = history
  const shownHistory = removed ? keptHistory.current : history
  const trimmed = name.trim()
  const valid = minor !== null && trimmed.length > 0
  const locked = busy || removed
  const switchKind = async () => {
    if (locked || !online || !trimmed) return
    setProblem(null)
    setBusy(true)
    try {
      // В списке акций поля названия нет, поэтому заканчиваем переименование здесь.
      const rename = nameEdit && trimmed !== nameEdit.from && trimmed !== place.name
      const saved = await updatePlace(workspaceId, place.id, {
        kind: stocks ? 'sum' : 'shares', version: rename ? nameEdit.version : place.version, ...(rename ? { name: trimmed } : {}),
      })
      onPlace(saved)
      setNameEdit(null)
    } catch (reason) {
      const current = versionConflict(reason)
      if (current) {
        onPlace(current)
        if (nameEdit) setNameEdit({ draft: name, from: current.name, version: current.version })
      }
      setProblem(errorText(reason, 'Не удалось изменить место. Проверьте связь и повторите.'))
    } finally {
      setBusy(false)
    }
  }
  const save = async () => {
    if (minor === null || !trimmed || busy || !online || removed) return
    // День записи — в момент нажатия, до всякого ожидания.
    const phoneDay = phoneToday()
    if (phoneDay !== today) checkDay()
    const day = sent.current?.minor === minor ? sent.current.day : phoneDay
    // Сумму трогали — она уходит, даже та же самая: «проверили, всё так». С тем, что знает телефон, не сравниваем:
    // другой участник мог записать своё, а последний сохранивший побеждает.
    const putting = amountDraft !== null
    // Название поменял человек: ввёл не то, с чего начал, и не то, что уже стоит у места.
    const renaming = nameEdit !== null && trimmed !== nameEdit.from && trimmed !== place.name
    if (!renaming && !putting) { onClose(); return }
    const mine = own()
    setProblem(null)
    setBusy(true)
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
        sent.current = { minor, day }
        const saved = await putPlaceAmount(workspaceId, place.id, day, minor, mine.signal)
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
      // Место удалили, пока шторка была открыта: оно уходит из карточки, шторка остаётся с «Место уже удалено».
      if (isObjectNotFound(reason)) { onGone(place.id); return }
      if (renamed) renamed = settle(renamed)
      const failed = errorText(reason, 'Не удалось сохранить место. Проверьте связь и повторите.')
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
        message: 'Место пропадёт у всех участников, его суммы — и из прошлых месяцев в «Деньгах по месяцам». Записанные траты это не тронет.',
        confirmLabel: 'Удалить',
        danger: true,
      })
      asked.current = null
      if (!mine.live() || now.current.removed) return
      // Подтверждение закрылось само, потому что пропала сеть (эффект выше): говорим, почему место осталось.
      if (!now.current.online) { setProblem('Нет сети — место не удалено. Удалить можно при подключении.'); return }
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
      setProblem(errorText(reason, 'Не удалось удалить место. Проверьте связь и повторите.'))
    } finally {
      setBusy(false)
    }
  }
  if (editing) return <PositionSheet row={editing === 'new' ? undefined : editing} placeId={place.id} unit={unit}
    previousDay={stocks?.previousDay ?? ''} workspaceId={workspaceId} online={online} today={today} checkDay={checkDay}
    onSave={onPosition} onClose={() => setEditing(null)}/>
  const amount = <AmountField value={draft} currency={unit} focus={!stocks} disabled={locked}
    label={stocks ? cashLabel(unit.code) : undefined} onChange={(value) => { setProblem(null); setAmountDraft(value) }}/>
  const link = !coin && !stocks?.rows.length && <KindLink shares={!!stocks} disabled={locked || !online || !trimmed} onClick={switchKind}/>
  return <><PlaceEditor title={place.name} busy={busy} onClose={onClose} onSave={save}>
    {stocks ? <>
      <p className="sheet-copy">Сумма складывается из акций: штуки × цена за штуку. Цену пока вписываете сами.</p>
      {stocks.rows.length > 0 && <div className="place-history stocks">
        {stocks.rows.map((item) => <PositionRow key={item.position.id} row={item} unit={unit} disabled={locked} onOpen={() => setEditing(item)}/>)}
      </div>}
      <button type="button" className="sheet-cancel add-position" disabled={locked || !online} onClick={() => setEditing('new')}>＋ Акция или фонд</button>
      {amount}
      {minor !== null && <StockTotal stocks={stocks} cash={minor} unit={unit} rates={bootstrap.rates} currency={currency} today={today}/>}
      {link}
    </> : <>
      {amount}
      {!removed && <DraftHint place={place} minor={minor} decimals={unit.decimals} bootstrap={bootstrap} currency={currency} today={today}/>}
      {link}
      {coin && <CoinChart place={place} bootstrap={bootstrap} currency={currency} today={today}/>}
      {shownHistory.length > 0 && <div className={coin ? 'place-history coin' : 'place-history'} role="group" aria-labelledby="place-history-title">
        <h3 id="place-history-title">Раньше</h3>
        {shownHistory.map(({ day, amount, delta }) => <div key={day} className="place-history-row">
          <span>{formatDayMonth(day, today)}{coin && delta === null && (amount.coinBase?.added ?? true) && ' · место добавлено'}</span>
          <b>{formatPlaceMoney(amount.amountMinor, amount.scale, place.currency)}</b>
          {delta ? <em className={tone(delta)}>{formatPlaceDelta(delta, amount.scale)}</em> : null}
        </div>)}
      </div>}
      <label>Название<input maxLength={80} aria-invalid={!trimmed} value={name} disabled={locked}
        onChange={(event) => { const value = event.target.value; setProblem(null); setNameEdit((edit) => ({ draft: value, from: edit ? edit.from : place.name, version: edit ? edit.version : place.version })) }}/></label>
    </>}
    <OfflineNote online={online}/>
    <ProblemLine problem={removed ? 'Место уже удалено.' : problem}/>
    <button className="primary" disabled={locked || !online || !valid}>{busy ? 'Сохраняем…' : 'Сохранить'}</button>
    <button type="button" className="danger-link" disabled={locked || !online} onClick={() => void remove()}>Удалить место</button>
  </PlaceEditor>{confirmation}</>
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
    note: `Это место уже было добавлено${same ? '' : ` в ${place.currency} — валюту места не поменять`}. Нажмите «Сохранить», чтобы записать правки.`,
  }
}

/*
 * «Новое место»: название, валюта (та же шторка валют, что на «Расходе») и сколько там сейчас. Один id на шторку и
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
  onAdd: (place: Place, amount: PlaceAmount | null, fresh: boolean) => void
  /** Открыть созданное место по штукам или уже добавленное место (409) с черновиком. */
  onExisting: (placeId: string, carry?: PlaceCarry) => void
}) {
  const id = useRef('')
  if (!id.current) id.current = crypto.randomUUID()
  // Попытки без ответа — каждая могла записать место.
  const attempts = useRef<Attempt[]>([])
  const [name, setName] = useState('')
  const [unit, setUnit] = useState(() => currencyInfo(bootstrap, currency))
  const { code } = unit
  const [draft, setDraft] = useState('')
  const [currencyOpen, setCurrencyOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const own = useOwnSave(workspaceId)
  const available = bootstrap.placeCoins ?? PLACE_COINS
  const listed = unit.decimals !== COIN_SCALE || available.some((item) => item.code === code)
  const entered = listed ? draftMinor(draft, unit) : null
  const trimmed = name.trim()
  const valid = entered !== null && trimmed.length > 0
  // Место из прошлой попытки уже удалили: на телефоне его больше нет, «Добавить» заведёт новое с новым id.
  const startOver = (placeId: string) => {
    onGone(placeId)
    id.current = crypto.randomUUID()
    attempts.current = []
    setProblem('Это место уже успели удалить. «Добавить» заведёт его заново.')
  }
  const submit = async (shares = false) => {
    if (shares && !trimmed) { setProblem('Сначала впишите название места.'); return }
    const minor = shares && !draft ? 0 : entered
    if (minor === null || !trimmed || busy || !online) return
    // Шторка могла простоять за полночь: место заводится с суммой на сегодня телефона, и приложение сразу на этом дне.
    const phoneDay = phoneToday()
    if (phoneDay !== today) checkDay()
    const earlier = attempts.current
    const day = lastOf(earlier, (item) => item.minor === minor && item.currency === code)?.day ?? phoneDay
    attempts.current = [...earlier, { name: trimmed, currency: code, minor, day }]
    const mine = own()
    setBusy(true); setProblem(null)
    try {
      const created = await createPlace(workspaceId, { id: id.current, name: trimmed, currency: code, amountMinor: minor, day, ...(shares ? { kind: 'shares' } as const : {}) }, mine.signal)
      if (!mine.live()) return
      const { place, amount, conflict } = created.value
      if (place.archivedAt) { startOver(place.id); return }
      onAdd(place, amount, created.fresh)
      if (!conflict) {
        if (shares) onExisting(place.id)
        else onClose()
        return
      }
      // Место добавила прошлая попытка, эта ничего не записала: шторка становится шторкой места с тем, что человек
      // поменял. Сумма в другой валюте к месту не перейдёт — валюту места не поменять.
      onExisting(place.id, carryOver(earlier, place, amount, { name, currency: code, minor, draft }))
    } catch (reason) {
      if (!mine.live()) return
      // Отказ ничего не записал: могли записаться только прежние попытки.
      if (reason instanceof ApiError && reason.status >= 400 && reason.status < 500) attempts.current = earlier
      setProblem(errorText(reason, 'Не удалось добавить место. Проверьте связь и повторите.'))
    } finally {
      setBusy(false)
    }
  }
  return <>
    <PlaceEditor title="Новое место" busy={busy} onClose={onClose} onSave={() => submit()}>
      <p className="sheet-copy">Карта, наличные, кошелёк, брокер. Место видят все участники.</p>
      <label>Название<input data-dialog-initial-focus maxLength={80} value={name} disabled={busy} onChange={(event) => { setProblem(null); setName(event.target.value) }}/></label>
      <label>Валюта<button type="button" className="select-trigger" aria-label="Валюта" aria-haspopup="dialog" aria-expanded={currencyOpen} disabled={busy} onClick={() => setCurrencyOpen(true)}>
        <span>{code}{unit.name ? ` · ${unit.name}` : ''}</span><ChevronIcon/>
      </button></label>
      <AmountField value={draft} currency={unit} disabled={busy} onChange={(value) => { setProblem(null); setDraft(value) }}/>
      <DraftHint place={{ id: id.current, currency: code }} minor={entered} decimals={unit.decimals} bootstrap={bootstrap} currency={currency} today={today}/>
      {unit.decimals !== COIN_SCALE && <KindLink disabled={busy || !online || (!!draft && entered === null)} onClick={() => submit(true)}/>}
      <OfflineNote online={online}/>
      <ProblemLine problem={problem}/>
      <button className="primary" disabled={busy || !online || !valid}>{busy ? 'Добавляем…' : 'Добавить'}</button>
    </PlaceEditor>
    {currencyOpen && <CurrencySheet currencies={bootstrap.currencies} used={['RSD', 'EUR', 'RUB', 'USD']} coins={{ pinned: PLACE_COINS, all: available }} selected={code} onClose={() => setCurrencyOpen(false)}
        onSelect={(next) => {
          setCurrencyOpen(false)
          if (next === code) return
          const nextUnit = currencyInfo(bootstrap, next)
          setUnit(nextUnit)
          setDraft((value) => placeInput(value, nextUnit) ?? '')
        }}/>}
  </>
}

/** Одна и та же форма у места и у акции. */
function PlaceEditor({ title, busy, onClose, onSave, children }: {
  title: string; busy: boolean; onClose: () => void; onSave: () => void; children: React.ReactNode
}) {
  const dialogRef = useDialog(onClose, !busy)
  const titleId = useId()
  return <div className="sheet-backdrop" onMouseDown={() => { if (!busy) onClose() }}>
    <form ref={dialogRef as React.Ref<HTMLFormElement>} className="bottom-sheet editor place-sheet" role="dialog" aria-modal="true" aria-labelledby={titleId} noValidate
      onSubmit={(event) => { event.preventDefault(); onSave() }} onMouseDown={(event) => event.stopPropagation()}>
      <div className="sheet-handle"/>
      <div className="sheet-title"><h2 id={titleId}>{title}</h2><button type="button" className="icon-button" disabled={busy} aria-label="Закрыть" onClick={onClose}>×</button></div>
      {children}
    </form>
  </div>
}

function KindLink({ shares, disabled, onClick }: { shares?: boolean; disabled: boolean; onClick: () => void }) {
  return <button type="button" className="money-add place-kind" disabled={disabled} onClick={onClick}>
    {shares ? 'Вести одной суммой' : 'Вести по акциям в штуках'}<ChevronIcon/>
  </button>
}

const cashNames: Record<string, string> = { RUB: 'рубли', RSD: 'динары', EUR: 'евро', USD: 'доллары', GBP: 'фунты', CHF: 'франки' }
const cashLabel = (code: string) => `Свободные ${cashNames[code] ?? code} на счёте`

function PositionRow({ row, unit, disabled, onOpen }: { row: StockRow; unit: Currency; disabled: boolean; onOpen: () => void }) {
  const { position, current, previous } = row
  const { priceE4, sharesE6 } = current
  return <button type="button" className="place-history-row position" disabled={disabled} onClick={onOpen}>
    <span><b>{position.name}</b><small>{formatAmountInput(assetAmountInput(sharesE6, 6))} шт. × {formatPrice(priceE4, unit.code)}</small></span>
    <b>{formatPlaceMoney(positionMinor(sharesE6, priceE4, unit.decimals), unit.decimals, unit.code)}</b>
    <em className={tone(priceE4 - (previous?.priceE4 ?? priceE4))}>{formatPriceChange(priceE4, previous?.priceE4)}<ChevronIcon/></em>
  </button>
}

function StockTotal({ stocks, cash, unit, currency, rates, today }: {
  stocks: ReturnType<typeof stocksOnDay>; cash: number; unit: Currency; currency: string; rates: Bootstrap['rates']; today: string
}) {
  const total = BigInt(cash) + stocks.totalMinor
  const { changeMinor: change, previousDay } = stocks
  const value = unit.code === currency ? null : convertMajor(Number(total) / 10 ** unit.decimals, unit.code, currency, rates, today, unit.decimals)
  return <p className="place-hint" role="status">
    Всего <b>{formatPlaceMoney(total, unit.decimals, unit.code)}</b>
    {value !== null && ` ≈ ${formatWhole(value)} ${currency}`}
    {change !== 0n && <> · <span className={tone(Number(change))}>{change > 0n ? '▲' : '▼'} {formatPlaceMoney(change < 0n ? -change : change, unit.decimals, unit.code)}</span> с {formatDayMonth(previousDay, today)}</>}
  </p>
}

type SavePosition = (position: PlacePosition | null, day?: PositionDay) => void

function PositionSheet({ row, placeId, unit, previousDay, workspaceId, online, today, checkDay, onSave, onClose }: {
  row?: StockRow; placeId: string; unit: Currency; previousDay: string; workspaceId: string; online: boolean; today: string
  checkDay: () => void; onSave: SavePosition; onClose: () => void
}) {
  const newId = useRef('')
  const [position, setPosition] = useState(row?.position)
  const [name, setName] = useState(position?.name ?? '')
  const [shares, setShares] = useState(row ? assetAmountInput(row.current.sharesE6, 6) : '')
  const [price, setPrice] = useState(row ? assetAmountInput(row.current.priceE4, 4) : '')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const { confirm, confirmation, dismiss } = useConfirm()
  useEffect(() => { if (!online) dismiss() }, [online, dismiss])
  const quantityUnit = { ...unit, symbol: 'шт.', decimals: 6 }
  const priceUnit = { ...unit, decimals: 4 }
  const count = draftMinor(shares, quantityUnit)
  const cost = draftMinor(price, priceUnit)
  const previous = row?.previous?.priceE4
  const trimmed = name.trim()
  const valid = count !== null && cost !== null && !!trimmed
  const invalid = (shares && count === null) || (price && cost === null)
  const save = async () => {
    if (!online || busy || !valid) return
    const day = phoneToday()
    if (day !== today) checkDay()
    const values = { shares: assetAmountInput(count, 6), price: assetAmountInput(cost, 4) }
    setBusy(true)
    setProblem(null)
    try {
      if (!position) {
        if (!newId.current) newId.current = crypto.randomUUID()
        const added = await createPosition(workspaceId, placeId, { id: newId.current, name: trimmed, day, ...values })
        onSave(added.position, added.day)
      } else {
        if (trimmed !== position.name) {
          const saved = await updatePosition(workspaceId, position.id, { version: position.version, name: trimmed })
          setPosition(saved)
          onSave(saved)
        }
        onSave(null, await putPositionDay(workspaceId, position.id, day, values))
      }
      onClose()
    } catch (reason) {
      if (reason instanceof ApiError && reason.code === 'VERSION_CONFLICT') {
        const { current } = reason.details as { current: PlacePosition }
        onSave(current)
        setPosition(current)
        setProblem(nameConflict(current.name))
      } else setProblem(errorText(reason, 'Не удалось сохранить акцию. Проверьте связь и повторите.'))
    } finally {
      setBusy(false)
    }
  }
  const remove = async () => {
    if (!online || busy || !position) return
    const yes = await confirm({
      title: `Убрать «${position.name}»?`, message: 'С сегодняшнего дня акция не войдёт в сумму места. За прошлые дни всё останется как было.',
      confirmLabel: 'Убрать', danger: true,
    })
    if (!yes) return
    if (phoneToday() !== today) checkDay()
    setBusy(true)
    setProblem(null)
    try {
      onSave(await deletePosition(workspaceId, position.id))
      onClose()
    } catch (reason) {
      setProblem(errorText(reason, 'Не удалось убрать акцию. Проверьте связь и повторите.'))
    } finally {
      setBusy(false)
    }
  }
  return <><PlaceEditor title={position?.name ?? 'Акция или фонд'} busy={busy} onClose={onClose} onSave={save}>
    <label>Название<input maxLength={80} value={name} disabled={busy} onChange={(event) => setName(event.target.value)}/></label>
    <AmountField label="Сколько штук" value={shares} currency={quantityUnit} disabled={busy} onChange={setShares}/>
    <AmountField label="Цена за штуку" value={price} currency={priceUnit} focus disabled={busy} onChange={setPrice}/>
    {count !== null && cost !== null && <p className="place-hint" role="status">
      = <b>{formatPlaceMoney(positionMinor(count, cost, unit.decimals), unit.decimals, unit.code)}</b>
      {previous !== undefined && previous !== cost && <> · {formatDayMonth(previousDay, today)} было {formatPrice(previous, unit.code)}
        {previous > 0 && <> · <span className={tone(cost - previous)}>{formatPriceChange(cost, previous)}</span></>}</>}
    </p>}
    <OfflineNote online={online}/>
    <ProblemLine problem={invalid ? 'Проверьте количество и цену.' : problem}/>
    <button className="primary" disabled={!online || busy || !valid}>{busy ? 'Сохраняем…' : 'Сохранить'}</button>
    {position && <button type="button" className="danger-link" disabled={!online || busy} onClick={remove}>Убрать акцию</button>}
  </PlaceEditor>{confirmation}</>
}
