import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Bootstrap } from '../format'
import type { Place, PlaceAmount } from '../types'
import { WorkspaceApiError as ApiError, createPlace, deletePlace, isObjectNotFound, putPlaceAmount, updatePlace } from '../workspace-api'
import { PINNED_CURRENCIES, amountToMinor, formatAmountInput, localDateKey, workspaceCurrency } from '../utils'
import { ChevronIcon, CurrencySheet, GlideSlot, keepLeaving, tap, useConfirm, useDialog } from '../ui'
import { sanitizeAmount } from './Split'
import {
  changeTone, formatChange, formatCompactChange, formatDayMonth, formatDaysAgo, formatMoneyCompact, formatPlaceChange, formatPlaceDelta, formatPlaceMoney,
  formatWhole, isStale, moneySummary, placeDraft, placeHistory, totalCaption, withPlace, withPlaceAmount, withoutPlace,
} from '../places'
import type { MoneyRow } from '../places'

/*
 * Карточка «Деньги»: где сколько лежит. Сверху — всё вместе в валюте пространства по курсу на сегодня и сколько
 * прибавилось с 1-го; ниже — места: сумма в валюте пространства и когда обновляли. Касание по месту — его шторка:
 * новая сумма, «Раньше», название, удаление. Места меняются только при сети, как категории; без сети шторки
 * показывают то, что сохранено на телефоне.
 */

type MoneyProps = {
  workspaceId: string
  bootstrap: Bootstrap
  setBootstrap: React.Dispatch<React.SetStateAction<Bootstrap>>
  online: boolean
  /** Сегодняшний день по календарю телефона. */
  today: string
  /** Загрузить пространство заново: всю историю места, которое сервер знал ещё до своего ответа, приносит только оно. */
  reloadWorkspace?: () => void
  /** Сверить календарь приложения с часами телефона: шторка могла простоять открытой за полночь. */
  checkDay?: () => void
}

const nothing = () => {}

function useMoney(bootstrap: Bootstrap, today: string) {
  const currency = workspaceCurrency(bootstrap)
  const places = bootstrap.places
  const amounts = bootstrap.placeAmounts
  const rates = bootstrap.rates
  const summary = useMemo(() => moneySummary({ places: places ?? [], amounts: amounts ?? [], rates, currency, today }), [places, amounts, rates, currency, today])
  return { currency, summary }
}

const tone = (value: number) => `money-${changeTone(value)}`

/** «без GBP: нет курса», «без GBP, CHF: нет курса». */
const missingCaption = (codes: string[]) => (codes.length ? `без ${codes.join(', ')}: нет курса` : null)

/** Правки «Нового места», которые не дошли: место уже было сохранено, и они ждут в его шторке. */
type Carry = { name?: string; amount?: string; notice: string }
type SheetState = { kind: 'place'; placeId: string; carry?: Carry } | { kind: 'new' } | null

