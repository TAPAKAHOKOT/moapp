import { useLayoutEffect, useMemo, useRef, useState } from 'react'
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
}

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

export function MoneyCard({ workspaceId, bootstrap, setBootstrap, online, today }: MoneyProps) {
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
  const savePlace = (place: Place) => setBootstrap((data) => ({ ...data, places: withPlace(data.places, place) }))
  const saveAmount = (amount: PlaceAmount) => setBootstrap((data) => ({ ...data, placeAmounts: withPlaceAmount(data.placeAmounts, amount) }))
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
      online={online} today={today} onClose={close} onPlace={savePlace} onAmount={saveAmount} onGone={dropPlace}/>}
    {sheet?.kind === 'new' && <NewPlaceSheet workspaceId={workspaceId} bootstrap={bootstrap} currency={currency} online={online} today={today}
      onClose={close} onCreated={(place, amount) => { savePlace(place); saveAmount(amount) }}
      onSavedEarlier={(current, carry) => { savePlace(current.place); if (current.amount) saveAmount(current.amount); setSheet({ kind: 'place', placeId: current.place.id, carry }) }}/>}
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

/** Ошибка или конфликт в шторке места: цветом ожидания, красным — только у удаления. */
type Problem = { text: string; danger?: boolean }

function ProblemLine({ problem }: { problem: Problem | null }) {
  return problem ? <p className={`place-error${problem.danger ? ' danger' : ''}`} role="alert">{problem.text}</p> : null
}

/** Правка поля: что человек ввёл и от чего начал. По началу правки видно, что данные успели поменяться без него. */
type Edit<Base> = { draft: string; base: Base }

const amountText = (amount: PlaceAmount | undefined) => (amount ? String(amount.amountMinor / 10 ** amount.scale) : '')
const sameAmount = (left: PlaceAmount | undefined, right: PlaceAmount | undefined) => left?.day === right?.day && left?.amountMinor === right?.amountMinor
const moneyOf = (amount: PlaceAmount | undefined, currency: string) => (amount ? formatPlaceMoney(amount.amountMinor, amount.scale, currency) : '—')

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
 * Поля живут отдельно. Нетронутое следует за свежими данными: вернулось приложение на передний план, второй участник
 * переименовал место — в поле уже новое имя. Тронутое хранит ввод и то, от чего человек начал; если с тех пор данные
 * поменялись, «Сохранить» сначала показывает это и ничего не отправляет, а повторное нажатие записывает своё.
 * Отправляется только изменённое: одно переименование — один PATCH; если менялось и то и то, сначала PATCH с проверкой
 * версии, сумма — только после него.
 */
