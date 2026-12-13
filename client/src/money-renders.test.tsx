// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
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

// Карточка с настоящим состоянием пространства: что вернул сервер, сразу видно на ней.
function Harness({ initial, online = true }: { initial: WorkspaceBootstrap; online?: boolean }) {
  const [bootstrap, setBootstrap] = useState(initial)
  return <div className="analytics-cards"><MoneyCard workspaceId="workspace-a" bootstrap={bootstrap} setBootstrap={setBootstrap} online={online} today={today}/></div>
}

const row = (name: string) => screen.getByText(name, { selector: '.money-place > span' }).closest('button')!
const card = () => document.querySelector('.money-card')!

beforeEach(() => {
  // Без движения: строки и шторки встают и уходят сразу.
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }))
})

afterEach(() => {
  cleanup()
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

  it('renames by version and keeps the amount when it did not change today', async () => {
    const put = vi.spyOn(workspaceApi, 'putPlaceAmount').mockResolvedValue({ placeId: 'broker', day: today, amountMinor: 32_870_000, scale: 2 })
    const rename = vi.spyOn(workspaceApi, 'updatePlace').mockResolvedValue({ ...PLACES[3]!, name: 'Брокерский счёт', version: 2 })
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Брокер'))
    const sheet = screen.getByRole('dialog', { name: 'Брокер' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: '  Брокерский счёт ' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    // Та же сумма за прошлый день — «проверили, всё так»: она ложится на сегодня.
    expect(put).toHaveBeenCalledWith('workspace-a', 'broker', today, 32_870_000)
    expect(rename).toHaveBeenCalledWith('workspace-a', 'broker', { name: 'Брокерский счёт', version: 1 })
    expect(row('Брокерский счёт')).toBeTruthy()
  })

  it('takes the current place from a version conflict and says what happened', async () => {
    vi.spyOn(workspaceApi, 'putPlaceAmount').mockResolvedValue({ placeId: 'cash', day: today, amountMinor: 80_000, scale: 2 })
    vi.spyOn(workspaceApi, 'updatePlace').mockRejectedValue(new workspaceApi.WorkspaceApiError(409, 'VERSION_CONFLICT', 'Данные на сервере уже изменились. Обновите экран и повторите действие.', { current: { ...PLACES[2]!, name: 'Кошелёк', version: 3 } }))
    render(<Harness initial={workspace()}/>)
    fireEvent.click(row('Наличные'))
    const sheet = screen.getByRole('dialog', { name: 'Наличные' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Копилка' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Сохранить' })) })
    expect(within(sheet).getByRole('alert').textContent).toBe('Данные на сервере уже изменились. Обновите экран и повторите действие.')
    expect(row('Кошелёк')).toBeTruthy()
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

  it('repeats a lost request with the same id and takes what the server already saved', async () => {
    const saved = { place: { ...place('kept', 'Наличные', 'EUR', 4) }, amount: { placeId: 'kept', day: today, amountMinor: 50_000, scale: 2 } }
    const create = vi.spyOn(workspaceApi, 'createPlace')
      .mockRejectedValueOnce(new workspaceApi.WorkspaceApiError(503, 'NETWORK', 'Нет связи с сервером'))
      .mockRejectedValueOnce(new workspaceApi.WorkspaceApiError(409, 'IDEMPOTENCY_CONFLICT', 'conflict', { current: saved }))
    render(<Harness initial={workspace({ places: [], placeAmounts: [] })}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Добавить первое место' }))
    const sheet = screen.getByRole('dialog', { name: 'Новое место' })
    fireEvent.change(within(sheet).getByLabelText('Название'), { target: { value: 'Наличные' } })
    fireEvent.change(within(sheet).getByLabelText('Сколько сейчас'), { target: { value: '500' } })
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    expect(within(sheet).getByRole('alert').textContent).toBe('Нет связи с сервером')
    await act(async () => { fireEvent.click(within(sheet).getByRole('button', { name: 'Добавить' })) })
    expect(create.mock.calls[0]![1].id).toBe(create.mock.calls[1]![1].id)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(row('Наличные')).toBeTruthy()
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
