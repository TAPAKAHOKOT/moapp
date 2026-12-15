// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChartPoints } from './ChartPoints'
import { AnalyticsView } from './screens/Analytics'
import { broker, record, timeZone } from './test/fixtures/february-2027'
import type { WorkspaceBootstrap } from './types'

const drawn: string[] = []
// У jsdom нет размеров и рисования. Попадание в точку, столбик или дугу определяет настоящий Chart.js.
beforeEach(() => {
  drawn.length = 0
  const reset = document.createElement('style')
  reset.textContent = '* { padding: 0; margin: 0; border: 0; box-sizing: border-box }'
  document.head.append(reset)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 160))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    const context = { canvas: this, measureText: (text: string) => ({ width: text.length * 6 }),
      fillText: (text: string, _x: number, _y: number) => { drawn.push(String(text).replace(/\s/g, ' ')) } }
    return new Proxy(context, { get: (obj, key) => Reflect.get(obj, key) ?? (() => {}) }) as CanvasRenderingContext2D
  })
  return () => reset.remove()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it.each([
  [80, 70],   // над графиком уже шапка
  [300, -56], // под ним вкладки
])('оставляет выбранный месяц открытым у края экрана, верх графика %i', (y, offset) => {
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
    if (this.matches('.page-slot')) return new DOMRect(0, 64, 400, 400)
    if (this.matches('.bottom-nav')) return new DOMRect(0, 400, 400, 64)
    if (this.matches('.chart-numbers')) return new DOMRect(50, 0, 150, 50)
    if (this.matches('button')) return new DOMRect(110, y, 30, 64)
    return new DOMRect(50, y, 150, 64)
  })
  render(<><div className="page-slot"><ChartPoints label="За год" className="balance-months"
    points={[{ id: '1', label: 'Январь', content: 'Янв', values: [['Ушло', '4 RSD']] }]}/></div><nav className="bottom-nav"/></>)
  fireEvent.click(screen.getByRole('button'))
  expect(screen.getByRole('status').style.top).toBe(`${offset}px`)
  fireEvent.scroll(document.querySelector('.page-slot')!)
  expect(screen.queryByRole('status')).toBeNull()
})

const at = '2027-02-15T09:40:00+01:00'
const data: WorkspaceBootstrap = {
  workspaceId: 'test',
  workspace: { id: 'test', name: 'Дом', role: 'owner', version: 1, joinedAt: at },
  categories: ['Кафе', 'Покупки'].map((name, sortOrder) => ({
    id: String(sortOrder), name, color: '#758d69', placement: 'main', sortOrder, createdAt: at, updatedAt: at, archivedAt: null, version: 1,
  })),
  tags: [{ id: 'tag', name: 'кофе', color: null, sortOrder: 0, createdAt: at, updatedAt: at, version: 1 }],
  expenses: [
    { ...record('2027-02-08', '0', 1000), tagIds: ['tag'] },
    record('2027-02-08', '1', 250),
    record('2027-02-02', '1', 2750),
  ],
  currencies: [{ code: 'RSD', name: 'Динар', symbol: 'дин.', decimals: 2 }, { code: 'EUR', name: 'Евро', symbol: '€', decimals: 2 }],
  rates: { base: 'RSD', date: '2027-02-15', ratesToRsd: { RSD: 1, EUR: 100 } },
  defaultAnalyticsCurrency: 'RSD', settings: { analyticsCurrency: 'EUR' }, serverTime: at,
}

async function show(small: boolean, range?: { from: string; to: string }) {
  const shown = ['trend', 'weekdays', 'calendar', 'categories', 'tags']
  const edit = vi.fn()
  render(<AnalyticsView onEditScreen={edit} userId="test" workspaceId="test" bootstrap={data} theme="light" online={false}
    today="2027-02-15" timeZone={timeZone} period={range ? 'range' : 'month'} range={range}
    blocks={{ shown, hidden: [], small: small ? shown : [] }}/>)
  await screen.findByRole('img', { name: /Динамика/ })
  return edit
}

const card = (name: string) => within(screen.getByRole('heading', { name }).closest<HTMLElement>('.chart-card')!)
const tap = (name: string, x: number, y: number) => fireEvent.click(card(name).getByRole('img'), { clientX: x, clientY: y })
const numbers = (name: string) => card(name).queryByRole('status')?.textContent?.replace(/\s/g, ' ')