export function MoneyCard({ workspaceId, bootstrap, setBootstrap, online, today, reloadWorkspace = nothing, checkDay = nothing }: MoneyProps) {
  const { currency, summary } = useMoney(bootstrap, today)
  const [sheet, setSheet] = useState<SheetState>(null)
  const open = (next: NonNullable<SheetState>) => { tap(4); setSheet(next) }
  const close = () => setSheet(null)
  const found = sheet?.kind === 'place' ? summary.rows.find((row) => row.place.id === sheet.placeId) : undefined
  // Место, удалённое при открытой шторке (кем-то ещё или на другом устройстве), шторка держит до закрытия: в ней
  // «Место уже удалено», а не внезапно пропавшая шторка.
  const lastRow = useRef<MoneyRow | undefined>(undefined)
  if (found) lastRow.current = found
  const editing = found ?? (sheet?.kind === 'place' && lastRow.current?.place.id === sheet.placeId ? lastRow.current : undefined)
  const empty = summary.rows.length === 0
  const missing = missingCaption(summary.missingRates)
  // Ответы сервера ложатся на данные, какими они стали к приходу ответа (places.ts): удалённое тем временем место не
  // возвращается, новая версия не сменяется старой. `add` — место создано.
  const savePlace = (place: Place, add = false) => setBootstrap((data) => ({ ...data, places: withPlace(data.places, place, { add }) }))
  const saveAmount = (amount: PlaceAmount) => setBootstrap((data) => ({ ...data, placeAmounts: withPlaceAmount(data, amount) }))
  const dropPlace = (placeId: string) => setBootstrap((data) => ({ ...data, ...withoutPlace(data, placeId) }))
  return <>
    <div className="chart-card money-card">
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
    {editing && sheet?.kind === 'place' && <PlaceSheet key={editing.place.id} row={editing} removed={!found} carry={sheet.carry} workspaceId={workspaceId} bootstrap={bootstrap} currency={currency}
      online={online} today={today} checkDay={checkDay} onClose={close} onPlace={savePlace} onAmount={saveAmount} onGone={dropPlace} onStale={reloadWorkspace}/>}
    {sheet?.kind === 'new' && <NewPlaceSheet workspaceId={workspaceId} bootstrap={bootstrap} currency={currency} online={online} today={today} checkDay={checkDay}
      onClose={close} onGone={dropPlace}
      onCreated={(place, amount, earlier) => { savePlace(place, true); saveAmount(amount); if (earlier) reloadWorkspace() }}
      onSavedEarlier={(current, carry) => {
        savePlace(current.place, true)
        if (current.amount) saveAmount(current.amount)
        reloadWorkspace()
        setSheet({ kind: 'place', placeId: current.place.id, carry })
      }}/>}
  </>
}

/** Маленький вид: итог коротко и рост с 1-го; места без курса не входят в итог — об этом коротко ниже. */
export function MoneySmallCard({ bootstrap, today }: Pick<MoneyProps, 'bootstrap' | 'today'>) {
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
    <small className={isStale(daysAgo) ? 'stale' : undefined}>{line}</small>
  </button>
}

function currencyInfo(bootstrap: Bootstrap, code: string) {
  const known = bootstrap.currencies.find((item) => item.code === code)
  return { symbol: known?.symbol ?? code, decimals: known?.decimals ?? 2, name: known?.name }
}

/** Строка поля суммы → минорные единицы; null — поле пустое или сумма не читается. */
function draftMinor(draft: string, currency: string, bootstrap: Bootstrap) {
  if (!draft) return null
  try {
    const minor = amountToMinor(draft, currency, bootstrap.currencies)
    return Number.isSafeInteger(minor) && minor >= 0 ? minor : null
  } catch {
    return null
  }
}

// Сообщения сервера уже переведены; всё остальное — обрыв сети и прочее — своим русским текстом, без «Load failed».
const errorText = (reason: unknown, fallback: string) => (reason instanceof ApiError ? reason.message : fallback)

/** Сегодняшний день телефона в момент действия: шторка могла простоять открытой за полночь. */
const phoneToday = () => localDateKey(new Date())

function AmountField({ value, symbol, decimals, focus = false, disabled, onChange }: { value: string; symbol: string; decimals: number; focus?: boolean; disabled: boolean; onChange: (value: string) => void }) {
  return <label>Сколько сейчас<span className="place-amount">
    <input
      inputMode="decimal"
      autoComplete="off"
      aria-label="Сколько сейчас"
      placeholder="0"
      disabled={disabled}
      {...(focus ? { 'data-dialog-initial-focus': true } : {})}
      value={formatAmountInput(value)}
      onChange={(event) => onChange(sanitizeAmount(event.target.value, decimals))}
    />
    <small aria-hidden="true">{symbol}</small>
  </span></label>
}

/** «≈ 68 855 RSD по курсу на сегодня · ▲ 7 340 ₽ с 6 февраля». */
function DraftHint({ place, minor, decimals, bootstrap, currency, today }: { place: Pick<Place, 'id' | 'currency'>; minor: number | null; decimals: number; bootstrap: Bootstrap; currency: string; today: string }) {
  if (minor === null) return null
  const draft = placeDraft({ place, amounts: bootstrap.placeAmounts ?? [], draftMajor: minor / 10 ** decimals, rates: bootstrap.rates, currency, today })
  const converted = place.currency !== currency && draft.value !== null
  if (!converted && !draft.base) return null
  return <p className="place-hint" role="status">
    {converted && <>≈ <b>{formatWhole(draft.value!)} {currency}</b> по курсу на сегодня</>}
    {draft.base ? <>{converted ? ' · ' : ''}<span className={tone(draft.base.delta)}>{formatPlaceChange(draft.base.delta, decimals, place.currency)}</span> с {formatDayMonth(draft.base.day, today)}</> : '.'}
  </p>
}

