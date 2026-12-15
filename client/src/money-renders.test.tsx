// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AnalyticsVisible } from './analytics-visibility'
import { AnalyticsBlocksEditor, AnalyticsView } from './screens/Analytics'
import { MoneyCard, MoneySheets } from './screens/Money'
import type { MoneySheet } from './screens/Money'
import { broker, brokerCash, newPrices, oldPrices, positions } from './test/fixtures/february-2027'
import { screenBlocks } from './screen-blocks'
import * as workspaceApi from './workspace-api'
import type { Place, PlaceAmount, WorkspaceBootstrap } from './types'

// Intl ставит между разрядами неразрывный пробел; тексты сравниваем с обычным.
const plain = (text: string | null | undefined) => (text ?? '').replace(/[  ]/g, ' ').replace(/\s+/g, ' ').trim()
const textOf = (element: Element) => plain(element.textContent)
const hintLines = (element: Element) => element.textContent!.split('\n').map(plain)

/*
 * Пример из 00-architecture.md без крипты: сегодня 15 февраля 2027, валюта пространства — RSD, рубль 1,316544 RSD,
 * евро 117,62 RSD. На 1 февраля свои курсы: рубль 1,3, евро 117,5.
 */
const today = '2027-02-15'
const at = '2026-12-01T10:00:00.000Z'
const place = (id: string, name: string, currency: string, sortOrder: number): Place => ({ id, name, currency, kind: 'sum', sortOrder, version: 1, createdAt: at, createdByUserId: null, archivedAt: null })
const amount = (placeId: string, day: string, major: number): PlaceAmount => ({ placeId, day, amountMinor: Math.round(major * 100), scale: 2 })

const PLACES = [place('card', 'Карта в динарах', 'RSD', 0), place('tbank', 'Т-Банк', 'RUB', 1), place('cash', 'Наличные', 'EUR', 2), place('broker', 'Брокер', 'RUB', 3)]
const AMOUNTS = [
  amount('card', '2027-01-20', 170_000), amount('card', '2027-02-13', 182_300),
  amount('tbank', '2027-01-15', 42_500), amount('tbank', '2027-01-25', 51_000), amount('tbank', '2027-02-06', 44_960),
  amount('cash', '2027-01-05', 800),
  amount('broker', '2027-01-10', 300_000), amount('broker', '2027-02-12', 328_700),
]

function workspace(overrides: Partial<WorkspaceBootstrap> = {}): WorkspaceBootstrap {
  const summary = { id: 'workspace-a', name: 'Дом', role: 'owner' as const, version: 1, joinedAt: at, currency: 'RSD' }
  return {
    workspaceId: summary.id,
    workspace: summary,
    categories: [{ id: 'products', name: 'Продукты', color: '#758d69', placement: 'main', sortOrder: 0, createdAt: at, updatedAt: at, archivedAt: null, version: 1 }],
    tags: [],
    currencies: [
      { code: 'RSD', name: 'сербский динар', symbol: 'RSD', decimals: 2 },
      { code: 'EUR', name: 'евро', symbol: '€', decimals: 2 },
      { code: 'RUB', name: 'российский рубль', symbol: '₽', decimals: 2 },
      { code: 'USD', name: 'доллар США', symbol: '$', decimals: 2 },
    ],
    rates: {
      base: 'RSD', date: today, ratesToRsd: { RSD: 1, RUB: 1.316544, EUR: 117.62, USD: 108 },
      daily: { [today]: { RSD: 1, RUB: 1.316544, EUR: 117.62 }, '2027-02-01': { RSD: 1, RUB: 1.3, EUR: 117.5 } },
    },
    expenses: [],
    places: PLACES,
    placeAmounts: AMOUNTS,
    defaultAnalyticsCurrency: 'RSD',
    serverTime: at,
    ...overrides,
  }
}

// Карточка с настоящим состоянием пространства: что вернул сервер, сразу видно на ней. Шторки — рядом с карточкой, как
// на экране аналитики. refresh — новый снимок пространства, как после возврата приложения на передний план. checkDay —
// просьба шторки сверить календарь.
let refresh: (data: WorkspaceBootstrap) => void = () => {}
const checkDay = vi.fn()
function Harness({ initial, online = true }: { initial: WorkspaceBootstrap; online?: boolean }) {
  const [bootstrap, setBootstrap] = useState(initial)
  const [sheet, setSheet] = useState<MoneySheet | null>(null)
  refresh = (data) => act(() => setBootstrap(data))
  return <div className="analytics-cards">
    <MoneyCard bootstrap={bootstrap} online={online} today={today} onOpen={setSheet}/>
    {sheet && <MoneySheets sheet={sheet} onSheet={setSheet} workspaceId="workspace-a" bootstrap={bootstrap} setBootstrap={setBootstrap} online={online} today={today} checkDay={checkDay}/>}
  </div>
}

/** Ответ правки места, после отправки которой ничего новее не легло (workspace-api.ts). */
const answered = <T,>(value: T) => ({ value, fresh: true })
/** Сервер записал сумму как есть. */
const written = async (_workspace: string, placeId: string, day: string, amountMinor: number, _signal?: AbortSignal, _waitMs?: number) => answered({ placeId, day, amountMinor, scale: 2 })
/** Ответ на создание: что сохранено; conflict — повтор с тем же id и другими полями (сервер ответил 409 сохранённым). */
const created = (saved: Place, amount: PlaceAmount | null, conflict = false) => answered({ place: saved, amount, conflict })
// Правки мест уходят с сигналом шторки: закрытая шторка отменяет свой запрос.
const signal = expect.any(AbortSignal)

/** Ответ сервера, который придёт, когда скажет тест. */
function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  let reject: (reason: unknown) => void = () => {}
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve: (value: T) => act(async () => { resolve(value) }), reject: (reason: unknown) => act(async () => { reject(reason) }) }
}
const conflict = (current: Place) => new workspaceApi.WorkspaceApiError(409, 'VERSION_CONFLICT', 'Данные на сервере уже изменились. Обновите экран и повторите действие.', { current })

const row = (name: string) => screen.getByText(name, { selector: '.money-place > span' }).closest('button')!
const card = () => document.querySelector('.money-card')!

// Часы телефона: 15 февраля 2027, 9:40 по Белграду (тесты идут в Europe/Belgrade, зимой это UTC+1). Подменены только
// даты — таймеры настоящие, шторки и waitFor работают как обычно.
const MORNING = new Date('2027-02-15T08:40:00.000Z')
const setClock = (moment: string | Date) => vi.setSystemTime(new Date(moment))