describe('Деньги по месяцам без сети', () => {
  const name = 'Деньги по месяцам'
  const blocks = { shown: ['money-months'], hidden: ['money', 'trend', 'weekdays', 'categories', 'tags'] }
  const props = { userId: 'test', workspaceId: 'test', theme: 'light' as const, online: false, timeZone, today: '2027-02-15', blocks }
  const wallet = { ...broker, kind: 'sum' as const }
  const amount = (day: string, value: number) => ({ placeId: wallet.id, day, amountMinor: value * 100, scale: 2 })
  const bootstrap = { ...data, places: [wallet], placeAmounts: [amount('2026-02-15', 1_100_000), amount(props.today, 1_551_453)] }

  it('показывает год и сегодня в валюте пространства даже при выборе давних дат и другой валюты аналитики', async () => {
    const { rerender } = render(<AnalyticsView {...props} bootstrap={bootstrap} period="range" range={{ from: '2025-03-01', to: '2025-03-02' }}/>)
    await screen.findByRole('img', { name: 'Деньги по месяцам в валюте RSD' })
    expect(card(name).getByText('Все кошельки вместе, на конец месяца и сейчас')).toBeTruthy()
    expect(card(name).getByText('▲ 451 453')).toBeTruthy()
    expect(card(name).getByText('за год')).toBeTruthy()
    expect(card(name).getAllByRole('row')).toHaveLength(14)
    expect(drawn).toEqual(expect.arrayContaining(['1,0 млн', '1,3 млн', '1,6 млн', 'фев', 'апр', 'июн', 'авг', 'окт', 'дек', 'сейчас']))
    expect(drawn).not.toContain('мар')
    tap(name, 316, 60)
    expect(numbers(name)).toBe('СейчасВсего1 551 453 RSD')
    tap(name, 316, 60)
    expect(numbers(name)).toBeUndefined()

    rerender(<AnalyticsView {...props} bootstrap={bootstrap} theme="dark" blocks={{ ...blocks, small: blocks.shown }}/>)
    expect(card(name).getByText('за год')).toBeTruthy()
    expect(card(name).getByText('▲ 451 тыс.')).toBeTruthy()
    expect(card(name).queryByText(/Все кошельки/)).toBeNull()
    tap(name, 4, 10)
    expect(numbers(name)).toBe('28 февраля 2026Всего1 100 000 RSD')
  })

  it.each([false, true])('сохраняет место для даты курса у «Сейчас» при уточнении цен (маленькая = %s)', async (small) => {
    const places = [wallet, { ...wallet, id: 'coin', currency: 'BTC' }]
    const placeAmounts = [...bootstrap.placeAmounts, { placeId: 'coin', day: '2027-01-01', amountMinor: 100_000_000, scale: 8 }]
    const view = (day: string, price: number, pending = false) => {
      const rates = { ...data.rates, ratesToRsd: { ...data.rates.ratesToRsd, BTC: price }, quoteDates: { BTC: day }, pending }
      return <AnalyticsView {...props} blocks={{ ...blocks, small: small ? blocks.shown : [] }}
        bootstrap={{ ...bootstrap, places, placeAmounts, rates }}/>
    }
    const { rerender } = render(view('2027-02-13', 100, true))
    await card(name).findByRole('img')
    const caption = card(name).getByText('по курсу на 13 февраля').closest('p')!
    const description = small ? 'за год' : 'Все кошельки вместе, на конец месяца и сейчас'
    expect(caption.getAttribute('data-caption')).toBe(description)
    expect(card(name).getAllByRole('row').at(-1)?.textContent?.replace(/\s/g, '')).toBe('Сейчас1551553RSD')
    rerender(view('2027-02-13', 100))
    expect(card(name).getByText('по курсу на 13 февраля').closest('p')).toBe(caption)
    rerender(view(props.today, 200))
    expect(card(name).getByText('по курсу на сегодня').closest('p')).toBe(caption)
    expect(caption.getAttribute('data-caption')).toBe(description)
    expect(card(name).getAllByRole('row').at(-1)?.textContent?.replace(/\s/g, '')).toBe('Сейчас1551653RSD')
  })

  it('ждёт двух закрытых месяцев, показывает падение с месяца первой суммы и убирает линию после удаления', async () => {
    const view = (placeAmounts: typeof bootstrap.placeAmounts) => <AnalyticsView {...props} bootstrap={{ ...bootstrap, placeAmounts }}/>
    const { rerender } = render(view([amount(props.today, 30)]))
    expect(card(name).getByText('Кошельки завели в феврале')).toBeTruthy()
    expect(card(name).getByText('Линия появится, когда наберётся два месяца.')).toBeTruthy()
    expect(card(name).queryByRole('img')).toBeNull()
    rerender(view([amount('2027-01-31', 45), amount(props.today, 30)]))
    expect(card(name).getByText('Кошельки завели в январе')).toBeTruthy()
    expect(card(name).queryByRole('img')).toBeNull()
    rerender(view([amount('2026-12-31', 80), amount('2027-01-31', 45), amount(props.today, 30)]))
    await card(name).findByRole('img')
    expect(card(name).getByText('▼ 50')).toBeTruthy()
    expect(card(name).getByText('с декабря')).toBeTruthy()
    rerender(<AnalyticsView {...props} bootstrap={data}/>)
    expect(card(name).queryByRole('img')).toBeNull()
    expect(card(name).queryByText(/завели/)).toBeNull()
    expect(card(name).getByText(/Линия появится/)).toBeTruthy()
  })
})