function OfflineNote({ online }: { online: boolean }) {
  return online ? null : <p className="sheet-copy">Места можно менять только при подключении к сети.</p>
}

/** Ошибка, конфликт или «нет сети» в шторке места — цветом ожидания (красное только у самого удаления). */
function ProblemLine({ problem }: { problem: string | null }) {
  return problem ? <p className="place-error" role="alert">{problem}</p> : null
}

/** Правка поля: что человек ввёл и от чего начал. По началу правки видно, что данные успели поменяться без него. */
type Edit<Base> = { draft: string; base: Base }
/** Начало правки названия — само название и версия места: по версии видно и переименование туда-обратно. */
type NameBase = { name: string; version: number }

const amountText = (amount: PlaceAmount | undefined) => (amount ? String(amount.amountMinor / 10 ** amount.scale) : '')
const sameAmount = (left: PlaceAmount | undefined, right: PlaceAmount | undefined) => left?.day === right?.day && left?.amountMinor === right?.amountMinor
const moneyOf = (amount: PlaceAmount | undefined, currency: string) => (amount ? formatPlaceMoney(amount.amountMinor, amount.scale, currency) : '—')
const nameConflict = (name: string) => `Название уже меняли на другом устройстве, сейчас — «${name}». «Сохранить» ещё раз оставит ваше.`
const amountConflict = (amount: PlaceAmount | undefined, currency: string) => `Сумму уже обновили на другом устройстве: ${moneyOf(amount, currency)}. «Сохранить» ещё раз запишет вашу.`

function versionConflict(reason: unknown) {
  return reason instanceof ApiError && reason.code === 'VERSION_CONFLICT' ? (reason.details as { current?: Place } | undefined)?.current : undefined
}

function createConflict(reason: unknown) {
  return reason instanceof ApiError && reason.code === 'IDEMPOTENCY_CONFLICT'
    ? (reason.details as { current?: { place: Place; amount: PlaceAmount | null } } | undefined)?.current
    : undefined
}

/*
 * Шторка места. Новая сумма ложится на сегодняшний день телефона в момент сохранения: вторая за день заменяет первую.
 * Подсказка сравнивает её с прошлым разом — суммой на вчера. «Раньше» — дни обновлений, новые сверху.
 *
 * Одна модель правки. Нетронутое поле следует за свежими данными: вернулось приложение на передний план, второй участник
 * переименовал место — в поле уже новое имя. Тронутое хранит ввод и начало правки: название с версией места, сумму с её
 * днём. Отправляется только то, что человек поменял. Перед каждой отправкой (и после каждого ответа сервера — пока он
 * шёл, могли прийти свежие данные) начало правки сверяется с местом, каким оно стало: поменял кто-то другой — шторка
 * показывает новое, запоминает его как новое начало и ничего не отправляет; повторное «Сохранить» — решение человека.
 * Название уходит с версией начала правки, поэтому и переименование туда-обратно сервер не пропустит. Если менялось и то
 * и то, сначала название, сумма — только после него и после новой сверки. Место, удалённое, пока шёл ответ, ответом не
 * возвращается.
 */
