import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import type { Bootstrap } from '../format'
import type { Place, PlaceAmount } from '../types'
import { WorkspaceApiError as ApiError, createPlace, deletePlace, forgetPlace, isObjectNotFound, isPlaceGone, putPlaceAmount, updatePlace } from '../workspace-api'
import { PINNED_CURRENCIES, amountToMinor, formatAmountInput, localDateKey, workspaceCurrency } from '../utils'
import { ChevronIcon, CurrencySheet, GlideSlot, keepLeaving, tap, useConfirm, useDialog } from '../ui'
import { sanitizeAmount } from './Split'
import {
  changeTone, formatChange, formatCompactChange, formatDayMonth, formatDaysAgo, formatMoneyCompact, formatPlaceChange, formatPlaceDelta, formatPlaceMoney,
  formatWhole, isStale, moneySummary, placeAmountOnDay, placeDraft, placeHistory, placeMark, totalCaption, withPlace, withPlaceAmount, withoutPlace,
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
  /**
   * Свежие места и суммы с сервера — только они, остальное пространство не трогается. Шторки просят их после 409 и после
   * узнанного повтора создания: всю историю места, сохранённого раньше ответа, знает только сервер. false — не пришли.
   */
  refreshPlaces?: () => Promise<boolean>
  /** Сверить календарь приложения с часами телефона: шторка могла простоять открытой за полночь. */
  checkDay?: () => void
}

const nothing = () => {}
const noRefresh = async () => false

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

export function MoneyCard({ workspaceId, bootstrap, setBootstrap, online, today, refreshPlaces = noRefresh, checkDay = nothing }: MoneyProps) {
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
  // возвращается, новая версия не сменяется старой. Ложатся сразу (flushSync): шторка, дождавшись ответа, сверяется уже
  // с ними и знает, лёг ли он. null из update — ответ не ложится.
  const apply = (update: (data: Bootstrap) => Bootstrap | null) => {
    let applied = false
    flushSync(() => setBootstrap((data) => { const next = update(data); applied = next !== null; return next ?? data }))
    return applied
  }
  const savePlace = (place: Place) => { apply((data) => ({ ...data, places: withPlace(data.places, place) })) }
  // Сумма ложится, только если место и его запись на этот день не менялись на телефоне с отправки.
  const saveAmount = (amount: PlaceAmount, mark: string) => apply((data) => (placeMark(data, amount.placeId, amount.day) === mark ? { ...data, placeAmounts: withPlaceAmount(data, amount) } : null))
  // Созданное место ложится вместе с суммой, одним обновлением, — если телефон его ещё не знает и не видел удалённым.
  const addPlace = (place: Place, amount: PlaceAmount | null) => apply((data) => {
    if (isPlaceGone(workspaceId, place.id) || (data.places ?? []).some((item) => item.id === place.id)) return null
    const next = { ...data, places: withPlace(data.places, place, { add: true }) }
    return amount ? { ...next, placeAmounts: withPlaceAmount(next, amount) } : next
  })
  const dropPlace = (placeId: string) => { forgetPlace(workspaceId, placeId); apply((data) => ({ ...data, ...withoutPlace(data, placeId) })) }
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
      online={online} today={today} checkDay={checkDay} refreshPlaces={refreshPlaces} onClose={close} onPlace={savePlace} onAmount={saveAmount} onGone={dropPlace}/>}
    {sheet?.kind === 'new' && <NewPlaceSheet workspaceId={workspaceId} bootstrap={bootstrap} currency={currency} online={online} today={today} checkDay={checkDay} refreshPlaces={refreshPlaces}
      onClose={close} onGone={dropPlace} onAdd={addPlace} onSavedEarlier={(placeId, carry) => setSheet({ kind: 'place', placeId, carry })}/>}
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

/** Шторка ждёт свежие места: кнопка занята, под ней — чего ждём. */
function WaitLine({ waiting }: { waiting: boolean }) {
  return waiting ? <p className="place-wait" aria-live="polite">Смотрим, что уже сохранено…</p> : null
}