describe.each([false, true])('цифры на графиках, маленькая карточка — %s', (small) => {
  it('находит ближайший день и без видимых точек, повторное касание и касание мимо убирают сумму', async () => {
    await show(small)
    const pick = () => tap('Динамика', small ? 160 : 172, 80)
    pick()
    expect(numbers('Динамика')).toBe('8 февр. 2027Ушло12,50 €')
    pick()
    expect(numbers('Динамика')).toBeUndefined()
    pick()
    fireEvent.pointerDown(screen.getByRole('heading', { name: 'Динамика' }))
    expect(numbers('Динамика')).toBeUndefined()
  })

  it('различает вторник и воскресенье и показывает среднее, в том числе ноль', async () => {
    await show(small)
    const name = 'По дням недели'
    tap(name, small ? 68 : 90, 60)
    expect(numbers(name)).toBe('ВторникВ среднем14 €')
    tap(name, 295, 60)
    expect(numbers(name)).toBe('ВоскресеньеВ среднем0 €')
    tap(name, 295, 60)
    expect(numbers(name)).toBeUndefined()
  })

  it('выбирает день в нижнем ряду подписей и у левого края холста', async () => {
    await show(small)
    // Холст 320 × 160. Внизу тот же день, что и над подписью, на оси Y — первый.
    tap('Динамика', small ? 160 : 172, 159)
    expect(numbers('Динамика')).toBe('8 февр. 2027Ушло12,50 €')
    tap('Динамика', 1, 80)
    expect(numbers('Динамика')).toMatch(/^1 февр\./)
    tap('Динамика', 1, 159)
    expect(numbers('Динамика')).toBeUndefined()

    const name = 'По дням недели'
    tap(name, small ? 68 : 90, 159)
    expect(numbers(name)).toBe('ВторникВ среднем14 €')
    tap(name, 1, 80)
    expect(numbers(name)).toMatch(/^Понедельник/)
    tap(name, 1, 159)
    expect(numbers(name)).toBeUndefined()
  })

  it('показывает сумму двух трат в валюте аналитики, на пустых и будущих днях — ноль', async () => {
    await show(small)
    const day = (n: number) => card('Календарь').getByRole('button', { name: `${n} февр. 2027` })
    fireEvent.click(day(8))
    expect(day(8).getAttribute('aria-pressed')).toBe('true')
    expect(numbers('Календарь')).toBe('8 февр. 2027Ушло12,50 €')
    fireEvent.click(day(8))
    expect(numbers('Календарь')).toBeUndefined()
    for (const n of [10, 20]) {
      fireEvent.click(day(n))
      expect(numbers('Календарь')).toBe(`${n} февр. 2027Ушло0 €`)
    }
    fireEvent.click(screen.getByRole('heading', { name: 'Календарь' }))
    expect(numbers('Календарь')).toBeUndefined()
  })
})

it.each([['Категории', 'Кафе'], ['Теги', '#кофе']])('показывает сумму и долю на круге «%s», не раскрывая список', async (name, label) => {
  await show(false)
  // Верхняя правая четверть — 10 из 40 евро. Слева — остальные три четверти.
  tap(name, 208, 32)
  expect(numbers(name)).toBe(`${label}Ушло10 €Доля25%`)
  expect(card(name).getByRole('button', { name: new RegExp(label) }).getAttribute('aria-expanded')).toBe('false')
  tap(name, 92, 80)
  expect(numbers(name)).toContain('Ушло30 €Доля75%')
  tap(name, 92, 80)
  expect(numbers(name)).toBeUndefined()
  tap(name, 208, 32)
  tap(name, 160, 80)
  expect(numbers(name)).toBeUndefined()
})

it('в длинных «Датах» различает день в сетке месяца и сумму недели на линии', async () => {
  await show(true, { from: '2026-12-01', to: '2027-02-14' })
  fireEvent.click(card('Календарь').getByRole('button', { name: '8 февр. 2027' }))
  expect(numbers('Календарь')).toBe('8 февр. 2027Ушло12,50 €')
  tap('Динамика', 315, 70)
  expect(numbers('Календарь')).toBeUndefined()
  expect(numbers('Динамика')).toMatch(/^8–14 февр.*Ушло12,50 €$/)
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(numbers('Динамика')).toBeUndefined()
})

it('отдаёт свайп и прокрутку браузеру, за удержанием не следует выбор точки', async () => {
  const edit = await show(false)
  vi.useFakeTimers()
  const canvas = card('Динамика').getByRole('img')
  const start = () => fireEvent.touchStart(canvas, { touches: [{ clientX: 172, clientY: 80 }] })
  for (const [clientX, clientY] of [[50, 80], [172, 30]]) {
    expect(start()).toBe(true)
    expect(fireEvent.touchMove(canvas, { touches: [{ clientX, clientY }] })).toBe(true)
    act(() => vi.advanceTimersByTime(600))
    fireEvent.touchEnd(canvas)
    expect(edit).not.toHaveBeenCalled()
    expect(numbers('Динамика')).toBeUndefined()
  }
  start()
  act(() => vi.advanceTimersByTime(600))
  fireEvent.touchEnd(canvas)
  tap('Динамика', 172, 80)
  expect(edit).toHaveBeenCalledWith('analytics', 'hold')
  expect(numbers('Динамика')).toBeUndefined()
})
