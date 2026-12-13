import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Bootstrap } from '../format'
import type { Place, PlaceAmount } from '../types'
import { WorkspaceApiError as ApiError, createPlace, deletePlace, isObjectNotFound, putPlaceAmount, updatePlace } from '../workspace-api'
import { PINNED_CURRENCIES, amountToMinor, formatAmountInput, workspaceCurrency } from '../utils'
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

export function MoneyCard({ workspaceId, bootstrap, setBootstrap, online, today }: MoneyProps) {
  const { currency, summary } = useMoney(bootstrap, today)
  const [sheet, setSheet] = useState<{ kind: 'place'; placeId: string } | { kind: 'new' } | null>(null)
  const open = (next: NonNullable<typeof sheet>) => { tap(4); setSheet(next) }
  const close = () => setSheet(null)
  const editing = sheet?.kind === 'place' ? summary.rows.find((row) => row.place.id === sheet.placeId) : undefined
  const empty = summary.rows.length === 0
  const missing = summary.missingRates.length ? `без ${summary.missingRates.join(', ')}: нет курса` : null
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
          {summary.change !== null && <p className="money-change"><span className={tone(summary.change)}>{formatChange(summary.change)}</span> с {formatDayMonth(summary.firstDay, today)}</p>}
          {missing && <p className="money-missing">{missing}</p>}
          <div className="money-places">
            <PlaceRows rows={summary.rows} currency={currency} onOpen={(placeId) => open({ kind: 'place', placeId })}/>
            <AddPlace label="Добавить место" online={online} onClick={() => open({ kind: 'new' })}/>
          </div>
        </>}
      </GlideSlot>
    </div>
    {editing && <PlaceSheet key={editing.place.id} row={editing} workspaceId={workspaceId} bootstrap={bootstrap} currency={currency} online={online} today={today}
      onClose={close} onPlace={savePlace} onAmount={saveAmount} onGone={dropPlace}/>}
    {sheet?.kind === 'new' && <NewPlaceSheet workspaceId={workspaceId} bootstrap={bootstrap} currency={currency} online={online} today={today}
      onClose={close} onCreated={(place, amount) => { savePlace(place); saveAmount(amount) }}/>}
  </>
}