beforeEach(() => {
  checkDay.mockReset()
  // Удалённые места, которые телефон запомнил, — с нуля.
  workspaceApi.setSessionContext(null)
  // Без движения: строки и шторки встают и уходят сразу.
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }))
  vi.useFakeTimers({ toFake: ['Date'] })
  setClock(MORNING)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('the «Деньги» card', () => {
  it('shows everything in dinars at today’s rate, the growth since the 1st and when each place was updated', () => {
    render(<Harness initial={workspace()}/>)
    expect(textOf(card().querySelector('h2')!)).toBe('Деньги')
    expect(screen.getByText('Всё в динарах по курсу на сегодня')).toBeTruthy()
    // 182 300 + 59 192 + 94 096 + 432 748 = 768 336.
    expect(textOf(card().querySelector('.money-total')!)).toBe('768 336 RSD')
    // На 1-е: 170 000 + 51 000 ₽ × 1,3 + 800 € × 117,5 + 300 000 ₽ × 1,3 = 720 300; сейчас 768 335,83.
    expect(textOf(card().querySelector('.money-change')!)).toBe('▲ 48 036 с 1 февраля')
    expect(card().querySelector('.money-change .money-up')).toBeTruthy()
    expect([...card().querySelectorAll('.money-place')].map(textOf)).toEqual([
      'Карта в динарах182 3002 дня назад',
      'Т-Банк59 19244 960 ₽ · 9 дней назад',
      'Наличные94 096800 € · 41 день назад',
      'Брокер432 748328 700 ₽ · 3 дня назад',
    ])
    // Наличные обновляли больше 30 дней назад — дата подсвечена.
    expect(row('Наличные').querySelector('small')!.className).toBe('stale')
    expect(row('Т-Банк').querySelector('small')!.className).toBe('')
    expect((screen.getByRole('button', { name: 'Добавить кошелёк' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('в маленьких «Деньгах» подписывает валюту только при отличии от аналитики', () => {
    const bootstrap = workspace()
    const view = render(<MoneyCard small online bootstrap={bootstrap} today={today} onOpen={vi.fn()} selected="EUR"/>)
    const total = () => textOf(card().querySelector('.money-total')!)
    expect(total()).toBe('768 тыс. RSD')
    view.rerender(<MoneyCard small online bootstrap={bootstrap} today={today} onOpen={vi.fn()} selected="RSD"/>)
    expect(total()).toBe('768 тыс.')
  })

  it('waits empty with a way to add the first place', () => {
    render(<Harness initial={workspace({ places: [], placeAmounts: [] })}/>)
    expect(screen.getByText('Где сколько лежит: карты, наличные, крипта, брокер')).toBeTruthy()
    expect(screen.getByText('Добавьте кошельки и обновляйте суммы, когда захотите. Траты их не трогают.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Добавить первый кошелёк' })).toBeTruthy()
    expect(card().querySelector('.money-total')).toBeNull()
  })

  it('reads an old cache without places as an empty card', () => {
    const { places: _places, placeAmounts: _amounts, ...old } = workspace()
    render(<Harness initial={old}/>)
    expect(screen.getByRole('button', { name: 'Добавить первый кошелёк' })).toBeTruthy()
  })

  it('shows a place without a rate in its own currency and says it is out of the total', () => {
    const data = workspace({ places: [...PLACES, place('gbp', 'Фунты', 'GBP', 4)], placeAmounts: [...AMOUNTS, { placeId: 'gbp', day: '2027-02-10', amountMinor: 30_000, scale: 2 }] })
    render(<Harness initial={data}/>)
    expect(textOf(card().querySelector('.money-total')!)).toBe('768 336 RSD')
    expect(screen.getByText('без GBP: нет курса')).toBeTruthy()
    expect(textOf(row('Фунты'))).toBe('Фунты300 £5 дней назад')
  })
})

describe('the sheet of a place', () => {
  // Стили vitest не грузит: правила читаем из файла.
  const layoutCss = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), 'workspace-layout.css'), 'utf8')
  const rule = (selector: string) => layoutCss.match(new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{([^}]*)\\}`))?.[1] ?? ''

  it('сообщение занимает место подсказки без увеличения шторки кошелька, место в цели прежнее', () => {
    expect(rule('.place-hint.wallet')).toContain('min-height: 1.5em')
    expect(rule('.place-hint.wallet.with-change')).toContain('min-height: 3em')
    expect(rule('.place-hint.wallet > [aria-hidden="true"]')).toContain('visibility: hidden')
    const message = rule('.place-hint.wallet > :is(.place-error, .place-offline)')
    expect(message).toContain('position: absolute')
    expect(message).toContain('overflow-y: auto')
    expect(rule('.goal-sheet .goal-actions .place-error')).toContain('height: 18px')
    expect(rule('.goal-planner .goal-actions .place-error')).toContain('height: calc(34px * var(--text-scale))')
  })

  it('opens on a tap with the amount in focus, the growth since last time and «Раньше»', async () => {
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Т-Банк'))
    const sheet = screen.getByRole('dialog', { name: 'Т-Банк' })
    const field = within(sheet).getByLabelText('Сколько сейчас') as HTMLInputElement
    expect(within(sheet).getByRole('textbox', { description: 'RUB' })).toBe(field)
    expect(plain(field.value)).toBe('44 960')
    await waitFor(() => expect(document.activeElement).toBe(field))
    // Пока сумма та же, что 6 февраля, сравнивать не с чем.
    expect(textOf(within(sheet).getByRole('status'))).toBe('≈ 59 192 RSD')
    fireEvent.change(field, { target: { value: '52300' } })
    expect(plain(field.value)).toBe('52 300')
    expect(hintLines(within(sheet).getByRole('status'))).toEqual(['≈ 68 855 RSD', '▲ 7 340 ₽ с 6 февраля'])
    const history = within(sheet).getByRole('group', { name: 'Раньше' })
    expect([...history.querySelectorAll('.place-history-row')].map(textOf)).toEqual([
      '6 февраля44 960 ₽▼ 6 040',
      '25 января51 000 ₽▲ 8 500',
      '15 января42 500 ₽',
    ])
    // ▼ — нейтральный, не красный.
    expect(history.querySelector('.money-down')).toBeTruthy()
    expect((within(sheet).getByLabelText('Название') as HTMLInputElement).value).toBe('Т-Банк')
    expect(within(sheet).queryByRole('group', { name: 'Тип кошелька' })).toBeNull()
    expect(within(sheet).queryByText(/Вести по акциям/)).toBeNull()
  })

  it('для валюты пространства показывает только изменение, а при очистке поля убирает текст', () => {
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Карта в динарах'))
    const sheet = within(screen.getByRole('dialog', { name: 'Карта в динарах' }))
    const field = sheet.getByLabelText('Сколько сейчас')
    const hint = () => textOf(sheet.getByRole('status'))
    expect(hint()).toBe('')
    fireEvent.change(field, { target: { value: '183300' } })
    expect(hint()).toBe('▲ 1 000 RSD с 13 февраля')
    fireEvent.change(field, { target: { value: '' } })
    expect(hint()).toBe('')
  })

  it('оставляет сумму и освобождает форму через восемь секунд вместе с ожиданием названия', async () => {
    vi.useRealTimers()
    vi.useFakeTimers()
    setClock(MORNING)
    const rename = deferred<Response>()
    const amount = deferred<Response>()
    const send = vi.fn<typeof fetch>().mockReturnValueOnce(rename.promise).mockReturnValueOnce(amount.promise)
    vi.stubGlobal('fetch', send)
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Т-Банк'))
    const sheet = screen.getByRole('dialog', { name: 'Т-Банк' })
    const hint = within(sheet).getByRole('status')
    const submit = within(sheet).getByRole('button', { name: 'Сохранить' })
    const body = sheet.querySelector('.sheet-body')
    expect(submit.previousElementSibling).toBe(body)
    expect(submit.hasAttribute('aria-describedby')).toBe(false)
    const field = within(sheet).getByLabelText('Сколько сейчас') as HTMLInputElement
    fireEvent.change(field, { target: { value: '52300' } })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Карта' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))
    await act(async () => vi.advanceTimersByTimeAsync(3000))
    await rename.resolve(Response.json({ ...PLACES[1], name: 'Карта', version: 2 }))
    expect(field.disabled).toBe(true)
    await act(async () => vi.advanceTimersByTimeAsync(5000))
    expect(field.disabled).toBe(false)
    expect(plain(field.value)).toBe('52 300')
    const warning = within(sheet).getByRole('alert')
    expect(warning.textContent).toContain('Нет ответа')
    expect(warning.parentElement).toBe(hint)
    expect(submit.previousElementSibling).toBe(body)
    expect(submit.getAttribute('aria-describedby')).toBe(warning.id)
    expect(within(sheet).queryByRole('status')).toBeNull()
    expect(textOf(hint.querySelector('[aria-hidden="true"]')!)).toContain('RSD')
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1]![1]?.signal?.aborted).toBe(true)
    await amount.resolve(Response.json({ placeId: 'tbank', day: today, amountMinor: 5_230_000, scale: 2 }))
    expect(within(sheet).getByRole('button', { name: 'Сохранить' })).toBeTruthy()
    expect(textOf(row('Карта'))).toContain('44 960')
    fireEvent.change(field, { target: { value: '53000' } })
    expect(within(sheet).queryByRole('alert')).toBeNull()
    expect(within(sheet).getByRole('status')).toBe(hint)
    expect(hint.querySelector('[aria-hidden="true"]')).toBeNull()
    expect(submit.hasAttribute('aria-describedby')).toBe(false)
    expect(textOf(hint)).toContain('RSD')
  })

  it('смахивание нового кошелька спрашивает о вводе даже после смены типа', () => {
    render(<Harness initial={workspace()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить кошелёк' }))
    const form = screen.getByRole('dialog')
    const press = (name: string) => fireEvent.click(within(form).getByRole('button', { name }))
    press('Крипта')
    fireEvent.change(within(form).getByLabelText('Сколько монет'), { target: { value: '1' } })
    fireEvent.click(within(form).getByRole('group', { name: 'Тип кошелька' }).querySelector('button')!)
    const handle = form.querySelector('.sheet-handle')!
    vi.spyOn(form, 'offsetHeight', 'get').mockReturnValue(360)
    const point = (clientY: number) => [{ identifier: 1, clientX: 40, clientY }]
    fireEvent.touchStart(handle, { touches: point(0) })
    fireEvent.touchMove(handle, { touches: point(30) })
    fireEvent.touchMove(handle, { touches: point(200) })
    fireEvent.touchEnd(handle, { touches: [], changedTouches: point(200) })
    expect(screen.getByRole('alertdialog', { name: 'Выйти без сохранения?' })).toBe(form)
    expect(form.style.height).toBe('360px')
    press('Отмена')
    press('Крипта')
    expect((within(form).getByLabelText('Сколько монет') as HTMLInputElement).value).toBe('1')
  })

  it('защищает сумму от случайного выхода, во время записи ждёт ответа сервера', async () => {
    const pending = deferred<Response>()
    vi.stubGlobal('fetch', vi.fn(() => pending.promise))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Наличные'))
    const form = screen.getByRole('dialog')
    fireEvent.change(within(form).getByLabelText('Сколько сейчас'), { target: { value: '2' } })
    fireEvent.mouseDown(form.parentElement!)
    expect(screen.getByRole('alertdialog')).toBe(form)
    fireEvent.click(screen.getByText('Отмена'))
    fireEvent.click(within(form).getByText('Сохранить'))
    fireEvent.mouseDown(form.parentElement!)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByRole('dialog')).toBe(form)
    await pending.resolve(Response.json({ placeId: 'cash', day: today, amountMinor: 200, scale: 2 }))
    await waitFor(() => expect(form.isConnected).toBe(false))
  })

  it('saves the new amount on today, and the card shows it at once', async () => {
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockImplementation(written)
    const rename = vi.spyOn(workspaceApi, 'updatePlace')
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Т-Банк'))
    const sheet = screen.getByRole('dialog', { name: 'Т-Банк' })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '52300' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenCalledWith('workspace-a', 'tbank', today, 5_230_000, signal, expect.any(Number))
    expect(rename).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(textOf(row('Т-Банк'))).toBe('Т-Банк68 85552 300 ₽ · сегодня')
    // 182 300 + 52 300 ₽ × 1,316544 + 94 096 + 432 748 = 777 999.
    expect(textOf(card().querySelector('.money-total')!)).toBe('777 999 RSD')
  })

  it('renames by version and sends only the name when only the name changed', async () => {
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount')
    const rename = vi.spyOn(workspaceApi, 'updatePlace').mockResolvedValue({ ...PLACES[3]!, name: 'Брокерский счёт', version: 2 })
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Брокер'))
    const sheet = screen.getByRole('dialog', { name: 'Брокер' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: '  Брокерский счёт ' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(rename).toHaveBeenCalledWith('workspace-a', 'broker', { name: 'Брокерский счёт', version: 1 }, signal)
    expect(put).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(textOf(row('Брокерский счёт'))).toBe('Брокерский счёт432 748328 700 ₽ · 3 дня назад')
  })

  it('confirms an unchanged amount only when the person touched it: it lands on today', async () => {
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockImplementation(written)
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Наличные'))
    let sheet = screen.getByRole('dialog', { name: 'Наличные' })
    // Ничего не трогали — «Сохранить» просто закрывает шторку.
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    // Вписали ту же сумму — «проверили, всё так»: она ложится на сегодня, дата у места свежая.
    fireEvent.click(row('Наличные'))
    sheet = screen.getByRole('dialog', { name: 'Наличные' })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '80' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '800' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenCalledWith('workspace-a', 'cash', today, 80_000, signal, expect.any(Number))
    expect(textOf(row('Наличные'))).toBe('Наличные94 096800 € · сегодня')
  })

  /*
   * Ревью, блокер 1: Женя переименовал место, а у Саши шторка открыта со старыми данными. Саша меняет только название —
   * сумму его сохранение не трогает. Название — по версии, как у категорий: 409 показывает нынешнее название, черновик
   * остаётся, следующее нажатие уходит с версией из 409.
   */
  it('sends only the name when only the name changed; a version conflict keeps the draft for the next press with the current version', async () => {
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount')
    const rename = vi.spyOn(workspaceApi, 'updatePlace').mockRejectedValueOnce(conflict({ ...PLACES[2]!, name: 'Кошелёк', version: 2 }))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Наличные'))
    const sheet = screen.getByRole('dialog', { name: 'Наличные' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(rename).toHaveBeenCalledWith('workspace-a', 'cash', { name: 'Копилка', version: 1 }, signal)
    expect(put).not.toHaveBeenCalled()
    const alert = within(sheet).getByRole('alert')
    expect(alert.textContent).toBe('Название уже меняли на другом устройстве, сейчас — «Кошелёк». «Сохранить» ещё раз оставит ваше.')
    // Конфликт — «посмотрите и повторите», цветом ожидания, а не общей красной ошибкой.
    expect(alert.className).toBe('place-error')
    // В заголовке шторки и в карточке — нынешнее название, в поле — черновик.
    expect(screen.getByRole('dialog', { name: 'Кошелёк' })).toBe(sheet)
    expect(row('Кошелёк')).toBeTruthy()
    expect((within(sheet).getByLabelText('Название') as HTMLInputElement).value).toBe('Копилка')

    rename.mockResolvedValue({ ...PLACES[2]!, name: 'Копилка', version: 3 })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(rename).toHaveBeenLastCalledWith('workspace-a', 'cash', { name: 'Копилка', version: 2 }, signal)
    expect(put).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(row('Копилка')).toBeTruthy()
  })

  /*
   * Ревью, блокер 2: шторка открыта, приложение вернулось на передний план с новым снимком — Женя переименовал место и
   * записал сумму. Нетронутые поля показывают свежее, и простое «Сохранить» не отправляет старое с новой версией.
   */
  it('follows fresh data in untouched fields while the sheet is open, so saving sends nothing stale', async () => {
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount')
    const rename = vi.spyOn(workspaceApi, 'updatePlace')
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Наличные'))
    const fresh = workspace({ places: PLACES.map((item) => item.id === 'cash' ? { ...item, name: 'Кошелёк', version: 2 } : item), placeAmounts: [...AMOUNTS, amount('cash', today, 900)] })
    refresh(fresh)
    const sheet = screen.getByRole('dialog', { name: 'Кошелёк' })
    expect(plain((within(sheet).getByLabelText('Сколько сейчас') as HTMLInputElement).value)).toBe('900')
    expect((within(sheet).getByLabelText('Название') as HTMLInputElement).value).toBe('Кошелёк')
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).not.toHaveBeenCalled()
    expect(rename).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(textOf(row('Кошелёк'))).toBe('Кошелёк105 858900 € · сегодня')
  })

  // Сумма — последний сохранивший побеждает: пока шторка была открыта, Женя записал 900 €, Саша вписал 850 € и сохранил.
  it('keeps what the person typed when fresh data comes, and «Сохранить» writes it at once: the last saver wins', async () => {
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockImplementation(written)
    const rename = vi.spyOn(workspaceApi, 'updatePlace')
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Наличные'))
    fireEvent.change(within(screen.getByRole('dialog', { name: 'Наличные' })).getByLabelText('Сколько сейчас'), { target: { value: '850' } })
    refresh(workspace({ places: PLACES.map((item) => item.id === 'cash' ? { ...item, name: 'Кошелёк', version: 2 } : item), placeAmounts: [...AMOUNTS, amount('cash', today, 900)] }))
    const sheet = screen.getByRole('dialog', { name: 'Кошелёк' })
    expect(plain((within(sheet).getByLabelText('Сколько сейчас') as HTMLInputElement).value)).toBe('850')
    expect((within(sheet).getByLabelText('Название') as HTMLInputElement).value).toBe('Кошелёк')

    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenCalledWith('workspace-a', 'cash', today, 85_000, signal, expect.any(Number))
    expect(rename).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(textOf(row('Кошелёк'))).toBe('Кошелёк99 977850 € · сегодня')
  })

  it('renames first and writes the amount after the rename answer', async () => {
    const calls: string[] = []
    vi.spyOn(workspaceApi, 'updatePlace').mockImplementation(async () => { calls.push('PATCH'); return { ...PLACES[1]!, name: 'Т-Банк Black', version: 2 } })
    vi.spyOn(workspaceApi, 'putPlaceAmount').mockImplementation(async (...args) => { calls.push('PUT'); return written(...args) })
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Т-Банк'))
    const sheet = screen.getByRole('dialog', { name: 'Т-Банк' })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '52300' } })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Т-Банк Black' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(calls).toEqual(['PATCH', 'PUT'])
    expect(textOf(row('Т-Банк Black'))).toBe('Т-Банк Black68 85552 300 ₽ · сегодня')
  })

  // 409 на название сумму не останавливает: сумма записана, название ждёт следующего нажатия — уже с версией из 409.
  it('writes the amount even when the name meets a version conflict, and says both', async () => {
    const rename = vi.spyOn(workspaceApi, 'updatePlace').mockRejectedValueOnce(conflict({ ...PLACES[1]!, name: 'Т-Банк Black', version: 2 }))
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockImplementation(written)
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Т-Банк'))
    const sheet = screen.getByRole('dialog', { name: 'Т-Банк' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Т-Банк Platinum' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '52300' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenCalledWith('workspace-a', 'tbank', today, 5_230_000, signal, expect.any(Number))
    expect(plain(within(sheet).getByRole('alert').textContent)).toBe('Сумма сохранена. Название уже меняли на другом устройстве, сейчас — «Т-Банк Black». «Сохранить» ещё раз оставит ваше.')
    expect(textOf(row('Т-Банк Black'))).toBe('Т-Банк Black68 85552 300 ₽ · сегодня')
    // Сумма легла — поле идёт за ней; в названии — черновик.
    expect(plain((within(sheet).getByLabelText('Сколько сейчас') as HTMLInputElement).value)).toBe('52 300')
    expect((within(sheet).getByLabelText('Название') as HTMLInputElement).value).toBe('Т-Банк Platinum')

    rename.mockResolvedValue({ ...PLACES[1]!, name: 'Т-Банк Platinum', version: 3 })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(rename).toHaveBeenLastCalledWith('workspace-a', 'tbank', { name: 'Т-Банк Platinum', version: 2 }, signal)
    expect(put).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(row('Т-Банк Platinum')).toBeTruthy()
  })

  // Ревью круга 2, замечание 8: Женя выбрал то же новое название. 409 приносит его — название считается сохранённым.
  it('counts the name as saved when the place already has it after a version conflict, and writes the amount at once', async () => {
    vi.spyOn(workspaceApi, 'updatePlace').mockRejectedValueOnce(conflict({ ...PLACES[2]!, name: 'Копилка', version: 2 }))
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockImplementation(written)
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Наличные'))
    const sheet = screen.getByRole('dialog', { name: 'Наличные' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '850' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenCalledWith('workspace-a', 'cash', today, 85_000, signal, expect.any(Number))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(textOf(row('Копилка'))).toBe('Копилка99 977850 € · сегодня')
  })

  // Ревью круга 3, важно 10: ответ 409 с версией 2 задержался, а телефон уже получил версию 3. Шторка называет нынешнее
  // название и даёт следующему нажатию нынешнюю версию.
  it('names the newest name the phone knows when a late conflict brings an older version', async () => {
    const answer = deferred<Place>()
    const rename = vi.spyOn(workspaceApi, 'updatePlace').mockReturnValueOnce(answer.promise)
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Наличные'))
    const sheet = screen.getByRole('dialog', { name: 'Наличные' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))
    refresh(workspace({ places: PLACES.map((item) => item.id === 'cash' ? { ...item, name: 'Кошелёк', version: 3 } : item) }))
    await answer.reject(conflict({ ...PLACES[2]!, name: 'Общие', version: 2 }))
    expect(within(sheet).getByRole('alert').textContent).toBe('Название уже меняли на другом устройстве, сейчас — «Кошелёк». «Сохранить» ещё раз оставит ваше.')
    expect(row('Кошелёк')).toBeTruthy()

    rename.mockResolvedValueOnce({ ...PLACES[2]!, name: 'Копилка', version: 4 })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(rename).toHaveBeenLastCalledWith('workspace-a', 'cash', { name: 'Копилка', version: 3 }, signal)
    expect(row('Копилка')).toBeTruthy()
  })

  // Ревью круга 2, замечание 8: Женя переименовал место и вернул прежнее название, версия ушла вперёд. Переименование
  // уходит с версией, от которой человек начал, и сервер его останавливает.
  it('sends the version the rename started from, so the server stops a rename back and forth elsewhere', async () => {
    const rename = vi.spyOn(workspaceApi, 'updatePlace')
      .mockRejectedValueOnce(conflict({ ...PLACES[1]!, version: 3 }))
      .mockImplementation(async (_workspace, _id, update) => ({ ...PLACES[1]!, name: update.name!, version: update.version + 1 }))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Т-Банк'))
    const sheet = screen.getByRole('dialog', { name: 'Т-Банк' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Т-Банк Black' } })
    refresh(workspace({ places: PLACES.map((item) => item.id === 'tbank' ? { ...item, version: 3 } : item) }))
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(rename).toHaveBeenCalledWith('workspace-a', 'tbank', { name: 'Т-Банк Black', version: 1 }, signal)
    expect(within(sheet).getByRole('alert').textContent).toBe('Название уже меняли на другом устройстве, сейчас — «Т-Банк». «Сохранить» ещё раз оставит ваше.')
    expect((within(sheet).getByLabelText('Название') as HTMLInputElement).value).toBe('Т-Банк Black')

    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(rename).toHaveBeenLastCalledWith('workspace-a', 'tbank', { name: 'Т-Банк Black', version: 3 }, signal)
    expect(row('Т-Банк Black')).toBeTruthy()
  })

  // Место пропало с экрана, пока шёл ответ на переименование: ответ его не возвращает. Удалено ли место, говорит сервер —
  // 404 на сумму.
  it('does not bring back a place gone from the screen while the rename answer was on its way, and takes the server’s word that it is deleted', async () => {
    const answer = deferred<Place>()
    vi.spyOn(workspaceApi, 'updatePlace').mockReturnValue(answer.promise)
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockRejectedValue(new workspaceApi.WorkspaceApiError(404, 'NOT_FOUND', 'Запрошенные данные не найдены.'))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Брокер'))
    const sheet = screen.getByRole('dialog', { name: 'Брокер' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Брокерский счёт' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '330000' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))
    refresh(workspace({ places: PLACES.filter((item) => item.id !== 'broker'), placeAmounts: AMOUNTS.filter((item) => item.placeId !== 'broker') }))
    expect(within(sheet).getByRole('alert').textContent).toBe('Кошелёк уже удалён.')
    await answer.resolve({ ...PLACES[3]!, name: 'Брокерский счёт', version: 2 })

    expect(put).toHaveBeenCalledWith('workspace-a', 'broker', today, 33_000_000, signal, expect.any(Number))
    expect(within(screen.getByRole('dialog', { name: 'Брокер' })).getByRole('alert').textContent).toBe('Кошелёк уже удалён.')
    expect(screen.queryByText('Брокерский счёт', { selector: '.money-place > span' })).toBeNull()
    // 182 300 + 59 192 + 94 096 — без брокера и без пустого места на нуле.
    expect(textOf(card().querySelector('.money-total')!)).toBe('335 588 RSD')
  })

  /*
   * Ревью, блокер 4: шторка простояла открытой за полночь, таймер календаря ещё не сработал. Сумма ложится на новый
   * день телефона, а повтор уже отправленной суммы — на её первоначальный день.
   */
  it('puts an amount saved just after midnight on the new day, and a retry of a lost save on its own day', async () => {
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount')
      .mockRejectedValueOnce(new TypeError('Load failed'))
      .mockImplementation(written)
    setClock('2027-02-15T22:59:49.000Z') // 23:59:49 по Белграду
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Т-Банк'))
    const sheet = screen.getByRole('dialog', { name: 'Т-Банк' })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '52300' } })
    setClock('2027-02-15T22:59:58.000Z')
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenLastCalledWith('workspace-a', 'tbank', '2027-02-15', 5_230_000, signal, expect.any(Number))
    expect(checkDay).not.toHaveBeenCalled()
    // Обрыв сети — своими словами, без «Load failed».
    expect(within(sheet).getByRole('alert').textContent).toBe('Не удалось сохранить кошелёк. Проверьте связь и повторите.')

    // 00:00:04: тот же запрос повторяется на свой день — если первая попытка дошла, второй записи не будет. Приложение
    // при этом сразу переходит на новый день (app-places.test.tsx проверяет это на целом приложении).
    setClock('2027-02-15T23:00:04.000Z')
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenLastCalledWith('workspace-a', 'tbank', '2027-02-15', 5_230_000, signal, expect.any(Number))
    expect(checkDay).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()

    // Новая сумма после полуночи — на новый день, хотя карточка ещё живёт вчерашним днём.
    fireEvent.click(row('Т-Банк'))
    fireEvent.change(within(screen.getByRole('dialog', { name: 'Т-Банк' })).getByLabelText('Сколько сейчас'), { target: { value: '52400' } })
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: 'Т-Банк' })).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenLastCalledWith('workspace-a', 'tbank', '2027-02-16', 5_240_000, signal, expect.any(Number))
  })

  // Ревью круга 3, блокер 2 и важно 11: участник в другом часовом поясе уже записал сумму на завтра. Сразу после полуночи
  // сумма уходит на новый день — сразу, без ложного «уже обновили».
  it('writes an amount saved just after midnight on the new day at once, even when that day already has another amount', async () => {
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockImplementation(written)
    setClock('2027-02-15T22:59:49.000Z') // 23:59:49 по Белграду
    render(<Harness initial={workspace({ placeAmounts: [...AMOUNTS, amount('cash', '2027-02-16', 900)] })}/>)
    fireEvent.click(row('Наличные'))
    const sheet = screen.getByRole('dialog', { name: 'Наличные' })
    // На сегодня у места 800 €: запись на завтра ждёт своего дня.
    expect(plain((within(sheet).getByLabelText('Сколько сейчас') as HTMLInputElement).value)).toBe('800')
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '850' } })

    setClock('2027-02-15T23:00:04.000Z') // 00:00:04: день записи — 16 февраля
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenCalledWith('workspace-a', 'cash', '2027-02-16', 85_000, signal, expect.any(Number))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  // Сумма — последний сохранивший побеждает: тронутая сумма уходит, даже если телефон уже знает её за этот день, — другой
  // участник мог успеть записать своё.
  it('writes a touched amount even when fresh data already has it for that day', async () => {
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockRejectedValueOnce(new TypeError('Load failed')).mockImplementation(written)
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Т-Банк'))
    const sheet = screen.getByRole('dialog', { name: 'Т-Банк' })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '52300' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    // Запрос дошёл, ответ — нет; следующий снимок уже со своей суммой.
    refresh(workspace({ placeAmounts: [...AMOUNTS, amount('tbank', today, 52_300)] }))
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenCalledTimes(2)
    expect(put).toHaveBeenLastCalledWith('workspace-a', 'tbank', today, 5_230_000, signal, expect.any(Number))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(textOf(row('Т-Банк'))).toBe('Т-Банк68 85552 300 ₽ · сегодня')
  })

  // Сбой на названии: сумма не ушла — после полуночи она идёт на новый день, а не на день первого нажатия.
  it('puts the amount on the new day when the save before midnight broke on the name and the amount never left', async () => {
    const rename = vi.spyOn(workspaceApi, 'updatePlace').mockRejectedValueOnce(new TypeError('Load failed'))
      .mockImplementation(async (_w, placeId, change) => ({ ...PLACES.find((item) => item.id === placeId)!, name: change.name ?? '', version: change.version + 1 }))
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockImplementation(written)
    setClock('2027-02-15T22:59:49.000Z') // 23:59:49 по Белграду
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Т-Банк'))
    const sheet = screen.getByRole('dialog', { name: 'Т-Банк' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Тинькофф' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '52300' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(within(sheet).getByRole('alert').textContent).toBe('Не удалось сохранить кошелёк. Проверьте связь и повторите.')
    expect(put).not.toHaveBeenCalled()

    setClock('2027-02-15T23:00:04.000Z') // 00:00:04, 16 февраля
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(rename).toHaveBeenCalledTimes(2)
    expect(put).toHaveBeenCalledWith('workspace-a', 'tbank', '2027-02-16', 5_230_000, signal, expect.any(Number))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('colours a change of a hundredth as growth in the hint', () => {
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Т-Банк'))
    const sheet = screen.getByRole('dialog', { name: 'Т-Банк' })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '44960,01' } })
    const hint = within(sheet).getByRole('status')
    expect(hintLines(hint)).toEqual(['≈ 59 192 RSD', '▲ 0,01 ₽ с 6 февраля'])
    expect(hint.querySelector('.money-up')).toBeTruthy()
  })

  it('stays open with «Кошелёк уже удалён» when the place was deleted elsewhere, and nothing can be edited', async () => {
    vi.spyOn(workspaceApi, 'putPlaceAmount').mockRejectedValue(new workspaceApi.WorkspaceApiError(404, 'NOT_FOUND', 'Запрошенные данные не найдены.'))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Брокер'))
    const sheet = screen.getByRole('dialog', { name: 'Брокер' })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '330000' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(screen.getByRole('dialog', { name: 'Брокер' })).toBe(sheet)
    expect(within(sheet).getByRole('alert').textContent).toBe('Кошелёк уже удалён.')
    expect((within(sheet).getByLabelText('Сколько сейчас') as HTMLInputElement).disabled).toBe(true)
    expect((within(sheet).getByLabelText('Название') as HTMLInputElement).disabled).toBe(true)
    expect((within(sheet).getByRole('button', { name: 'Сохранить' }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(sheet).getByRole('button', { name: 'Удалить кошелёк' }) as HTMLButtonElement).disabled).toBe(true)
    // «Раньше» остаётся, место из карточки уже ушло.
    expect(within(sheet).getByRole('group', { name: 'Раньше' })).toBeTruthy()
    expect(screen.queryByText('Брокер', { selector: '.money-place > span' })).toBeNull()
    fireEvent.click(within(sheet).getByRole('button', { name: 'Закрыть' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('says «Кошелёк уже удалён» when a fresh snapshot no longer has the place', () => {
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Наличные'))
    refresh(workspace({ places: PLACES.filter((item) => item.id !== 'cash'), placeAmounts: AMOUNTS.filter((item) => item.placeId !== 'cash') }))
    const sheet = screen.getByRole('dialog', { name: 'Наличные' })
    expect(within(sheet).getByRole('alert').textContent).toBe('Кошелёк уже удалён.')
    expect((within(sheet).getByRole('button', { name: 'Сохранить' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('deletes only after the confirmation, and the place is gone from the card', async () => {
    const remove = vi.spyOn(workspaceApi, 'deletePlace').mockResolvedValue({ ...PLACES[3]!, archivedAt: '2027-02-15T08:40:00.000Z', version: 2 })
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Брокер'))
    fireEvent.click(screen.getByRole('button', { name: 'Удалить кошелёк' }))
    const confirm = screen.getByRole('alertdialog', { name: 'Удалить «Брокер»?' })
    expect(textOf(within(confirm).getByText(/Кошелёк пропадёт/))).toBe('Кошелёк пропадёт у всех участников, его суммы — и из прошлых месяцев в «Деньгах по месяцам». Записанные траты это не тронет.')
    expect(within(confirm).getByRole('button', { name: 'Удалить' }).className).toBe('primary danger')
    fireEvent.click(within(confirm).getByRole('button', { name: 'Отмена' }))
    expect(remove).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Брокер' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Удалить кошелёк' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Удалить' })) })
    expect(remove).toHaveBeenCalledWith('workspace-a', 'broker', signal)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByText('Брокер', { selector: '.money-place > span' })).toBeNull()
    expect(textOf(card().querySelector('.money-total')!)).toBe('335 588 RSD')
  })

  // Ревью круга 3, важно 11: пока открыто подтверждение, Женя переименовал место — спрашиваем заново, с новым названием.
  it('asks again with the new name when the place was renamed while the confirmation was open', async () => {
    const remove = vi.spyOn(workspaceApi, 'deletePlace').mockResolvedValue({ ...PLACES[3]!, name: 'Брокерский счёт', archivedAt: '2027-02-15T08:40:00.000Z', version: 3 })
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Брокер'))
    fireEvent.click(screen.getByRole('button', { name: 'Удалить кошелёк' }))
    expect(screen.getByRole('alertdialog', { name: 'Удалить «Брокер»?' })).toBeTruthy()
    await act(async () => { refresh(workspace({ places: PLACES.map((item) => item.id === 'broker' ? { ...item, name: 'Брокерский счёт', version: 2 } : item) })) })
    expect(screen.queryByRole('alertdialog', { name: 'Удалить «Брокер»?' })).toBeNull()
    const again = screen.getByRole('alertdialog', { name: 'Удалить «Брокерский счёт»?' })
    expect(remove).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(within(again).getByRole('button', { name: 'Удалить' })) })
    expect(remove).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('Брокерский счёт', { selector: '.money-place > span' })).toBeNull()
  })

  it('closes the confirmation when the place was deleted elsewhere while it was open', async () => {
    const remove = vi.spyOn(workspaceApi, 'deletePlace')
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Брокер'))
    fireEvent.click(screen.getByRole('button', { name: 'Удалить кошелёк' }))
    await act(async () => { refresh(workspace({ places: PLACES.filter((item) => item.id !== 'broker'), placeAmounts: AMOUNTS.filter((item) => item.placeId !== 'broker') })) })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(remove).not.toHaveBeenCalled()
    expect(within(screen.getByRole('dialog', { name: 'Брокер' })).getByRole('alert').textContent).toBe('Кошелёк уже удалён.')
  })

  // Ревью круга 2, замечание 12: без сети подтверждение закрывается, а сообщения — цветом ожидания, не красным.
  it('closes the confirmation when the network drops and says so in the colour of waiting', async () => {
    const remove = vi.spyOn(workspaceApi, 'deletePlace')
    const { rerender } = render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Брокер'))
    fireEvent.click(screen.getByRole('button', { name: 'Удалить кошелёк' }))
    expect(screen.getByRole('alertdialog')).toBeTruthy()
    await act(async () => { rerender(<Harness initial={workspace()} online={false}/>) })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(remove).not.toHaveBeenCalled()
    const alert = within(screen.getByRole('dialog', { name: 'Брокер' })).getByRole('alert')
    expect(alert.textContent).toBe('Нет сети — кошелёк не удалён. Удалить можно при подключении.')
    expect(alert.className).toBe('place-error')
    expect(alert.parentElement?.matches('.place-hint.wallet')).toBe(true)
    const save = screen.getByRole('button', { name: 'Сохранить' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    expect(save.textContent).toBe('Сохранить')
    expect(save.getAttribute('aria-describedby')).toBe(alert.id)
    expect(screen.queryByText(/Кошельки можно менять/)).toBeNull()
    expect(row('Брокер')).toBeTruthy()
  })

  it('says a failed deletion in the colour of waiting too; red stays on the action itself', async () => {
    vi.spyOn(workspaceApi, 'deletePlace').mockRejectedValue(new TypeError('Load failed'))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Брокер'))
    fireEvent.click(screen.getByRole('button', { name: 'Удалить кошелёк' }))
    expect(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Удалить' }).className).toBe('primary danger')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Удалить' })) })
    const alert = within(screen.getByRole('dialog', { name: 'Брокер' })).getByRole('alert')
    expect(alert.textContent).toBe('Не удалось удалить кошелёк. Проверьте связь и повторите.')
    expect(alert.className).toBe('place-error')
    expect(screen.getByRole('button', { name: 'Удалить кошелёк' }).className).toBe('danger-link')
  })

  it('shows cached data without a connection, but nothing can be changed', () => {
    render(<Harness initial={workspace()} online={false}/>)
    expect((screen.getByRole('button', { name: 'Добавить кошелёк' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(row('Т-Банк'))
    const sheet = screen.getByRole('dialog', { name: 'Т-Банк' })
    expect(within(sheet).getByRole('group', { name: 'Раньше' })).toBeTruthy()
    expect(within(sheet).getByText('Кошельки можно менять только при подключении к сети.')).toBeTruthy()
    expect((within(sheet).getByRole('button', { name: 'Сохранить' }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(sheet).getByRole('button', { name: 'Удалить кошелёк' }) as HTMLButtonElement).disabled).toBe(true)
  })

  /*
   * Ревью круга 5, замечание 14: предупреждения — цветом ожидания (--pending): часть денег не вошла в итог, без сети места
   * не поменять. Обычные пояснения шторок остаются серыми.
   */
  it('warns in the colour of waiting that a currency is out of the total and that places change only online; plain notes stay grey', () => {
    expect(rule('.money-card .money-missing')).toContain('color: var(--pending)')
    expect(rule('.place-sheet .place-offline')).toContain('color: var(--pending)')
    expect(rule('.sheet-copy')).toContain('color: var(--muted)')

    const data = workspace({ places: [...PLACES, place('gbp', 'Фунты', 'GBP', 4)], placeAmounts: [...AMOUNTS, { placeId: 'gbp', day: '2027-02-10', amountMinor: 30_000, scale: 2 }] })
    render(<Harness initial={data} online={false}/>)
    expect(screen.getByText('без GBP: нет курса').className).toBe('money-missing')
    fireEvent.click(row('Т-Банк'))
    expect(within(screen.getByRole('dialog', { name: 'Т-Банк' })).getByText('Кошельки можно менять только при подключении к сети.').className).toBe('place-offline')
    cleanup()
    render(<Harness initial={data}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить кошелёк' }))
    expect(within(screen.getByRole('dialog', { name: 'Новый кошелёк' })).getByText('Карта, наличные, крипта, брокер. Кошелёк видят все участники.').className).toBe('sheet-copy')
  })
})

describe('a new place', () => {
  it('is added with its name, currency and amount, and stands last in the list', async () => {
    const create = vi.spyOn(workspaceApi, 'createPlace').mockImplementation(async (_workspace, input) => created(
      { ...place(input.id, input.name, input.currency, 4), createdAt: '2027-02-15T08:40:00.000Z' },
      { placeId: input.id, day: input.day, amountMinor: input.amountMinor ?? 0, scale: 2 },
    ))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить кошелёк' }))
    const sheet = screen.getByRole('dialog', { name: 'Новый кошелёк' })
    expect(within(sheet).getByText('Карта, наличные, крипта, брокер. Кошелёк видят все участники.')).toBeTruthy()
    const add = within(sheet).getByRole('button', { name: 'Добавить' }) as HTMLButtonElement
    expect(add.disabled).toBe(true)
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    expect(textOf(within(sheet).getByLabelText('Валюта'))).toBe('RSD · сербский динар')
    fireEvent.click(within(sheet).getByLabelText('Валюта'))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Валюта' })).getByRole('button', { name: /EUR/ }))
    expect(within(sheet).getByRole('button', { name: 'Валюта', description: 'EUR · евро' })).toBeTruthy()
    expect(textOf(within(sheet).getByLabelText('Валюта'))).toBe('EUR · евро')
    expect(textOf(within(sheet).getByRole('status'))).toBe('')
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '800' } })
    expect(textOf(within(sheet).getByRole('status'))).toBe('≈ 94 096 RSD')
    await act(async () => { fireEvent.click(add) })
    expect(create).toHaveBeenCalledWith('workspace-a', expect.objectContaining({ name: 'Копилка', currency: 'EUR', amountMinor: 80_000, day: today }), signal)
    expect(screen.queryByRole('dialog')).toBeNull()
    const names = [...card().querySelectorAll('.money-place > span')].map(textOf)
    expect(names[names.length - 1]).toBe('Копилка')
    expect(textOf(row('Копилка'))).toBe('Копилка94 096800 € · сегодня')
    // Добавленное сегодня место входит в итог, но не в рост с 1-го.
    expect(textOf(card().querySelector('.money-change')!)).toBe('▲ 48 036 с 1 февраля')
  })

  const saved = (amountMinor: number, extra: Partial<Place> = {}) => ({
    place: { ...place('kept', 'Копилка', 'EUR', 4), ...extra },
    amount: { placeId: 'kept', day: today, amountMinor, scale: 2 },
  })
  /** Сервер узнал повтор с другими полями и ответил сохранённым (409). */
  const savedEarlier = (answer: { place: Place; amount: PlaceAmount }) => created(answer.place, answer.amount, true)

  it('после истечения времени повторяет создание с прежними id и днём, даже за полночь', async () => {
    vi.useRealTimers()
    vi.useFakeTimers()
    setClock('2027-02-15T22:59:58.000Z')
    const send = vi.fn<typeof fetch>().mockImplementation(() => new Promise(() => {}))
    vi.stubGlobal('fetch', send)
    render(<Harness initial={workspace({ places: [], placeAmounts: [] })}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить первый кошелёк' }))
    const sheet = within(screen.getByRole('dialog'))
    fireEvent.change(sheet.getByLabelText('Название'), { target: { value: 'Копилка' } })
    fireEvent.change(sheet.getByLabelText('Сколько сейчас'), { target: { value: '500' } })
    fireEvent.click(sheet.getByRole('button', { name: 'Добавить' }))
    await act(async () => vi.advanceTimersByTimeAsync(8000))
    expect(sheet.getByRole('alert').textContent).toContain('Нет ответа')
    expect(sheet.getByRole('alert').parentElement?.matches('.place-hint.wallet')).toBe(true)
    expect(sheet.getByRole('button', { name: 'Добавить' }).previousElementSibling?.matches('.sheet-body')).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
    fireEvent.click(sheet.getByRole('button', { name: 'Добавить' }))
    expect(send.mock.calls[1]![1]?.body).toBe(send.mock.calls[0]![1]?.body)
    expect(JSON.parse(String(send.mock.calls[1]![1]?.body))).toMatchObject({ id: expect.any(String), day: today, amountMinor: 50000 })
  })

  it('repeats a lost request as the same request, with its id and its day, even after midnight', async () => {
    const create = vi.spyOn(workspaceApi, 'createPlace')
      .mockRejectedValueOnce(new TypeError('Load failed'))
      .mockImplementationOnce(async (_workspace, input) => created(place(input.id, input.name, input.currency, 4), { placeId: input.id, day: input.day, amountMinor: input.amountMinor ?? 0, scale: 2 }))
    setClock('2027-02-15T22:59:58.000Z')
    render(<Harness initial={workspace({ places: [], placeAmounts: [] })}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить первый кошелёк' }))
    const sheet = screen.getByRole('dialog', { name: 'Новый кошелёк' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '500' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    expect(within(sheet).getByRole('alert').textContent).toBe('Не удалось добавить кошелёк. Проверьте связь и повторите.')
    setClock('2027-02-15T23:00:04.000Z')
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    const [first, second] = create.mock.calls.map((call) => call[1])
    expect(second).toEqual(first)
    expect(first).toMatchObject({ name: 'Копилка', currency: 'RSD', amountMinor: 50_000, day: '2027-02-15' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(row('Копилка')).toBeTruthy()
  })

  const valueOf = (sheet: HTMLElement, label: 'Название' | 'Сколько сейчас') => plain((within(sheet).getByLabelText(label) as HTMLInputElement).value)

  /*
   * Ревью, замечание 7, и ревью круга 5, блокер 1: первая попытка дошла (800 €), ответ потерялся, человек поправил сумму
   * на 900 и нажал снова. Сервер отвечает 409 с тем, что сохранено: шторка становится шторкой этого места с поправленной
   * суммой и строкой о том, что место уже было, и ничего не отправляет. «Сохранить» отправляет сумму обычной правкой.
   */
  it('meets a retry with changed fields with the saved place: the sheet becomes its sheet with the draft, and «Сохранить» sends the change as an ordinary edit', async () => {
    const create = vi.spyOn(workspaceApi, 'createPlace')
      .mockRejectedValueOnce(new TypeError('Load failed'))
      .mockResolvedValueOnce(savedEarlier(saved(80_000)))
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockImplementation(written)
    const rename = vi.spyOn(workspaceApi, 'updatePlace')
    render(<Harness initial={workspace()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить кошелёк' }))
    const sheet = screen.getByRole('dialog', { name: 'Новый кошелёк' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    fireEvent.click(within(sheet).getByLabelText('Валюта'))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Валюта' })).getByRole('button', { name: /EUR/ }))
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '800' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '900' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    expect(create.mock.calls[1]![1].id).toBe(create.mock.calls[0]![1].id)
    const placeSheet = screen.getByRole('dialog', { name: 'Копилка' })
    expect(within(placeSheet).getByRole('alert').textContent).toBe('Этот кошелёк уже был добавлен. Нажмите «Сохранить», чтобы записать правки.')
    expect(valueOf(placeSheet, 'Сколько сейчас')).toBe('900')
    expect(put).not.toHaveBeenCalled()
    expect(textOf(row('Копилка'))).toBe('Копилка94 096800 € · сегодня')

    await act(async () => { fireEvent.click(within(placeSheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenCalledWith('workspace-a', 'kept', today, 90_000, signal, expect.any(Number))
    expect(rename).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(textOf(row('Копилка'))).toBe('Копилка105 858900 € · сегодня')
  })

  it('says the currency of a saved place stays: the amount typed in another currency stays out, and «Сохранить» sends only the changed name', async () => {
    vi.spyOn(workspaceApi, 'createPlace')
      .mockRejectedValueOnce(new TypeError('Load failed'))
      .mockResolvedValueOnce(savedEarlier(saved(80_000)))
    const rename = vi.spyOn(workspaceApi, 'updatePlace').mockImplementation(async (_workspace, _id, update) => ({ ...saved(80_000).place, name: update.name!, version: 2 }))
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount')
    render(<Harness initial={workspace()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить кошелёк' }))
    const sheet = screen.getByRole('dialog', { name: 'Новый кошелёк' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '800' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Кошелёк' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    // Человек добавлял в динарах, а сохранено в евро: валюту не поменять, сумма в динарах к месту не переходит.
    const placeSheet = screen.getByRole('dialog', { name: 'Копилка' })
    expect(within(placeSheet).getByRole('alert').textContent).toBe('Этот кошелёк уже был добавлен в EUR — валюту кошелька не поменять. Нажмите «Сохранить», чтобы записать правки.')
    expect([valueOf(placeSheet, 'Название'), valueOf(placeSheet, 'Сколько сейчас')]).toEqual(['Кошелёк', '800'])
    expect(rename).not.toHaveBeenCalled()

    await act(async () => { fireEvent.click(within(placeSheet).getByRole('button', { name: 'Сохранить' })) })
    expect(rename).toHaveBeenCalledWith('workspace-a', 'kept', { name: 'Кошелёк', version: 1 }, signal)
    expect(put).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(textOf(row('Кошелёк'))).toBe('Кошелёк94 096800 € · сегодня')
  })

  it('starts over with a new id when the place met by a retry was already deleted', async () => {
    const create = vi.spyOn(workspaceApi, 'createPlace')
      .mockRejectedValueOnce(new TypeError('Load failed'))
      .mockResolvedValueOnce(savedEarlier(saved(50_000, { archivedAt: '2027-02-15T09:00:00.000Z' })))
      .mockImplementationOnce(async (_workspace, input) => created(place(input.id, input.name, input.currency, 5), { placeId: input.id, day: input.day, amountMinor: input.amountMinor ?? 0, scale: 2 }))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить кошелёк' }))
    const sheet = screen.getByRole('dialog', { name: 'Новый кошелёк' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '500' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '600' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    expect(within(sheet).getByRole('alert').textContent).toBe('Этот кошелёк уже успели удалить. «Добавить» заведёт его заново.')
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    expect(create.mock.calls[2]![1].id).not.toBe(create.mock.calls[0]![1].id)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  /*
   * Ревью круга 2, блокер 1: «Карта» с 800 RSD сохранилась, ответ потерялся; Женя записал 900. Саша поправил только
   * название и нажал снова. Шторка места несёт только поменянное: название; в сумме — 900 Жени, и «Сохранить» отправляет
   * только название — 900 старыми 800 не перезаписываются.
   */
  it('carries only the fields the person changed after the first send: a new name, while the amount shows the other member’s', async () => {
    const zhenya = { place: place('kept', 'Карта', 'RSD', 4), amount: { placeId: 'kept', day: today, amountMinor: 90_000, scale: 2 } }
    vi.spyOn(workspaceApi, 'createPlace')
      .mockRejectedValueOnce(new TypeError('Load failed'))
      .mockResolvedValueOnce(savedEarlier(zhenya))
    const rename = vi.spyOn(workspaceApi, 'updatePlace').mockImplementation(async (_workspace, _id, update) => ({ ...zhenya.place, name: update.name!, version: 2 }))
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount')
    render(<Harness initial={workspace()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить кошелёк' }))
    const sheet = screen.getByRole('dialog', { name: 'Новый кошелёк' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Карта' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '800' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Общая' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    const placeSheet = screen.getByRole('dialog', { name: 'Карта' })
    expect([valueOf(placeSheet, 'Название'), valueOf(placeSheet, 'Сколько сейчас')]).toEqual(['Общая', '900'])
    expect(rename).not.toHaveBeenCalled()

    await act(async () => { fireEvent.click(within(placeSheet).getByRole('button', { name: 'Сохранить' })) })
    expect(rename).toHaveBeenCalledWith('workspace-a', 'kept', { name: 'Общая', version: 1 }, signal)
    expect(put).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(textOf(row('Общая'))).toBe('Общая900сегодня')
  })

  it('carries only a changed amount: the name shows the other member’s, and «Сохранить» sends only the amount', async () => {
    const zhenya = { place: { ...place('kept', 'Сейф', 'RSD', 4), version: 2 }, amount: { placeId: 'kept', day: today, amountMinor: 90_000, scale: 2 } }
    vi.spyOn(workspaceApi, 'createPlace')
      .mockRejectedValueOnce(new TypeError('Load failed'))
      .mockResolvedValueOnce(savedEarlier(zhenya))
    const rename = vi.spyOn(workspaceApi, 'updatePlace')
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockImplementation(written)
    render(<Harness initial={workspace()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить кошелёк' }))
    const sheet = screen.getByRole('dialog', { name: 'Новый кошелёк' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Карта' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '800' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '850' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    const placeSheet = screen.getByRole('dialog', { name: 'Сейф' })
    expect([valueOf(placeSheet, 'Название'), valueOf(placeSheet, 'Сколько сейчас')]).toEqual(['Сейф', '850'])
    expect(put).not.toHaveBeenCalled()

    await act(async () => { fireEvent.click(within(placeSheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenCalledWith('workspace-a', 'kept', today, 85_000, signal, expect.any(Number))
    expect(rename).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(textOf(row('Сейф'))).toBe('Сейф850сегодня')
  })

  // Ревью круга 2, блокер 3: место из первой попытки уже успело попасть на телефон, Женя его удалил.
  it('takes the deleted place off the phone at once, so the place added anew is not counted twice', async () => {
    const create = vi.spyOn(workspaceApi, 'createPlace')
      .mockRejectedValueOnce(new TypeError('Load failed'))
      .mockImplementationOnce(async (_workspace, input) => created({ ...place(input.id, 'Копилка', 'RSD', 4), archivedAt: '2027-02-15T09:00:00.000Z', version: 2 }, { placeId: input.id, day: today, amountMinor: 80_000, scale: 2 }, true))
      .mockImplementationOnce(async (_workspace, input) => created(place(input.id, input.name, input.currency, 5), { placeId: input.id, day: input.day, amountMinor: input.amountMinor ?? 0, scale: 2 }))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить кошелёк' }))
    const sheet = screen.getByRole('dialog', { name: 'Новый кошелёк' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '800' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    // Обновление пространства принесло место из первой попытки.
    const firstId = create.mock.calls[0]![1].id
    refresh(workspace({ places: [...PLACES, place(firstId, 'Копилка', 'RSD', 4)], placeAmounts: [...AMOUNTS, { placeId: firstId, day: today, amountMinor: 80_000, scale: 2 }] }))
    expect(textOf(card().querySelector('.money-total')!)).toBe('769 136 RSD')
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    expect(within(sheet).getByRole('alert').textContent).toBe('Этот кошелёк уже успели удалить. «Добавить» заведёт его заново.')
    expect(screen.queryByText('Копилка', { selector: '.money-place > span' })).toBeNull()
    expect(textOf(card().querySelector('.money-total')!)).toBe('768 336 RSD')

    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    expect(create.mock.calls[2]![1].id).not.toBe(firstId)
    expect(screen.getAllByText('Копилка', { selector: '.money-place > span' })).toHaveLength(1)
    expect(textOf(card().querySelector('.money-total')!)).toBe('769 136 RSD')
  })

  /*
   * Ревью круга 2, блокер 6, и круга 3, блокер 8: первая попытка дошла (800), ответ потерялся; Женя записал 900, и сервер
   * узнал повтор. Место ложится с тем, что подтвердил сервер, — его последней суммой, а не черновиком. Остальную историю
   * приносит следующая загрузка: шторка её не ждёт.
   */
  it('brings the place with what the server confirmed after a recognised retry; the rest of its history comes with the next load', async () => {
    let id = ''
    vi.spyOn(workspaceApi, 'createPlace')
      .mockImplementationOnce(async (_workspace, input) => { id = input.id; throw new TypeError('Load failed') })
      .mockImplementationOnce(async (_workspace, input) => created(place(input.id, input.name, input.currency, 4), { placeId: input.id, day: today, amountMinor: 90_000, scale: 2 }))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить кошелёк' }))
    const sheet = screen.getByRole('dialog', { name: 'Новый кошелёк' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '800' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(textOf(row('Копилка'))).toBe('Копилка900сегодня')
    fireEvent.click(row('Копилка'))
    const history = () => [...screen.getByRole('dialog', { name: 'Копилка' }).querySelectorAll('.place-history-row')].map(textOf)
    expect(history()).toEqual(['15 февраля900 RSD'])
    refresh(workspace({ places: [...PLACES, place(id, 'Копилка', 'RSD', 4)], placeAmounts: [...AMOUNTS, { placeId: id, day: '2027-02-14', amountMinor: 80_000, scale: 2 }, { placeId: id, day: today, amountMinor: 90_000, scale: 2 }] }))
    expect(history()).toEqual(['15 февраля900 RSD▲ 100', '14 февраля800 RSD'])
  })

  it('adds a place from the answer to a plain first-time add', async () => {
    vi.spyOn(workspaceApi, 'createPlace').mockImplementation(async (_workspace, input) => created(place(input.id, input.name, input.currency, 4), { placeId: input.id, day: input.day, amountMinor: input.amountMinor ?? 0, scale: 2 }))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить кошелёк' }))
    const sheet = screen.getByRole('dialog', { name: 'Новый кошелёк' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '800' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(textOf(row('Копилка'))).toBe('Копилка800сегодня')
    expect(checkDay).not.toHaveBeenCalled()
  })
})

describe('on the analytics screen', () => {
  const props = { userId: 'user-a', workspaceId: 'workspace-a', setBootstrap: () => {}, theme: 'light' as const, online: false, onEditScreen: () => {}, onScreensChange: () => {}, today }
  const expense = { id: 'e1', amountMinor: 120_000, currency: 'RSD', categoryId: 'products', note: null, tagIds: [], occurredAt: '2027-02-14T10:00:00.000Z', createdAt: at, updatedAt: at, version: 1, deletedAt: null }

  const compact = { shown: ['money'], hidden: ['trend', 'categories', 'tags', 'weekdays'], small: ['money'] }

  it('открывает новый кошелёк из пустой маленькой карточки при наличии сети', () => {
    const bootstrap = workspace({ places: [], placeAmounts: [] })
    const view = (online: boolean) => <AnalyticsView {...props} bootstrap={bootstrap} blocks={compact} online={online}/>
    const { rerender } = render(view(false))
    const add = () => screen.getByRole('button', { name: 'Добавить первый кошелёк' })
    expect(add().hasAttribute('disabled')).toBe(true)
    rerender(view(true))
    fireEvent.click(add())
    expect(screen.getByRole('dialog', { name: 'Новый кошелёк' })).toBeTruthy()
    expect(card().classList.contains('small')).toBe(true)
  })

  it('временно раскрывает обычные кошельки и сворачивает их при уходе, не меняя раскладку', () => {
    const onScreensChange = vi.fn()
    const bootstrap = workspace()
    const view = (visible: boolean) => <AnalyticsVisible.Provider value={visible}>
      <AnalyticsView {...props} bootstrap={bootstrap} blocks={compact} onScreensChange={onScreensChange}/>
    </AnalyticsVisible.Provider>
    const { rerender } = render(view(true))
    const expand = () => fireEvent.click(screen.getByRole('button', { name: 'Показать кошельки' }))
    expand()
    expect(card().classList.contains('small')).toBe(false)
    expect(card().hasAttribute('data-resizing')).toBe(false)
    fireEvent.click(row('Наличные'))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Наличные' })).getByRole('button', { name: 'Закрыть' }))
    fireEvent.click(screen.getByRole('button', { name: 'Свернуть кошельки' }))
    expand()
    rerender(view(false))
    rerender(view(true))
    expect(card().classList.contains('small')).toBe(true)
    expect(onScreensChange).not.toHaveBeenCalled()
  })

  it('при раскрытии плавно раздвигает соседей и освобождает стили после кадра', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    let tick: FrameRequestCallback = () => {}
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { tick = callback; return 1 })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const { container } = render(<div><MoneyCard bootstrap={workspace()} today={today} online small onOpen={vi.fn()}/><div/></div>)
    const next = container.firstElementChild!.lastElementChild as HTMLElement
    const expanded = () => !card().classList.contains('small')
    vi.spyOn(card(), 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, expanded() ? 320 : 155, expanded() ? 300 : 120))
    vi.spyOn(next, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, expanded() ? 310 : 130, 320, 120))
    fireEvent.click(screen.getByRole('button', { name: 'Показать кошельки' }))
    expect(next.style.translate).toBe('0px -180px')
    tick(10)
    tick(110)
    const width = parseFloat((card() as HTMLElement).style.getPropertyValue('--money-width'))
    expect(width).toBeGreaterThan(155)
    expect(width).toBeLessThan(320)
    tick(510)
    expect(next.style.translate).toBe('')
    expect(card().hasAttribute('data-resizing')).toBe(false)
  })

  it('stands where the person put it, big or small', () => {
    const { rerender } = render(<AnalyticsView {...props} bootstrap={workspace({ expenses: [expense] })} blocks={{ shown: ['money', 'categories'], hidden: [] }}/>)
    const cards = [...document.querySelectorAll('.analytics-cards > .chart-card')]
    expect(cards[0]!.classList.contains('money-card')).toBe(true)
    expect(textOf(cards[0]!.querySelector('.money-total')!)).toBe('768 336 RSD')
    rerender(<AnalyticsView {...props} bootstrap={workspace({ expenses: [expense] })} blocks={{ shown: ['money', 'categories'], hidden: [], small: ['money'] }}/>)
    const small = document.querySelector('.money-card.small')!
    expect(textOf(small)).toBe('Деньгина сегодня768 тыс.▲ 48 тыс. с 1-го')
  })

  it('says in the small view which currencies have no rate', () => {
    const extra = (code: string, id: string, order: number) => ({ place: place(id, code, code, order), amount: { placeId: id, day: '2027-02-10', amountMinor: 30_000, scale: 2 } })
    const gbp = extra('GBP', 'gbp', 9), chf = extra('CHF', 'chf', 10)
    const small = { shown: ['money'], hidden: [], small: ['money'] }
    const { rerender } = render(<AnalyticsView {...props} bootstrap={workspace({ expenses: [expense], places: [gbp.place], placeAmounts: [gbp.amount] })} blocks={small}/>)
    expect(textOf(document.querySelector('.money-card.small')!)).toBe('Деньгина сегодня0без GBP: нет курса')
    rerender(<AnalyticsView {...props} bootstrap={workspace({ expenses: [expense], places: [...PLACES, gbp.place, chf.place], placeAmounts: [...AMOUNTS, gbp.amount, chf.amount] })} blocks={small}/>)
    expect(textOf(document.querySelector('.money-card.small')!)).toBe('Деньгина сегодня768 тыс.▲ 48 тыс. с 1-гобез GBP, CHF: нет курса')
  })

  /*
   * Ревью круга 5, замечание 8: шторка «Денег» живёт выше карточки. Карточка сама уходит в пунктир — шторка остаётся, а
   * удалённое место говорит об этом; явно убранная карточка и другое пространство закрывают её насовсем.
   */
  it('keeps an open sheet when the card goes back to waiting by itself, and closes it for good when the card is removed by hand or the workspace changes', () => {
    const online = { ...props, online: true }
    const places = workspace({ expenses: [expense] })
    const none = workspace({ expenses: [expense], places: [], placeAmounts: [] })
    const { rerender } = render(<AnalyticsView {...online} bootstrap={places}/>)
    fireEvent.click(row('Т-Банк'))
    rerender(<AnalyticsView {...online} bootstrap={none}/>)
    expect(document.querySelector('.money-card')).toBeNull()
    expect(within(screen.getByRole('dialog', { name: 'Т-Банк' })).getByRole('alert').textContent).toBe('Кошелёк уже удалён.')
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Т-Банк' })).getByRole('button', { name: 'Закрыть' }))

    rerender(<AnalyticsView {...online} bootstrap={places}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить кошелёк' }))
    fireEvent.change(within(screen.getByRole('dialog', { name: 'Новый кошелёк' })).getByLabelText('Название'), { target: { value: 'Копилка' } })
    rerender(<AnalyticsView {...online} bootstrap={none}/>)
    expect((within(screen.getByRole('dialog', { name: 'Новый кошелёк' })).getByLabelText('Название') as HTMLInputElement).value).toBe('Копилка')
    // Карточку убрали «−» (здесь или на другом телефоне) — шторки нет, и с возвратом карточки она не всплывает.
    rerender(<AnalyticsView {...online} bootstrap={places} blocks={{ shown: ['trend', 'categories'], hidden: ['money'] }}/>)
    expect(screen.queryByRole('dialog')).toBeNull()
    rerender(<AnalyticsView {...online} bootstrap={places}/>)
    expect(screen.queryByRole('dialog')).toBeNull()

    // Другое пространство закрывает шторку насовсем: вернулись — её нет.
    fireEvent.click(row('Т-Банк'))
    rerender(<AnalyticsView {...online} workspaceId="workspace-b" bootstrap={{ ...places, workspaceId: 'workspace-b' }}/>)
    expect(screen.queryByRole('dialog')).toBeNull()
    rerender(<AnalyticsView {...online} bootstrap={places}/>)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('waits dashed in the screen settings until the workspace has a live place, then stands first by itself; «−» is for good', () => {
    const cardIds = () => [...document.querySelectorAll('.analytics-cards > .chart-card')].map((card) => card.classList.contains('money-card'))
    const deleted = { ...PLACES[0]!, archivedAt: at }
    const { rerender } = render(<AnalyticsView {...props} bootstrap={workspace({ expenses: [expense], places: [], placeAmounts: [] })}/>)
    expect(document.querySelector('.money-card')).toBeNull()
    rerender(<AnalyticsView {...props} bootstrap={workspace({ expenses: [expense], places: [deleted], placeAmounts: [] })}/>)
    expect(document.querySelector('.money-card')).toBeNull()
    // Тот, кто про карточку не решал: с первым живым местом она встаёт сама, первой — доходов здесь нет, «Итог» не стоит.
    rerender(<AnalyticsView {...props} bootstrap={workspace({ expenses: [expense] })}/>)
    expect(cardIds()[0]).toBe(true)
    expect(textOf(document.querySelector('.money-total')!)).toBe('768 336 RSD')
    // Убранная «−» не возвращается, хотя места есть.
    rerender(<AnalyticsView {...props} bootstrap={workspace({ expenses: [expense] })} blocks={{ shown: ['trend', 'categories'], hidden: ['money'] }}/>)
    expect(document.querySelector('.money-card')).toBeNull()
    cleanup()
    render(<AnalyticsBlocksEditor blocks={screenBlocks('analytics')} onChange={() => {}}/>)
    const slot = screen.getByRole('button', { name: 'Вернуть «Деньги»' })
    expect(textOf(slot)).toBe('Деньгигде сколько лежит')
    expect(slot.className).toBe('edit-slot edit-card')
  })
})

describe('coin places', () => {
  const rates: WorkspaceBootstrap['rates'] = {
    base: 'RSD', date: today, ratesToRsd: { RSD: 1, BTC: 5_169_660, USDT: 108.5053, USDC: 109 },
    daily: { '2027-01-26': { BTC: 5_000_000, USDT: 110 }, [today]: { BTC: 5_169_660, USDT: 108.5053 } },
  }
  const coins = workspace({
    rates,
    places: [place('wallet', 'Холодный кошелёк', 'BTC', 0), place('exchange', 'Биржа', 'USDT', 1)],
    placeAmounts: [
      { placeId: 'wallet', day: '2027-01-26', amountMinor: 12_000_000, scale: 8 },
      { placeId: 'exchange', day: '2027-01-26', amountMinor: 150_000_000_000, scale: 8 },
    ],
  })

  it('offers only the five coins, shows a daily estimate and submits eight decimals', async () => {
    const create = vi.spyOn(workspaceApi, 'createPlace').mockImplementation(async (_, input) => created(
      place(input.id, input.name, input.currency, 2),
      { placeId: input.id, day: input.day, amountMinor: input.amountMinor ?? 0, scale: 8 },
    ))
    render(<Harness initial={coins}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить кошелёк' }))
    const sheet = within(screen.getByRole('dialog', { name: 'Новый кошелёк' }))
    fireEvent.change(sheet.getByLabelText('Название'), { target: { value: 'Запас' } })
    fireEvent.click(sheet.getByRole('button', { name: 'Крипта' }))
    const currency = sheet.getByRole('button', { name: 'Монета' })
    fireEvent.click(currency)
    const choice = screen.getByRole('dialog', { name: 'Монета' })
    expect([...choice.querySelectorAll('button b')].map(textOf)).toEqual(['BTC', 'ETH', 'USDT', 'USDC', 'SOL'])
    fireEvent.click(within(choice).getByRole('button', { name: /BTC/ }))
    expect(textOf(currency)).toBe('BTC · биткоин')
    expect(sheet.queryByText(/Вести по акциям/)).toBeNull()
    const input = sheet.getByLabelText('Сколько монет') as HTMLInputElement
    fireEvent.change(input, { target: { value: '0,12' } })
    expect(textOf(sheet.getByRole('status'))).toBe('≈ 620 359 RSD')
    fireEvent.click(currency)
    const again = within(screen.getByRole('dialog', { name: 'Монета' }))
    expect(again.getByRole('button', { pressed: true }).textContent).toContain('BTC')
    fireEvent.click(again.getByRole('button', { name: 'Другая монета…' }))
    fireEvent.change(again.getByLabelText('Поиск монеты'), { target: { value: 'usdc' } })
    fireEvent.click(again.getByRole('button', { name: /USD Coin/ }))
    fireEvent.change(input, { target: { value: '0,000000019' } })
    expect(input.value).toBe('0,00000001')
    await act(async () => { fireEvent.click(sheet.getByRole('button', { name: 'Добавить' })) })
    expect(create).toHaveBeenCalledWith('workspace-a', expect.objectContaining({ currency: 'USDC', amountMinor: 1 }), signal)
    expect(textOf(row('Запас'))).toContain('0,00000001 USDC · сегодня')
    fireEvent.click(row('Запас'))
    expect((screen.getByLabelText('Сколько сейчас') as HTMLInputElement).value).toBe('0,00000001')
  })

  it('searches the source catalogue by code and name, keeping the short list and the Russian labels', async () => {
    const create = vi.spyOn(workspaceApi, 'createPlace').mockImplementation(async (_, input) => created(
      place(input.id, input.name, input.currency, 2),
      { placeId: input.id, day: input.day, amountMinor: input.amountMinor ?? 0, scale: 8 },
    ))
    render(<Harness initial={{ ...coins,
      placeCoins: [{ code: 'ADA', name: 'Cardano' }, { code: 'BTC', name: 'Bitcoin' }, { code: 'LINK', name: 'Chainlink' }],
      rates: { ...rates, ratesToRsd: { ...rates.ratesToRsd, ADA: 60 } },
    }}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить кошелёк' }))
    const sheet = within(screen.getByRole('dialog', { name: 'Новый кошелёк' }))
    fireEvent.change(sheet.getByLabelText('Название'), { target: { value: 'Запас' } })
    fireEvent.click(sheet.getByRole('button', { name: 'Крипта' }))
    const currency = sheet.getByRole('button', { name: 'Монета' })
    fireEvent.click(currency)
    const picker = within(screen.getByRole('dialog', { name: 'Монета' }))
    expect(picker.queryByText('ADA')).toBeNull()
    expect(picker.getByText('биткоин')).toBeTruthy()
    expect((picker.getByRole('button', { name: /SOL/ }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(picker.getByRole('button', { name: 'Другая монета…' }))
    const search = (value: string) => fireEvent.change(picker.getByLabelText('Поиск монеты'), { target: { value } })
    search('RSD')
    expect(picker.getByText(/монет не найдено/)).toBeTruthy()
    search('Bitcoin')
    expect(picker.getByText('биткоин')).toBeTruthy()
    search('биткоин')
    expect(picker.getByText('BTC')).toBeTruthy()
    search('ADA')
    expect(picker.getByText('Cardano')).toBeTruthy()
    search('cardano')
    fireEvent.click(picker.getByRole('button', { name: /ADA/ }))
    expect(textOf(currency)).toBe('ADA · Cardano')
    const input = sheet.getByLabelText('Сколько монет') as HTMLInputElement
    fireEvent.change(input, { target: { value: '10000000' } })
    fireEvent.change(input, { target: { value: '10000000,00000001' } })
    expect(plain(input.value)).toBe('10 000 000')
    fireEvent.change(input, { target: { value: '1,500000019' } })
    expect(input.value).toBe('1,50000001')
    expect(textOf(sheet.getByRole('status'))).toBe('≈ 90 RSD')
    await act(async () => { fireEvent.click(sheet.getByRole('button', { name: 'Добавить' })) })
    expect(create).toHaveBeenCalledWith('workspace-a', expect.objectContaining({ currency: 'ADA', amountMinor: 150_000_001 }), signal)
    expect(textOf(row('Запас'))).toBe('Запас901,50000001 ADA · сегодня')
  })

  it('keeps the chart, formatting and editing for a delisted four-letter coin but cannot add it again', async () => {
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockResolvedValue(answered({ placeId: 'old', day: today, amountMinor: 1, scale: 8 }))
    render(<Harness initial={workspace({
      placeCoins: [{ code: 'BTC', name: 'Bitcoin' }],
      places: [place('old', 'Запас', 'LINK', 0)],
      placeAmounts: [{ placeId: 'old', day: '2027-01-05', amountMinor: 200_000_000, scale: 8 }],
      rates: { base: 'RSD', date: today, ratesToRsd: { RSD: 1, LINK: 150 }, daily: { '2027-01-05': { LINK: 110 } } },
    })}/>)
    expect(textOf(row('Запас'))).toBe('Запас3002 LINK · 41 день назад')
    expect(row('Запас').querySelector('small')!.className).toBe('')
    fireEvent.click(row('Запас'))
    const sheet = within(screen.getByRole('dialog', { name: 'Запас' }))
    expect(hintLines(sheet.getByRole('status'))).toEqual(['≈ 300 RSD', '▲ 80 с 5 января'])
    expect(sheet.getByRole('img', { name: 'В динарах, с 5 января' })).toBeTruthy()
    fireEvent.change(sheet.getByLabelText('Сколько сейчас'), { target: { value: '0,00000001' } })
    await act(async () => { fireEvent.click(sheet.getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenCalledWith('workspace-a', 'old', today, 1, signal, expect.any(Number))
    fireEvent.click(screen.getByRole('button', { name: 'Добавить кошелёк' }))
    fireEvent.click(screen.getByRole('button', { name: 'Крипта' }))
    fireEvent.click(screen.getByRole('button', { name: 'Монета' }))
    fireEvent.click(screen.getByRole('button', { name: 'Другая монета…' }))
    fireEvent.change(screen.getByLabelText('Поиск монеты'), { target: { value: 'LINK' } })
    expect(screen.getByText(/монет не найдено/)).toBeTruthy()
  })

  it('keeps the fiat range but only accepts up to ten million coins in a new place', () => {
    render(<Harness initial={coins}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить кошелёк' }))
    const sheet = within(screen.getByRole('dialog', { name: 'Новый кошелёк' }))
    const fiat = sheet.getByLabelText('Сколько сейчас') as HTMLInputElement
    fireEvent.change(fiat, { target: { value: '10000001' } })
    expect(plain(fiat.value)).toBe('10 000 001')
    fireEvent.click(sheet.getByRole('button', { name: 'Крипта' }))
    const input = sheet.getByLabelText('Сколько монет') as HTMLInputElement
    expect(input.value).toBe('')
    fireEvent.change(input, { target: { value: '10000001' } })
    expect(input.value).toBe('')
    fireEvent.change(input, { target: { value: '10000000' } })
    expect(plain(input.value)).toBe('10 000 000')
    fireEvent.change(input, { target: { value: input.value + '0' } })
    expect(plain(input.value)).toBe('10 000 000')
    fireEvent.change(input, { target: { value: '10000000,00000001' } })
    expect(plain(input.value)).toBe('10 000 000')
  })

  it('preserves the last valid quantity on overflow and saves the exact coin limit as a number', async () => {
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockImplementation(async (_, placeId, day, amountMinor) =>
      answered({ placeId, day, amountMinor, scale: 8 }))
    render(<Harness initial={coins}/>)
    fireEvent.click(row('Биржа'))
    const input = screen.getByLabelText('Сколько сейчас') as HTMLInputElement
    fireEvent.change(input, { target: { value: '9999999,99999999' } })
    fireEvent.change(input, { target: { value: '10000000.00000001' } })
    expect(plain(input.value)).toBe('9 999 999,99999999')
    fireEvent.change(input, { target: { value: '10000000,00000000' } })
    expect(plain(input.value)).toBe('10 000 000,00000000')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenCalledWith('workspace-a', 'exchange', today, 1_000_000_000_000_000, signal, expect.any(Number))
    expect(textOf(row('Биржа'))).toContain('10 000 000 USDT · сегодня')
  })

  it('при раскрытии маленьких «Денег» сохраняет дату курса и валюту пространства', () => {
    const quoteDates = { RSD: '2027-02-14', BTC: '2027-02-13', USDT: today }
    const bootstrap = { ...coins, settings: { ...coins.settings, analyticsCurrency: 'EUR' }, rates: { ...rates, pending: true, quoteDates } }
    const blocks = { shown: ['money'], hidden: ['trend', 'categories', 'tags', 'weekdays'], small: ['money'] }
    render(<AnalyticsView userId="u" workspaceId="w" bootstrap={bootstrap} blocks={blocks} today={today} theme="light" online={false}/>)
    const currency = () => card().querySelector('.money-total small')?.textContent
    expect(textOf(card())).toContain('курс на 13 февраля')
    expect(currency()).toBe('RSD')
    fireEvent.click(screen.getByRole('button', { name: 'Показать кошельки' }))
    expect(textOf(card())).toContain('Всё в динарах по курсу на 13 февраля')
    expect(currency()).toBe('RSD')
    fireEvent.click(screen.getByRole('button', { name: 'Свернуть кошельки' }))
    expect(textOf(card())).toContain('курс на 13 февраля')
    expect(currency()).toBe('RSD')
  })

  it('dates the estimate by the oldest quote used and keeps the amount date separate', () => {
    const quoteDates = { RSD: '2027-02-14', BTC: '2027-02-13', USDT: today }
    render(<Harness initial={{ ...coins, rates: { ...rates, pending: true, quoteDates } }}/>)
    expect(textOf(card())).toContain('Всё в динарах по курсу на 13 февраля')
    expect(textOf(row('Биржа'))).toContain('20 дней назад')
    fireEvent.click(row('Биржа'))
    const sheet = within(screen.getByRole('dialog', { name: 'Биржа' }))
    expect(hintLines(sheet.getByRole('status'))[0]).toContain('RSD · курс на 14 февраля')
  })

  it('без сети оставляет график и историю монеты, на месте пересчёта показывает сообщение', () => {
    render(<Harness initial={coins} online={false}/>)
    expect(textOf(row('Холодный кошелёк'))).toBe('Холодный кошелёк620 3590,12 BTC · 20 дней назад')
    fireEvent.click(row('Холодный кошелёк'))
    const sheet = within(screen.getByRole('dialog', { name: 'Холодный кошелёк' }))
    const message = sheet.getByText('Кошельки можно менять только при подключении к сети.')
    expect(sheet.queryByRole('status')).toBeNull()
    expect(hintLines(message.parentElement!.querySelector('[aria-hidden="true"]')!)).toEqual(['≈ 620 359 RSD', '▲ 20 359 с 26 января'])
    expect(sheet.getByRole('img', { name: 'В динарах, с 26 января' })).toBeTruthy()
    expect(sheet.queryByText(/Вести по акциям/)).toBeNull()
    expect(sheet.queryByRole('group', { name: 'Тип кошелька' })).toBeNull()
    expect(textOf(sheet.getByRole('group', { name: 'Раньше' }))).toBe('Раньше26 января · кошелёк добавлен0,12 BTC')
    expect((sheet.getByRole('button', { name: 'Сохранить' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows only today’s estimate until the draft matches the saved quantity again', () => {
    render(<Harness initial={coins}/>)
    fireEvent.click(row('Холодный кошелёк'))
    const sheet = within(screen.getByRole('dialog', { name: 'Холодный кошелёк' }))
    const input = sheet.getByLabelText('Сколько сейчас')
    const hint = () => textOf(sheet.getByRole('status'))
    const saved = hint()
    expect(saved).toContain('▲ 20 359 с 26 января')
    fireEvent.change(input, { target: { value: '0,24' } })
    expect(hint()).toBe('≈ 1 240 718 RSD')
    fireEvent.change(input, { target: { value: '0,11999999' } })
    expect(hint()).toBe('≈ 620 359 RSD')
    fireEvent.change(input, { target: { value: '0,1200' } })
    expect(hint()).toBe(saved)
  })

  it('shows a fall in USDT price and replaces the quantity with the server response', async () => {
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockResolvedValue(answered({ placeId: 'exchange', day: today, amountMinor: 101, scale: 8 }))
    render(<Harness initial={coins}/>)
    expect(textOf(row('Биржа'))).toBe('Биржа162 7581 500 USDT · 20 дней назад')
    fireEvent.click(row('Биржа'))
    const sheet = within(screen.getByRole('dialog', { name: 'Биржа' }))
    expect(hintLines(sheet.getByRole('status'))).toEqual(['≈ 162 758 RSD', '▼ 2 242 с 26 января'])
    fireEvent.change(sheet.getByLabelText('Сколько сейчас'), { target: { value: '0.00000101' } })
    await act(async () => { fireEvent.click(sheet.getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenCalledWith('workspace-a', 'exchange', today, 101, signal, expect.any(Number))
    expect(textOf(row('Биржа'))).toContain('0,00000101 USDT · сегодня')
  })

  it('при потере сети временно заменяет подсказку криптокошелька, после подключения возвращает её', () => {
    const { rerender } = render(<Harness initial={coins}/>)
    fireEvent.click(row('Биржа'))
    const sheet = within(screen.getByRole('dialog', { name: 'Биржа' }))
    const hint = sheet.getByRole('status')
    const estimate = textOf(hint)
    expect(estimate).toContain('RSD')
    rerender(<Harness initial={coins} online={false}/>)
    const offline = sheet.getByText('Кошельки можно менять только при подключении к сети.')
    expect(offline.parentElement).toBe(hint)
    expect(textOf(hint.querySelector('[aria-hidden="true"]')!)).toBe(estimate)
    expect(sheet.getByRole('button', { name: 'Сохранить', description: offline.textContent! })).toBeTruthy()
    rerender(<Harness initial={coins}/>)
    expect(sheet.getByRole('status')).toBe(hint)
    expect(textOf(hint)).toBe(estimate)
    expect(offline.isConnected).toBe(false)
  })

  it('does not flag old coin dates or invent a chart without a price', () => {
    render(<Harness initial={workspace({
      places: [place('exchange', 'Биржа', 'USDC', 0)],
      placeAmounts: [{ placeId: 'exchange', day: '2027-01-05', amountMinor: 150_000_000_000, scale: 8 }],
    })}/>)
    expect(textOf(row('Биржа'))).toBe('Биржа1 500 USDC41 день назад')
    expect(row('Биржа').querySelector('small')!.className).toBe('')
    expect(textOf(card())).toContain('без USDC: нет курса')
    fireEvent.click(row('Биржа'))
    expect(textOf(screen.getByRole('status'))).toBe('Нет курса USDC')
    expect(screen.queryByRole('img')).toBeNull()
    expect(textOf(screen.getByRole('group', { name: 'Раньше' }))).toContain('1 500 USDC')
  })
})

describe('акции и фонды', () => {
  const data = workspace({ places: [broker], placeAmounts: brokerCash, positions, positionDays: oldPrices })
  const updated = { ...data, positionDays: [...oldPrices, ...newPrices] }
  const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement
  const input = (name: string) => screen.getByLabelText(name) as HTMLInputElement
  const fill = (name: string, value: string) => fireEvent.change(input(name), { target: { value } })
  const press = (name: string | RegExp) => act(async () => { fireEvent.click(button(name)) })
  const hint = () => textOf(screen.getByRole('status', { name: '' }))
  const stockValue = () => textOf(screen.getByRole('status', { name: 'Стоимость акции' }))
  const editor = () => within(screen.getByRole('group', { name: 'Акция или фонд' }))
  const stockName = () => editor().getByLabelText('Название') as HTMLInputElement
  const renameStock = (value: string) => fireEvent.change(stockName(), { target: { value } })
  const choose = async (code: string) => {
    fireEvent.click(editor().getByRole('button', { name: 'Валюта' }))
    await press(new RegExp(code))
  }
  const addDraft = async (name: string, count: string, price: string, currency?: string) => {
    await press('＋ Акция или фонд')
    if (currency) await choose(currency)
    renameStock(name)
    fill('Сколько штук', count)
    fill('Цена за штуку', price)
  }
  const reply = (place = broker, positionDays = oldPrices) => answered({ place, positions, positionDays })

  const expectStocksOnly = () => {
    const sheet = within(screen.getByRole('dialog'))
    expect(sheet.getAllByRole('textbox')).toEqual([sheet.getByLabelText('Название')])
    expect(sheet.queryByLabelText('Валюта счёта')).toBeNull()
    expect(sheet.queryByText(/Свободные .* на счёте/)).toBeNull()
    expect(sheet.queryByText(/Сумма складывается из акций|Цену пока вписываете сами/)).toBeNull()
  }

  const paper = { secid: 'SBER', board: 'TQBR' }
  const securities = [{ ...paper, shortname: 'Бумага А', isin: null }]
  const linked = { ...positions[0], moex: { ...paper, lost: false } }
  const quoted = { ...newPrices[0], currency: 'RUB', priceDay: '2027-02-12', priceE4: 123_400 }
  const linkedData = { ...data, positions: [linked, ...positions.slice(1)], positionDays: [...oldPrices, quoted] }
  const searchLabel = 'Поиск на Мосбирже'
  const openSearch = () => press('Найти на Мосбирже ›')
  const choosePaper = async () => {
    fill(searchLabel, 'sb')
    await screen.findByRole('button', { name: 'Бумага А · SBER' })
    await press('Бумага А · SBER')
  }

  it('ищет после двух букв и паузы в одной строке, оставляет место для списка и ошибки', async () => {
    const search = vi.spyOn(workspaceApi, 'searchMoex').mockResolvedValueOnce({ securities: [] })
      .mockRejectedValueOnce(new Error('offline'))
    render(<Harness initial={data}/>)
    await press(/Брокер/)
    await press(/Акция A/)
    await openSearch()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    const list = document.querySelector('.moex-results')!
    const hint = screen.getByRole('status', { name: 'Выбор бумаги' })
    vi.useRealTimers()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: MORNING })
    const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    fill(searchLabel, 'с')
    await tick(500)
    fill(searchLabel, 'сб')
    await tick(200)
    fill(searchLabel, 'сбер')
    await tick(299)
    expect(search).not.toHaveBeenCalled()
    expect(textOf(list)).toBe('Ищем…')
    await tick(1)
    expect(search).toHaveBeenCalledWith('workspace-a', 'сбер', signal)
    expect(textOf(list)).toBe('Ничего не нашли')
    fill(searchLabel, 'акция')
    await tick(300)
    expect(list.isConnected).toBe(true)
    expect(textOf(hint)).toBe('Мосбиржа не отвечает. Цену можно вписать руками.')
  })

  const inEuros = { ...data, positions: [{ ...positions[0], currency: 'EUR' }, ...positions.slice(1)] }

  it('при выходе без сохранения оставляет ручную цену, валюту и количество как были', async () => {
    vi.spyOn(workspaceApi, 'searchMoex').mockResolvedValue({ securities })
    vi.spyOn(workspaceApi, 'previewMoex').mockResolvedValue(quoted)
    const save = vi.spyOn(workspaceApi, 'saveStocks')
    render(<Harness initial={inEuros}/>)
    await press(/Брокер/)
    const original = textOf(button(/Акция A/))
    expect(original).toContain('€')
    await press(/Акция A/)
    fill('Сколько штук', '102')
    await openSearch()
    await choosePaper()
    expect(textOf(editor().getByText(/с Мосбиржи/))).toBe('12,34 ₽ · с Мосбиржи, 12 февраля')
    await press('Свернуть акцию')
    await press('Закрыть')
    await press('Выйти')
    expect(save).not.toHaveBeenCalled()
    await press(/Брокер/)
    expect(textOf(button(/Акция A/))).toBe(original)
    await press(/Акция A/)
    expect(input('Цена за штуку').disabled).toBe(false)
    expect(screen.queryByText(/с Мосбиржи/)).toBeNull()
  })

  it('сразу показывает биржевую цену в рублях, по «Сохранить» отправляет штуки и привязку вместе', async () => {
    vi.spyOn(workspaceApi, 'searchMoex').mockResolvedValue({ securities })
    const preview = vi.spyOn(workspaceApi, 'previewMoex').mockResolvedValue(quoted)
    const failure = 'Мосбиржа не отвечает. Цену можно вписать руками.'
    const save = vi.spyOn(workspaceApi, 'saveStocks')
      .mockRejectedValueOnce(new workspaceApi.WorkspaceApiError(502, 'MOEX_UNAVAILABLE', failure))
      .mockResolvedValue(answered({ place: broker, positions: linkedData.positions, positionDays: [...oldPrices, { ...quoted, sharesE6: 102_000_000 }] }))
    render(<Harness initial={inEuros}/>)
    await press(/Брокер/)
    await press(/Акция A/)
    fill('Сколько штук', '102')
    fill('Цена за штуку', '8')
    await openSearch()
    await choosePaper()
    expect(preview).toHaveBeenCalledWith('workspace-a', paper, signal)
    expect(save).not.toHaveBeenCalled()
    expect(stockName().value).toBe('Акция A')
    expect(input('Сколько штук').value).toBe('102')
    expect(screen.queryByLabelText('Цена за штуку')).toBeNull()
    expect(textOf(editor().getByText(/с Мосбиржи/))).toBe('12,34 ₽ · с Мосбиржи, 12 февраля')
    expect(stockValue()).toBe('= 1 258,68 ₽')
    await press('Сохранить')
    expect(textOf(screen.getByRole('alert'))).toBe(failure)
    expect(input('Сколько штук').value).toBe('102')
    expect(editor().getByText(/с Мосбиржи/)).toBeTruthy()
    await press('Сохранить')
    expect(save).toHaveBeenCalledWith('workspace-a', broker.id, { day: today, positions: [{ id: linked.id, shares: '102', moex: paper }] }, signal)
    await press(/Брокер/)
    expect(textOf(button(/Акция A/))).toContain('102 шт. × 12,34 ₽')
    expect(textOf(button(/Акция A/))).not.toContain('Мосбирж')
  })

  it('отменяет отвязку при выходе, при сохранении передаёт её вместе со штуками и ценой', async () => {
    const fresh = { ...quoted, priceDay: today, priceE4: 123456 }
    const refresh = vi.spyOn(workspaceApi, 'refreshMoex').mockResolvedValue({ position: linked, day: fresh })
    const save = vi.spyOn(workspaceApi, 'saveStocks').mockResolvedValue(reply())
    render(<Harness initial={linkedData}/>)
    await press(/Брокер/)
    await press(/Акция A/)
    expect(refresh).toHaveBeenCalledWith('workspace-a', linked.id, signal)
    expect(textOf(editor().getByText(/с Мосбиржи/))).toBe('12,3456 ₽ · с Мосбиржи, 15 февраля')
    await press('Отвязать')
    expect(input('Цена за штуку').value).toBe('12,3456')
    expect(screen.queryByText(/с Мосбиржи/)).toBeNull()
    await press('Закрыть')
    await press('Выйти')
    expect(save).not.toHaveBeenCalled()
    await press(/Брокер/)
    await press(/Акция A/)
    expect(editor().getByText(/с Мосбиржи/)).toBeTruthy()
    await press('Отвязать')
    fill('Цена за штуку', '5')
    fill('Сколько штук', '101')
    expect(stockValue()).toContain('= 505 ₽')
    await press('Сохранить')
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith('workspace-a', broker.id,
      { day: today, positions: [{ id: linked.id, shares: '101', price: '5', moex: null }] }, signal)
  })

  it('у новой строки берёт короткое имя и передаёт привязку вместе с кошельком', async () => {
    vi.spyOn(workspaceApi, 'searchMoex').mockResolvedValue({ securities })
    vi.spyOn(workspaceApi, 'previewMoex').mockResolvedValue(quoted)
    const save = vi.spyOn(workspaceApi, 'saveStocks').mockResolvedValue(reply())
    render(<Harness initial={data}/>)
    await press(/Брокер/)
    await press('＋ Акция или фонд')
    await openSearch()
    await choosePaper()
    expect(stockName().value).toBe('Бумага А')
    expect(textOf(editor().getByText(/с Мосбиржи/))).toBe('12,34 ₽ · с Мосбиржи, 12 февраля')
    fill('Сколько штук', '2')
    await press('Сохранить')
    expect(save.mock.calls[0][2].positions).toEqual([{ id: expect.any(String), name: 'Бумага А', currency: 'RUB',
      shares: '2', price: '12.34', moex: paper }])
  })

  it('при обрыве связи оставляет ввод и выводит ошибку на месте подсказки', async () => {
    vi.spyOn(workspaceApi, 'searchMoex').mockResolvedValue({ securities })
    vi.spyOn(workspaceApi, 'previewMoex').mockRejectedValueOnce(new Error('offline'))
    render(<Harness initial={data}/>)
    await press(/Брокер/)
    await press(/Акция A/)
    fill('Сколько штук', '7')
    await openSearch()
    const hint = screen.getByRole('status', { name: 'Выбор бумаги' })
    await choosePaper()
    expect(textOf(hint)).toBe('Мосбиржа не отвечает. Цену можно вписать руками.')
    await press('Назад')
    expect(input('Сколько штук').value).toBe('7')
    expect(input('Цена за штуку').disabled).toBe(false)
  })

  it('без сети показывает сохранённую цену и дату, у пропавшей бумаги предлагает новый поиск', async () => {
    const save = vi.spyOn(workspaceApi, 'refreshMoex')
    render(<Harness initial={{ ...linkedData, positions: [{ ...linked, moex: { ...paper, lost: true } }] }} online={false}/>)
    await press(/Брокер/)
    await press(/Акция A/)
    expect(textOf(editor().getByText(/с Мосбиржи/))).toBe('12,34 ₽ · с Мосбиржи, 12 февраля')
    expect(stockValue()).toBe('Мосбиржа больше не знает SBER — выберите заново или отвяжите')
    expect(button('Отвязать').disabled).toBe(true)
    await openSearch()
    expect(screen.getByText('Нет сети')).toBeTruthy()
    expect(save).not.toHaveBeenCalled()
  })


  it('в 5.4 раскрывает одну строку на месте и показывает валюту записанной акции без кнопки', async () => {
    const cash = vi.spyOn(workspaceApi, 'putPlaceAmount').mockImplementation(written)
    render(<Harness initial={updated}/>)
    await press(/Брокер/)
    expectStocksOnly()
    expect(screen.queryByLabelText('Сколько сейчас')).toBeNull()
    expect(screen.queryByText('Вести одной суммой')).toBeNull()
    expect(textOf(button(/Акция A/))).toContain('100 шт. × 1 840 ₽184 000 ₽▲ 2,1%')
    expect(textOf(button(/Акция B/))).toContain('40 шт. × 2 410 ₽96 400 ₽▼ 0,8%')
    expect(textOf(button(/Фонд C/))).toContain('1 900 шт. × 27,10 ₽51 490 ₽▲ 0,4%')
    expect(hintLines(screen.getByRole('status'))).toEqual(['Всего ≈ 436 948 RSD', '▲ ≈ 4 200 RSD с 12 февраля'])
    await press(/Акция A/)
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(screen.getByRole('dialog', { name: 'Брокер' })).toBeTruthy()
    expect(stockName().value).toBe('Акция A')
    expect(editor().queryByRole('button', { name: 'Валюта' })).toBeNull()
    expect(editor().getByText('₽')).toBeTruthy()
    expect(stockValue()).toBe('= 184 000 ₽ · ▲ 2,1%')
    fill('Сколько штук', '9999999999')
    expect(stockValue()).toBe('Проверьте количество и цену.')
    expect(button('Сохранить').disabled).toBe(true)
    fill('Сколько штук', '100')
    await press(/Акция B/)
    expect(stockName().value).toBe('Акция B')
    expect(input('Цена за штуку').value.replace(/\s/g, '')).toBe('2410')
    expect(stockValue()).toBe('= 96 400 ₽ · ▼ 0,8%')
    await press('Свернуть акцию')
    expect(hint()).toBe('Всего ≈ 436 948 RSD ▲ ≈ 4 200 RSD с 12 февраля')
    await press('Сохранить')
    expect(cash).not.toHaveBeenCalled()
    expect(textOf(row('Брокер'))).toBe('Брокер436 948сегодня')
  })

  it('при нехватке места переносит поля и возвращает в ряд после расширения', async () => {
    let measure!: () => void
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: () => void) {}
      observe(node: HTMLElement) { if (node.matches('.stock-measure')) measure = this.callback }
      disconnect() {}
    })
    render(<Harness initial={updated}/>)
    await press(/Брокер/)
    await press(/Акция A/)
    const area = document.querySelector<HTMLElement>('.stock-numbers')!
    const sample = area.querySelector<HTMLElement>('.stock-measure')!
    const width = vi.spyOn(area, 'clientWidth', 'get').mockReturnValue(300)
    vi.spyOn(sample, 'offsetWidth', 'get').mockReturnValue(340)
    fill('Цена за штуку', '450000,123')
    expect(textOf(sample)).toContain('450 000,123')
    const price = input('Цена за штуку')
    act(measure)
    expect(price.closest('.stock-price')?.classList.contains('stacked')).toBe(true)
    width.mockReturnValue(400)
    act(measure)
    expect(price.closest('.stock-price')?.classList.contains('stacked')).toBe(false)
    expect(stockName().closest('label')?.className).toBe('stock-name-target')
  })

  it('правит название в первой строке и показывает новую сумму и в ней, и под ценой', async () => {
    render(<Harness initial={updated}/>)
    await press(/Брокер/)
    await press(/Акция A/)
    expect(editor().queryByText('Название')).toBeNull()
    expect(editor().getByRole('textbox', { description: 'штук' })).toBe(input('Сколько штук'))
    expect(editor().getByRole('textbox', { description: 'RUB' })).toBe(input('Цена за штуку'))
    expect(editor().getAllByRole('textbox')).toEqual([stockName(), input('Сколько штук'), input('Цена за штуку')])
    expect(editor().getAllByText('184 000 ₽')).toHaveLength(2)
    renameStock('Новая акция')
    fill('Сколько штук', '110')
    expect(editor().getAllByText('202 400 ₽')).toHaveLength(2)
    fill('Цена за штуку', '')
    expect(editor().getByText('—')).toBeTruthy()
    expect(stockValue()).toBe('')
    fill('Цена за штуку', '1900')
    expect(editor().getAllByText('209 000 ₽')).toHaveLength(2)
    expect(stockValue()).toBe('= 209 000 ₽ · ▲ 5,4%')
    await press('Свернуть акцию')
    expect(textOf(button(/Новая акция/))).toContain('209 000 ₽')
    await press(/Новая акция/)
    expect(stockName().value).toBe('Новая акция')
    expect(editor().getAllByText('209 000 ₽')).toHaveLength(2)
  })

  it('в одном кошельке показывает каждую цену в её валюте и общий результат в динарах', async () => {
    const pair = [{ ...positions[0] }, { ...positions[1], currency: 'USD' }]
    render(<Harness initial={{ ...updated, positions: pair }}/>)
    await press(/Брокер/)
    expect(textOf(button(/Акция A/))).toContain('100 шт. × 1 840 ₽184 000 ₽')
    expect(textOf(button(/Акция B/))).toContain('40 шт. × 2 410 $96 400 $')
    expect(hintLines(screen.getByRole('status'))).toEqual(['Всего ≈ 10 653 444 RSD', '▼ ≈ 81 397 RSD с 12 февраля'])
    await press(/Акция B/)
    expect(editor().queryByRole('button', { name: 'Валюта' })).toBeNull()
    expect(stockValue()).toBe('= 96 400 $ · ▼ 0,8%')
  })

  it('переименовывает кошелёк с акциями в «Деньгах» без записи суммы', async () => {
    const cash = vi.spyOn(workspaceApi, 'putPlaceAmount')
    const rename = vi.spyOn(workspaceApi, 'saveStocks').mockResolvedValue(reply({ ...broker, name: 'Брокерский счёт', version: 2 }))
    render(<Harness initial={data}/>)
    await press(/Брокер/)
    await waitFor(() => expect(document.activeElement).toBe(button('Закрыть')))
    expect(input('Название').value).toBe('Брокер')
    fill('Название', '   ')
    expect(button('Сохранить').disabled).toBe(true)
    fill('Название', ' Брокерский счёт ')
    await press('Сохранить')
    expect(rename).toHaveBeenCalledWith('workspace-a', broker.id, { day: today, positions: [], name: 'Брокерский счёт', version: 1 }, signal)
    expect(cash).not.toHaveBeenCalled()
    expect(textOf(row('Брокерский счёт'))).toContain('432 7483 дня назад')
  })

  it('при конфликте названия кошелька с акциями оставляет название для повтора и не записывает сумму', async () => {
    const cash = vi.spyOn(workspaceApi, 'putPlaceAmount').mockImplementation(written)
    const rename = vi.spyOn(workspaceApi, 'saveStocks')
      .mockRejectedValueOnce(conflict({ ...broker, name: 'Вложения', version: 2 }))
      .mockResolvedValueOnce(reply({ ...broker, name: 'Портфель', version: 3 }))
    render(<Harness initial={data}/>)
    await press(/Брокер/)
    fill('Название', 'Портфель')
    await press('Сохранить')
    expect(textOf(screen.getByRole('alert'))).toMatch(/^Название уже меняли на другом устройстве, сейчас — «Вложения»/)
    expect(textOf(row('Вложения'))).toContain('432 7483 дня назад')
    expect(input('Название').value).toBe('Портфель')
    await press('Сохранить')
    expect(rename).toHaveBeenLastCalledWith('workspace-a', broker.id, { day: today, positions: [], name: 'Портфель', version: 2 }, signal)
    expect(cash).not.toHaveBeenCalled()
    expect(textOf(row('Портфель'))).toContain('432 7483 дня назад')
  })

  it('пересчитывает итог по черновику без записи до общего сохранения, докупка не даёт роста', async () => {
    const day = { ...newPrices[0], sharesE6: 110_000_000 }
    const send = vi.spyOn(workspaceApi, 'saveStocks').mockResolvedValue(reply(broker, [...oldPrices, day]))
    render(<Harness initial={data}/>)
    await press(/Брокер/)
    await press(/Акция A/)
    fill('Цена за штуку', '')
    expect(stockValue()).toBe('')
    expect(button('Сохранить').disabled).toBe(true)
    fill('Цена за штуку', '1840')
    expect(stockValue()).toBe('= 184 000 ₽ · ▲ 2,1%')
    expect(hint()).toBe('Всего ≈ 437 751 RSD ▲ ≈ 5 003 RSD с 12 февраля')
    await press(/Фонд C/)
    expect(textOf(button(/Акция A/))).toContain('1 840 ₽')
    await press(/Акция A/)
    expect(plain(input('Цена за штуку').value)).toBe('1 840')
    fill('Сколько штук', '110')
    expect(hint()).toBe('Всего ≈ 461 975 RSD ▲ ≈ 5 003 RSD с 12 февраля')
    expect(textOf(row('Брокер'))).toContain('432 748')
    expect(send).not.toHaveBeenCalled()
    await press('Сохранить')
    expect(send).toHaveBeenCalledWith('workspace-a', broker.id, { day: today, positions: [{ id: 'a', shares: '110', price: '1840' }] }, signal)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(textOf(row('Брокер'))).toBe('Брокер461 975сегодня')
  })

  it('сохраняет название при выборе типа и разделяет валюту, монеты и акции', async () => {
    render(<Harness initial={workspace({ placeCoins: [{ code: 'BTC', name: 'Bitcoin' }, { code: 'ADA', name: 'Cardano' }] })}/>)
    await press('Добавить кошелёк')
    const types = within(screen.getByRole('group', { name: 'Тип кошелька' }))
    expect(types.getAllByRole('button').map(textOf)).toEqual(['Валюта', 'Крипта', 'Акции'])
    expect(textOf(types.getByRole('button', { pressed: true }))).toBe('Валюта')
    fill('Название', 'Запас')
    fill('Сколько сейчас', '200')
    expect(hint()).toBe('')
    const checkFiatPicker = () => {
      fireEvent.click(screen.getByLabelText('Валюта'))
      const picker = within(screen.getByRole('dialog', { name: 'Валюта' }))
      expect(picker.queryByText('Крипта')).toBeNull()
      expect(picker.queryByText('BTC')).toBeNull()
      fireEvent.click(picker.getByRole('button', { name: 'Другая валюта…' }))
      fireEvent.change(picker.getByLabelText('Поиск валюты'), { target: { value: 'ADA' } })
      expect(picker.getByText(/валют не найдено/)).toBeTruthy()
      fireEvent.click(picker.getByRole('button', { name: 'Закрыть' }))
    }
    checkFiatPicker()
    await press('Акции')
    expectStocksOnly()
    await press(/Акция или фонд/)
    checkFiatPicker()
    await press('Свернуть акцию')
    expect(input('Название').value).toBe('Запас')
    await press('Крипта')
    expect(input('Название').value).toBe('Запас')
    expect(input('Сколько монет').value).toBe('')
    expect(button('Добавить').disabled).toBe(true)
    fill('Сколько монет', '0,12')
    await press('Валюта')
    expect(input('Сколько сейчас').value).toBe('200')
    expect(input('Название').value).toBe('Запас')
  })

  it('фокусирует название, разрешает перевыбрать валюту черновика и подставляет последнюю в этом кошельке', async () => {
    render(<Harness initial={data}/>)
    await press('Добавить кошелёк')
    await waitFor(() => expect(document.activeElement).toBe(input('Название')))
    fill('Название', 'Фонды')
    await press('Акции')
    await press('＋ Акция или фонд')
    expect(document.activeElement).toBe(stockName())
    expect(stockName().value).toBe('')
    expect(editor().getByText('—')).toBeTruthy()
    expect(textOf(editor().getByLabelText('Валюта'))).toBe('RSD')
    expect(stockValue()).toBe('')
    expect(button('Добавить').disabled).toBe(true)
    renameStock('Пай')
    fill('Сколько штук', '2')
    fill('Цена за штуку', '50')
    await choose('EUR')
    expect(stockValue()).toBe('= 100 €')
    expect(editor().getAllByText('100 €')).toHaveLength(2)
    await press('Свернуть акцию')
    await press(/^Пай/)
    await choose('RUB')
    expect(stockValue()).toBe('= 100 ₽')
    await press('＋ Акция или фонд')
    expect(textOf(editor().getByLabelText('Валюта'))).toBe('₽')
    await choose('USD')
    renameStock('Фонд')
    fill('Сколько штук', '3')
    fill('Цена за штуку', '20')
    expect(stockValue()).toBe('= 60 $')
    expect(hint()).toBe('Всего ≈ 6 612 RSD')
    await press('＋ Акция или фонд')
    expect(textOf(editor().getByLabelText('Валюта'))).toBe('$')
    await press('Закрыть')
    await press('Выйти')
    await press(/Брокер/)
    await press('＋ Акция или фонд')
    expect(textOf(editor().getByLabelText('Валюта'))).toBe('₽')
  })

  it('спрашивает при выходе с недописанной акцией, отмена оставляет несколько правок', async () => {
    render(<Harness initial={data}/>)
    await press(/Брокер/)
    const form = screen.getByRole('dialog')
    await press('＋ Акция или фонд')
    renameStock('Пай')
    await press('Закрыть')
    expect(screen.getByRole('alertdialog', { name: 'Выйти без сохранения?' })).toBe(form)
    expect(document.querySelectorAll('.sheet-backdrop')).toHaveLength(1)
    await press('Отмена')
    expect(stockName().value).toBe('Пай')
    await press(/Акция A/)
    fill('Цена за штуку', '12')
    fireEvent.mouseDown(form.parentElement!)
    expect(screen.getByRole('alertdialog')).toBe(form)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(input('Цена за штуку').value).toBe('12')
    expect(button(/^Пай/)).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    await press('Выйти')
    expect(form.isConnected).toBe(false)
  })

  it('после отмены собственных изменений выходит сразу', async () => {
    render(<Harness initial={data}/>)
    await press(/Брокер/)
    await press(/Акция A/)
    const before = input('Цена за штуку').value
    fill('Цена за штуку', '2')
    fill('Цена за штуку', before)
    await press('Закрыть')
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('первая акция раскрывается вместе с рамкой, следующая в том же списке', async () => {
    render(<Harness initial={workspace()}/>)
    await press('Добавить кошелёк')
    await press('Акции')
    expect(document.querySelector('.stock-group')).toBeNull()
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    vi.stubGlobal('requestAnimationFrame', () => 1)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, 0, 300, this.matches('.stock-group') ? 227 : 200)
    })
    await press('＋ Акция или фонд')
    const group = document.querySelector<HTMLElement>('.stock-group')
    expect(group?.style.height).toBe('0px')
    expect(group?.querySelector<HTMLElement>('.stock-slot')?.style.height).toBe('')
    expect(group?.querySelector('.stocks > .stock-slot input.stock-name')).toBe(stockName())
    expect(group?.nextElementSibling).toBe(button('＋ Акция или фонд'))
    await press('＋ Акция или фонд')
    expect(group?.querySelectorAll('.stock-slot')).toHaveLength(2)
  })

  it('помечает удаление, возвращает введённое и хранит строки при переключении типа до закрытия', async () => {
    const send = vi.fn()
    vi.stubGlobal('fetch', send)
    render(<Harness initial={workspace()}/>)
    await press('Добавить кошелёк')
    fill('Название', 'Портфель')
    await press('Акции')
    await addDraft('Фонд', '10', '500', 'RUB')
    await addDraft('Пай', '2', '50')
    expect(hint()).toBe('Всего ≈ 6 714 RSD')
    await press(/^Фонд/)
    renameStock('Акция')
    fill('Сколько штук', '20')
    fill('Цена за штуку', '250')
    await press('Убрать акцию')
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.getByText(/Акция убрана/)).toBeTruthy()
    expect(hint()).toBe('Всего ≈ 132 RSD')
    await press('Вернуть')
    expect(textOf(button(/^Акция/))).toContain('20 шт. × 250 ₽')
    await press(/^Пай/)
    await press('Убрать акцию')
    await press('Крипта')
    expect(screen.queryByText('Акция')).toBeNull()
    await press('Акции')
    expect(input('Название').value).toBe('Портфель')
    expect(textOf(button(/^Акция/))).toContain('20 шт. × 250 ₽')
    expectStocksOnly()
    expect(hint()).toBe('Всего ≈ 6 583 RSD')
    await press('Закрыть')
    await press('Выйти')
    await press('Добавить кошелёк')
    await press('Акции')
    expect(screen.queryByText('Акция')).toBeNull()
    expect(send).not.toHaveBeenCalled()
  })

  it('после таймаута оставляет новую акцию на месте, повторяет только по нажатию с теми же id', async () => {
    vi.useRealTimers()
    vi.useFakeTimers()
    setClock(MORNING)
    const send = vi.fn<typeof fetch>().mockImplementation(() => new Promise(() => {}))
    vi.stubGlobal('fetch', send)
    render(<Harness initial={data}/>)
    await press(/Брокер/)
    await addDraft('Фонд', '10', '500', 'RUB')
    await press('Сохранить')
    await act(async () => vi.advanceTimersByTimeAsync(16_000))
    expect(textOf(screen.getByRole('alert'))).toContain('Нет ответа')
    const hint = screen.getByRole('alert').parentElement!
    expect(hint.matches('.stock-fields > .place-hint.wallet')).toBe(true)
    expect(textOf(hint.querySelector('[aria-hidden="true"]')!)).toContain('Всего')
    expect(button('Сохранить').previousElementSibling?.matches('.sheet-body')).toBe(true)
    expect(stockName().value).toBe('Фонд')
    expect(input('Цена за штуку').value).toBe('500')
    expect(button('Сохранить').disabled).toBe(false)
    expect(send).toHaveBeenCalledTimes(1)
    await press('Сохранить')
    expect(send.mock.calls[1]![1]?.body).toBe(send.mock.calls[0]![1]?.body)
    expect(send.mock.calls[1]![1]?.signal?.aborted).toBe(false)
  })

  it('отправляет кошелёк со всеми акциями одним запросом, повторяет с теми же id и сразу показывает ответ на карточке', async () => {
    const send = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError('Load failed'))
    vi.stubGlobal('fetch', send)
    render(<Harness initial={data}/>)
    await press('Добавить кошелёк')
    fill('Название', 'Портфель')
    await press('Акции')
    await addDraft('Фонд', '10', '500', 'RUB')
    await addDraft('Пай', '0,123456', '1,2345')
    expect(hint()).toBe('Всего ≈ 6 583 RSD')
    expect(send).not.toHaveBeenCalled()
    await press('Добавить')
    expect(textOf(screen.getByRole('alert'))).toContain('Не удалось добавить кошелёк')
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith('/api/workspaces/workspace-a/places', expect.objectContaining({ method: 'POST' }))
    const body = JSON.parse(String(send.mock.calls[0][1]?.body))
    expect(body).toEqual({
      id: expect.any(String), name: 'Портфель', currency: 'RSD', day: today, kind: 'shares',
      positions: [
        { id: expect.any(String), name: 'Фонд', currency: 'RUB', shares: '10', price: '500' },
        { id: expect.any(String), name: 'Пай', currency: 'RUB', shares: '0.123456', price: '1.2345' },
      ],
    })
    const [fund, unit] = body.positions
    expect(fund.id).not.toBe(unit.id)
    // Между попытками второй участник обновил цену. Карточка берёт её из ответа.
    send.mockResolvedValueOnce(Response.json({
      place: { ...broker, id: body.id, name: body.name },
      amount: amount(body.id, today, 0),
      positions: [fund, unit].map(({ id, name }, index) => ({ ...positions[index], placeId: body.id, id, name, createdDay: today })),
      positionDays: [
        { positionId: fund.id, day: today, sharesE6: 10_000_000, priceE4: 510_0000 },
        { positionId: unit.id, day: today, sharesE6: 123456, priceE4: 12345 },
      ],
    }))
    await press('Добавить')
    expect(send).toHaveBeenCalledTimes(2)
    expect(JSON.parse(String(send.mock.calls[1][1]?.body))).toEqual(body)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(textOf(row('Портфель'))).toBe('Портфель6 715сегодня')
    expect(textOf(row('Брокер'))).toContain('432 748')
    await press(/^Портфель/)
    expect(textOf(button(/^Фонд/))).toContain('10 шт. × 510 ₽')
    expect(textOf(button(/^Пай/))).toContain('0,123456 шт. × 1,2345 ₽')
  })

  it('округляет сумму черновика один раз и не отправляет его при выборе другого типа', async () => {
    const create = vi.spyOn(workspaceApi, 'createPlace').mockImplementation(async (_, item) => created(
      place(item.id, item.name, item.currency, 4), amount(item.id, item.day, 1),
    ))
    render(<Harness initial={workspace()}/>)
    await press('Добавить кошелёк')
    fill('Название', 'Запас')
    await press('Акции')
    await addDraft('Пай A', '1', '0,005')
    await addDraft('Пай B', '1', '0,005')
    expect(hint()).toBe('Всего ≈ 0,01 RSD')
    await press('Свернуть акцию')
    await press('Валюта')
    fill('Сколько сейчас', '1')
    await press('Добавить')
    expect(create.mock.calls[0][1]).toEqual({ id: expect.any(String), name: 'Запас', currency: 'RSD', amountMinor: 100, day: today })
  })

  it('создаёт пустой кошелёк без суммы, после удаления последнего фонда в нём снова ноль', async () => {
    const create = vi.spyOn(workspaceApi, 'createPlace').mockImplementation(async (_, item) => created(
      { ...broker, id: item.id, name: item.name, currency: item.currency, kind: item.kind! },
      { placeId: item.id, day: item.day, amountMinor: 0, scale: 2 },
    ))
    render(<Harness initial={workspace()}/>)
    await press('Добавить кошелёк')
    fill('Название', 'Портфель')
    await press('Акции')
    expect(hint()).toBe('')
    expectStocksOnly()
    await press('Добавить')
    expect(create).toHaveBeenCalledWith('workspace-a', { id: expect.any(String), name: 'Портфель', kind: 'shares', currency: 'RSD', day: today, positions: [] }, signal)
    expect(screen.queryByRole('dialog')).toBeNull()
    await press(/^Портфель/)
    expect(screen.getByRole('dialog', { name: 'Портфель' })).toBeTruthy()
    expect(screen.queryByRole('group', { name: 'Тип кошелька' })).toBeNull()
    expectStocksOnly()
    expect(hint()).toBe('Всего ≈ 0 RSD')
    await addDraft('Фонд', '10', '500', 'RUB')
    expect(hint()).toBe('Всего ≈ 6 583 RSD')
    await press('Убрать акцию')
    expect(hint()).toBe('Всего ≈ 0 RSD')
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await press('Сохранить')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('сохраняет вместе название, ноль штук, новую и убранную акции, после ошибки повторяет один PUT', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ error: { code: 'INTERNAL', message: 'Internal server error' } }, { status: 500 }))
    vi.stubGlobal('fetch', send)
    render(<Harness initial={data}/>)
    await press(/Брокер/)
    fill('Название', 'Счёт')
    await press(/Акция A/)
    renameStock('Акция')
    fill('Сколько штук', '0')
    fill('Цена за штуку', '1840')
    await press(/Фонд C/)
    await press('Убрать акцию')
    expect(screen.getByText(/Фонд C убрана/)).toBeTruthy()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await press('Вернуть')
    await press(/Фонд C/)
    await press('Убрать акцию')
    await addDraft('Пай', '0,1234567', '1,23456', 'EUR')
    expect(stockValue()).toBe('= 0,15 €')
    expect(send).not.toHaveBeenCalled()
    await press('Сохранить')
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith('/api/workspaces/workspace-a/places/broker', expect.objectContaining({ method: 'PUT' }))
    const inputBody = JSON.parse(String(send.mock.calls[0][1]?.body))
    expect(inputBody).toEqual({ version: 1, name: 'Счёт', day: today, positions: [
      { id: 'a', name: 'Акция', version: 1, shares: '0', price: '1840' }, { id: 'c', removed: true },
      { id: expect.any(String), name: 'Пай', currency: 'EUR', shares: '0.123456', price: '1.2345' },
    ] })
    expect(textOf(screen.getByRole('alert'))).toContain('Сервер временно недоступен')
    expect(textOf(row('Брокер'))).toContain('432 748')
    expect(stockName().value).toBe('Пай')
    expect(input('Цена за штуку').value).toBe('1,2345')
    expect(screen.getByText(/Фонд C убрана/)).toBeTruthy()
    await press(/^Акция\s*0/)
    expect(plain(input('Цена за штуку').value)).toBe('1 840')
    const fund = { ...positions[0], id: inputBody.positions[2].id, name: 'Пай', currency: 'EUR', createdDay: today }
    send.mockResolvedValueOnce(Response.json({
      place: { ...broker, version: 2, name: 'Счёт' },
      positions: [{ ...positions[0], version: 2, name: 'Акция' }, positions[1],
        { ...positions[2], archivedAt: MORNING.toISOString(), archivedDay: today }, fund],
      positionDays: [...oldPrices, { ...newPrices[0], sharesE6: 0 }, { day: today, positionId: fund.id, sharesE6: 123456, priceE4: 12345 }],
    }))
    await press('Сохранить')
    expect(send).toHaveBeenCalledTimes(2)
    expect(JSON.parse(String(send.mock.calls[1][1]?.body))).toEqual(inputBody)
    expect(screen.queryByRole('dialog')).toBeNull()
    await press(/^Счёт/)
    expect(screen.queryByText('Фонд C')).toBeNull()
    expect(textOf(button(/^Пай/))).toContain('0,123456 шт. × 1,2345 €')
    expect(textOf(button(/^Акция\s*0/))).toContain('0 шт. × 1 840 ₽')
    expect(screen.getAllByRole('button', { name: /^Пай/ })).toHaveLength(1)
  })

  it('сохраняет название акции по показанной версии и не перезаписывает остальные цены', async () => {
    const newer = { ...positions[0], version: 2, name: 'Другое' }
    const save = vi.spyOn(workspaceApi, 'saveStocks')
      .mockRejectedValueOnce(new workspaceApi.WorkspaceApiError(409, 'VERSION_CONFLICT', 'Конфликт', { position: newer }))
      .mockResolvedValueOnce(answered({ place: broker, positions: [{ ...newer, name: 'Наше', version: 3 }], positionDays: oldPrices }))
    render(<Harness initial={data}/>)
    await press(/Брокер/)
    await press(/Акция A/)
    renameStock('Наше')
    await press('Сохранить')
    expect(textOf(screen.getByRole('alert'))).toContain('Другое')
    expect(stockName().value).toBe('Наше')
    await press('Сохранить')
    expect(save).toHaveBeenLastCalledWith('workspace-a', broker.id,
      { day: today, positions: [{ id: 'a', name: 'Наше', version: 2 }] }, signal)
  })

  it('без сети показывает акции и не даёт записывать изменения', async () => {
    render(<Harness initial={updated} online={false}/>)
    await press(/Брокер/)
    const message = screen.getByText('Кошельки можно менять только при подключении к сети.')
    expect(message.closest('.stock-fields > .place-hint.wallet')).toBeTruthy()
    expect(textOf(message.parentElement!.querySelector('[aria-hidden="true"]')!)).toContain('436 948 RSD')
    expect(button(/Акция или фонд/).disabled).toBe(true)
    expect(button('Сохранить').disabled).toBe(true)
    await press(/Акция B/)
    expect(stockValue()).toContain('▼ 0,8%')
    expect(button('Сохранить').disabled).toBe(true)
    expect(button('Убрать акцию').disabled).toBe(true)
  })
})
