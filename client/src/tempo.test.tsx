// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AnalyticsView } from './screens/Analytics'
import type { WorkspaceBootstrap } from './types'
import { categories, currency, expenses, goal, incomeCategories, incomes, now, record, timeZone } from './test/fixtures/february-2027'

vi.mock('./AnalyticsCharts', () => ({ default: () => null }))

const today = '2027-02-15'
const workspace = { id: 'home', name: 'Дом', role: 'member' as const, version: 1, joinedAt: now.toISOString(), currency }
const data: WorkspaceBootstrap = {
  workspaceId: workspace.id, workspace, defaultAnalyticsCurrency: currency, serverTime: now.toISOString(),
  categories, expenses, goal, incomeCategories, incomes,
  currencies: [{ code: currency, decimals: 2, name: 'Динар', symbol: currency }, { code: 'EUR', decimals: 2, name: 'Евро', symbol: '€' }],
  rates: { base: 'RSD', date: today, ratesToRsd: { RSD: 1 } },
}
const at = new Date('2027-02-02T08:50:00+01:00')
const early = {
  ...data, expenses: expenses.filter((item) => Date.parse(item.occurredAt) <= at.getTime()),
  incomes: incomes.filter((item) => Date.parse(item.occurredAt) <= at.getTime()),
}
const blocks = { shown: ['pace'], hidden: ['balance', 'trend', 'categories', 'tags', 'weekdays'] }
const props = { userId: 'member', workspaceId: workspace.id, timeZone, today, period: 'month' as const, theme: 'light' as const, online: false, blocks, bootstrap: data }
const card = () => screen.getByRole('heading', { name: 'Темп' }).closest('.chart-card')!
const text = () => card().textContent!.replace(/\s/g, ' ')
const tap = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))

afterEach(cleanup)