/** Правка поля: что человек ввёл и от чего начал. По началу правки видно, что данные успели поменяться без него. */
type Edit<Base> = { draft: string; base: Base }
/** Начало правки названия — само название и версия места: по версии видно и переименование туда-обратно. */
type NameBase = { name: string; version: number }

const amountText = (amount: PlaceAmount | undefined) => (amount ? String(amount.amountMinor / 10 ** amount.scale) : '')
const sameAmount = (left: PlaceAmount | undefined, right: PlaceAmount | undefined) => left?.day === right?.day && left?.amountMinor === right?.amountMinor
const moneyOf = (amount: PlaceAmount | undefined, currency: string) => (amount ? formatPlaceMoney(amount.amountMinor, amount.scale, currency) : '—')
/** «сумму», а у повтора за прошлый день — «сумму за 12 декабря»: предупреждение говорит, какой день перезапишется. */
const amountWord = (day: string, phoneDay: string) => (day === phoneDay ? 'сумму' : `сумму за ${formatDayMonth(day, phoneDay)}`)
const nameConflict = (name: string) => `Название уже меняли на другом устройстве, сейчас — «${name}». «Сохранить» ещё раз оставит ваше.`
const amountConflict = (what: string, amount: PlaceAmount | undefined, currency: string) => `${what.charAt(0).toUpperCase()}${what.slice(1)} уже обновили на другом устройстве: ${moneyOf(amount, currency)}. «Сохранить» ещё раз запишет вашу.`
const bothConflict = (name: string, what: string, amount: PlaceAmount | undefined, currency: string) => `На другом устройстве уже поменяли название и ${what}: «${name}», ${moneyOf(amount, currency)}. «Сохранить» ещё раз запишет ваши.`
const STALE = 'Не удалось проверить, что уже сохранено. Правки остались в полях — «Сохранить» проверит ещё раз.'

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
 * днём. Отправляется только то, что человек поменял. Сначала — день записи; перед каждой отправкой (и после каждого
 * ответа сервера — пока он шёл, могли прийти свежие данные) начало правки сверяется с местом, каким оно стало, и с суммой
 * именно на день записи: поменял кто-то другой — шторка показывает новое, запоминает его как новое начало и ничего не
 * отправляет; повторное «Сохранить» — решение человека. Название уходит с версией начала правки, поэтому и
 * переименование туда-обратно сервер не пропустит. Если менялось и то и то, сначала название, сумма — только после него
 * и после новой сверки.
 *
 * Когда данные на телефоне могут быть старше сервера (409 на название; ответ на сумму не лёг, потому что пока он шёл,
 * пришли данные новее), шторка ждёт свежие места: кнопка занята, под ней строка ожидания, сумма не уходит. Не пришли —
 * правки остаются в полях, и «Сохранить» сначала проверит ещё раз. Место, удалённое, пока шёл ответ, ответом не
 * возвращается.
 */