/** Маленький вид: итог коротко и рост с 1-го. */
export function MoneySmallCard({ bootstrap, today }: Pick<MoneyProps, 'bootstrap' | 'today'>) {
  const { summary } = useMoney(bootstrap, today)
  return <div className="chart-card small money-card">
    <h2>Деньги</h2>
    <p>на сегодня</p>
    {summary.rows.length ? <>
      <p className="money-total small">{formatMoneyCompact(summary.total)}</p>
      {summary.change !== null && <p className="money-change"><span className={tone(summary.change)}>{formatCompactChange(summary.change)}</span> с 1-го</p>}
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

const errorText = (reason: unknown, fallback: string) => reason instanceof ApiError || reason instanceof Error ? reason.message : fallback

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

/*
 * Шторка места. Новая сумма ложится на сегодняшний день: вторая за день заменяет первую. Подсказка сравнивает её с
 * прошлым разом — последней суммой до сегодня. «Раньше» — суммы места, новые сверху.
 */
function PlaceSheet({ row, workspaceId, bootstrap, currency, online, today, onClose, onPlace, onAmount, onGone }: {
  row: MoneyRow; workspaceId: string; bootstrap: Bootstrap; currency: string; online: boolean; today: string
  onClose: () => void; onPlace: (place: Place) => void; onAmount: (amount: PlaceAmount) => void; onGone: (placeId: string) => void
}) {
  const { place, amount: latest } = row
  const { symbol, decimals } = currencyInfo(bootstrap, place.currency)
  const [draft, setDraft] = useState(() => latest ? String(latest.amountMinor / 10 ** latest.scale) : '')
  const [name, setName] = useState(place.name)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // Место удалил кто-то другой: шторка показывает ошибку, а из карточки место уходит, когда шторку закроют.
  const gone = useRef(false)
  const close = () => { if (gone.current) onGone(place.id); onClose() }
  const dialogRef = useDialog(close, !busy)
  const { confirm, confirmation } = useConfirm()
  const minor = draftMinor(draft, place.currency, bootstrap)
  const history = useMemo(() => placeHistory(bootstrap.placeAmounts ?? [], place.id), [bootstrap.placeAmounts, place.id])
  const trimmed = name.trim()
  const valid = minor !== null && trimmed.length > 0
  const fail = (reason: unknown, fallback: string) => {
    if (reason instanceof ApiError && reason.code === 'VERSION_CONFLICT') {
      const current = (reason.details as { current?: Place } | undefined)?.current
      if (current) onPlace(current)
    }
    if (isObjectNotFound(reason)) gone.current = true
    setError(errorText(reason, fallback))
  }
  const save = async () => {
    if (!valid || busy || !online || gone.current) return
    setBusy(true); setError('')
    try {
      // Та же сумма, уже записанная сегодня, ничего не меняет; та же сумма за прошлый день — «проверили, всё так».
      if (!(latest && latest.day === today && latest.amountMinor === minor)) onAmount(await putPlaceAmount(workspaceId, place.id, today, minor))
      if (trimmed !== place.name) onPlace(await updatePlace(workspaceId, place.id, { name: trimmed, version: place.version }))
      onClose()
    } catch (reason) {
      fail(reason, 'Не удалось сохранить место')
    } finally {
      setBusy(false)
    }
  }
  const remove = async () => {
    if (busy || !online) return
    const yes = await confirm({
      title: `Удалить «${place.name}»?`,
      message: 'Место пропадёт у всех участников, его суммы — и из прошлых месяцев в «Деньгах по месяцам». Записанные траты это не тронет.',
      confirmLabel: 'Удалить',
      danger: true,
    })
    if (!yes) return
    setBusy(true); setError('')
    try {
      await deletePlace(workspaceId, place.id)
      onGone(place.id)
      onClose()
    } catch (reason) {
      // Уже удалённое кем-то другим — то, чего и хотели.
      if (isObjectNotFound(reason)) { onGone(place.id); onClose(); return }
      fail(reason, 'Не удалось удалить место')
    } finally {
      setBusy(false)
    }
  }
  return <><div className="sheet-backdrop" onMouseDown={() => { if (!busy) close() }}>
    <form ref={dialogRef as React.Ref<HTMLFormElement>} className="bottom-sheet editor place-sheet" role="dialog" aria-modal="true" aria-labelledby="place-sheet-title" noValidate
      onSubmit={(event) => { event.preventDefault(); void save() }} onMouseDown={(event) => event.stopPropagation()}>
      <div className="sheet-handle"/>
      <div className="sheet-title"><h2 id="place-sheet-title">{place.name}</h2><button type="button" className="icon-button" disabled={busy} aria-label="Закрыть" onClick={close}>×</button></div>
      <AmountField value={draft} symbol={symbol} decimals={decimals} focus disabled={busy} onChange={(value) => { setError(''); setDraft(value) }}/>
      <DraftHint place={place} minor={minor} decimals={decimals} bootstrap={bootstrap} currency={currency} today={today}/>
      {history.length > 0 && <div className="place-history" role="group" aria-labelledby="place-history-title">
        <h3 id="place-history-title">Раньше</h3>
        {history.map(({ amount, delta }) => <div key={amount.day} className="place-history-row">
          <span>{formatDayMonth(amount.day, today)}</span>
          <b>{formatPlaceMoney(amount.amountMinor, amount.scale, place.currency)}</b>
          <em className={delta ? tone(delta) : undefined}>{delta ? formatPlaceDelta(delta, amount.scale) : ''}</em>
        </div>)}
      </div>}
      <label>Название<input maxLength={80} aria-invalid={!trimmed} value={name} disabled={busy} onChange={(event) => { setError(''); setName(event.target.value) }}/></label>
      <OfflineNote online={online}/>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button className="primary" disabled={busy || !online || !valid}>{busy ? 'Сохраняем…' : 'Сохранить'}</button>
      <button type="button" className="danger-link" disabled={busy || !online} onClick={() => void remove()}>Удалить место</button>
    </form>
  </div>{confirmation}</>
}

/* «Новое место»: название, валюта (та же шторка валют, что на «Расходе») и сколько там сейчас. */
function NewPlaceSheet({ workspaceId, bootstrap, currency, online, today, onClose, onCreated }: {
  workspaceId: string; bootstrap: Bootstrap; currency: string; online: boolean; today: string
  onClose: () => void; onCreated: (place: Place, amount: PlaceAmount) => void
}) {
  // Один id на шторку: повтор после сбоя сети не заведёт второе такое же место.
  const id = useRef(crypto.randomUUID())
  const [name, setName] = useState('')
  const [code, setCode] = useState(currency)
  const [draft, setDraft] = useState('')
  const [currencyOpen, setCurrencyOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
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
  const submit = async () => {
    if (!valid || busy || !online) return
    setBusy(true); setError('')
    try {
      const created = await createPlace(workspaceId, { id: id.current, name: trimmed, currency: code, amountMinor: minor, day: today })
      onCreated(created.place, created.amount)
      onClose()
    } catch (reason) {
      // Место с этим id уже есть — первая попытка дошла, а ответ потерялся. Берём то, что сохранено.
      const current = reason instanceof ApiError && reason.code === 'IDEMPOTENCY_CONFLICT' ? (reason.details as { current?: { place: Place; amount: PlaceAmount | null } } | undefined)?.current : undefined
      if (current && !current.place.archivedAt && current.amount) { onCreated(current.place, current.amount); onClose(); return }
      setError(errorText(reason, 'Не удалось добавить место'))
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
      <label>Название<input data-dialog-initial-focus maxLength={80} value={name} disabled={busy} onChange={(event) => { setError(''); setName(event.target.value) }}/></label>
      <label>Валюта<button type="button" className="select-trigger" aria-label="Валюта" aria-haspopup="dialog" aria-expanded={currencyOpen} disabled={busy} onClick={() => setCurrencyOpen(true)}>
        <span>{code}{currencyName ? ` · ${currencyName}` : ''}</span><ChevronIcon/>
      </button></label>
      <AmountField value={draft} symbol={symbol} decimals={decimals} disabled={busy} onChange={(value) => { setError(''); setDraft(value) }}/>
      <DraftHint place={{ id: id.current, currency: code }} minor={minor} decimals={decimals} bootstrap={bootstrap} currency={currency} today={today}/>
      <OfflineNote online={online}/>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button className="primary" disabled={busy || !online || !valid}>{busy ? 'Добавляем…' : 'Добавить'}</button>
    </form>
    {currencyOpen && <div className="sheet-layer" onMouseDown={(event) => event.stopPropagation()}>
      <CurrencySheet currencies={bootstrap.currencies} used={used} selected={code} onClose={() => setCurrencyOpen(false)}
        onSelect={(next) => { setCurrencyOpen(false); if (next !== code) { setCode(next); setDraft((value) => sanitizeAmount(value, currencyInfo(bootstrap, next).decimals)) } }}/>
    </div>}
  </div>
}
