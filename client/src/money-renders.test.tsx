// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { flushSync } from 'react-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AnalyticsBlocksEditor, AnalyticsView } from './screens/Analytics'
import { MoneyCard } from './screens/Money'
import { screenBlocks } from './screen-blocks'
import * as workspaceApi from './workspace-api'
import type { Place, PlaceAmount, WorkspaceBootstrap } from './types'

// Intl ставит между разрядами неразрывный пробел; тексты сравниваем с обычным.
const plain = (text: string | null | undefined) => (text ?? '').replace(/[  ]/g, ' ').replace(/\s+/g, ' ').trim()
const textOf = (element: Element) => plain(element.textContent)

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

// Карточка с настоящим состоянием пространства: что вернул сервер, сразу видно на ней. refresh — новый снимок
// пространства, как после возврата приложения на передний план. serverPlaces — места и суммы, которые сервер отдаст,
// когда карточка попросит свежие места (после 409 и узнанного повтора создания): undefined — то же, что на телефоне,
// null — свежие места не пришли. checkDay — просьба карточки сверить календарь.
let refresh: (data: WorkspaceBootstrap) => void = () => {}
let serverPlaces: Pick<WorkspaceBootstrap, 'places' | 'placeAmounts'> | null | undefined
const checkDay = vi.fn()
function Harness({ initial, online = true }: { initial: WorkspaceBootstrap; online?: boolean }) {
  const [bootstrap, setBootstrap] = useState(initial)
  refresh = (data) => act(() => setBootstrap(data))
  const refreshPlaces = async () => {
    if (serverPlaces === null) return false
    const fresh = serverPlaces
    if (fresh) flushSync(() => setBootstrap((data) => ({ ...data, ...fresh })))
    return true
  }
  return <div className="analytics-cards"><MoneyCard workspaceId="workspace-a" bootstrap={bootstrap} setBootstrap={setBootstrap} online={online} today={today} refreshPlaces={refreshPlaces} checkDay={checkDay}/></div>
}
/** У сервера — места примера и ещё это место с суммой. */
const serverHas = (saved: { place: Place; amount: PlaceAmount | null }, extra: PlaceAmount[] = []) => {
  serverPlaces = { places: [...PLACES, saved.place], placeAmounts: [...AMOUNTS, ...extra, ...(saved.amount ? [saved.amount] : [])] }
}
const waitLine = (sheet: HTMLElement) => within(sheet).queryByText('Смотрим, что уже сохранено…')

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
  serverPlaces = undefined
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
    expect((screen.getByRole('button', { name: 'Добавить место' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('waits empty with a way to add the first place', () => {
    render(<Harness initial={workspace({ places: [], placeAmounts: [] })}/>)
    expect(screen.getByText('Где сколько лежит: карты, наличные, крипта, брокер')).toBeTruthy()
    expect(screen.getByText('Добавьте места и обновляйте суммы, когда захотите. Траты их не трогают.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Добавить первое место' })).toBeTruthy()
    expect(card().querySelector('.money-total')).toBeNull()
  })

  it('reads an old cache without places as an empty card', () => {
    const { places: _places, placeAmounts: _amounts, ...old } = workspace()
    render(<Harness initial={old}/>)
    expect(screen.getByRole('button', { name: 'Добавить первое место' })).toBeTruthy()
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
  it('opens on a tap with the amount in focus, the growth since last time and «Раньше»', async () => {
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Т-Банк'))
    const sheet = screen.getByRole('dialog', { name: 'Т-Банк' })
    const field = within(sheet).getByLabelText('Сколько сейчас') as HTMLInputElement
    expect(plain(field.value)).toBe('44 960')
    await waitFor(() => expect(document.activeElement).toBe(field))
    // Пока сумма та же, что 6 февраля, сравнивать не с чем.
    expect(textOf(within(sheet).getByRole('status'))).toBe('≈ 59 192 RSD по курсу на сегодня.')
    fireEvent.change(field, { target: { value: '52300' } })
    expect(plain(field.value)).toBe('52 300')
    expect(textOf(within(sheet).getByRole('status'))).toBe('≈ 68 855 RSD по курсу на сегодня · ▲ 7 340 ₽ с 6 февраля')
    const history = within(sheet).getByRole('group', { name: 'Раньше' })
    expect([...history.querySelectorAll('.place-history-row')].map(textOf)).toEqual([
      '6 февраля44 960 ₽▼ 6 040',
      '25 января51 000 ₽▲ 8 500',
      '15 января42 500 ₽',
    ])
    // ▼ — нейтральный, не красный.
    expect(history.querySelector('.money-down')).toBeTruthy()
    expect((within(sheet).getByLabelText('Название') as HTMLInputElement).value).toBe('Т-Банк')
    expect(within(sheet).queryByText(/акциям/)).toBeNull()
  })

  it('saves the new amount on today, and the card shows it at once', async () => {
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockResolvedValue({ placeId: 'tbank', day: today, amountMinor: 5_230_000, scale: 2 })
    const rename = vi.spyOn(workspaceApi, 'updatePlace')
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Т-Банк'))
    const sheet = screen.getByRole('dialog', { name: 'Т-Банк' })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '52300' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenCalledWith('workspace-a', 'tbank', today, 5_230_000)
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
    expect(rename).toHaveBeenCalledWith('workspace-a', 'broker', { name: 'Брокерский счёт', version: 1 })
    expect(put).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(textOf(row('Брокерский счёт'))).toBe('Брокерский счёт432 748328 700 ₽ · 3 дня назад')
  })

  it('confirms an unchanged amount only when the person touched it: it lands on today', async () => {
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockResolvedValue({ placeId: 'cash', day: today, amountMinor: 80_000, scale: 2 })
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
    expect(put).toHaveBeenCalledWith('workspace-a', 'cash', today, 80_000)
    expect(textOf(row('Наличные'))).toBe('Наличные94 096800 € · сегодня')
  })

  /*
   * Ревью, блокер 1: вчера на месте была одна сумма, Женя сегодня записал новую и переименовал место, а у Саши шторка
   * открыта со вчерашними данными. Саша меняет только название — его сохранение не должно тронуть сумму Жени.
   */
  it('keeps the other member’s fresh amount: a rename alone never sends the amount, and a version conflict stops it', async () => {
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount')
    const rename = vi.spyOn(workspaceApi, 'updatePlace').mockRejectedValue(new workspaceApi.WorkspaceApiError(409, 'VERSION_CONFLICT', 'Данные на сервере уже изменились. Обновите экран и повторите действие.', { current: { ...PLACES[2]!, name: 'Кошелёк', version: 2 } }))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Наличные'))
    const sheet = screen.getByRole('dialog', { name: 'Наличные' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(rename).toHaveBeenCalledWith('workspace-a', 'cash', { name: 'Копилка', version: 1 })
    expect(put).not.toHaveBeenCalled()
    const alert = within(sheet).getByRole('alert')
    expect(alert.textContent).toBe('Название уже меняли на другом устройстве, сейчас — «Кошелёк». «Сохранить» ещё раз оставит ваше.')
    // Конфликт — «посмотрите и повторите», цветом ожидания, а не общей красной ошибкой.
    expect(alert.className).toBe('place-error')
    expect(row('Кошелёк')).toBeTruthy()
    // Свежие места пришли — шторка их больше не ждёт.
    expect(waitLine(sheet)).toBeNull()
    expect((within(sheet).getByLabelText('Название') as HTMLInputElement).value).toBe('Копилка')

    // Второе нажатие оставляет своё — уже поверх новой версии.
    rename.mockResolvedValue({ ...PLACES[2]!, name: 'Копилка', version: 3 })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(rename).toHaveBeenLastCalledWith('workspace-a', 'cash', { name: 'Копилка', version: 2 })
    expect(put).not.toHaveBeenCalled()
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

  it('keeps what the person typed when fresh data comes, and says the amount moved before writing over it', async () => {
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockResolvedValue({ placeId: 'cash', day: today, amountMinor: 85_000, scale: 2 })
    const rename = vi.spyOn(workspaceApi, 'updatePlace')
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Наличные'))
    fireEvent.change(within(screen.getByRole('dialog', { name: 'Наличные' })).getByLabelText('Сколько сейчас'), { target: { value: '850' } })
    refresh(workspace({ places: PLACES.map((item) => item.id === 'cash' ? { ...item, name: 'Кошелёк', version: 2 } : item), placeAmounts: [...AMOUNTS, amount('cash', today, 900)] }))
    const sheet = screen.getByRole('dialog', { name: 'Кошелёк' })
    expect(plain((within(sheet).getByLabelText('Сколько сейчас') as HTMLInputElement).value)).toBe('850')
    expect((within(sheet).getByLabelText('Название') as HTMLInputElement).value).toBe('Кошелёк')

    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).not.toHaveBeenCalled()
    expect(plain(within(sheet).getByRole('alert').textContent)).toBe('Сумму уже обновили на другом устройстве: 900 €. «Сохранить» ещё раз запишет вашу.')
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenCalledWith('workspace-a', 'cash', today, 85_000)
    expect(rename).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('renames first and writes the amount only after the version check passed', async () => {
    const calls: string[] = []
    vi.spyOn(workspaceApi, 'updatePlace').mockImplementation(async () => { calls.push('PATCH'); return { ...PLACES[1]!, name: 'Т-Банк Black', version: 2 } })
    vi.spyOn(workspaceApi, 'putPlaceAmount').mockImplementation(async (_workspace, placeId, day, amountMinor) => { calls.push('PUT'); return { placeId, day, amountMinor, scale: 2 } })
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Т-Банк'))
    const sheet = screen.getByRole('dialog', { name: 'Т-Банк' })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '52300' } })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Т-Банк Black' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(calls).toEqual(['PATCH', 'PUT'])
    expect(textOf(row('Т-Банк Black'))).toBe('Т-Банк Black68 85552 300 ₽ · сегодня')
  })

  /*
   * Ревью круга 2, блокер 2: пока шёл ответ на переименование, пришли свежие данные — Женя записал свою сумму. После
   * ответа шторка сверяет начало правки суммы с тем, что стало, и чужую сумму не перезаписывает.
   */
  it('checks the amount again after the rename answer and does not write over a fresh amount that came meanwhile', async () => {
    const answer = deferred<Place>()
    const rename = vi.spyOn(workspaceApi, 'updatePlace').mockReturnValue(answer.promise)
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockImplementation(async (_workspace, placeId, day, amountMinor) => ({ placeId, day, amountMinor, scale: 2 }))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Карта в динарах'))
    const sheet = screen.getByRole('dialog', { name: 'Карта в динарах' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Общая карта' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '200000' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))
    expect(rename).toHaveBeenCalledWith('workspace-a', 'card', { name: 'Общая карта', version: 1 })
    // Свежий снимок: переименование уже на сервере, и Женя записал 190 000.
    const renamed = { ...PLACES[0]!, name: 'Общая карта', version: 2 }
    refresh(workspace({ places: PLACES.map((item) => item.id === 'card' ? renamed : item), placeAmounts: [...AMOUNTS, amount('card', today, 190_000)] }))
    await answer.resolve(renamed)

    expect(put).not.toHaveBeenCalled()
    const alert = within(screen.getByRole('dialog', { name: 'Общая карта' })).getByRole('alert')
    expect(plain(alert.textContent)).toBe('Название сохранено. Сумму уже обновили на другом устройстве: 190 000 RSD. «Сохранить» ещё раз запишет вашу.')
    expect(textOf(row('Общая карта'))).toBe('Общая карта190 000сегодня')
    // Повторное «Сохранить» — решение человека: теперь только сумма.
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: 'Общая карта' })).getByRole('button', { name: 'Сохранить' })) })
    expect(rename).toHaveBeenCalledTimes(1)
    expect(put).toHaveBeenCalledWith('workspace-a', 'card', today, 20_000_000)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('does not bring back a place deleted while the rename answer was on its way, and sends no amount for it', async () => {
    const answer = deferred<Place>()
    vi.spyOn(workspaceApi, 'updatePlace').mockReturnValue(answer.promise)
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount')
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Брокер'))
    const sheet = screen.getByRole('dialog', { name: 'Брокер' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Брокерский счёт' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '330000' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))
    refresh(workspace({ places: PLACES.filter((item) => item.id !== 'broker'), placeAmounts: AMOUNTS.filter((item) => item.placeId !== 'broker') }))
    expect(within(sheet).getByRole('alert').textContent).toBe('Место уже удалено.')
    await answer.resolve({ ...PLACES[3]!, name: 'Брокерский счёт', version: 2 })

    expect(put).not.toHaveBeenCalled()
    expect(within(screen.getByRole('dialog', { name: 'Брокер' })).getByRole('alert').textContent).toBe('Место уже удалено.')
    expect(screen.queryByText('Брокерский счёт', { selector: '.money-place > span' })).toBeNull()
    // 182 300 + 59 192 + 94 096 — без брокера и без пустого места на нуле.
    expect(textOf(card().querySelector('.money-total')!)).toBe('335 588 RSD')
  })

  // Ревью круга 2, замечание 8: Женя переименовал место и вернул прежнее название, версия ушла вперёд.
  it('remembers the version the rename started from: a rename back and forth elsewhere is a conflict, not a silent write', async () => {
    const rename = vi.spyOn(workspaceApi, 'updatePlace').mockImplementation(async (_workspace, _id, update) => ({ ...PLACES[1]!, name: update.name!, version: update.version + 1 }))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Т-Банк'))
    const sheet = screen.getByRole('dialog', { name: 'Т-Банк' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Т-Банк Black' } })
    refresh(workspace({ places: PLACES.map((item) => item.id === 'tbank' ? { ...item, version: 3 } : item) }))
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(rename).not.toHaveBeenCalled()
    expect(within(sheet).getByRole('alert').textContent).toBe('Название уже меняли на другом устройстве, сейчас — «Т-Банк». «Сохранить» ещё раз оставит ваше.')
    expect((within(sheet).getByLabelText('Название') as HTMLInputElement).value).toBe('Т-Банк Black')

    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(rename).toHaveBeenCalledWith('workspace-a', 'tbank', { name: 'Т-Банк Black', version: 3 })
    expect(row('Т-Банк Black')).toBeTruthy()
  })

  it('sends the version the rename started from, so the server stops a rename back and forth the phone has not seen yet', async () => {
    const rename = vi.spyOn(workspaceApi, 'updatePlace').mockRejectedValueOnce(conflict({ ...PLACES[1]!, version: 3 }))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Т-Банк'))
    const sheet = screen.getByRole('dialog', { name: 'Т-Банк' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Т-Банк Black' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(rename).toHaveBeenCalledWith('workspace-a', 'tbank', { name: 'Т-Банк Black', version: 1 })
    expect(within(sheet).getByRole('alert').textContent).toBe('Название уже меняли на другом устройстве, сейчас — «Т-Банк». «Сохранить» ещё раз оставит ваше.')
  })

  /*
   * Ревью круга 2, замечание 8, и круга 3, блокер 1: Женя выбрал то же новое название и записал свою сумму, а телефон
   * Саши её ещё не видел. После 409 шторка ждёт свежие места и сверяет сумму уже с ними.
   */
  it('stops the amount when the server says the place changed even to the same name, and checks it against fresh places', async () => {
    vi.spyOn(workspaceApi, 'updatePlace').mockRejectedValueOnce(conflict({ ...PLACES[2]!, name: 'Копилка', version: 2 }))
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockImplementation(async (_workspace, placeId, day, amountMinor) => ({ placeId, day, amountMinor, scale: 2 }))
    serverPlaces = { places: PLACES.map((item) => item.id === 'cash' ? { ...item, name: 'Копилка', version: 2 } : item), placeAmounts: [...AMOUNTS, amount('cash', today, 900)] }
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Наличные'))
    const sheet = screen.getByRole('dialog', { name: 'Наличные' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '850' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).not.toHaveBeenCalled()
    const placeSheet = screen.getByRole('dialog', { name: 'Копилка' })
    expect(plain(within(placeSheet).getByRole('alert').textContent)).toBe('Место уже назвали так же. Сумму уже обновили на другом устройстве: 900 €. «Сохранить» ещё раз запишет вашу.')
    expect(textOf(row('Копилка'))).toBe('Копилка105 858900 € · сегодня')
    expect(plain((within(placeSheet).getByLabelText('Сколько сейчас') as HTMLInputElement).value)).toBe('850')
    await act(async () => { fireEvent.click(within(placeSheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenCalledWith('workspace-a', 'cash', today, 85_000)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('writes the amount at once when the place got the same name elsewhere and fresh places show nobody touched the amount', async () => {
    vi.spyOn(workspaceApi, 'updatePlace').mockRejectedValueOnce(conflict({ ...PLACES[2]!, name: 'Копилка', version: 2 }))
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockImplementation(async (_workspace, placeId, day, amountMinor) => ({ placeId, day, amountMinor, scale: 2 }))
    serverPlaces = { places: PLACES.map((item) => item.id === 'cash' ? { ...item, name: 'Копилка', version: 2 } : item), placeAmounts: AMOUNTS }
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Наличные'))
    const sheet = screen.getByRole('dialog', { name: 'Наличные' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '850' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenCalledWith('workspace-a', 'cash', today, 85_000)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(textOf(row('Копилка'))).toBe('Копилка99 977850 € · сегодня')
  })

  // Ревью круга 3, блокер 1: свежие места не пришли — сумма не уходит, правки остаются, «Сохранить» проверит ещё раз.
  it('keeps the draft and sends nothing when fresh places did not come after a conflict, and checks again on the next press', async () => {
    vi.spyOn(workspaceApi, 'updatePlace').mockRejectedValueOnce(conflict({ ...PLACES[2]!, name: 'Копилка', version: 2 }))
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockImplementation(async (_workspace, placeId, day, amountMinor) => ({ placeId, day, amountMinor, scale: 2 }))
    serverPlaces = null
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Наличные'))
    const sheet = screen.getByRole('dialog', { name: 'Наличные' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '850' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).not.toHaveBeenCalled()
    const placeSheet = screen.getByRole('dialog', { name: 'Копилка' })
    expect(within(placeSheet).getByRole('alert').textContent).toBe('Не удалось проверить, что уже сохранено. Правки остались в полях — «Сохранить» проверит ещё раз.')
    expect(plain((within(placeSheet).getByLabelText('Сколько сейчас') as HTMLInputElement).value)).toBe('850')

    // Сервер снова отвечает — с суммой Жени: «Сохранить» сначала берёт свежие места и показывает её.
    serverPlaces = { places: PLACES.map((item) => item.id === 'cash' ? { ...item, name: 'Копилка', version: 2 } : item), placeAmounts: [...AMOUNTS, amount('cash', today, 900)] }
    await act(async () => { fireEvent.click(within(placeSheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).not.toHaveBeenCalled()
    expect(plain(within(placeSheet).getByRole('alert').textContent)).toBe('Сумму уже обновили на другом устройстве: 900 €. «Сохранить» ещё раз запишет вашу.')
    await act(async () => { fireEvent.click(within(placeSheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenCalledWith('workspace-a', 'cash', today, 85_000)
  })

  it('does not write the amount after the rename when the network dropped meanwhile', async () => {
    const answer = deferred<Place>()
    vi.spyOn(workspaceApi, 'updatePlace').mockReturnValue(answer.promise)
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount')
    const { rerender } = render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Т-Банк'))
    const sheet = screen.getByRole('dialog', { name: 'Т-Банк' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Т-Банк Black' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '52300' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' }))
    rerender(<Harness initial={workspace()} online={false}/>)
    await answer.resolve({ ...PLACES[1]!, name: 'Т-Банк Black', version: 2 })
    expect(put).not.toHaveBeenCalled()
    expect(within(screen.getByRole('dialog', { name: 'Т-Банк Black' })).getByRole('alert').textContent).toBe('Название сохранено, сумма — нет: пропала сеть. «Сохранить» запишет её при подключении.')
  })

  /*
   * Ревью, блокер 4: шторка простояла открытой за полночь, таймер календаря ещё не сработал. Сумма ложится на новый
   * день телефона, а повтор уже отправленной суммы — на её первоначальный день.
   */
  it('puts an amount saved just after midnight on the new day, and a retry of a lost save on its own day', async () => {
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount')
      .mockRejectedValueOnce(new TypeError('Load failed'))
      .mockImplementation(async (_workspace, placeId, day, amountMinor) => ({ placeId, day, amountMinor, scale: 2 }))
    setClock('2027-02-15T22:59:49.000Z') // 23:59:49 по Белграду
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Т-Банк'))
    const sheet = screen.getByRole('dialog', { name: 'Т-Банк' })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '52300' } })
    setClock('2027-02-15T22:59:58.000Z')
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenLastCalledWith('workspace-a', 'tbank', '2027-02-15', 5_230_000)
    expect(checkDay).not.toHaveBeenCalled()
    // Обрыв сети — своими словами, без «Load failed».
    expect(within(sheet).getByRole('alert').textContent).toBe('Не удалось сохранить место. Проверьте связь и повторите.')

    // 00:00:04: тот же запрос повторяется на свой день — если первая попытка дошла, второй записи не будет. Приложение
    // при этом сразу переходит на новый день (app-places.test.tsx проверяет это на целом приложении).
    setClock('2027-02-15T23:00:04.000Z')
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenLastCalledWith('workspace-a', 'tbank', '2027-02-15', 5_230_000)
    expect(checkDay).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()

    // Новая сумма после полуночи — на новый день, хотя карточка ещё живёт вчерашним днём.
    fireEvent.click(row('Т-Банк'))
    fireEvent.change(within(screen.getByRole('dialog', { name: 'Т-Банк' })).getByLabelText('Сколько сейчас'), { target: { value: '52400' } })
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: 'Т-Банк' })).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenLastCalledWith('workspace-a', 'tbank', '2027-02-16', 5_240_000)
  })

  // Ревью круга 3, блокер 2: участник в другом часовом поясе уже живёт завтрашним днём и записал сумму на него.
  it('checks the amount on the day it is written: just after midnight that is the new day', async () => {
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockImplementation(async (_workspace, placeId, day, amountMinor) => ({ placeId, day, amountMinor, scale: 2 }))
    setClock('2027-02-15T22:59:49.000Z') // 23:59:49 по Белграду
    render(<Harness initial={workspace({ placeAmounts: [...AMOUNTS, amount('cash', '2027-02-16', 900)] })}/>)
    fireEvent.click(row('Наличные'))
    const sheet = screen.getByRole('dialog', { name: 'Наличные' })
    // На сегодня у места 800 €: запись на завтра ждёт своего дня.
    expect(plain((within(sheet).getByLabelText('Сколько сейчас') as HTMLInputElement).value)).toBe('800')
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '850' } })

    setClock('2027-02-15T23:00:04.000Z') // 00:00:04: день записи — 16 февраля, а на нём уже 900 €
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).not.toHaveBeenCalled()
    expect(plain(within(sheet).getByRole('alert').textContent)).toBe('Сумму уже обновили на другом устройстве: 900 €. «Сохранить» ещё раз запишет вашу.')
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenCalledWith('workspace-a', 'cash', '2027-02-16', 85_000)
  })

  it('names the day in the warning when a lost save is repeated for yesterday, and checks the amount of that day', async () => {
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount')
      .mockRejectedValueOnce(new TypeError('Load failed'))
      .mockImplementation(async (_workspace, placeId, day, amountMinor) => ({ placeId, day, amountMinor, scale: 2 }))
    setClock('2027-02-15T22:59:49.000Z')
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Наличные'))
    const sheet = screen.getByRole('dialog', { name: 'Наличные' })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '850' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(within(sheet).getByRole('alert').textContent).toBe('Не удалось сохранить место. Проверьте связь и повторите.')

    // Уже 16-е. Свежий снимок: за 15-е Женя записал 900 €, за 16-е — 950 €. Повтор идёт за 15-е — с ним и сверяется.
    setClock('2027-02-15T23:00:04.000Z')
    refresh(workspace({ placeAmounts: [...AMOUNTS, amount('cash', '2027-02-15', 900), amount('cash', '2027-02-16', 950)] }))
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenCalledTimes(1)
    expect(plain(within(sheet).getByRole('alert').textContent)).toBe('Сумму за 15 февраля уже обновили на другом устройстве: 900 €. «Сохранить» ещё раз запишет вашу.')
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenLastCalledWith('workspace-a', 'cash', '2027-02-15', 85_000)
  })

  it('takes its own lost save brought back by fresh data for saved, not for someone else’s change', async () => {
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockRejectedValueOnce(new TypeError('Load failed'))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Т-Банк'))
    const sheet = screen.getByRole('dialog', { name: 'Т-Банк' })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '52300' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    // Запрос дошёл, ответ — нет; следующий снимок уже со своей суммой.
    refresh(workspace({ placeAmounts: [...AMOUNTS, amount('tbank', today, 52_300)] }))
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(textOf(row('Т-Банк'))).toBe('Т-Банк68 85552 300 ₽ · сегодня')
  })

  it('colours a change of a hundredth as growth in the hint', () => {
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Т-Банк'))
    const sheet = screen.getByRole('dialog', { name: 'Т-Банк' })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '44960,01' } })
    const hint = within(sheet).getByRole('status')
    expect(textOf(hint)).toBe('≈ 59 192 RSD по курсу на сегодня · ▲ 0,01 ₽ с 6 февраля')
    expect(hint.querySelector('.money-up')).toBeTruthy()
  })

  it('stays open with «Место уже удалено» when the place was deleted elsewhere, and nothing can be edited', async () => {
    vi.spyOn(workspaceApi, 'putPlaceAmount').mockRejectedValue(new workspaceApi.WorkspaceApiError(404, 'NOT_FOUND', 'Запрошенные данные не найдены.'))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Брокер'))
    const sheet = screen.getByRole('dialog', { name: 'Брокер' })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '330000' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(screen.getByRole('dialog', { name: 'Брокер' })).toBe(sheet)
    expect(within(sheet).getByRole('alert').textContent).toBe('Место уже удалено.')
    expect((within(sheet).getByLabelText('Сколько сейчас') as HTMLInputElement).disabled).toBe(true)
    expect((within(sheet).getByLabelText('Название') as HTMLInputElement).disabled).toBe(true)
    expect((within(sheet).getByRole('button', { name: 'Сохранить' }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(sheet).getByRole('button', { name: 'Удалить место' }) as HTMLButtonElement).disabled).toBe(true)
    // «Раньше» остаётся, место из карточки уже ушло.
    expect(within(sheet).getByRole('group', { name: 'Раньше' })).toBeTruthy()
    expect(screen.queryByText('Брокер', { selector: '.money-place > span' })).toBeNull()
    fireEvent.click(within(sheet).getByRole('button', { name: 'Закрыть' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('says «Место уже удалено» when a fresh snapshot no longer has the place', () => {
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Наличные'))
    refresh(workspace({ places: PLACES.filter((item) => item.id !== 'cash'), placeAmounts: AMOUNTS.filter((item) => item.placeId !== 'cash') }))
    const sheet = screen.getByRole('dialog', { name: 'Наличные' })
    expect(within(sheet).getByRole('alert').textContent).toBe('Место уже удалено.')
    expect((within(sheet).getByRole('button', { name: 'Сохранить' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('deletes only after the confirmation, and the place is gone from the card', async () => {
    const remove = vi.spyOn(workspaceApi, 'deletePlace').mockResolvedValue({ ...PLACES[3]!, archivedAt: '2027-02-15T08:40:00.000Z', version: 2 })
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Брокер'))
    fireEvent.click(screen.getByRole('button', { name: 'Удалить место' }))
    const confirm = screen.getByRole('alertdialog', { name: 'Удалить «Брокер»?' })
    expect(textOf(within(confirm).getByText(/Место пропадёт/))).toBe('Место пропадёт у всех участников, его суммы — и из прошлых месяцев в «Деньгах по месяцам». Записанные траты это не тронет.')
    expect(within(confirm).getByRole('button', { name: 'Удалить' }).className).toBe('primary danger')
    fireEvent.click(within(confirm).getByRole('button', { name: 'Отмена' }))
    expect(remove).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Брокер' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Удалить место' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Удалить' })) })
    expect(remove).toHaveBeenCalledWith('workspace-a', 'broker')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByText('Брокер', { selector: '.money-place > span' })).toBeNull()
    expect(textOf(card().querySelector('.money-total')!)).toBe('335 588 RSD')
  })

  // Ревью круга 3, важно 11: пока открыто подтверждение, Женя переименовал место — спрашиваем заново, с новым названием.
  it('asks again with the new name when the place was renamed while the confirmation was open', async () => {
    const remove = vi.spyOn(workspaceApi, 'deletePlace').mockResolvedValue({ ...PLACES[3]!, name: 'Брокерский счёт', archivedAt: '2027-02-15T08:40:00.000Z', version: 3 })
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Брокер'))
    fireEvent.click(screen.getByRole('button', { name: 'Удалить место' }))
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
    fireEvent.click(screen.getByRole('button', { name: 'Удалить место' }))
    await act(async () => { refresh(workspace({ places: PLACES.filter((item) => item.id !== 'broker'), placeAmounts: AMOUNTS.filter((item) => item.placeId !== 'broker') })) })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(remove).not.toHaveBeenCalled()
    expect(within(screen.getByRole('dialog', { name: 'Брокер' })).getByRole('alert').textContent).toBe('Место уже удалено.')
  })

  // Ревью круга 2, замечание 12: без сети подтверждение закрывается, а сообщения — цветом ожидания, не красным.
  it('closes the confirmation when the network drops and says so in the colour of waiting', async () => {
    const remove = vi.spyOn(workspaceApi, 'deletePlace')
    const { rerender } = render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Брокер'))
    fireEvent.click(screen.getByRole('button', { name: 'Удалить место' }))
    expect(screen.getByRole('alertdialog')).toBeTruthy()
    await act(async () => { rerender(<Harness initial={workspace()} online={false}/>) })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(remove).not.toHaveBeenCalled()
    const alert = within(screen.getByRole('dialog', { name: 'Брокер' })).getByRole('alert')
    expect(alert.textContent).toBe('Нет сети — место не удалено. Удалить можно при подключении.')
    expect(alert.className).toBe('place-error')
    expect(row('Брокер')).toBeTruthy()
  })

  it('says a failed deletion in the colour of waiting too; red stays on the action itself', async () => {
    vi.spyOn(workspaceApi, 'deletePlace').mockRejectedValue(new TypeError('Load failed'))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Брокер'))
    fireEvent.click(screen.getByRole('button', { name: 'Удалить место' }))
    expect(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Удалить' }).className).toBe('primary danger')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Удалить' })) })
    const alert = within(screen.getByRole('dialog', { name: 'Брокер' })).getByRole('alert')
    expect(alert.textContent).toBe('Не удалось удалить место. Проверьте связь и повторите.')
    expect(alert.className).toBe('place-error')
    expect(screen.getByRole('button', { name: 'Удалить место' }).className).toBe('danger-link')
  })

  it('shows cached data without a connection, but nothing can be changed', () => {
    render(<Harness initial={workspace()} online={false}/>)
    expect((screen.getByRole('button', { name: 'Добавить место' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(row('Т-Банк'))
    const sheet = screen.getByRole('dialog', { name: 'Т-Банк' })
    expect(within(sheet).getByRole('group', { name: 'Раньше' })).toBeTruthy()
    expect(within(sheet).getByText('Места можно менять только при подключении к сети.')).toBeTruthy()
    expect((within(sheet).getByRole('button', { name: 'Сохранить' }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(sheet).getByRole('button', { name: 'Удалить место' }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('a new place', () => {
  it('is added with its name, currency and amount, and stands last in the list', async () => {
    const create = vi.spyOn(workspaceApi, 'createPlace').mockImplementation(async (_workspace, input) => ({
      place: { ...place(input.id, input.name, input.currency, 4), createdAt: '2027-02-15T08:40:00.000Z' },
      amount: { placeId: input.id, day: input.day, amountMinor: input.amountMinor, scale: 2 },
    }))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить место' }))
    const sheet = screen.getByRole('dialog', { name: 'Новое место' })
    expect(within(sheet).getByText('Карта, наличные, кошелёк, брокер. Место видят все участники.')).toBeTruthy()
    const add = within(sheet).getByRole('button', { name: 'Добавить' }) as HTMLButtonElement
    expect(add.disabled).toBe(true)
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    expect(textOf(within(sheet).getByRole('button', { name: 'Валюта' }))).toBe('RSD · сербский динар')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Валюта' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Валюта' })).getByRole('button', { name: /EUR/ }))
    expect(textOf(within(sheet).getByRole('button', { name: 'Валюта' }))).toBe('EUR · евро')
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '800' } })
    expect(textOf(within(sheet).getByRole('status'))).toBe('≈ 94 096 RSD по курсу на сегодня.')
    await act(async () => { fireEvent.click(add) })
    expect(create).toHaveBeenCalledWith('workspace-a', expect.objectContaining({ name: 'Копилка', currency: 'EUR', amountMinor: 80_000, day: today }))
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

  it('repeats a lost request as the same request, with its id and its day, even after midnight', async () => {
    const create = vi.spyOn(workspaceApi, 'createPlace')
      .mockRejectedValueOnce(new TypeError('Load failed'))
      .mockImplementationOnce(async (_workspace, input) => {
        const answer = { ...saved(input.amountMinor, { id: input.id }), amount: { placeId: input.id, day: input.day, amountMinor: input.amountMinor, scale: 2 } }
        serverHas(answer)
        return answer
      })
    setClock('2027-02-15T22:59:58.000Z')
    render(<Harness initial={workspace({ places: [], placeAmounts: [] })}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить первое место' }))
    const sheet = screen.getByRole('dialog', { name: 'Новое место' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '500' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    expect(within(sheet).getByRole('alert').textContent).toBe('Не удалось добавить место. Проверьте связь и повторите.')
    setClock('2027-02-15T23:00:04.000Z')
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    const [first, second] = create.mock.calls.map((call) => call[1])
    expect(second).toEqual(first)
    expect(first).toMatchObject({ name: 'Копилка', currency: 'RSD', amountMinor: 50_000, day: '2027-02-15' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(row('Копилка')).toBeTruthy()
  })

  /*
   * Ревью, замечание 7: первая попытка дошла (800), ответ потерялся, человек поправил сумму на 900 и нажал снова. Сервер
   * отвечает тем, что сохранено. Правка не теряется молча: открывается шторка места с сохранённым и правкой в поле.
   */
  it('meets a retry with changed fields with what is saved, and lets the person apply the rest', async () => {
    const create = vi.spyOn(workspaceApi, 'createPlace')
      .mockRejectedValueOnce(new TypeError('Load failed'))
      .mockRejectedValueOnce(new workspaceApi.WorkspaceApiError(409, 'IDEMPOTENCY_CONFLICT', 'conflict', { current: saved(80_000) }))
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockImplementation(async (_workspace, placeId, day, amountMinor) => ({ placeId, day, amountMinor, scale: 2 }))
    const rename = vi.spyOn(workspaceApi, 'updatePlace')
    serverHas(saved(80_000))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить место' }))
    const sheet = screen.getByRole('dialog', { name: 'Новое место' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Валюта' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Валюта' })).getByRole('button', { name: /EUR/ }))
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '800' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '900' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    expect(create.mock.calls[1]![1].id).toBe(create.mock.calls[0]![1].id)

    // Новое место уже в карточке с тем, что сохранено; правка ждёт в шторке этого места.
    expect(screen.queryByRole('dialog', { name: 'Новое место' })).toBeNull()
    const placeSheet = screen.getByRole('dialog', { name: 'Копилка' })
    expect(plain((within(placeSheet).getByLabelText('Сколько сейчас') as HTMLInputElement).value)).toBe('900')
    expect(plain(placeSheet.querySelector('.place-note')!.textContent)).toBe('Это место уже было добавлено: «Копилка», 800 €. Ваши правки — в полях, «Сохранить» запишет их.')
    expect(textOf(row('Копилка'))).toBe('Копилка94 096800 € · сегодня')
    await act(async () => { fireEvent.click(within(placeSheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenCalledWith('workspace-a', 'kept', today, 90_000)
    expect(rename).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(textOf(row('Копилка'))).toBe('Копилка105 858900 € · сегодня')
  })

  it('says the currency of a saved place stays, and carries only the name', async () => {
    vi.spyOn(workspaceApi, 'createPlace')
      .mockRejectedValueOnce(new TypeError('Load failed'))
      .mockRejectedValueOnce(new workspaceApi.WorkspaceApiError(409, 'IDEMPOTENCY_CONFLICT', 'conflict', { current: saved(80_000) }))
    serverHas(saved(80_000))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить место' }))
    const sheet = screen.getByRole('dialog', { name: 'Новое место' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '800' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Кошелёк' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    // Человек добавлял в динарах, а сохранено в евро: валюту не поменять, сумма в динарах не переносится.
    const placeSheet = screen.getByRole('dialog', { name: 'Копилка' })
    expect(plain(placeSheet.querySelector('.place-note')!.textContent)).toBe('Это место уже было добавлено: «Копилка», 800 €. Валюту места не поменять — EUR. Ваши правки — в полях, «Сохранить» запишет их.')
    expect((within(placeSheet).getByLabelText('Название') as HTMLInputElement).value).toBe('Кошелёк')
    expect(plain((within(placeSheet).getByLabelText('Сколько сейчас') as HTMLInputElement).value)).toBe('800')
  })

  it('starts over with a new id when the place met by a retry was already deleted', async () => {
    const create = vi.spyOn(workspaceApi, 'createPlace')
      .mockRejectedValueOnce(new TypeError('Load failed'))
      .mockRejectedValueOnce(new workspaceApi.WorkspaceApiError(409, 'IDEMPOTENCY_CONFLICT', 'conflict', { current: saved(50_000, { archivedAt: '2027-02-15T09:00:00.000Z' }) }))
      .mockImplementationOnce(async (_workspace, input) => ({ place: place(input.id, input.name, input.currency, 5), amount: { placeId: input.id, day: input.day, amountMinor: input.amountMinor, scale: 2 } }))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить место' }))
    const sheet = screen.getByRole('dialog', { name: 'Новое место' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '500' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '600' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    expect(within(sheet).getByRole('alert').textContent).toBe('Это место уже успели удалить. «Добавить» заведёт его заново.')
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    expect(create.mock.calls[2]![1].id).not.toBe(create.mock.calls[0]![1].id)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  /*
   * Ревью круга 2, блокер 1: «Карта» с 800 RSD сохранилась, ответ потерялся; Женя записал 900. Саша поправил только
   * название и нажал снова. В шторку места переходит только название — сумма остаётся сервера, и 900 Жени не
   * перезаписываются старыми 800.
   */
  it('carries only the fields the person changed after the first send: a new name keeps the other member’s amount', async () => {
    const zhenya = { place: place('kept', 'Карта', 'RSD', 4), amount: { placeId: 'kept', day: today, amountMinor: 90_000, scale: 2 } }
    vi.spyOn(workspaceApi, 'createPlace')
      .mockRejectedValueOnce(new TypeError('Load failed'))
      .mockRejectedValueOnce(new workspaceApi.WorkspaceApiError(409, 'IDEMPOTENCY_CONFLICT', 'conflict', { current: zhenya }))
    const rename = vi.spyOn(workspaceApi, 'updatePlace').mockImplementation(async (_workspace, _id, update) => ({ ...zhenya.place, name: update.name!, version: 2 }))
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount')
    serverHas(zhenya)
    render(<Harness initial={workspace()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить место' }))
    const sheet = screen.getByRole('dialog', { name: 'Новое место' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Карта' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '800' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Общая' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })

    const placeSheet = screen.getByRole('dialog', { name: 'Карта' })
    expect((within(placeSheet).getByLabelText('Название') as HTMLInputElement).value).toBe('Общая')
    expect(plain((within(placeSheet).getByLabelText('Сколько сейчас') as HTMLInputElement).value)).toBe('900')
    expect(plain(placeSheet.querySelector('.place-note')!.textContent)).toBe('Это место уже было добавлено: «Карта», 900 RSD. Ваши правки — в полях, «Сохранить» запишет их.')
    await act(async () => { fireEvent.click(within(placeSheet).getByRole('button', { name: 'Сохранить' })) })
    expect(rename).toHaveBeenCalledWith('workspace-a', 'kept', { name: 'Общая', version: 1 })
    expect(put).not.toHaveBeenCalled()
    expect(textOf(row('Общая'))).toBe('Общая900сегодня')
  })

  it('carries only a changed amount: the name stays as the other member renamed it', async () => {
    const zhenya = { place: { ...place('kept', 'Сейф', 'RSD', 4), version: 2 }, amount: { placeId: 'kept', day: today, amountMinor: 90_000, scale: 2 } }
    vi.spyOn(workspaceApi, 'createPlace')
      .mockRejectedValueOnce(new TypeError('Load failed'))
      .mockRejectedValueOnce(new workspaceApi.WorkspaceApiError(409, 'IDEMPOTENCY_CONFLICT', 'conflict', { current: zhenya }))
    const rename = vi.spyOn(workspaceApi, 'updatePlace')
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockImplementation(async (_workspace, placeId, day, amountMinor) => ({ placeId, day, amountMinor, scale: 2 }))
    serverHas(zhenya)
    render(<Harness initial={workspace()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить место' }))
    const sheet = screen.getByRole('dialog', { name: 'Новое место' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Карта' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '800' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '850' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })

    const placeSheet = screen.getByRole('dialog', { name: 'Сейф' })
    expect((within(placeSheet).getByLabelText('Название') as HTMLInputElement).value).toBe('Сейф')
    expect(plain((within(placeSheet).getByLabelText('Сколько сейчас') as HTMLInputElement).value)).toBe('850')
    await act(async () => { fireEvent.click(within(placeSheet).getByRole('button', { name: 'Сохранить' })) })
    expect(put).toHaveBeenCalledWith('workspace-a', 'kept', today, 85_000)
    expect(rename).not.toHaveBeenCalled()
    expect(row('Сейф')).toBeTruthy()
  })

  // Ревью круга 2, блокер 3: место из первой попытки уже успело попасть на телефон, Женя его удалил.
  it('takes the deleted place off the phone at once, so the place added anew is not counted twice', async () => {
    const create = vi.spyOn(workspaceApi, 'createPlace')
      .mockRejectedValueOnce(new TypeError('Load failed'))
      .mockImplementationOnce(async (_workspace, input) => { throw new workspaceApi.WorkspaceApiError(409, 'IDEMPOTENCY_CONFLICT', 'conflict', { current: { place: { ...place(input.id, 'Копилка', 'RSD', 4), archivedAt: '2027-02-15T09:00:00.000Z', version: 2 }, amount: { placeId: input.id, day: today, amountMinor: 80_000, scale: 2 } } }) })
      .mockImplementationOnce(async (_workspace, input) => ({ place: place(input.id, input.name, input.currency, 5), amount: { placeId: input.id, day: input.day, amountMinor: input.amountMinor, scale: 2 } }))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить место' }))
    const sheet = screen.getByRole('dialog', { name: 'Новое место' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '800' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    // Обновление пространства принесло место из первой попытки.
    const firstId = create.mock.calls[0]![1].id
    refresh(workspace({ places: [...PLACES, place(firstId, 'Копилка', 'RSD', 4)], placeAmounts: [...AMOUNTS, { placeId: firstId, day: today, amountMinor: 80_000, scale: 2 }] }))
    expect(textOf(card().querySelector('.money-total')!)).toBe('769 136 RSD')
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    expect(within(sheet).getByRole('alert').textContent).toBe('Это место уже успели удалить. «Добавить» заведёт его заново.')
    expect(screen.queryByText('Копилка', { selector: '.money-place > span' })).toBeNull()
    expect(textOf(card().querySelector('.money-total')!)).toBe('768 336 RSD')

    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    expect(create.mock.calls[2]![1].id).not.toBe(firstId)
    expect(screen.getAllByText('Копилка', { selector: '.money-place > span' })).toHaveLength(1)
    expect(textOf(card().querySelector('.money-total')!)).toBe('769 136 RSD')
  })

  /*
   * Ревью круга 2, блокер 6, и круга 3, блокер 8: первая попытка 14 февраля дошла (800), ответ потерялся; сегодня Женя
   * записал 900, и сервер узнал повтор. Место ложится вместе со всей историей с сервера — не суммой черновика и не
   * одной последней суммой.
   */
  it('brings the place with its whole history after a recognised retry, not the draft', async () => {
    let id = ''
    vi.spyOn(workspaceApi, 'createPlace')
      .mockImplementationOnce(async (_workspace, input) => { id = input.id; throw new TypeError('Load failed') })
      .mockImplementationOnce(async (_workspace, input) => ({ place: place(input.id, input.name, input.currency, 4), amount: { placeId: input.id, day: today, amountMinor: 90_000, scale: 2 } }))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить место' }))
    const sheet = screen.getByRole('dialog', { name: 'Новое место' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '800' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    serverHas({ place: place(id, 'Копилка', 'RSD', 4), amount: { placeId: id, day: today, amountMinor: 90_000, scale: 2 } }, [{ placeId: id, day: '2027-02-14', amountMinor: 80_000, scale: 2 }])
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(textOf(row('Копилка'))).toBe('Копилка900сегодня')
    fireEvent.click(row('Копилка'))
    const placeSheet = screen.getByRole('dialog', { name: 'Копилка' })
    expect([...placeSheet.querySelectorAll('.place-history-row')].map(textOf)).toEqual(['15 февраля900 RSD▲ 100', '14 февраля800 RSD'])
  })

  it('falls back to what the server answered when fresh places do not come after a recognised retry', async () => {
    vi.spyOn(workspaceApi, 'createPlace')
      .mockRejectedValueOnce(new TypeError('Load failed'))
      .mockImplementationOnce(async (_workspace, input) => ({ place: place(input.id, input.name, input.currency, 4), amount: { placeId: input.id, day: today, amountMinor: 90_000, scale: 2 } }))
    serverPlaces = null
    render(<Harness initial={workspace()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить место' }))
    const sheet = screen.getByRole('dialog', { name: 'Новое место' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '800' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(textOf(row('Копилка'))).toBe('Копилка900сегодня')
  })

  it('adds a place from the answer to a plain first-time add, without waiting for fresh places', async () => {
    vi.spyOn(workspaceApi, 'createPlace').mockImplementation(async (_workspace, input) => ({ place: place(input.id, input.name, input.currency, 4), amount: { placeId: input.id, day: input.day, amountMinor: input.amountMinor, scale: 2 } }))
    serverPlaces = null
    render(<Harness initial={workspace()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить место' }))
    const sheet = screen.getByRole('dialog', { name: 'Новое место' })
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

  it('is not on the screen until the person adds it: it waits dashed in the screen settings', () => {
    render(<AnalyticsView {...props} bootstrap={workspace({ expenses: [expense] })}/>)
    expect(document.querySelector('.money-card')).toBeNull()
    cleanup()
    render(<AnalyticsBlocksEditor blocks={screenBlocks('analytics')} onChange={() => {}}/>)
    const slot = screen.getByRole('button', { name: 'Вернуть «Деньги»' })
    expect(textOf(slot)).toBe('Деньгигде сколько лежит')
    expect(slot.className).toBe('edit-slot edit-card')
  })
})