function PlaceSheet({ row, removed, carry, workspaceId, bootstrap, currency, online, today, checkDay, refreshPlaces, onClose, onPlace, onAmount, onGone }: {
  row: MoneyRow; removed: boolean; carry?: Carry; workspaceId: string; bootstrap: Bootstrap; currency: string; online: boolean; today: string; checkDay: () => void
  refreshPlaces: () => Promise<boolean>
  onClose: () => void; onPlace: (place: Place) => void; onAmount: (amount: PlaceAmount, mark: string) => boolean; onGone: (placeId: string) => void
}) {
  const { place, amount: shown } = row
  const { symbol, decimals } = currencyInfo(bootstrap, place.currency)
  const [amountEdit, setAmountEdit] = useState<Edit<PlaceAmount | undefined> | null>(() => (carry?.amount === undefined ? null : { draft: carry.amount, base: shown }))
  const [nameEdit, setNameEdit] = useState<Edit<NameBase> | null>(() => (carry?.name === undefined ? null : { draft: carry.name, base: { name: place.name, version: place.version } }))
  const [busy, setBusy] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  // Место, сеть, удаление и данные мест на сейчас: после каждого ответа сервера шторка сверяется с ними, а не с тем, что
  // было при нажатии.
  const now = useRef({ online, removed, place, data: bootstrap })
  now.current = { online, removed, place, data: bootstrap }
  // Повтор отправленной суммы идёт на её день: первая попытка могла дойти, и сумма не должна разъехаться на два дня.
  const sent = useRef<{ minor: number; day: string } | null>(null)
  // Данные мест на телефоне могут быть старше сервера, пока не пришли свежие: до них сумма не уходит.
  const stale = useRef(false)
  const dialogRef = useDialog(onClose, !busy)
  const { confirm, confirmation, dismiss } = useConfirm()
  // Название, про которое спрашивает открытое подтверждение удаления.
  const asked = useRef<string | null>(null)
  // Подтверждение закрывается, когда удалить нельзя или нечего (нет сети, место удалено) и когда оно спрашивает про
  // прежнее название: место переименовали, пока оно было открыто, — remove() спросит заново.
  useEffect(() => { if (!online || removed || (asked.current !== null && asked.current !== place.name)) dismiss() }, [online, removed, place.name, dismiss])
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
  // Свежие места с сервера; пока их ждём — строка ожидания под кнопкой.
  const freshen = async () => {
    setWaiting(true)
    try {
      const ok = await refreshPlaces()
      stale.current = !ok
      return ok
    } finally {
      setWaiting(false)
    }
  }
  const save = async () => {
    if (minor === null || !trimmed || busy || !now.current.online || now.current.removed) return
    setProblem(null)
    setBusy(true)
    try {
      if (stale.current && !(await freshen())) { setProblem(STALE); return }
      const start = now.current
      if (start.removed) return
      // Сначала день записи: сегодня телефона (шторка могла простоять за полночь — приложение сразу переходит на этот
      // день), а у повтора отправленной суммы — её день.
      const phoneDay = phoneToday()
      if (phoneDay !== today) checkDay()
      const day = sent.current?.minor === minor ? sent.current.day : phoneDay
      const what = amountWord(day, phoneDay)
      // Сумма места именно на день записи — с ней сверяется начало правки суммы.
      const onDay = (data: Bootstrap) => placeAmountOnDay(data.placeAmounts ?? [], place.id, day)
      // Поменял ли человек название: ввёл не то, с чего начал, и не то, что уже стоит у места.
      const renaming = nameEdit !== null && trimmed !== nameEdit.base.name && trimmed !== start.place.name
      const nameMoved = (current: Place) => renaming && (current.name !== nameEdit.base.name || current.version !== nameEdit.base.version)
      // Свежие данные могут принести и собственную сумму, чей ответ потерялся, — это не чужая правка.
      const ownWrite = (current: PlaceAmount | undefined) => sent.current !== null && current?.day === sent.current.day && current.amountMinor === sent.current.minor
      const amountMoved = (current: PlaceAmount | undefined) => amountEdit !== null && !sameAmount(current, amountEdit.base) && !ownWrite(current)
      const rebaseName = (current: Place) => { if (nameEdit) setNameEdit({ draft: nameEdit.draft, base: { name: current.name, version: current.version } }) }
      const rebaseAmount = (current: PlaceAmount | undefined) => { if (amountEdit) setAmountEdit({ draft: amountEdit.draft, base: current }) }
      // Кто-то другой уже поменял место: показать новое, запомнить его началом правки и ничего не отправлять.
      const moved = (current: Place, amountNow: PlaceAmount | undefined) => {
        const nameChanged = nameMoved(current)
        const amountChanged = amountMoved(amountNow)
        if (nameChanged) rebaseName(current)
        if (amountChanged) rebaseAmount(amountNow)
        if (nameChanged || amountChanged) setProblem(nameChanged && amountChanged ? bothConflict(current.name, what, amountNow, place.currency) : nameChanged ? nameConflict(current.name) : amountConflict(what, amountNow, place.currency))
        return nameChanged || amountChanged
      }
      const recorded = onDay(start.data)
      if (moved(start.place, recorded)) return
      // Сумму трогали — она ложится на день записи, даже та же самая: «проверили, всё так». Та же, уже записанная в этот
      // день, — нет.
      const putting = amountEdit !== null && !(recorded?.day === day && recorded.amountMinor === minor)
      if (!renaming && !putting) { onClose(); return }
      // Чем закончилось название — начало следующих сообщений шторки.
      let named = ''
      if (renaming) {
        try {
          onPlace(await updatePlace(workspaceId, place.id, { name: trimmed, version: nameEdit.base.version }))
          named = 'Название сохранено'
        } catch (reason) {
          const current = versionConflict(reason)
          if (!current) throw reason
          // Место поменяли, пока человек правил. Чужую сумму телефон тоже мог ещё не получить: пока не пришли свежие места,
          // ничего не уходит.
          onPlace(current)
          stale.current = true
          if (!(await freshen())) { setProblem(STALE); return }
          const fresh = now.current
          if (fresh.removed) return
          if (fresh.place.name !== trimmed) {
            if (!moved(fresh.place, onDay(fresh.data))) { rebaseName(fresh.place); setProblem(nameConflict(fresh.place.name)) }
            return
          }
          // Место уже назвали так же: название готово, дальше — сумма, сверенная со свежими данными.
          named = 'Место уже назвали так же'
        }
        setNameEdit(null)
        if (now.current.removed) return
      }
      if (putting) {
        // Пока шло название, могли прийти свежие данные: сумма уходит, только если её начало всё ещё верно.
        const fresh = now.current
        if (fresh.removed) return
        if (!fresh.online) { setProblem(`${named ? `${named}, сумма — нет` : 'Сумма не сохранена'}: пропала сеть. «Сохранить» запишет её при подключении.`); return }
        const amountNow = onDay(fresh.data)
        if (amountMoved(amountNow)) { rebaseAmount(amountNow); setProblem(`${named ? `${named}. ` : ''}${amountConflict(what, amountNow, place.currency)}`); return }
        const mark = placeMark(fresh.data, place.id, day)
        sent.current = { minor, day }
        const written = await putPlaceAmount(workspaceId, place.id, day, minor)
        if (!onAmount(written, mark)) {
          if (now.current.removed) return
          // Пока шёл ответ, место или его сумма на этот день поменялись на телефоне: какая запись легла последней, знает
          // только сервер. Свежие места не пришли — отправка остаётся своей: в них может прийти и эта сумма.
          if (!(await freshen())) { setProblem(STALE); return }
          sent.current = null
          const after = now.current
          if (after.removed) return
          const latest = onDay(after.data)
          if (!(latest?.day === day && latest.amountMinor === minor)) { rebaseAmount(latest); setProblem(amountConflict(what, latest, place.currency)); return }
        }
        sent.current = null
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
      if (now.current.removed) return
      // Подтверждение закрылось само, потому что пропала сеть (эффект выше): говорим, почему место осталось.
      if (!now.current.online) { setProblem('Нет сети — место не удалено. Удалить можно при подключении.'); return }
      // Место переименовали, пока подтверждение было открыто: спрашиваем заново, уже с нынешним названием.
      if (now.current.place.name !== asking) continue
      if (!yes) return
      break
    }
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
      <WaitLine waiting={waiting && !removed}/>
      <button type="button" className="danger-link" disabled={locked || !online} onClick={() => void remove()}>Удалить место</button>
    </form>
  </div>{confirmation}</>
}

/*
 * «Новое место»: название, валюта (та же шторка валют, что на «Расходе») и сколько там сейчас. Один id на шторку и
 * один день на одну и ту же отправку: повтор после сбоя сети — тот же запрос, и сервер узнаёт его. Место из повтора
 * ложится вместе со всей историей, которая успела появиться у сервера: шторка, занятая, ждёт свежие места. Если человек
 * после сбоя что-то поправил, а первая попытка всё-таки дошла, сервер отвечает тем, что сохранено; тогда открывается
 * шторка этого места — с сохранённым и словами о том, что произошло. В её поля переходит только то, что человек поменял
 * после первой отправки, остальное — как на сервере: второй участник мог успеть обновить место.
 */
type CreateInput = { name: string; currency: string; amountMinor: number; day: string }
type Saved = { place: Place; amount: PlaceAmount | null }

function NewPlaceSheet({ workspaceId, bootstrap, currency, online, today, checkDay, refreshPlaces, onClose, onGone, onAdd, onSavedEarlier }: {
  workspaceId: string; bootstrap: Bootstrap; currency: string; online: boolean; today: string; checkDay: () => void; refreshPlaces: () => Promise<boolean>
  onClose: () => void; onGone: (placeId: string) => void
  /** Место из ответа сервера вместе с суммой; false — не легло: телефон уже знает это место или видел его удалённым. */
  onAdd: (place: Place, amount: PlaceAmount | null) => boolean
  /** Место было сохранено раньше и уже на телефоне: открыть его шторку с правками, которые не дошли. */
  onSavedEarlier: (placeId: string, carry: Carry) => void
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
  const [waiting, setWaiting] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  // Данные мест на сейчас: после ответа сервера шторка сверяется с ними.
  const latest = useRef(bootstrap)
  latest.current = bootstrap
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
  const carryFor = (current: Saved, sent: CreateInput): Carry => {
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
  // Место из первой попытки уже удалили: на телефоне его больше нет, «Добавить» заведёт новое с новым id.
  const startOver = (placeId: string) => {
    onGone(placeId)
    id.current = crypto.randomUUID()
    first.current = null
    last.current = null
    setProblem('Это место уже успели удалить. «Добавить» заведёт его заново.')
  }
  // Место, которое сервер знал ещё до ответа: свежие места приносят его вместе со всей историей, одним обновлением.
  // Не пришли — ложится то, что ответил сервер. false — места больше нет: его успели удалить.
  const landed = async (saved: Saved) => {
    setWaiting(true)
    const ok = await refreshPlaces().finally(() => setWaiting(false))
    if (ok) return (latest.current.places ?? []).some((item) => item.id === saved.place.id)
    return onAdd(saved.place, saved.amount) || !isPlaceGone(workspaceId, saved.place.id)
  }
  const submit = async () => {
    if (minor === null || !trimmed || busy || !online) return
    const repeat = last.current?.name === trimmed && last.current.currency === code && last.current.amountMinor === minor
    const phoneDay = phoneToday()
    // Шторка могла простоять за полночь: место заводится с суммой на сегодня телефона, и приложение сразу на этом дне.
    if (phoneDay !== today) checkDay()
    const input = repeat && last.current ? last.current : { name: trimmed, currency: code, amountMinor: minor, day: phoneDay }
    const earlier = first.current !== null
    const sent = first.current ?? input
    first.current = sent
    last.current = input
    setBusy(true); setProblem(null)
    try {
      let created: Saved
      try {
        created = await createPlace(workspaceId, { id: id.current, ...input })
      } catch (reason) {
        const current = createConflict(reason)
        if (!current) throw reason
        if (current.place.archivedAt) { startOver(current.place.id); return }
        // Первая попытка дошла, а человек потом поменял поля: шторка сохранённого места с его правками.
        const carried = carryFor(current, sent)
        if (await landed(current)) onSavedEarlier(current.place.id, carried)
        else startOver(current.place.id)
        return
      }
      // Повтор после сбоя: место могло быть сохранено ещё первой попыткой, и с тех пор у него могла появиться история.
      const kept = earlier ? await landed(created) : onAdd(created.place, created.amount) || !isPlaceGone(workspaceId, created.place.id)
      if (kept) onClose()
      else startOver(created.place.id)
    } catch (reason) {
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
      <WaitLine waiting={waiting}/>
    </form>
    {currencyOpen && <div className="sheet-layer" onMouseDown={(event) => event.stopPropagation()}>
      <CurrencySheet currencies={bootstrap.currencies} used={used} selected={code} onClose={() => setCurrencyOpen(false)}
        onSelect={(next) => { setCurrencyOpen(false); if (next !== code) { setCode(next); setDraft((value) => sanitizeAmount(value, currencyInfo(bootstrap, next).decimals)) } }}/>
    </div>}
  </div>
}