function PlaceSheet({ row, removed, carry, workspaceId, bootstrap, currency, online, today, checkDay, onClose, onPlace, onAmount, onGone, onStale }: {
  row: MoneyRow; removed: boolean; carry?: Carry; workspaceId: string; bootstrap: Bootstrap; currency: string; online: boolean; today: string; checkDay: () => void
  onClose: () => void; onPlace: (place: Place) => void; onAmount: (amount: PlaceAmount) => void; onGone: (placeId: string) => void; onStale: () => void
}) {
  const { place, amount: shown } = row
  const { symbol, decimals } = currencyInfo(bootstrap, place.currency)
  const [amountEdit, setAmountEdit] = useState<Edit<PlaceAmount | undefined> | null>(() => (carry?.amount === undefined ? null : { draft: carry.amount, base: shown }))
  const [nameEdit, setNameEdit] = useState<Edit<NameBase> | null>(() => (carry?.name === undefined ? null : { draft: carry.name, base: { name: place.name, version: place.version } }))
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  // Место, сеть и удаление на сейчас: после каждого ответа сервера шторка сверяется с ними, а не с тем, что было при
  // нажатии.
  const now = useRef({ online, removed, place, shown })
  now.current = { online, removed, place, shown }
  // Повтор отправленной суммы идёт на её день: первая попытка могла дойти, и сумма не должна разъехаться на два дня.
  const sent = useRef<{ minor: number; day: string } | null>(null)
  const dialogRef = useDialog(onClose, !busy)
  const { confirm, confirmation, dismiss } = useConfirm()
  // Без сети подтверждение удаления закрывается: удалить место можно только при подключении.
  useEffect(() => { if (!online) dismiss() }, [online, dismiss])
  const draft = amountEdit ? amountEdit.draft : amountText(shown)
  const name = nameEdit ? nameEdit.draft : place.name
  const minor = draftMinor(draft, place.currency, bootstrap)
  const history = useMemo(() => placeHistory(bootstrap.placeAmounts ?? [], place.id, today), [bootstrap.placeAmounts, place.id, today])
  // Удалённое место держит последнюю историю: шторка не прыгает, пока человек читает «Место уже удалено».
  const keptHistory = useRef(history)
  if (!removed) keptHistory.current = history
  const shownHistory = removed ? keptHistory.current : history
  const trimmed = name.trim()
  const valid = minor !== null && trimmed.length > 0
  const locked = busy || removed
  const save = async () => {
    if (minor === null || !trimmed || busy || !now.current.online || now.current.removed) return
    setProblem(null)
    const start = now.current
    // Поменял ли человек название: ввёл не то, с чего начал, и не то, что уже стоит у места.
    const renaming = nameEdit !== null && trimmed !== nameEdit.base.name && trimmed !== start.place.name
    const nameMoved = (current: Place) => renaming && (current.name !== nameEdit.base.name || current.version !== nameEdit.base.version)
    // Свежие данные могут принести и собственную сумму, чей ответ потерялся, — это не чужая правка.
    const ownWrite = (current: PlaceAmount | undefined) => sent.current !== null && current?.day === sent.current.day && current.amountMinor === sent.current.minor
    const amountMoved = (current: PlaceAmount | undefined) => amountEdit !== null && !sameAmount(current, amountEdit.base) && !ownWrite(current)
    const rebaseName = (current: Place) => { if (nameEdit) setNameEdit({ draft: nameEdit.draft, base: { name: current.name, version: current.version } }) }
    const rebaseAmount = (current: PlaceAmount | undefined) => { if (amountEdit) setAmountEdit({ draft: amountEdit.draft, base: current }) }
    if (nameMoved(start.place) || amountMoved(start.shown)) {
      const both = nameMoved(start.place) && amountMoved(start.shown)
      if (nameMoved(start.place)) rebaseName(start.place)
      if (amountMoved(start.shown)) rebaseAmount(start.shown)
      setProblem(both
        ? `На другом устройстве уже поменяли название и сумму: «${start.place.name}», ${moneyOf(start.shown, place.currency)}. «Сохранить» ещё раз запишет ваши.`
        : nameMoved(start.place) ? nameConflict(start.place.name) : amountConflict(start.shown, place.currency))
      return
    }
    // Шторка могла простоять за полночь: сумма ложится на сегодня телефона, и приложение сразу переходит на этот день.
    const phoneDay = phoneToday()
    if (phoneDay !== today) checkDay()
    const day = sent.current?.minor === minor ? sent.current.day : phoneDay
    // Сумму трогали — она ложится на сегодня, даже та же самая: «проверили, всё так». Та же, уже записанная сегодня, — нет.
    const putting = amountEdit !== null && !(start.shown?.day === day && start.shown.amountMinor === minor)
    if (!renaming && !putting) { onClose(); return }
    setBusy(true)
    try {
      if (renaming) {
        let saved: Place
        try {
          saved = await updatePlace(workspaceId, place.id, { name: trimmed, version: nameEdit.base.version })
        } catch (reason) {
          const current = versionConflict(reason)
          if (!current) throw reason
          // Место поменяли, пока человек правил. У суммы версии нет, и чужую сумму телефон мог ещё не получить: дальше
          // шторка ничего не отправляет, а пространство загружается заново.
          onPlace(current)
          onStale()
          if (current.name === trimmed) {
            setNameEdit(null)
            setProblem(`На другом устройстве место уже назвали так же.${putting ? ' Сумму проверьте: «Сохранить» ещё раз запишет вашу.' : ''}`)
          } else {
            rebaseName(current)
            setProblem(nameConflict(current.name))
          }
          return
        }
        onPlace(saved)
        setNameEdit(null)
        if (now.current.removed) return
      }
      if (putting) {
        // Пока шло название, могли прийти свежие данные: сумма уходит, только если её начало всё ещё верно.
        const fresh = now.current
        if (fresh.removed) return
        if (!fresh.online) { setProblem('Название сохранено, сумма — нет: пропала сеть. «Сохранить» запишет её при подключении.'); return }
        if (amountMoved(fresh.shown)) { rebaseAmount(fresh.shown); setProblem(`${renaming ? 'Название сохранено. ' : ''}${amountConflict(fresh.shown, place.currency)}`); return }
        sent.current = { minor, day }
        const written = await putPlaceAmount(workspaceId, place.id, day, minor)
        sent.current = null
        onAmount(written)
        if (now.current.removed) return
      }
      onClose()
    } catch (reason) {
      // Место удалили, пока шторка была открыта: оно уходит из карточки, шторка остаётся с «Место уже удалено».
      if (isObjectNotFound(reason)) { onGone(place.id); return }
      setProblem(errorText(reason, 'Не удалось сохранить место. Проверьте связь и повторите.'))
    } finally {
      setBusy(false)
    }
  }
  const remove = async () => {
    if (busy || !online || removed) return
    const yes = await confirm({
      title: `Удалить «${place.name}»?`,
      message: 'Место пропадёт у всех участников, его суммы — и из прошлых месяцев в «Деньгах по месяцам». Записанные траты это не тронет.',
      confirmLabel: 'Удалить',
      danger: true,
    })
    if (now.current.removed) return
    // Подтверждение закрылось само, потому что пропала сеть (эффект выше): говорим, почему место осталось.
    if (!now.current.online) { setProblem('Нет сети — место не удалено. Удалить можно при подключении.'); return }
    if (!yes) return
    setBusy(true); setProblem(null)
    try {
      await deletePlace(workspaceId, place.id)
      onGone(place.id)
      onClose()
    } catch (reason) {
      // Уже удалённое кем-то другим — то, чего и хотели.
      if (isObjectNotFound(reason)) { onGone(place.id); onClose(); return }
      setProblem(errorText(reason, 'Не удалось удалить место. Проверьте связь и повторите.'))
    } finally {
      setBusy(false)
    }
  }
  return <><div className="sheet-backdrop" onMouseDown={() => { if (!busy) onClose() }}>
    <form ref={dialogRef as React.Ref<HTMLFormElement>} className="bottom-sheet editor place-sheet" role="dialog" aria-modal="true" aria-labelledby="place-sheet-title" noValidate
      onSubmit={(event) => { event.preventDefault(); void save() }} onMouseDown={(event) => event.stopPropagation()}>
      <div className="sheet-handle"/>
      <div className="sheet-title"><h2 id="place-sheet-title">{place.name}</h2><button type="button" className="icon-button" disabled={busy} aria-label="Закрыть" onClick={onClose}>×</button></div>
      <AmountField value={draft} symbol={symbol} decimals={decimals} focus disabled={locked}
        onChange={(value) => { setProblem(null); setAmountEdit((edit) => ({ draft: value, base: edit ? edit.base : shown })) }}/>
      {!removed && <DraftHint place={place} minor={minor} decimals={decimals} bootstrap={bootstrap} currency={currency} today={today}/>}
      {shownHistory.length > 0 && <div className="place-history" role="group" aria-labelledby="place-history-title">
        <h3 id="place-history-title">Раньше</h3>
        {shownHistory.map(({ day, amount, delta }) => <div key={day} className="place-history-row">
          <span>{formatDayMonth(day, today)}</span>
          <b>{formatPlaceMoney(amount.amountMinor, amount.scale, place.currency)}</b>
          <em className={delta ? tone(delta) : undefined}>{delta ? formatPlaceDelta(delta, amount.scale) : ''}</em>
        </div>)}
      </div>}
      <label>Название<input maxLength={80} aria-invalid={!trimmed} value={name} disabled={locked}
        onChange={(event) => { const value = event.target.value; setProblem(null); setNameEdit((edit) => ({ draft: value, base: edit ? edit.base : { name: place.name, version: place.version } })) }}/></label>
      <OfflineNote online={online}/>
      {carry && !removed && <p className="place-note">{carry.notice}</p>}
      <ProblemLine problem={removed ? 'Место уже удалено.' : problem}/>
      <button className="primary" disabled={locked || !online || !valid}>{busy ? 'Сохраняем…' : 'Сохранить'}</button>
      <button type="button" className="danger-link" disabled={locked || !online} onClick={() => void remove()}>Удалить место</button>
    </form>
  </div>{confirmation}</>
}