function PlaceSheet({ row, removed, carry, workspaceId, bootstrap, currency, online, today, onClose, onPlace, onAmount, onGone }: {
  row: MoneyRow; removed: boolean; carry?: Carry; workspaceId: string; bootstrap: Bootstrap; currency: string; online: boolean; today: string
  onClose: () => void; onPlace: (place: Place) => void; onAmount: (amount: PlaceAmount) => void; onGone: (placeId: string) => void
}) {
  const { place, amount: shown } = row
  const { symbol, decimals } = currencyInfo(bootstrap, place.currency)
  const [amountEdit, setAmountEdit] = useState<Edit<PlaceAmount | undefined> | null>(() => (carry?.amount === undefined ? null : { draft: carry.amount, base: shown }))
  const [nameEdit, setNameEdit] = useState<Edit<string> | null>(() => (carry?.name === undefined ? null : { draft: carry.name, base: place.name }))
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<Problem | null>(null)
  // Сеть и удаление — на момент нажатия, а не на момент, когда открыли подтверждение.
  const now = useRef({ online, removed })
  now.current = { online, removed }
  // Повтор отправленной суммы идёт на её день: первая попытка могла дойти, и сумма не должна разъехаться на два дня.
  const sent = useRef<{ minor: number; day: string } | null>(null)
  const dialogRef = useDialog(onClose, !busy)
  const { confirm, confirmation } = useConfirm()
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
    const renaming = nameEdit !== null && trimmed !== place.name
    const nameMoved = renaming && place.name !== nameEdit.base
    // Свежие данные могут принести и собственную сумму, чей ответ потерялся, — это не чужая правка.
    const ownWrite = sent.current !== null && shown?.day === sent.current.day && shown.amountMinor === sent.current.minor
    const amountMoved = amountEdit !== null && !sameAmount(shown, amountEdit.base) && !ownWrite
    if (nameMoved || amountMoved) {
      if (nameMoved) setNameEdit({ draft: nameEdit.draft, base: place.name })
      if (amountMoved) setAmountEdit({ draft: amountEdit.draft, base: shown })
      const fresh = moneyOf(shown, place.currency)
      setProblem({ text: nameMoved && amountMoved
        ? `На другом устройстве уже поменяли название и сумму: «${place.name}», ${fresh}. «Сохранить» ещё раз запишет ваши.`
        : nameMoved
          ? `Название уже поменяли на другом устройстве: «${place.name}». «Сохранить» ещё раз оставит ваше.`
          : `Сумму уже обновили на другом устройстве: ${fresh}. «Сохранить» ещё раз запишет вашу.` })
      return
    }
    const day = sent.current?.minor === minor ? sent.current.day : phoneToday()
    // Сумму трогали — она ложится на сегодня, даже та же самая: «проверили, всё так». Та же, уже записанная сегодня, — нет.
    const putting = amountEdit !== null && !(shown?.day === day && shown.amountMinor === minor)
    if (!renaming && !putting) { onClose(); return }
    setBusy(true)
    try {
      if (renaming) {
        // Имя с начала правки не менялось, поэтому версия — свежая: сдвинуть её могло только то, что имя не трогает.
        try {
          onPlace(await updatePlace(workspaceId, place.id, { name: trimmed, version: place.version }))
          setNameEdit(null)
        } catch (reason) {
          const current = versionConflict(reason)
          if (!current) throw reason
          onPlace(current)
          if (current.name !== trimmed) {
            // Сумма тоже ждёт: сначала человек решает про название.
            setNameEdit({ draft: nameEdit.draft, base: current.name })
            setProblem({ text: `Название уже поменяли на другом устройстве: «${current.name}». «Сохранить» ещё раз оставит ваше.` })
            return
          }
          setNameEdit(null)
        }
      }
      if (putting) {
        sent.current = { minor, day }
        onAmount(await putPlaceAmount(workspaceId, place.id, day, minor))
        sent.current = null
      }
      onClose()
    } catch (reason) {
      // Место удалили, пока шторка была открыта: оно уходит из карточки, шторка остаётся с «Место уже удалено».
      if (isObjectNotFound(reason)) { onGone(place.id); return }
      setProblem({ text: errorText(reason, 'Не удалось сохранить место. Проверьте связь и повторите.') })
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
    if (!yes || now.current.removed) return
    // Подтверждение могло простоять, пока пропала сеть: проверяем прямо перед запросом.
    if (!now.current.online) { setProblem({ text: 'Нет сети — место не удалено. Удалить можно при подключении.', danger: true }); return }
    setBusy(true); setProblem(null)
    try {
      await deletePlace(workspaceId, place.id)
      onGone(place.id)
      onClose()
    } catch (reason) {
      // Уже удалённое кем-то другим — то, чего и хотели.
      if (isObjectNotFound(reason)) { onGone(place.id); onClose(); return }
      setProblem({ text: errorText(reason, 'Не удалось удалить место. Проверьте связь и повторите.'), danger: true })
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
        onChange={(event) => { const value = event.target.value; setProblem(null); setNameEdit((edit) => ({ draft: value, base: edit ? edit.base : place.name })) }}/></label>
      <OfflineNote online={online}/>
      {carry && !removed && <p className="place-note">{carry.notice}</p>}
      <ProblemLine problem={removed ? { text: 'Место уже удалено.' } : problem}/>
      <button className="primary" disabled={locked || !online || !valid}>{busy ? 'Сохраняем…' : 'Сохранить'}</button>
      <button type="button" className="danger-link" disabled={locked || !online} onClick={() => void remove()}>Удалить место</button>
    </form>
  </div>{confirmation}</>
}

/*
 * «Новое место»: название, валюта (та же шторка валют, что на «Расходе») и сколько там сейчас. Один id на шторку и
 * один день на одну и ту же отправку: повтор после сбоя сети — тот же запрос, и сервер узнаёт его. Если человек после
 * сбоя что-то поправил, а первая попытка всё-таки дошла, сервер отвечает тем, что сохранено; тогда открывается шторка
 * этого места — с сохранённым, правками человека в полях и словами о том, что произошло.
 */
function NewPlaceSheet({ workspaceId, bootstrap, currency, online, today, onClose, onCreated, onSavedEarlier }: {
  workspaceId: string; bootstrap: Bootstrap; currency: string; online: boolean; today: string
  onClose: () => void; onCreated: (place: Place, amount: PlaceAmount) => void
  onSavedEarlier: (current: { place: Place; amount: PlaceAmount | null }, carry: Carry) => void
}) {
  const id = useRef('')
  if (!id.current) id.current = crypto.randomUUID()
  const sent = useRef<{ name: string; currency: string; amountMinor: number; day: string } | null>(null)
  const [name, setName] = useState('')
  const [code, setCode] = useState(currency)
  const [draft, setDraft] = useState('')
  const [currencyOpen, setCurrencyOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<Problem | null>(null)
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
  // Что сохранено и что из правок человека туда ещё не попало. Валюту места не поменять — сумма в другой валюте не переносится.
  const carryFor = (current: { place: Place; amount: PlaceAmount | null }, amountMinor: number): Carry => {
    const saved = current.place
    const sameCurrency = saved.currency === code
    const carried: Carry = { notice: '' }
    if (trimmed !== saved.name) carried.name = trimmed
    if (sameCurrency && current.amount?.amountMinor !== amountMinor) carried.amount = draft
    const savedText = current.amount ? `«${saved.name}», ${moneyOf(current.amount, saved.currency)}` : `«${saved.name}»`
    carried.notice = `Это место уже было добавлено: ${savedText}.${sameCurrency ? '' : ` Валюту места не поменять — ${saved.currency}.`}`
      + (carried.name !== undefined || carried.amount !== undefined ? ' Ваши правки — в полях, «Сохранить» запишет их.' : '')
    return carried
  }
  const submit = async () => {
    if (minor === null || !trimmed || busy || !online) return
    const repeat = sent.current?.name === trimmed && sent.current.currency === code && sent.current.amountMinor === minor
    const input = repeat && sent.current ? sent.current : { name: trimmed, currency: code, amountMinor: minor, day: phoneToday() }
    sent.current = input
    setBusy(true); setProblem(null)
    try {
      const created = await createPlace(workspaceId, { id: id.current, ...input })
      onCreated(created.place, created.amount)
      onClose()
    } catch (reason) {
      const current = createConflict(reason)
      if (current?.place.archivedAt) {
        // Первая попытка дошла, но место уже удалили. «Добавить» заведёт новое.
        id.current = crypto.randomUUID()
        sent.current = null
        setProblem({ text: 'Это место уже успели удалить. «Добавить» заведёт его заново.' })
        return
      }
      if (current) { onSavedEarlier(current, carryFor(current, minor)); return }
      setProblem({ text: errorText(reason, 'Не удалось добавить место. Проверьте связь и повторите.') })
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