describe('«Темп» в аналитике', () => {
  it('показывает оба размера без «Итога», с суммой цели и округлённой маленькой подписью', () => {
    const view = render(<AnalyticsView {...props}/>)
    expect(text()).toContain('Если тратить как сейчас, к концу месяца')
    expect(text()).toContain('≈ 188 700 RSD')
    expect(text()).toContain('обязательные 68 700 + остальные по 30 000 в неделю')
    expect(text()).toContain('Отложится · цель 40 000')
    expect(text()).toContain('≈ 21 300 RSD')
    expect(text()).not.toContain('Прошлый месяц')
    view.rerender(<AnalyticsView {...props} theme="dark" blocks={{ ...blocks, small: ['pace'] }}/>)
    expect(text()).toContain('к концу месяца')
    expect(text()).toContain('≈ 188,7 тыс.')
    expect(text()).toContain('отложится ≈ 21,3 тыс.')
  })

  it.each([false, true])('выделяет красным только отрицательную сумму «Отложится» (маленькая карточка — %s)', (small) => {
    const layout = small ? { ...blocks, small: ['pace'] } : blocks
    const spent = { ...data, expenses: [...expenses, record(today, 'rent', 40_000)] }
    const view = render(<AnalyticsView {...props} blocks={layout} bootstrap={spent}/>)
    const redAmount = () => card().querySelector('.danger')
    expect(redAmount()?.textContent?.replace(/\s/g, ' ')).toBe(small ? '≈ −18,7 тыс.' : '≈ −18 700 RSD')
    if (small) expect(text()).toContain('отложится ≈ −18,7 тыс.')

    view.rerender(<AnalyticsView {...props} blocks={layout}/>)
    expect(text()).toContain(small ? 'отложится ≈ 21,3 тыс.' : '≈ 21 300 RSD')
    expect(redAmount()).toBeNull()
  })

  it('2-го ждёт зарплату, после снятия отметок показывает прежние 742 000 и сравнение с январём', () => {
    const second = { ...props, today: '2027-02-02', bootstrap: early }
    const view = render(<AnalyticsView {...second}/>)
    expect(text()).toContain('≈ 208 700 RSD')
    expect(text()).toContain('≈ 1 300 RSD')
    view.rerender(<AnalyticsView {...second} blocks={{ ...blocks, small: ['pace'] }}/>)
    expect(text()).toContain('отложится ≈ 1,3 тыс.')
    const unmarked = { ...early, categories: categories.map((item) => ({ ...item, obligatory: false })) }
    view.rerender(<AnalyticsView {...second} bootstrap={unmarked}/>)
    expect(text()).toContain('≈ 742 000 RSD')
    expect(text()).toContain('Прошлый месяц целиком — 224 000 RSD')
    expect(text()).not.toContain('Отложится')
    view.rerender(<AnalyticsView {...second} bootstrap={unmarked} blocks={{ ...blocks, small: ['pace'] }}/>)
    expect(text()).toContain('≈ 742 тыс.')
    expect(text()).toContain('к концу месяца')
    expect(text()).not.toContain('отложится')
  })

  it('без сети сразу учитывает обязательную трату и доход, а остальные траты — со следующего дня', () => {
    const view = render(<AnalyticsView {...props}/>)
    const spent = { ...data, expenses: [...expenses, record(today, 'rent', 1_000), record(today, 'products', 15_000)] }
    view.rerender(<AnalyticsView {...props} bootstrap={spent}/>)
    expect(text()).toContain('≈ 189 700 RSD')
    expect(text()).toContain('≈ 20 300 RSD')
    const paid = { ...spent, incomes: [...incomes, record(today, 'freelance', 5_000)] }
    view.rerender(<AnalyticsView {...props} bootstrap={paid}/>)
    expect(text()).toContain('≈ 25 300 RSD')
    view.rerender(<AnalyticsView {...props} bootstrap={paid} today="2027-02-16"/>)
    expect(text()).toContain('≈ 209 700 RSD')
    expect(text()).toContain('≈ 5 300 RSD')
  })

  it('показывает отложенное без цели, в том числе ноль, и убирает строку без дохода', () => {
    const exact = { ...data, goal: undefined, incomes: [record(today, 'salary', 188_700)] }
    const view = render(<AnalyticsView {...props} bootstrap={exact}/>)
    expect(text()).toContain('Отложится')
    expect(text()).toContain('≈ 0 RSD')
    expect(text()).not.toContain('цель')
    view.rerender(<AnalyticsView {...props} bootstrap={{ ...data, incomes: [] }}/>)
    expect(text()).toContain('≈ 188 700 RSD')
    expect(text()).not.toMatch(/Отложится|цель/)
  })

  it('показывает прогноз и свою цель в выбранной валюте аналитики', () => {
    const days = [...expenses, ...incomes].map((item) => item.occurredAt.slice(0, 10))
    const daily = Object.fromEntries([...days, today].map((day) => [day, { EUR: 100 }]))
    const euro = { ...data, settings: { analyticsCurrency: 'EUR' }, rates: { ...data.rates, daily },
      goal: { ...goal, months: [{ month: '2027-02', currency, amountMinor: 60_000_00 }] } }
    const view = render(<AnalyticsView {...props} bootstrap={euro}/>)
    expect(text()).toContain('≈ 1 887 EUR')
    expect(text()).toContain('Отложится · цель 600')
    expect(text()).toContain('≈ 213 EUR')
    view.rerender(<AnalyticsView {...props} bootstrap={{ ...euro, rates: data.rates }}/>)
    expect(text()).toContain('Нет курса')
    expect(text()).not.toContain('≈')
  })

  it('без курса сегодняшней покупки прогноз по вчера известен, без курса дохода неизвестно только отложенное', () => {
    const purchase = { ...record(today, 'products', 10), currency: 'EUR' }
    const view = render(<AnalyticsView {...props} bootstrap={{ ...data, expenses: [...expenses, purchase] }}/>)
    expect(text()).toContain('≈ 188 700 RSD')
    expect(text()).toContain('≈ 21 300 RSD')
    const extra = { ...record(today, 'freelance', 10), currency: 'EUR' }
    view.rerender(<AnalyticsView {...props} bootstrap={{ ...data, incomes: [...incomes, extra] }}/>)
    expect(text()).toContain('≈ 188 700 RSD')
    expect(text()).toContain('Нет курса')
    expect(text()).not.toContain('≈ 21 300 RSD')
  })

  it('при фокусе на категории или теге растягивает только выбранные траты, без подписи про цель', () => {
    const tagged = { ...data, tags: [{ id: 'food', name: 'еда', color: null, sortOrder: 0, createdAt: now.toISOString(), updatedAt: now.toISOString(), version: 1 }],
      expenses: expenses.map((item) => item.categoryId === 'products' ? { ...item, tagIds: ['food'] } : item) }
    render(<AnalyticsView {...props} bootstrap={tagged} blocks={{ shown: ['pace', 'categories', 'tags'], hidden: ['balance', 'trend', 'weekdays'] }}/>)
    tap(/^Аренда/)
    expect(text()).toContain('≈ 93 333 RSD')
    expect(text()).not.toMatch(/обязательные|Отложится/)
    tap('Сбросить фильтры, Аренда')
    expect(text()).toContain('≈ 188 700 RSD')
    tap(/^#еда/)
    expect(text()).toContain('≈ 112 000 RSD')
    expect(text()).not.toMatch(/обязательные|Отложится/)
    tap('Сбросить фильтры, #еда')
    tap(/^Без тега/)
    expect(text()).toContain('≈ 128 240 RSD')
  })

  it('в «Неделе», в «Датах» даже на весь февраль и в прошлом месяце сохраняет прежний расчёт', () => {
    render(<AnalyticsView {...props} bootstrap={early} today="2027-02-02" range={{ from: '2027-02-01', to: '2027-02-28' }}/>)
    tap('Неделя')
    expect(text()).toContain('к концу недели')
    expect(text()).toContain('≈ 185 500 RSD')
    tap('Даты')
    expect(text()).toContain('к концу периода')
    expect(text()).toContain('≈ 742 000 RSD')
    tap('Месяц')
    tap('Предыдущий месяц')
    expect(text()).toContain('За весь период')
    expect(text()).toContain('224 000 RSD')
    expect(text()).toContain('Прошлый месяц целиком — 166 000 RSD')
    expect(text()).not.toMatch(/обязательные|Отложится/)
    tap('Следующий месяц')
    expect(text()).toContain('≈ 208 700 RSD')
  })
})
