import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Bootstrap } from '../format'
import type { Place, PlaceAmount } from '../types'
import { WorkspaceApiError as ApiError, createPlace, deletePlace, forgetPlace, getSessionContext, isObjectNotFound, isPlaceGone, isSameSession, putPlaceAmount, updatePlace } from '../workspace-api'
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

type SheetState = { kind: 'place'; placeId: string } | { kind: 'new' } | null

export function MoneyCard({ workspaceId, bootstrap, setBootstrap, online, today, checkDay = nothing }: MoneyProps) {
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
  // возвращается, новая версия места не сменяется старой. Сумму и созданное место шторки кладут, только если после
  // отправки не легло ничего новее (`fresh`, workspace-api.ts).
  const savePlace = (place: Place) => setBootstrap((data) => ({ ...data, places: withPlace(data.places, place) }))
  const saveAmount = (amount: PlaceAmount) => setBootstrap((data) => ({ ...data, placeAmounts: withPlaceAmount(data, amount) }))
  // Созданное место ложится вместе с суммой, одним обновлением; место, которое сервер назвал удалённым, — нет.
  const addPlace = (place: Place, amount: PlaceAmount | null) => setBootstrap((data) => {
    if (isPlaceGone(workspaceId, place.id)) return data
    const next = { ...data, places: withPlace(data.places, place, { add: true }) }
    return amount ? { ...next, placeAmounts: withPlaceAmount(next, amount) } : next
  })
  const dropPlace = (placeId: string) => { forgetPlace(workspaceId, placeId); setBootstrap((data) => ({ ...data, ...withoutPlace(data, placeId) })) }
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
    {editing && sheet?.kind === 'place' && <PlaceSheet key={editing.place.id} row={editing} removed={!found} workspaceId={workspaceId} bootstrap={bootstrap} currency={currency}
      online={online} today={today} checkDay={checkDay} onClose={close} onPlace={savePlace} onAmount={saveAmount} onGone={dropPlace}/>}
    {sheet?.kind === 'new' && <NewPlaceSheet workspaceId={workspaceId} bootstrap={bootstrap} currency={currency} online={online} today={today} checkDay={checkDay}
      onClose={close} onGone={dropPlace} onAdd={addPlace} onPlace={savePlace} onAmount={saveAmount}/>}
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

const amountText = (amount: PlaceAmount | undefined) => (amount ? String(amount.amountMinor / 10 ** amount.scale) : '')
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

type Edits = {
  name?: { value: string; version: number }
  /** `sending` — сумма уходит на сервер: с этого момента её повтор идёт за её день. */
  amount?: { minor: number; day: string; sending?: () => void }
}

/**
 * Правки места обычными запросами — одна модель для обеих шторок. Название уходит с версией, как у категорий: 409
 * приносит текущее место, оно ложится (телефон мог знать место и новее — тогда берётся его). Совпало с введённым —
 * название сохранено; нет — это место возвращается в `renamed`: черновик остаётся, следующее сохранение уйдёт с его
 * версией. 409 сумму не останавливает. Сумма уходит за свой день: последний сохранивший побеждает. null — сохранение уже
 * не своё (useOwnSave): дальше ничего не ушло и не легло.
 */
async function saveEdits(workspaceId: string, placeId: string, edits: Edits, own: Own, known: () => Place | undefined,
  onPlace: (place: Place) => void, onAmount: (amount: PlaceAmount) => void): Promise<{ renamed: Place | null } | null> {
  let renamed: Place | null = null
  if (edits.name) {
    try {
      const saved = await updatePlace(workspaceId, placeId, { name: edits.name.value, version: edits.name.version }, own.signal)
      if (!own.live()) return null
      onPlace(saved)
    } catch (reason) {
      const current = versionConflict(reason)
      if (!current || !own.live()) throw reason
      onPlace(current)
      const shown = known()
      const latest = shown && shown.version > current.version ? shown : current
      if (latest.name !== edits.name.value) renamed = latest
    }
  }
  if (edits.amount) {
    edits.amount.sending?.()
    const saved = await putPlaceAmount(workspaceId, placeId, edits.amount.day, edits.amount.minor, own.signal)
    if (!own.live()) return null
    if (saved.fresh) onAmount(saved.value)
  }
  return { renamed }
}

/*
 * Шторка места. Сумма — последний сохранивший побеждает: «Сохранить» записывает её за день, определённый в момент
 * нажатия, — сегодня телефона (шторка могла простоять за полночь: приложение сразу переходит на этот день), а повтор
 * отправленной суммы — за её день. Вторая сумма за день заменяет первую. Подсказка сравнивает сумму с прошлым разом,
 * «Раньше» — дни обновлений, новые сверху. Название — по версии (saveEdits).
 *
 * Нетронутое поле следует за свежими данными: вернулось приложение на передний план, второй участник переименовал место
 * — в поле уже новое. Тронутое хранит ввод. Отправляется только то, что человек поменял.
 */
function PlaceSheet({ row, removed, workspaceId, bootstrap, currency, online, today, checkDay, onClose, onPlace, onAmount, onGone }: {
  row: MoneyRow; removed: boolean; workspaceId: string; bootstrap: Bootstrap; currency: string; online: boolean; today: string; checkDay: () => void
  onClose: () => void; onPlace: (place: Place) => void; onAmount: (amount: PlaceAmount) => void; onGone: (placeId: string) => void
}) {
  const { place, amount: shown } = row
  const { symbol, decimals } = currencyInfo(bootstrap, place.currency)
  // Тронутые поля: введённая сумма; название — с именем и версией места, от которых человек начал (с ней уходит PATCH).
  const [amountDraft, setAmountDraft] = useState<string | null>(null)
  const [nameEdit, setNameEdit] = useState<{ draft: string; from: string; version: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  // Место, сеть и удаление на сейчас: после ответа сервера и подтверждения шторка сверяется с ними, а не с тем, что было
  // при нажатии.
  const now = useRef({ online, removed, place })
  now.current = { online, removed, place }
  // Повтор отправленной суммы идёт на её день: первая попытка могла дойти, и сумма не должна разъехаться на два дня.
  const sent = useRef<{ minor: number; day: string } | null>(null)
  const own = useOwnSave(workspaceId)
  const dialogRef = useDialog(onClose, !busy)
  const { confirm, confirmation, dismiss } = useConfirm()
  // Название, про которое спрашивает открытое подтверждение удаления.
  const asked = useRef<string | null>(null)
  // Подтверждение закрывается, когда удалить нельзя или нечего (нет сети, место удалено) и когда оно спрашивает про
  // прежнее название: место переименовали, пока оно было открыто, — remove() спросит заново.
  useEffect(() => { if (!online || removed || (asked.current !== null && asked.current !== place.name)) dismiss() }, [online, removed, place.name, dismiss])
  const draft = amountDraft ?? amountText(shown)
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
    try {
      const saved = await saveEdits(workspaceId, place.id, {
        name: renaming ? { value: trimmed, version: nameEdit.version } : undefined,
        amount: putting ? { minor, day, sending: () => { sent.current = { minor, day } } } : undefined,
      }, mine, () => now.current.place, onPlace, onAmount)
      if (!saved) return
      if (putting) { sent.current = null; setAmountDraft(null) }
      const latest = saved.renamed
      if (!latest) { onClose(); return }
      setNameEdit((edit) => edit && { ...edit, from: latest.name, version: latest.version })
      setProblem(`${putting ? 'Сумма сохранена. ' : ''}${nameConflict(latest.name)}`)
    } catch (reason) {
      if (!mine.live()) return
      // Место удалили, пока шторка была открыта: оно уходит из карточки, шторка остаётся с «Место уже удалено».
      if (isObjectNotFound(reason)) { onGone(place.id); return }
      setProblem(errorText(reason, 'Не удалось сохранить место. Проверьте связь и повторите.'))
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
  return <><div className="sheet-backdrop" onMouseDown={() => { if (!busy) onClose() }}>
    <form ref={dialogRef as React.Ref<HTMLFormElement>} className="bottom-sheet editor place-sheet" role="dialog" aria-modal="true" aria-labelledby="place-sheet-title" noValidate
      onSubmit={(event) => { event.preventDefault(); void save() }} onMouseDown={(event) => event.stopPropagation()}>
      <div className="sheet-handle"/>
      <div className="sheet-title"><h2 id="place-sheet-title">{place.name}</h2><button type="button" className="icon-button" disabled={busy} aria-label="Закрыть" onClick={onClose}>×</button></div>
      <AmountField value={draft} symbol={symbol} decimals={decimals} focus disabled={locked}
        onChange={(value) => { setProblem(null); setAmountDraft(value) }}/>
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
        onChange={(event) => { const value = event.target.value; setProblem(null); setNameEdit((edit) => ({ draft: value, from: edit ? edit.from : place.name, version: edit ? edit.version : place.version })) }}/></label>
      <OfflineNote online={online}/>
      <ProblemLine problem={removed ? 'Место уже удалено.' : problem}/>
      <button className="primary" disabled={locked || !online || !valid}>{busy ? 'Сохраняем…' : 'Сохранить'}</button>
      <button type="button" className="danger-link" disabled={locked || !online} onClick={() => void remove()}>Удалить место</button>
    </form>
  </div>{confirmation}</>
}

/*
 * «Новое место»: название, валюта (та же шторка валют, что на «Расходе») и сколько там сейчас. Один id на шторку и
 * один день на одну и ту же отправку: повтор после сбоя сети — тот же запрос, и сервер узнаёт его (200 с тем, что
 * сохранено). Если человек после сбоя что-то поправил, а первая попытка всё-таки дошла, сервер отвечает 409 с
 * сохранённым местом: шторка берёт его и отправляет то, что человек поменял после первой отправки, обычными правками
 * (saveEdits). Историю, которая успела появиться у места на сервере, приносит следующая загрузка: шторка её не ждёт и не
 * показывает больше, чем ответил сервер.
 */
type CreateInput = { name: string; currency: string; amountMinor: number; day: string }

function NewPlaceSheet({ workspaceId, bootstrap, currency, online, today, checkDay, onClose, onGone, onAdd, onPlace, onAmount }: {
  workspaceId: string; bootstrap: Bootstrap; currency: string; online: boolean; today: string; checkDay: () => void
  onClose: () => void; onGone: (placeId: string) => void
  /** Место из ответа сервера вместе с суммой. */
  onAdd: (place: Place, amount: PlaceAmount | null) => void
  onPlace: (place: Place) => void; onAmount: (amount: PlaceAmount) => void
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
  // Данные мест на сейчас: после 409 на название шторка берёт самое новое место, какое знает телефон.
  const latest = useRef(bootstrap)
  latest.current = bootstrap
  const own = useOwnSave(workspaceId)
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
  // Место из первой попытки уже удалили: на телефоне его больше нет, «Добавить» заведёт новое с новым id.
  const startOver = (placeId: string) => {
    onGone(placeId)
    id.current = crypto.randomUUID()
    first.current = null
    last.current = null
    setProblem('Это место уже успели удалить. «Добавить» заведёт его заново.')
  }
  const submit = async () => {
    if (minor === null || !trimmed || busy || !online) return
    const repeat = last.current?.name === trimmed && last.current.currency === code && last.current.amountMinor === minor
    const phoneDay = phoneToday()
    // Шторка могла простоять за полночь: место заводится с суммой на сегодня телефона, и приложение сразу на этом дне.
    if (phoneDay !== today) checkDay()
    const input = repeat && last.current ? last.current : { name: trimmed, currency: code, amountMinor: minor, day: phoneDay }
    const sent = first.current ?? input
    first.current = sent
    last.current = input
    const mine = own()
    setBusy(true); setProblem(null)
    try {
      const created = await createPlace(workspaceId, { id: id.current, ...input }, mine.signal)
      if (!mine.live()) return
      const { place, amount, conflict } = created.value
      if (place.archivedAt) { startOver(place.id); return }
      if (created.fresh) onAdd(place, amount)
      if (!conflict) { onClose(); return }
      // Первая попытка дошла, а человек потом поменял поля: поменянное уходит обычными правками. Сумма в другой валюте к
      // месту не перейдёт — валюту места не поменять.
      const sameCurrency = input.currency === place.currency
      const saved = await saveEdits(workspaceId, place.id, {
        name: input.name !== sent.name && input.name !== place.name ? { value: input.name, version: place.version } : undefined,
        amount: sameCurrency && input.amountMinor !== sent.amountMinor ? { minor: input.amountMinor, day: input.day } : undefined,
      }, mine, () => latest.current.places?.find((item) => item.id === place.id), onPlace, onAmount)
      if (!saved) return
      const notes = [saved.renamed ? nameConflict(saved.renamed.name, 'Добавить') : '', sameCurrency ? '' : `Место уже добавлено в ${place.currency} — валюту места не поменять.`].filter(Boolean)
      if (notes.length) setProblem(notes.join(' '))
      else onClose()
    } catch (reason) {
      if (!mine.live()) return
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