/*
 * «Новое место»: название, валюта (та же шторка валют, что на «Расходе») и сколько там сейчас. Один id на шторку и
 * один день на одну и ту же отправку: повтор после сбоя сети — тот же запрос, и сервер узнаёт его. Если человек после
 * сбоя что-то поправил, а первая попытка всё-таки дошла, сервер отвечает тем, что сохранено; тогда открывается шторка
 * этого места — с сохранённым и словами о том, что произошло. В её поля переходит только то, что человек поменял после
 * первой отправки, остальное — как на сервере: второй участник мог успеть обновить место.
 */
type CreateInput = { name: string; currency: string; amountMinor: number; day: string }

function NewPlaceSheet({ workspaceId, bootstrap, currency, online, today, checkDay, onClose, onGone, onCreated, onSavedEarlier }: {
  workspaceId: string; bootstrap: Bootstrap; currency: string; online: boolean; today: string; checkDay: () => void
  onClose: () => void; onGone: (placeId: string) => void
  /** `earlier` — до этого ответа были попытки: место могло быть сохранено раньше, и вся его история — у сервера. */
  onCreated: (place: Place, amount: PlaceAmount, earlier: boolean) => void
  onSavedEarlier: (current: { place: Place; amount: PlaceAmount | null }, carry: Carry) => void
}) {
  const id = useRef('')
  if (!id.current) id.current = crypto.randomUUID()
  // Первая отправка с этим id — с ней сравнивается, что человек поменял потом; последняя — её повторяет повтор.
  const first = useRef<CreateInput | null>(null)
  const last = useRef<CreateInput | null>(null)
  const [name, setName] = useState('')
  const [code, setCode] = useState(currency)
  const [draft, setDraft] = useState('')
  const [currencyOpen, setCurrencyOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const dialogRef = useDialog(onClose, !busy)
  const { symbol, decimals, name: currencyName } = currencyInfo(bootstrap, code)
  const minor = draftMinor(draft, code, bootstrap)
  const trimmed = name.trim()
  const valid = minor !== null && trimmed.length > 0
  const used = useMemo(() => [...new Set([
    currency,
    ...(bootstrap.places ?? []).map((place) => place.currency),
    ...bootstrap.expenses.filter((item) => !item.deletedAt).map((item) => item.currency),
    ...PINNED_CURRENCIES,
  ])], [currency, bootstrap.places, bootstrap.expenses])
  // Что сохранено и что человек поменял после первой отправки. Валюту места не поменять — сумма в другой валюте не
  // переносится.
  const carryFor = (current: { place: Place; amount: PlaceAmount | null }, sent: CreateInput): Carry => {
    const saved = current.place
    const sameCurrency = saved.currency === code
    const carried: Carry = { notice: '' }
    if (trimmed !== sent.name) carried.name = trimmed
    if (sameCurrency && minor !== sent.amountMinor) carried.amount = draft
    const savedText = current.amount ? `«${saved.name}», ${moneyOf(current.amount, saved.currency)}` : `«${saved.name}»`
    carried.notice = `Это место уже было добавлено: ${savedText}.${sameCurrency ? '' : ` Валюту места не поменять — ${saved.currency}.`}`
      + (carried.name !== undefined || carried.amount !== undefined ? ' Ваши правки — в полях, «Сохранить» запишет их.' : '')
    return carried
  }
  const submit = async () => {
    if (minor === null || !trimmed || busy || !online) return
    const repeat = last.current?.name === trimmed && last.current.currency === code && last.current.amountMinor === minor
    const phoneDay = phoneToday()
    // Шторка могла простоять за полночь: место заводится с суммой на сегодня телефона, и приложение сразу на этом дне.
    if (phoneDay !== today) checkDay()
    const input = repeat && last.current ? last.current : { name: trimmed, currency: code, amountMinor: minor, day: phoneDay }
    const earlier = first.current !== null
    first.current ??= input
    last.current = input
    setBusy(true); setProblem(null)
    try {
      const created = await createPlace(workspaceId, { id: id.current, ...input })
      onCreated(created.place, created.amount, earlier)
      onClose()
    } catch (reason) {
      const current = createConflict(reason)
      if (current?.place.archivedAt) {
        // Первая попытка дошла, но место уже удалили: на телефоне его больше нет. «Добавить» заведёт новое.
        onGone(current.place.id)
        id.current = crypto.randomUUID()
        first.current = null
        last.current = null
        setProblem('Это место уже успели удалить. «Добавить» заведёт его заново.')
        return
      }
      if (current) { onSavedEarlier(current, carryFor(current, first.current)); return }
      setProblem(errorText(reason, 'Не удалось добавить место. Проверьте связь и повторите.'))
    } finally {
      setBusy(false)
    }
  }
  return <div className="sheet-backdrop" onMouseDown={() => { if (!busy) onClose() }}>
    <form ref={dialogRef as React.Ref<HTMLFormElement>} className="bottom-sheet editor place-sheet" role="dialog" aria-modal="true" aria-labelledby="new-place-title" noValidate
      onSubmit={(event) => { event.preventDefault(); void submit() }} onMouseDown={(event) => event.stopPropagation()}>
      <div className="sheet-handle"/>
      <div className="sheet-title"><h2 id="new-place-title">Новое место</h2><button type="button" className="icon-button" disabled={busy} aria-label="Закрыть" onClick={onClose}>×</button></div>
      <p className="sheet-copy">Карта, наличные, кошелёк, брокер. Место видят все участники.</p>
      <label>Название<input data-dialog-initial-focus maxLength={80} value={name} disabled={busy} onChange={(event) => { setProblem(null); setName(event.target.value) }}/></label>
      <label>Валюта<button type="button" className="select-trigger" aria-label="Валюта" aria-haspopup="dialog" aria-expanded={currencyOpen} disabled={busy} onClick={() => setCurrencyOpen(true)}>
        <span>{code}{currencyName ? ` · ${currencyName}` : ''}</span><ChevronIcon/>
      </button></label>
      <AmountField value={draft} symbol={symbol} decimals={decimals} disabled={busy} onChange={(value) => { setProblem(null); setDraft(value) }}/>
      <DraftHint place={{ id: id.current, currency: code }} minor={minor} decimals={decimals} bootstrap={bootstrap} currency={currency} today={today}/>
      <OfflineNote online={online}/>
      <ProblemLine problem={problem}/>
      <button className="primary" disabled={busy || !online || !valid}>{busy ? 'Добавляем…' : 'Добавить'}</button>
    </form>
    {currencyOpen && <div className="sheet-layer" onMouseDown={(event) => event.stopPropagation()}>
      <CurrencySheet currencies={bootstrap.currencies} used={used} selected={code} onClose={() => setCurrencyOpen(false)}
        onSelect={(next) => { setCurrencyOpen(false); if (next !== code) { setCode(next); setDraft((value) => sanitizeAmount(value, currencyInfo(bootstrap, next).decimals)) } }}/>
    </div>}
  </div>
}
