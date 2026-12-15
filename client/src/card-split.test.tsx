// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fallbackBalance } from './balance'
import { weekLine } from './money-math'
import { AnalyticsView, fallbackAnalytics } from './screens/Analytics'
import { WeekSheet } from './screens/Week'
import { categories, currency, expenses, goal, incomeCategories, incomes, now, record, timeZone, variableUtilities } from './test/fixtures/february-2027'
import type { BlockLayout, WorkspaceBootstrap } from './types'
import * as api from './workspace-api'

vi.mock('./AnalyticsCharts', () => ({ default: () => null }))

const today = '2027-02-15'
const workspace = { id: 'home', name: 'Дом', role: 'member' as const, version: 1, joinedAt: now.toISOString(), currency }
const data: WorkspaceBootstrap = {
  workspaceId: workspace.id, workspace, defaultAnalyticsCurrency: currency, serverTime: now.toISOString(),
  categories, expenses, goal, incomeCategories, incomes,
  currencies: [{ code: currency, decimals: 2, name: 'Динар', symbol: currency }, { code: 'EUR', decimals: 2, name: 'Евро', symbol: '€' }],
  rates: { base: 'RSD', date: today, ratesToRsd: { RSD: 1 } },
}
const blocks = { shown: ['split'], hidden: ['balance', 'trend', 'categories', 'tags', 'weekdays'] }
const props = { userId: 'member', workspaceId: workspace.id, timeZone, today, period: 'month' as const, theme: 'light' as const, online: false, blocks, bootstrap: data }
const name = 'Обязательные и остальные'
const card = () => screen.getByRole('heading', { name }).parentElement!
const text = () => card().textContent!.replace(/\s/g, ' ')
const tap = (label: string) => fireEvent.click(screen.getByRole('button', { name: label }))
const weeks = (view = card()) => within(view).getByRole('group', { name: 'Остальные траты по неделям' }).textContent!.replace(/\s/g, ' ')

afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe(name, () => {
  it('ждёт в настройке даже с целью, возвращается маленькой после удаления и добавления', () => {
    function Phone({ editing }: { editing: boolean }) {
      const [layout, setLayout] = useState<BlockLayout>({ shown: [], hidden: blocks.hidden })
      return <AnalyticsView {...props} editing={editing} blocks={layout}
        onScreensChange={(patch) => patch.analyticsBlocks && setLayout(patch.analyticsBlocks)}/>
    }
    const view = render(<Phone editing={false}/>)
    expect(screen.queryByRole('heading', { name })).toBeNull()
    view.rerender(<Phone editing/>)
    expect(screen.getByText('сколько ушло на остальное и сколько можно дальше')).toBeTruthy()
    tap(`Вернуть «${name}»`)
    tap(`Размер «${name}»: большая, сделать маленькой`)
    tap(`Убрать «${name}»`)
    tap(`Вернуть «${name}»`)
    view.rerender(<Phone editing={false}/>)
    expect(text()).toBe(`${name}остальные60 000можно 101 300 за месяц`)
  })

  it('ставит график сразу под суммами и без сети показывает сегодняшнюю трату в обоих графиках', () => {
    const { rerender } = render(<AnalyticsView {...props}/>)
    const rows = `${name}За февраль, по 15-еОбязательные68 700Остальные · можно 101 300 за месяц`
    expect(text()).toBe(rows + '60 000' + weeks())
    expect(weeks()).toBe('30 4001–729 6008–14можно 20 65015–21 · этаможно 20 65022–28')
    const extra = { ...record(today, 'products', 5_000), pending: true }
    const updated = { ...data, expenses: [...expenses, extra] }
    rerender(<AnalyticsView {...props} theme="dark" bootstrap={updated}/>)
    expect(text()).toBe(rows + '65 000' + weeks())
    expect(weeks()).toContain('5 000можно ещё 18 15015–21 · эта')
    const chart = weeks()
    const line = weekLine(updated, currency, today, timeZone)
    if (line?.kind !== 'week') throw new Error('Ожидалась неделя до цели')
    rerender(<WeekSheet line={line} selected={currency} currencies={data.currencies} onClose={vi.fn()}/>)
    const sheet = screen.getByRole('dialog', { name: 'Неделя до цели' })
    expect(sheet.textContent!.replace(/\s/g, ' ')).toContain('Тратили по 30 000.')
    expect(weeks(sheet)).toBe(chart)
  })

  it('для прошлого месяца, недели и своих дат берёт весь месяц окончания без «дальше»', () => {
    const view = render(<AnalyticsView {...props}/>)
    tap('Предыдущий месяц')
    const january = text()
    expect(january).toContain('За январь')
    expect(january).toContain('Остальные · можно было 136 300155 300')
    expect(january).not.toMatch(/дальше|неделю|эта|по 31-е/)
    expect(weeks()).not.toContain('можно')
    expect(weeks()).toContain('29–31')
    view.rerender(<AnalyticsView {...props} period="range" range={{ from: '2026-12-22', to: '2027-01-01' }}/>)
    expect(text()).toBe(january)
    view.rerender(<AnalyticsView {...props} period="range" range={{ from: '2026-12-22', to: '2027-01-01' }} blocks={{ ...blocks, small: ['split'] }}/>)
    expect(text()).toBe(`${name}остальные155 300за январь`)
    view.rerender(<AnalyticsView {...props} period="week" today="2027-01-04"/>)
    tap('Предыдущая неделя')
    expect(text()).toContain('За январь, по 4-е')
    view.rerender(<AnalyticsView {...props} period="range" range={{ from: '2027-01-25', to: '2027-03-01' }}/>)
    expect(text()).toContain('За февраль, по 15-е')
  })

  it('в январе до первой цели показывает только факт в обоих размерах и не запрашивает историю для среднего', async () => {
    const bootstrap = { ...data, goal: { plans: [{ fromMonth: '2027-02', currency, amountMinor: 40_000_00 }], months: [] },
      expensesSince: '2027-01-01', olderExpenses: 10, expenses: expenses.filter((row) => row.occurredAt >= '2027-01') }
    const january = { ...props, bootstrap, period: 'range' as const, range: { from: '2026-12-25', to: '2027-01-03' }, online: true }
    vi.spyOn(api, 'getAnalytics').mockImplementation(async (_, from, to, target) => fallbackAnalytics(bootstrap, target, from, to, null))
    const get = vi.spyOn(api, 'getBalance').mockRejectedValue(new Error('Для факта достаточно записей телефона'))
    const view = render(<AnalyticsView {...january}/>)
    expect(text()).toContain('За январьОбязательные68 700Остальные155 300')
    expect(weeks()).toContain('155 3001–7')
    expect(text()).not.toMatch(/цел|можно|дальше|оплачено|· эта/i)
    expect(within(card()).queryByRole('button')).toBeNull()
    // Запрос отчёта мог бы начаться только после асинхронного чтения очереди.
    await act(async () => view.rerender(<AnalyticsView {...january} blocks={{ ...blocks, small: ['split'] }}/>))
    expect(text()).toBe(`${name}остальные155 300за январь`)
    expect(get).not.toHaveBeenCalled()
  })

  it('без цели открывает существующую шторку, даже когда нет ни доходов, ни «Итога»', () => {
    render(<AnalyticsView {...props} bootstrap={{ ...data, goal: undefined, incomes: [] }}/>)
    expect(text()).toBe(`${name}Цели ещё нетПоставьте цель — покажем, сколько можно тратить на остальное.Поставить цель`)
    tap('Поставить цель')
    expect(screen.getByRole('dialog', { name: 'Цель месяца' })).toBeTruthy()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    tap('Закрыть')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('учитывает ожидаемый доход, без отметок относит все траты к остальным', () => {
    const early = { ...data, incomes: incomes.filter((item) => item.occurredAt < '2027-02') }
    const view = render(<AnalyticsView {...props} today="2027-02-01" bootstrap={early}/>)
    expect(text()).toContain('Обязательные68 700Остальные')
    expect(text()).toContain('можно 101 300 за месяц')
    expect(text()).not.toMatch(/потратили|дальше|в неделю|Запишите/i)
    view.rerender(<AnalyticsView {...props} today="2027-02-02" bootstrap={early}/>)
    expect(weeks()).toContain('можно 25 5008–14')
    expect(text()).not.toMatch(/потратили|дальше|в неделю|Запишите/i)
    view.rerender(<AnalyticsView {...props} bootstrap={{ ...data, categories: categories.map((item) => ({ ...item, obligatory: false })) }}/>)
    expect(text()).toContain('Обязательные · не отмеченыОстальные · можно 170 000 за месяц128 700')
  })

  it('до дня будущей записи не просит вносить её снова', () => {
    render(<AnalyticsView {...props} today="2027-02-02" bootstrap={data}/>)
    expect(text()).toContain('Доход записан на 5-е')
    expect(text()).not.toMatch(/Запишите|можно/)
  })

  it('без записанного и ожидаемого дохода просит записать его только в большой карточке', () => {
    const bootstrap = { ...data, incomes: [] }
    const view = render(<AnalyticsView {...props} bootstrap={bootstrap}/>)
    expect(text()).toContain('Остальные60 000Запишите доход февраля — тогда посчитаю')
    expect(text()).not.toContain('можно')
    expect(weeks()).toContain('30 4001–7')
    view.rerender(<AnalyticsView {...props} bootstrap={bootstrap} blocks={{ ...blocks, small: ['split'] }}/>)
    expect(text()).toBe(`${name}остальные60 000за февраль, по 15-е`)
  })

  it('показывает точную оценку коммуналки до первой траты и сразу заменяет её фактом без сети', () => {
    const view = render(<AnalyticsView {...props} bootstrap={{ ...data, expenses: variableUtilities }}/>)
    expect(text()).toContain('Обязательные69 050,50Остальные · можно 100 949,50 за месяц')
    expect(weeks()).toContain('можно 20 45022–28')
    const payment = { ...record(today, 'utilities', 2_000), pending: true }
    view.rerender(<AnalyticsView {...props} bootstrap={{ ...data, expenses: [...variableUtilities, payment] }}/>)
    expect(text()).toContain('Обязательные58 700Остальные · можно 111 300 за месяц')
    expect(weeks()).toContain('можно 25 65022–28')
  })

  it('показывает сегодняшние 45 000 в неделе без «можно ещё» и предупреждения о цели', () => {
    const extra = [record('2027-02-16', 'products', 6_800), record('2027-02-18', 'products', 45_000)]
    render(<AnalyticsView {...props} today="2027-02-18" bootstrap={{ ...data, expenses: [...expenses, ...extra] }}/>)
    expect(text()).not.toMatch(/потратили|не выйдет|минус|в неделю|дальше/i)
    expect(weeks()).toContain('51 80015–21 · эта')
    expect(weeks()).not.toContain('можно')
  })

  it.each([32_450, 50_000, 81_300, 89_300])('с покупкой на %i не повторяет подсказку на конец месяца', (amount) => {
    const spent = [...expenses, record('2027-02-25', 'products', amount)]
    render(<AnalyticsView {...props} today="2027-02-26" bootstrap={{ ...data, expenses: spent }}/>)
    expect(text()).not.toMatch(/до конца|не выйдет|минус|потратили|дальше/i)
    if (amount > 41_300) expect(weeks()).not.toContain('можно')
    else expect(weeks()).toContain('можно ещё 8 850')
  })

  it('пересчитывает свою цель и траты по курсам дня, отличает отсутствие курса от отсутствия записей', () => {
    const daily = Object.fromEntries([...expenses, ...incomes].map((row) => [row.occurredAt.slice(0, 10), { EUR: 100 }]))
    daily[today] = { EUR: 120 }
    const euro = { ...data, settings: { analyticsCurrency: 'EUR' }, rates: { ...data.rates, daily },
      goal: { ...goal, months: [{ month: '2027-02', currency, amountMinor: 60_000_00 }] } }
    const view = render(<AnalyticsView {...props} bootstrap={euro}/>)
    expect(text()).toContain('Остальные · можно 913 за месяц600')
    view.rerender(<AnalyticsView {...props} bootstrap={{ ...euro, rates: data.rates }}/>)
    expect(text()).toContain('Нет курса')
    expect(text()).not.toMatch(/Запишите|Цели ещё нет/)
  })

  it('у границы истории без сети использует факт, а для недостающей категории ждёт три месяца оплат', () => {
    const local = { ...data, expensesSince: '2027-01-01', olderExpenses: 10, expenses: expenses.filter((row) => row.occurredAt >= '2027-01') }
    const view = render(<AnalyticsView {...props} bootstrap={local}/>)
    tap('Предыдущий месяц')
    expect(text()).toContain('Обязательные68 700Остальные · можно было 136 300155 300')
    const unpaid = expenses.filter((row) => row.categoryId !== 'phone' || !row.occurredAt.startsWith('2027-01'))
    const from = (expensesSince: string) => ({ ...local, expensesSince, expenses: unpaid.filter((row) => row.occurredAt >= expensesSince) })
    view.rerender(<AnalyticsView {...props} bootstrap={from('2026-11-01')}/>)
    expect(text()).toContain('Обязательные62 000Остальные155 300')
    expect(text()).not.toContain('можно было')
    view.rerender(<AnalyticsView {...props} bootstrap={from('2026-10-01')}/>)
    expect(text()).toContain('Обязательные62 000Остальные · можно было 136 300155 300')
  })

  it('догружает недостающий месяц при сети, без сети не выдаёт пропуски за нули', async () => {
    const partial = { ...data, expensesSince: '2027-02-01', olderExpenses: 5, expenses: expenses.filter((item) => item.occurredAt.startsWith('2027-02')) }
    vi.spyOn(api, 'getAnalytics').mockImplementation(async (_, from, to, target) => fallbackAnalytics(partial, target, from, to, null))
    const get = vi.spyOn(api, 'getBalance').mockImplementation(async (_, period, target) => ({
      ...fallbackBalance({ ...data, incomes, incomeCategories }, target, period, timeZone),
      split: { incomeMinor: 245_000_00, ratesToRsd: {}, expenses: expenses.filter((row) => row.occurredAt.startsWith('2027-01'))
        .map(({ categoryId, occurredAt, amountMinor }) => ({ categoryId, date: occurredAt.slice(0, 10), amountMinor })) },
    }))
    const view = render(<AnalyticsView {...props} online bootstrap={partial}/>)
    expect(get).not.toHaveBeenCalled()
    tap('Предыдущий месяц')
    await screen.findByText(/можно было 136 300/)
    expect(text()).toContain('можно было 136 300')
    expect(get.mock.calls[0]?.[1]).toMatchObject({ withSplit: true, from: '2027-01-01', to: '2027-01-31' })
    view.rerender(<AnalyticsView {...props} online bootstrap={{ ...partial, goal: undefined }}/>)
    expect(text()).toContain('Обязательные68 700Остальные155 300')
    expect(text()).not.toMatch(/цел|можно/i)
    expect(get).toHaveBeenCalledTimes(1)
    view.rerender(<AnalyticsView {...props} bootstrap={partial}/>)
    expect(text()).toContain('Не загружено')
    expect(text()).not.toContain('155 300')
  })
})
