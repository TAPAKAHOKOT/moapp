// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fallbackBalance, yearPeriod } from './balance'
import { AnalyticsView } from './screens/Analytics'
import { categories, currency, expenses, goal, incomeCategories, incomes, now, record, timeZone } from './test/fixtures/february-2027'
import type { WorkspaceBootstrap } from './types'
import { localDateKey } from './utils'
import * as api from './workspace-api'

vi.mock('./AnalyticsCharts', () => ({ default: () => null }))

const today = localDateKey(now, timeZone)
const workspace = { id: 'home', name: 'Дом', role: 'member' as const, currency, version: 1, joinedAt: now.toISOString() }
const bootstrap: WorkspaceBootstrap = {
  workspaceId: workspace.id, workspace, defaultAnalyticsCurrency: currency, serverTime: now.toISOString(),
  expenses, incomes, incomeCategories, categories, goal,
  currencies: [{ code: currency, name: 'Динар', symbol: currency, decimals: 2 }],
  rates: { base: 'RSD', date: today, ratesToRsd: { RSD: 1 } },
}
const blocks = { shown: ['year'], hidden: ['balance', 'trend', 'categories', 'tags', 'weekdays'] }
const props = { userId: 'member', workspaceId: workspace.id, bootstrap, today, timeZone, blocks, theme: 'light' as const, online: false }
const chart = () => within(screen.getByRole('group', { name: 'Отложено по месяцам' }))
const plain = (node: Element) => node.textContent?.replace(/\s/g, ' ')
const card = () => screen.getByRole('heading', { name: /^Отложено за/ }).parentElement!

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Карточка «Отложено за год»', () => {
  it('без сети показывает закрытый год независимо от периода, по касанию — остаток и цель', () => {
    const { rerender } = render(<AnalyticsView {...props} period="range" range={{ from: '2026-08-01', to: '2026-09-04' }}/>)
    expect(plain(card())).toContain('Отложено за годДоход минус все траты · 12 месяцев421 000 RSDв среднем 35 100 в месяц · цель вышла в 7 из 12')
    expect(screen.getByText('Пунктир — цель месяца. ✓ — отложили не меньше.')).toBeTruthy()
    expect(chart().getAllByRole('button').map(plain)).toEqual(['фев', 'мар✓', 'апр✓', 'май', 'июн✓', 'июл', 'авг✓', 'сен✓', 'окт✓', 'ноя', 'дек✓', 'янв'])
    const november = chart().getByRole('button', { name: 'ноябрь 2026' })
    fireEvent.click(november)
    expect(plain(chart().getByRole('status'))).toMatch(/ноябрь 2026Отложено[−-]8 000 RSDЦель40 000 RSD/)
    fireEvent.click(november)
    expect(chart().queryByRole('status')).toBeNull()
    rerender(<AnalyticsView {...props} theme="dark" period="week" blocks={{ ...blocks, small: ['year'] }}/>)
    expect(plain(card())).toBe('Отложено за год12 месяцев421 000цель вышла в 7 из 12')
    expect(within(card()).queryByRole('group')).toBeNull()
  })

  it('показывает −300 и +300 даже рядом с нулём и ограничивает большой минус', () => {
    const left = [-300, 300, 0, -50_000]
    const paid = incomes.slice(0, left.length)
    const spent = paid.map((row, i) => ({ ...row, categoryId: 'products', amountMinor: row.amountMinor - left[i] * 100 }))
    render(<AnalyticsView {...props} bootstrap={{ ...bootstrap, incomes: paid, expenses: spent }}/>)
    const buttons = chart().getAllByRole('button')
    expect(buttons.map((button) => getComputedStyle(button.querySelector('i')!).height)).toEqual(['4px', '3px', '0px', '12px'])
    fireEvent.click(buttons[0])
    expect(plain(chart().getByRole('status'))).toContain('Отложено−300 RSD')
  })

  it('своя сумма меняет результат и подпись цели только в марте', () => {
    const { rerender } = render(<AnalyticsView {...props}/>)
    const before = chart().getAllByRole('button').map(plain)
    const changed = { ...goal, months: [{ month: '2026-03', currency, amountMinor: 60_000_00 }] }
    rerender(<AnalyticsView {...props} bootstrap={{ ...bootstrap, goal: changed }}/>)
    expect(chart().getAllByRole('button').map(plain)).toEqual(before.map((item) => item === 'мар✓' ? 'мар' : item))
    expect(screen.getByText('6 из 12')).toBeTruthy()
    fireEvent.click(chart().getByRole('button', { name: 'март 2026' }))
    expect(plain(chart().getByRole('status'))).toContain('Цель60 000 RSD')
    fireEvent.click(chart().getByRole('button', { name: 'апрель 2026, цель вышла' }))
    expect(plain(chart().getByRole('status'))).toContain('Цель40 000 RSD')
  })

  it.each([[6, 'год'], [5, '5 месяцев'], [2, '2 месяца'], [1, '1 месяц']] as const)(
    '%i месяцев с доходами, без цели — только фактические остатки', (count, label) => {
      const paid = incomes.filter((row) => row.categoryId === 'salary').slice(0, count)
      const data = { ...bootstrap, incomes: paid, goal: undefined }
      const { rerender } = render(<AnalyticsView {...props} bootstrap={data}/>)
      expect(screen.getByRole('heading', { name: `Отложено за ${label}` })).toBeTruthy()
      expect(chart().getAllByRole('button')).toHaveLength(count)
      expect(plain(card())).not.toMatch(/цель|✓|Пунктир/)
      rerender(<AnalyticsView {...props} bootstrap={data} blocks={{ ...blocks, small: ['year'] }}/>)
      expect(plain(card())).not.toMatch(/цель|✓/)
    })

  it.each([
    ['нет записей', []],
    ['все доходы старше года', [record('2026-01-31', 'salary', 300)]],
    ['доход этого месяца удалён', [{ ...record('2027-02-01', 'salary', 300), deletedAt: now.toISOString() }]],
  ] as const)('в обоих размерах только заголовок и «Доходов ещё нет», если %s', (_, rows) => {
    const data = { ...bootstrap, incomes: [...rows] }
    const { rerender } = render(<AnalyticsView {...props} bootstrap={data}/>)
    expect(plain(card())).toBe('Отложено за годДоходов ещё нет')
    expect(within(card()).queryByRole('group')).toBeNull()
    rerender(<AnalyticsView {...props} bootstrap={data} blocks={{ ...blocks, small: ['year'] }}/>)
    expect(plain(card())).toBe('Отложено за годДоходов ещё нет')
  })

  it('определяет первый месяц с доходом по времени телефона', () => {
    const first = { ...record('2027-02-01', 'salary', 300), occurredAt: '2027-01-31T23:30:00Z' }
    render(<AnalyticsView {...props} bootstrap={{ ...bootstrap, incomes: [first] }}/>)
    expect(within(card()).getByText('Доходы — только за этот месяц')).toBeTruthy()
  })

  it('показывает пустой вид до закрытия первого месяца с доходом', () => {
    const current = incomes.filter((item) => item.occurredAt.startsWith('2027-02'))
    const { rerender } = render(<AnalyticsView {...props} bootstrap={{ ...bootstrap, incomes: current }}/>)
    expect(plain(card())).toBe('Отложено за годДоходы — только за этот месяцПокажем, когда закончится первый месяц с доходом. Прошлые доходы можно внести на «Расходе».')
    expect(within(card()).queryByRole('button')).toBeNull()
    rerender(<AnalyticsView {...props} bootstrap={{ ...bootstrap, incomes: current }} today="2027-03-01"/>)
    expect(plain(card())).toContain('81 300 RSD')
    expect(chart().getByRole('button', { name: 'февраль 2027, цель вышла' })).toBeTruthy()
  })

  it('не засчитывает цель по неполной сумме при отсутствии курса траты', () => {
    const foreign = expenses.map((row, i) => i ? row : { ...row, currency: 'EUR' })
    render(<AnalyticsView {...props} bootstrap={{ ...bootstrap, expenses: foreign }}/>)
    expect(screen.getByText('Не все суммы удалось перевести в RSD')).toBeTruthy()
    expect(plain(card())).not.toMatch(/цель вышла|✓/)
  })

  it('курс траты за месяц без доходов для годового итога не нужен', () => {
    const foreign = expenses.map((row, i) => i ? row : { ...row, currency: 'EUR' })
    const paid = incomes.filter((row) => !row.occurredAt.startsWith('2026-02'))
    render(<AnalyticsView {...props} bootstrap={{ ...bootstrap, expenses: foreign, incomes: paid }}/>)
    expect(plain(card())).toContain('11 месяцев383 000 RSD')
    expect(chart().getAllByRole('button')).toHaveLength(11)
  })

  it('не запрашивает скрытую карточку, использует данные сервера с сетью и телефона без неё', async () => {
    vi.spyOn(api, 'getAnalytics').mockResolvedValue({ currency, from: today, to: today, totalMinor: 0, expenseCount: 0, convertedCount: 0, rateDate: null, missingCurrencies: [], daily: [], categories: [], tags: [], weekdays: [], calendar: [] })
    const response = fallbackBalance({ ...bootstrap, incomes, incomeCategories, expenses: [] }, currency, yearPeriod(today), timeZone)
    const request = vi.spyOn(api, 'getBalance').mockResolvedValue(response)
    const { rerender } = render(<AnalyticsView {...props} online blocks={{ shown: [], hidden: blocks.hidden }}/>)
    expect(screen.queryByRole('heading', { name: 'Отложено за год' })).toBeNull()
    expect(request).not.toHaveBeenCalled()
    rerender(<AnalyticsView {...props} online/>)
    await screen.findByText('12 из 12')
    expect(request.mock.calls[0][1]).toMatchObject({ from: '2026-02-01', seriesFrom: '2026-02-01', to: '2027-01-31' })
    expect(plain(card())).toContain('2 555 000 RSD')
    rerender(<AnalyticsView {...props}/>)
    expect(plain(card())).toContain('421 000 RSD')
  })
})
