// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AnalyticsView, EntryView, HistoryView, SettingsView } from './App'
import { balanceCaption, balanceMonths, balancePeriod, fallbackBalance } from './balance'
import { usualIncomes } from './screens/Entry'
import * as workspaceApi from './workspace-api'
import type { AuthenticatedSession, BlockLayout, Expense, Income, IncomeCategory, WorkspaceBootstrap } from './types'
import { localDateKey, shiftDateKey } from './utils'

vi.mock('./AnalyticsCharts', () => ({ default: () => null }))

// Разряды в ru-RU разделены неразрывным пробелом: в проверках он обычный.
const plain = (text: string | null | undefined) => (text ?? '').replace(/\s/g, ' ')

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const at = '2026-08-01T00:00:00.000Z'
const salary: IncomeCategory = { id: 'salary', name: 'Зарплата', color: '#3b7a4c', emoji: '💼', sortOrder: 0, createdAt: at, updatedAt: at, archivedAt: null, version: 1 }
const freelance: IncomeCategory = { id: 'freelance', name: 'Подработка', color: '#79a9d1', emoji: '💻', sortOrder: 1, createdAt: at, updatedAt: at, archivedAt: null, version: 1 }
const gifts: IncomeCategory = { id: 'gifts', name: 'Подарки', color: null, emoji: '🎁', sortOrder: 2, createdAt: at, updatedAt: at, archivedAt: '2026-08-02T00:00:00.000Z', version: 2 }

const spent = (id: string, amountMinor: number, occurredAt: string, extra: Partial<Expense> = {}): Expense => ({ id, amountMinor, currency: 'RSD', categoryId: 'products', note: null, tagIds: [], occurredAt, createdAt: occurredAt, updatedAt: occurredAt, version: 1, deletedAt: null, ...extra })
const earned = (id: string, amountMinor: number, occurredAt: string, extra: Partial<Income> = {}): Income => ({ id, amountMinor, currency: 'RSD', categoryId: 'salary', note: null, occurredAt, createdAt: occurredAt, updatedAt: occurredAt, version: 1, deletedAt: null, ...extra })

function bootstrapWith(overrides: Partial<WorkspaceBootstrap> = {}): WorkspaceBootstrap {
  const workspace = { id: 'workspace-a', name: 'Дом', role: 'owner' as const, version: 1, joinedAt: at }
  return {
    workspaceId: workspace.id,
    workspace,
    categories: [{ id: 'products', name: 'Продукты', color: '#758d69', placement: 'main', sortOrder: 0, createdAt: at, updatedAt: at, archivedAt: null, version: 1 }],
    currencies: [{ code: 'RSD', name: 'Сербский динар', symbol: 'дин.', decimals: 2 }, { code: 'EUR', name: 'Евро', symbol: '€', decimals: 2 }],
    rates: { base: 'RSD', date: '2026-11-20', ratesToRsd: { RSD: 1, EUR: 117 } },
    tags: [],
    expenses: [],
    incomeCategories: [salary, freelance, gifts],
    incomes: [],
    defaultAnalyticsCurrency: 'RSD',
    serverTime: '2026-11-20T14:00:00.000Z',
    ...overrides,
  }
}

describe('balance of a month', () => {
  it('counts a week inside its month up to today, a month up to today and own dates as they are', () => {
    // Прошлая неделя целиком в октябре: итог за весь октябрь, а ряд — полгода по октябрь.
    expect(balancePeriod('week', '2026-10-26', '2026-11-01', '2026-11-20')).toEqual({ from: '2026-11-01', to: '2026-11-20', seriesFrom: '2026-06-01', kind: 'month' })
    expect(balancePeriod('week', '2026-10-19', '2026-10-25', '2026-11-20')).toEqual({ from: '2026-10-01', to: '2026-10-31', seriesFrom: '2026-05-01', kind: 'month' })
    expect(balancePeriod('month', '2026-11-01', '2026-11-20', '2026-11-20')).toEqual({ from: '2026-11-01', to: '2026-11-20', seriesFrom: '2026-06-01', kind: 'month' })
    expect(balancePeriod('range', '2026-11-03', '2026-11-17', '2026-11-20')).toEqual({ from: '2026-11-03', to: '2026-11-17', seriesFrom: '2026-06-01', kind: 'range' })
    // Ряд не начинается позже самих дат: сервер иначе откажет.
    expect(balancePeriod('range', '2025-01-10', '2026-11-17', '2026-11-20').seriesFrom).toBe('2025-01-10')
    expect(balanceMonths('2026-10-15', '2027-01-02')).toEqual(['2026-10', '2026-11', '2026-12', '2027-01'])
  })

  it('names the month in the caption, with the year only when it is not this one', () => {
    expect(balanceCaption({ from: '2026-11-01', kind: 'month' }, '2026-11-20')).toBe('За ноябрь')
    expect(balanceCaption({ from: '2025-05-01', kind: 'month' }, '2026-11-20')).toBe('За май 2025')
    expect(balanceCaption({ from: '2026-11-03', kind: 'range' }, '2026-11-20')).toBe('За выбранные дни')
  })

  it('adds up incomes and spending in one currency, by month and by income category, like the server', () => {
    const source = {
      expenses: [
        spent('a', 40_000_00, '2026-11-05T10:00:00.000Z'),
        spent('b', 100_00, '2026-11-06T10:00:00.000Z', { currency: 'EUR' }),
        spent('voided', 999_00, '2026-11-07T10:00:00.000Z', { voidedAt: '2026-11-08T10:00:00.000Z' }),
        spent('deleted', 999_00, '2026-11-07T10:00:00.000Z', { deletedAt: '2026-11-08T10:00:00.000Z' }),
        spent('october', 30_000_00, '2026-10-10T10:00:00.000Z'),
      ],
      incomes: [
        earned('pay', 150_000_00, '2026-11-02T10:00:00.000Z'),
        earned('side', 200_00, '2026-11-12T10:00:00.000Z', { categoryId: 'freelance', currency: 'EUR' }),
        earned('lost', 5_00, '2026-11-13T10:00:00.000Z', { categoryId: 'freelance', currency: 'XXX' }),
        earned('removed', 1_00, '2026-11-12T10:00:00.000Z', { deletedAt: '2026-11-13T10:00:00.000Z' }),
        earned('october-pay', 140_000_00, '2026-10-02T10:00:00.000Z'),
      ],
      incomeCategories: [salary, freelance],
      currencies: bootstrapWith().currencies,
      // Курсы дня записей, как их кладёт сервер: евро по 117 динаров.
      rates: { ...bootstrapWith().rates, daily: Object.fromEntries(['2026-11-06', '2026-11-12', '2026-11-13'].map((date) => [date, { RSD: 1, EUR: 117 }])) },
    }
    const balance = fallbackBalance(source, 'RSD', { from: '2026-11-01', to: '2026-11-20', seriesFrom: '2026-10-01' })
    // Доход без курса считается записью периода, но не входит в сумму.
    expect([balance.incomeMinor, balance.incomeCount, balance.expenseMinor, balance.expenseCount]).toEqual([150_000_00 + 23_400_00, 3, 40_000_00 + 11_700_00, 2])
    expect(balance.months).toEqual([{ month: '2026-10', incomeMinor: 140_000_00, expenseMinor: 30_000_00 }, { month: '2026-11', incomeMinor: 173_400_00, expenseMinor: 51_700_00 }])
    expect(balance.incomeCategories.map((item) => [item.name, item.amountMinor, item.count])).toEqual([['Зарплата', 150_000_00, 1], ['Подработка', 23_400_00, 2]])
    expect(balance.missingCurrencies).toEqual(['XXX'])
  })
})

describe('rates of the balance', () => {
  const month = { from: '2026-11-01', to: '2026-11-30', seriesFrom: '2026-11-01' }
  const currencies = [...bootstrapWith().currencies, { code: 'USD', name: 'Доллар США', symbol: '$', decimals: 2 }, { code: 'GBP', name: 'Фунт', symbol: '£', decimals: 2 }]
  const totals = (incomes: Income[], rates: WorkspaceBootstrap['rates'], target: string) => {
    const balance = fallbackBalance({ expenses: [], incomes, incomeCategories: [salary], currencies, rates }, target, month)
    return [balance.incomeMinor, balance.incomeCount, balance.missingCurrencies]
  }

  it('turns a fractional sum the way the server does: 13 USD at 1 EUR = 117,21 RSD = 1,2 USD is 1 269,78 RSD', () => {
    const rates = { base: 'RSD' as const, date: '2026-11-20', ratesToRsd: { RSD: 1 }, daily: { '2026-11-04': { RSD: 1, EUR: 117.21, USD: 117.21 / 1.2 } } }
    expect(totals([earned('side', 13_00, '2026-11-04T10:00:00.000Z', { currency: 'USD' })], rates, 'RSD')).toEqual([1_269_78, 1, []])
  })

  it('takes only the rate of the day and never the latest one: without it the total is incomplete', () => {
    // В день дохода 1 EUR = 117 RSD = 0,8 GBP, последний курс — 0,9 GBP.
    const latest = { RSD: 1, EUR: 117, GBP: 117 / 0.9 }
    const pay = [earned('pay', 11_700_00, '2026-11-03T10:00:00.000Z')]
    const withoutPound = { base: 'RSD' as const, date: '2026-11-20', ratesToRsd: latest, daily: { '2026-11-03': { RSD: 1, EUR: 117 } } }
    expect(totals(pay, withoutPound, 'GBP')).toEqual([0, 1, ['RSD']])
    const withPound = { ...withoutPound, daily: { '2026-11-03': { RSD: 1, EUR: 117, GBP: 117 / 0.8 } } }
    expect(totals(pay, withPound, 'GBP')).toEqual([80_00, 1, []])
    // Последний курс динара — на 20 ноября, а последний курс фунта (0,9) — на 21-е: у каждой валюты своя дата, и ко дню
    // дохода 20-го курс фунта из последних не относится — итог неполный, а не 90 GBP. Так же с записью, внесённой после
    // снимка: курса её дня в снимке нет.
    const lastDay = { ...withoutPound, daily: { '2026-11-20': { RSD: 1, EUR: 117 } } }
    expect(totals([earned('last', 11_700_00, '2026-11-20T10:00:00.000Z')], lastDay, 'GBP')).toEqual([0, 1, ['RSD']])
    expect(totals([earned('late', 11_700_00, '2026-11-21T10:00:00.000Z')], lastDay, 'GBP')).toEqual([0, 1, ['RSD']])
  })
})

describe('incomes in the operation queue', () => {
  it('sends an income without tags and explains its problems in its own words', () => {
    const income = earned('pay', 1_000_00, '2026-11-02T10:00:00.000Z', { version: 3 })
    const create = workspaceApi.buildExpenseOperation('user-a', 'workspace-a', 'createIncome', income, 'op-1', at)
    expect(create.payload).toEqual({ id: 'pay', amountMinor: 1_000_00, currency: 'RSD', categoryId: 'salary', note: null, occurredAt: '2026-11-02T10:00:00.000Z' })
    expect(workspaceApi.buildExpenseOperation('user-a', 'workspace-a', 'updateIncome', income, 'op-2', at).payload).toEqual(expect.objectContaining({ version: 2 }))
    expect(workspaceApi.buildExpenseOperation('user-a', 'workspace-a', 'deleteIncome', income, 'op-3', at).payload).toEqual({ id: 'pay', version: 3 })
    expect(workspaceApi.buildExpenseOperation('user-a', 'workspace-a', 'createExpense', spent('a', 1, at, { tagIds: ['t'] }), 'op-4', at).payload).toEqual(expect.objectContaining({ tagIds: ['t'] }))
    expect(workspaceApi.describeOutboxIssue({ type: 'updateIncome', status: 'conflict' })).toBe('Этот доход уже изменили с другого устройства.')
    expect(workspaceApi.describeOutboxIssue({ type: 'createExpense', status: 'conflict' })).toBe('Этот расход уже изменили с другого устройства.')
  })
})

describe('usual incomes', () => {
  const now = Date.parse('2026-11-20T12:00:00.000Z')
  const daysAgo = (days: number) => new Date(now - days * 86_400_000).toISOString()

  it('counts an income as usual after two equal ones in half a year, the most frequent first', () => {
    const incomes = [
      earned('nov', 210_000_00, daysAgo(15)), earned('oct', 210_000_00, daysAgo(46)), earned('sep', 210_000_00, daysAgo(76)),
      earned('side-1', 35_000_00, daysAgo(20), { categoryId: 'freelance' }), earned('side-2', 35_000_00, daysAgo(150), { categoryId: 'freelance' }),
      // Одна подработка на другую сумму — ещё не «как обычно».
      earned('once', 12_000_00, daysAgo(3), { categoryId: 'freelance' }),
    ]
    const usual = usualIncomes(incomes, [salary, freelance], now)
    expect(usual.map((item) => [item.categoryId, item.amountMinor, item.count])).toEqual([['salary', 210_000_00, 3], ['freelance', 35_000_00, 2]])
    // У дохода тегов нет; последний раз — самый свежий из одинаковых.
    expect(usual[0]).toMatchObject({ tagIds: [], currency: 'RSD', last: daysAgo(15) })
  })

  it('leaves out deleted incomes, hidden categories, other currencies and what is older than half a year', () => {
    const incomes = [
      earned('a', 100_00, daysAgo(1)), earned('b', 100_00, daysAgo(2), { deletedAt: daysAgo(1) }),
      earned('c', 100_00, daysAgo(3), { currency: 'EUR' }), earned('d', 100_00, daysAgo(200)),
      earned('e', 50_00, daysAgo(1), { categoryId: 'gifts' }), earned('f', 50_00, daysAgo(2), { categoryId: 'gifts' }),
    ]
    expect(usualIncomes(incomes, [salary, gifts], now)).toEqual([])
    // Равные по числу — свежие первыми, и не больше четырёх.
    const many = ['p', 'q', 'r', 's', 't'].flatMap((key, index) => [earned(`${key}1`, (index + 1) * 100_00, daysAgo(10 + index)), earned(`${key}2`, (index + 1) * 100_00, daysAgo(40 + index))])
    expect(usualIncomes(many, [salary], now).map((item) => item.amountMinor)).toEqual([100_00, 200_00, 300_00, 400_00])
  })
})

// «Расход» с настоящим состоянием: сохранённый доход попадает в свой список, а не к тратам.
function EntryHarness({ initial, onChange, openId = null, blocks }: { initial: WorkspaceBootstrap; onChange?: (next: WorkspaceBootstrap) => void; openId?: string | null; blocks?: BlockLayout }) {
  const [bootstrap, setBootstrap] = useState(initial)
  const [currentId, setCurrentId] = useState<string | null>(openId)
  outside = { setBootstrap, currentId, setCurrentId }
  useEffect(() => { onChange?.(bootstrap) }, [bootstrap, onChange])
  return <EntryView userId="user-a" workspaceId="workspace-a" workspace={bootstrap.workspace} bootstrap={bootstrap} setBootstrap={setBootstrap} currentId={currentId} setCurrentId={setCurrentId} refreshPending={vi.fn()} onDraftDirtyChange={vi.fn()} active blocks={blocks}/>
}
let outside: { setBootstrap: React.Dispatch<React.SetStateAction<WorkspaceBootstrap>>; currentId: string | null; setCurrentId: (id: string | null) => void }

const checkedKind = () => within(screen.getByRole('radiogroup', { name: 'Что записываем' })).getAllByRole('radio').find((node) => node.getAttribute('aria-checked') === 'true')?.textContent

describe('writing down an income', () => {
  it('switches the card to «Доход», shows only income categories and saves into the list of incomes, like an expense', async () => {
    const submit = vi.spyOn(workspaceApi, 'submitExpenseOperation').mockResolvedValue(null)
    let latest = bootstrapWith()
    const { container } = render(<EntryHarness initial={latest} onChange={(next) => { latest = next }}/>)
    const kinds = screen.getByRole('radiogroup', { name: 'Что записываем' })
    expect(within(kinds).getByRole('radio', { name: 'Расход' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('button', { name: 'Продукты' })).not.toBeNull()

    fireEvent.click(within(kinds).getByRole('radio', { name: 'Доход' }))
    expect(within(kinds).getByRole('radio', { name: 'Доход' }).getAttribute('aria-checked')).toBe('true')
    // Плитки — категории доходов, скрытая среди них не стоит; категорий трат нет.
    expect(screen.queryByRole('button', { name: 'Продукты' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Подарки/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '5' }))
    // Сумма дохода — с плюсом и зелёная.
    const amount = container.querySelector('.entry-card:not(.aside) .amount-value')!
    expect([amount.classList.contains('income'), amount.getAttribute('aria-label'), amount.textContent]).toEqual([true, 'Сумма дохода', '+5'])
    fireEvent.click(screen.getByRole('button', { name: /Подработка/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить 5 RSD' }))

    await waitFor(() => expect(submit).toHaveBeenCalled())
    expect(submit.mock.calls[0]?.[2]).toBe('createIncome')
    expect(submit.mock.calls[0]?.[3]).toEqual(expect.objectContaining({ amountMinor: 5_00, categoryId: 'freelance', currency: 'RSD' }))
    expect(submit.mock.calls[0]?.[3]).not.toHaveProperty('tagIds')
    await waitFor(() => expect(latest.incomes?.map((item) => item.categoryId)).toEqual(['freelance']))
    expect(latest.expenses).toEqual([])
    // Сохраняется, как расход: первая запись объясняется один раз, дальше карточка уезжает молча — о сохранении слышит
    // только экранный диктор.
    expect(await screen.findByText('Записано. Домашних можно пригласить в настройках, строка «Участники»')).not.toBeNull()
    expect(screen.getByText('Доход добавлен', { selector: '.sr-only' })).not.toBeNull()
    expect(screen.queryByText('Доход добавлен', { selector: '.toast span' })).toBeNull()
    // Следующая запись — снова расход: доход записывают редко.
    expect(checkedKind()).toBe('Расход')
    expect(screen.getByRole('button', { name: 'Продукты' })).not.toBeNull()
  })

  it('deletes a saved income with «Вернуть» right away and returns it on top of the deleted version', async () => {
    let answer!: (value: null) => void
    const submit = vi.spyOn(workspaceApi, 'submitExpenseOperation').mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    const undo = vi.spyOn(workspaceApi, 'undoIncomeDeletion').mockImplementation(async (_userId, _workspaceId, deletion, _operationId, original, updatedAt) => {
      await deletion
      return { restored: { ...original, deletedAt: null, version: original.version + 2, updatedAt }, result: null }
    })
    const expenseUndo = vi.spyOn(workspaceApi, 'undoExpenseDeletion')
    let latest: WorkspaceBootstrap | null = null
    render(<EntryHarness initial={bootstrapWith({ incomes: [earned('pay', 210_000_00, '2026-11-05T09:00:00.000Z')] })} openId="pay" onChange={(next) => { latest = next }}/>)
    const stored = () => latest?.incomes?.find((item) => item.id === 'pay')
    expect(screen.getByText('Сохранённый доход')).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Удалить доход' }))
    expect(screen.getByText('Доход удалён')).not.toBeNull()
    expect(submit).toHaveBeenCalledWith('user-a', 'workspace-a', 'deleteIncome', expect.objectContaining({ id: 'pay', version: 1 }), expect.any(String))
    fireEvent.click(screen.getByRole('button', { name: 'Вернуть' }))
    expect(screen.getByText('Доход возвращён')).not.toBeNull()
    await waitFor(() => expect(stored()).toMatchObject({ deletedAt: null, version: 3 }))
    expect(undo).toHaveBeenCalledWith('user-a', 'workspace-a', expect.any(Promise), submit.mock.calls[0]?.[4], expect.objectContaining({ id: 'pay', version: 1 }), expect.any(String))
    expect(expenseUndo).not.toHaveBeenCalled()
    await act(async () => { answer(null) })
    await waitFor(() => expect(stored()).toMatchObject({ deletedAt: null, version: 3, pending: true }))
    expect(latest!.expenses).toEqual([])
  })
})

describe('the kind of the entry card', () => {
  it('keeps an open income an income when it is deleted elsewhere, and still lets the person switch', async () => {
    const submit = vi.spyOn(workspaceApi, 'submitExpenseOperation').mockResolvedValue(null)
    const now = new Date().toISOString()
    const { container } = render(<EntryHarness initial={bootstrapWith({ expenses: [spent('a', 500_00, now)], incomes: [earned('pay', 1_000_00, now)] })} openId="pay"/>)
    fireEvent.click(screen.getByRole('button', { name: '7' }))
    act(() => outside.setBootstrap((data) => ({ ...data, incomes: (data.incomes ?? []).map((item) => ({ ...item, deletedAt: now })) })))
    // Карточка стала новой записью того же вида: правленный доход не уходит расходом с категорией дохода.
    expect(checkedKind()).toBe('Доход')
    fireEvent.click(screen.getByRole('button', { name: /^Сохранить/ }))
    await waitFor(() => expect(submit).toHaveBeenCalled())
    expect(submit.mock.calls[0]?.[2]).toBe('createIncome')
    expect(submit.mock.calls[0]?.[3]).toEqual(expect.objectContaining({ categoryId: 'salary', amountMinor: 1_000_700 }))
    // После сохранения карточка — обычная пустая: id исчезнувшей записи отпущен, и записывает она снова расход.
    await waitFor(() => expect(outside.currentId).toBeNull())
    expect(checkedKind()).toBe('Расход')
    expect(container.querySelector('.entry-card:not(.aside) .amount-value')?.classList.contains('income')).toBe(false)
    expect(screen.getByRole('button', { name: 'Продукты' })).not.toBeNull()
  })

  it('lets the switch decide again after the open record vanished', () => {
    const now = new Date().toISOString()
    render(<EntryHarness initial={bootstrapWith({ incomes: [earned('pay', 1_000_00, now)] })} openId="pay"/>)
    act(() => outside.setBootstrap((data) => ({ ...data, incomes: [] })))
    expect(checkedKind()).toBe('Доход')
    fireEvent.click(screen.getByRole('radio', { name: 'Расход' }))
    expect(checkedKind()).toBe('Расход')
    expect(screen.getByRole('button', { name: 'Продукты' })).not.toBeNull()
  })

  it('moves between «Расход» and «Доход» with the arrow keys, as one stop for the keyboard', () => {
    render(<EntryHarness initial={bootstrapWith()}/>)
    const [expense, earning] = within(screen.getByRole('radiogroup', { name: 'Что записываем' })).getAllByRole('radio')
    expect([expense!.tabIndex, earning!.tabIndex]).toEqual([0, -1])
    fireEvent.keyDown(expense!, { key: 'ArrowRight' })
    expect(checkedKind()).toBe('Доход')
    expect(document.activeElement).toBe(earning)
    fireEvent.keyDown(earning!, { key: 'ArrowLeft' })
    expect(checkedKind()).toBe('Расход')
  })

  it('offers no «Доход» while there is no open income category to write it to', () => {
    const { container } = render(<EntryHarness initial={bootstrapWith({ incomeCategories: [gifts] })}/>)
    expect(screen.queryByRole('radiogroup', { name: 'Что записываем' })).toBeNull()
    expect(container.querySelector('.entry-card:not(.aside) .eyebrow')?.textContent).toBe('Новый расход')
  })

  it('offers the usual incomes in «Как обычно» while the card writes an income', () => {
    const now = Date.now()
    const incomes = [earned('nov', 210_000_00, new Date(now - 15 * 86_400_000).toISOString()), earned('oct', 210_000_00, new Date(now - 46 * 86_400_000).toISOString())]
    const { container } = render(<EntryHarness initial={bootstrapWith({ incomes })} blocks={{ shown: ['usual', 'keypad', 'tiles', 'note', 'tags'], hidden: [] }}/>)
    // Расходу повторять пока нечего.
    expect(container.querySelector('.usual-empty')?.textContent).toBe('Здесь появятся траты, которые повторяются')
    fireEvent.click(screen.getByRole('radio', { name: 'Доход' }))
    fireEvent.click(screen.getByRole('button', { name: /^Как обычно: 210/ }))
    expect(plain(container.querySelector('.entry-card:not(.aside) .amount-value')?.textContent)).toBe('+210 000')
    expect(screen.getByRole('button', { name: /^Сохранить 210/ })).not.toBeNull()
  })

  // Стартовые «Прочее» трат и «Другое» доходов приходят с одним и тем же id `other`; здесь обе переименованы.
  const transport = { ...bootstrapWith().categories[0]!, id: 'other', name: 'Транспорт', sortOrder: 1 }
  const debt: IncomeCategory = { ...freelance, id: 'other', name: 'Возврат долга', emoji: '🤝', sortOrder: 2 }
  const starters = (overrides: Partial<WorkspaceBootstrap> = {}) => bootstrapWith({ categories: [...bootstrapWith().categories, transport], incomeCategories: [salary, freelance, debt], ...overrides })
  const pressed = (name: string) => screen.getByRole('button', { name: new RegExp(name) }).getAttribute('aria-pressed')

  it('makes the person choose the category again after «Расход · Доход», keeping the amount, currency and note', async () => {
    const submit = vi.spyOn(workspaceApi, 'submitExpenseOperation').mockResolvedValue(null)
    const { container } = render(<EntryHarness initial={starters()}/>)
    fireEvent.click(screen.getByRole('button', { name: '9' }))
    fireEvent.click(screen.getByRole('button', { name: 'Транспорт' }))
    fireEvent.click(screen.getByRole('button', { name: 'Добавить заметку' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Заметка' }), { target: { value: 'за такси' } })
    fireEvent.click(screen.getByRole('button', { name: 'Готово' }))
    expect(screen.getByRole('button', { name: 'Сохранить 9 RSD' })).not.toBeNull()

    // «Возврат долга» никто не выбирал: id у него тот же, что у «Транспорта», но это категория другого вида.
    fireEvent.click(screen.getByRole('radio', { name: 'Доход' }))
    expect(['Зарплата', 'Подработка', 'Возврат долга'].map(pressed)).toEqual(['false', 'false', 'false'])
    const choose = screen.getByRole('button', { name: 'Выберите категорию' })
    expect(choose.hasAttribute('disabled')).toBe(true)
    fireEvent.click(choose)
    expect(plain(container.querySelector('.entry-card:not(.aside) .amount-value')?.textContent)).toBe('+9')
    expect(screen.getByRole('button', { name: 'Заметка: за такси' })).not.toBeNull()
    // Обратно к расходу — тоже без категории.
    fireEvent.click(screen.getByRole('radio', { name: 'Расход' }))
    expect(pressed('Транспорт')).toBe('false')
    expect(screen.getByRole('button', { name: 'Выберите категорию' })).not.toBeNull()

    // Выбранная самим человеком категория дохода сохраняется, а сумма, валюта и заметка — те, что набраны.
    fireEvent.click(screen.getByRole('radio', { name: 'Доход' }))
    fireEvent.click(screen.getByRole('button', { name: /Возврат долга/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить 9 RSD' }))
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
    expect(submit.mock.calls[0]?.[2]).toBe('createIncome')
    expect(submit.mock.calls[0]?.[3]).toEqual(expect.objectContaining({ amountMinor: 9_00, currency: 'RSD', categoryId: 'other', note: 'за такси' }))
  })

  it('brings no category of an expense draft to the blank income card', async () => {
    vi.spyOn(workspaceApi, 'submitExpenseOperation').mockRejectedValue(new workspaceApi.WorkspaceApiError(422, 'CATEGORY_INVALID', 'Категория недоступна'))
    render(<EntryHarness initial={starters({ incomes: [earned('pay', 1_000_00, new Date(Date.now() - 3_600_000).toISOString())] })}/>)
    // Отказанный расход вернулся на пустую карточку черновиком.
    fireEvent.click(screen.getByRole('button', { name: '9' }))
    fireEvent.click(screen.getByRole('button', { name: 'Транспорт' }))
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить 9 RSD' }))
    await waitFor(() => expect(pressed('Транспорт')).toBe('true'))
    // Открыли доход, а с него «Новый» — к пустой карточке дохода.
    act(() => outside.setCurrentId('pay'))
    expect(screen.getByText('Сохранённый доход')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Новый доход' }))
    await waitFor(() => expect(checkedKind()).toBe('Доход'))
    expect(pressed('Возврат долга')).toBe('false')
    expect(screen.getByRole('button', { name: 'Выберите категорию' }).hasAttribute('disabled')).toBe(true)
  })

  it('keeps the category of an expense draft hidden meanwhile, as in main, and selects it again once it is back', async () => {
    const submit = vi.spyOn(workspaceApi, 'submitExpenseOperation').mockResolvedValue(null).mockRejectedValueOnce(new workspaceApi.WorkspaceApiError(422, 'CATEGORY_INVALID', 'Категория недоступна'))
    render(<EntryHarness initial={starters({ expenses: [spent('lunch', 500_00, new Date(Date.now() - 3_600_000).toISOString())] })}/>)
    const transportHidden = (archivedAt: string | null, version: number) => act(() => outside.setBootstrap((data) => ({ ...data, categories: data.categories.map((item) => item.id === 'other' ? { ...item, archivedAt, version } : item) })))
    // Отказанный расход вернулся на пустую карточку черновиком.
    fireEvent.click(screen.getByRole('button', { name: '9' }))
    fireEvent.click(screen.getByRole('button', { name: 'Транспорт' }))
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить 9 RSD' }))
    await waitFor(() => expect(pressed('Транспорт')).toBe('true'))
    // Открыли другую трату, снимок принёс «Транспорт» скрытым, и с траты — «Новый».
    act(() => outside.setCurrentId('lunch'))
    expect(screen.getByText('Сохранённый расход')).not.toBeNull()
    transportHidden('2026-11-20T15:00:00.000Z', 2)
    fireEvent.click(screen.getByRole('button', { name: 'Новый расход' }))
    await waitFor(() => expect(outside.currentId).toBeNull())
    // Скрытой плитки нет, и сохранить с ней нельзя: кнопка просит выбрать категорию.
    expect(screen.queryByRole('button', { name: 'Транспорт' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Выберите категорию' }).hasAttribute('disabled')).toBe(true)

    // Категорию вернули — она снова выбрана, как в `main`, и черновик сохраняется с ней.
    transportHidden(null, 3)
    expect(pressed('Транспорт')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить 9 RSD' }))
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2))
    expect(submit.mock.calls[1]?.[3]).toEqual(expect.objectContaining({ amountMinor: 9_00, currency: 'RSD', categoryId: 'other' }))
  })
})

const historyProps = { userId: 'user-a', workspaceId: 'workspace-a', edit: vi.fn(), createNew: vi.fn(), refreshPending: vi.fn() }

describe('incomes in the history', () => {
  it('keeps incomes apart from spending and shows them by the «Доходы» chip', () => {
    const now = new Date().toISOString()
    const bootstrap = bootstrapWith({ expenses: [spent('a', 1_000_00, now)], incomes: [earned('pay', 150_000_00, now)] })
    const { container } = render(<HistoryView {...historyProps} bootstrap={bootstrap} setBootstrap={vi.fn()}/>)
    const amounts = () => [...container.querySelectorAll('.history-row strong')].map((node) => plain(node.textContent))
    expect(amounts().some((text) => text?.includes('1 000'))).toBe(true)
    expect(amounts().some((text) => text?.includes('150 000'))).toBe(false)

    const chip = screen.getByRole('button', { name: 'Показывать доходы' })
    fireEvent.click(chip)
    expect(chip.getAttribute('aria-pressed')).toBe('true')
    expect(amounts().some((text) => text?.includes('150 000'))).toBe(true)
    expect(amounts().some((text) => text?.includes('1 000') && !text.includes('150'))).toBe(false)
    expect(container.querySelector('.history-row strong.income')?.textContent).toContain('+')

    fireEvent.click(chip)
    expect(amounts().some((text) => text?.includes('150 000'))).toBe(false)
  })

  it('shows the «Доходы» chip before the first income, with a list of its own', () => {
    render(<HistoryView {...historyProps} bootstrap={bootstrapWith({ expenses: [spent('a', 1_000_00, new Date().toISOString())] })} setBootstrap={vi.fn()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Показывать доходы' }))
    const empty = screen.getByRole('status', { name: '' })
    expect(empty.textContent).toContain('Доходов пока нет')
    // Записывают доход на «Расходе»; кнопки «Добавить первый расход» в пустом списке доходов нет.
    expect(screen.queryByRole('button', { name: 'Добавить первый расход' })).toBeNull()
    // Чип остаётся, им возвращаются к тратам.
    fireEvent.click(screen.getByRole('button', { name: 'Показывать доходы' }))
    expect(screen.queryByText('Доходов пока нет')).toBeNull()
  })

  it('shows the «Доходы» chip alone in a workspace with no records at all, unless the person removed the filters', () => {
    const { container, unmount } = render(<HistoryView {...historyProps} bootstrap={bootstrapWith()} setBootstrap={vi.fn()}/>)
    const chip = screen.getByRole('button', { name: 'Показывать доходы' })
    // Фильтровать и складывать нечего: над пустым списком один этот чип, без дат, категорий, поиска и «0 записей».
    expect([...container.querySelectorAll('.history-toolbar button')]).toEqual([chip])
    expect(container.querySelector('.history-total-line')).toBeNull()
    expect(screen.getByText('История пока пуста')).not.toBeNull()
    fireEvent.click(chip)
    expect(chip.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByText('Доходов пока нет')).not.toBeNull()
    unmount()

    render(<HistoryView {...historyProps} bootstrap={bootstrapWith()} setBootstrap={vi.fn()} blocks={{ shown: ['total', 'day-totals'], hidden: ['filters'] }}/>)
    expect(screen.queryByRole('button', { name: 'Показывать доходы' })).toBeNull()
  })

  it('has no «Доходы» chip where the workspace knows no income categories, like an old copy of the data', () => {
    render(<HistoryView {...historyProps} bootstrap={bootstrapWith({ expenses: [spent('a', 1_000_00, new Date().toISOString())], incomeCategories: undefined, incomes: undefined })} setBootstrap={vi.fn()}/>)
    expect(screen.queryByRole('button', { name: 'Показывать доходы' })).toBeNull()
  })

  it('drops the selection when the last income goes, and keeps the list of incomes', () => {
    const now = new Date().toISOString()
    let update: React.Dispatch<React.SetStateAction<WorkspaceBootstrap>> = () => {}
    function Harness() {
      const [bootstrap, setBootstrap] = useState(bootstrapWith({ expenses: [spent('a', 1_000_00, now)], incomes: [earned('pay', 150_000_00, now)] }))
      update = setBootstrap
      return <HistoryView {...historyProps} bootstrap={bootstrap} setBootstrap={setBootstrap}/>
    }
    render(<Harness/>)
    fireEvent.click(screen.getByRole('button', { name: 'Показывать доходы' }))
    fireEvent.click(within(screen.getByLabelText('Выбрать доход Зарплата')).getByRole('checkbox'))
    expect(screen.getByRole('toolbar', { name: 'Выбранные доходы' })).not.toBeNull()
    act(() => update((data) => ({ ...data, incomes: [] })))
    expect(screen.queryByRole('toolbar', { name: /Выбранные/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Показывать доходы' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByText('Доходов пока нет')).not.toBeNull()
  })

  it('keeps the filters of incomes apart: they do not touch the saved filters of spending', () => {
    const save = vi.spyOn(workspaceApi, 'saveMemberSettings').mockImplementation(() => {})
    const now = new Date().toISOString()
    render(<HistoryView {...historyProps} bootstrap={bootstrapWith({ expenses: [spent('a', 1_000_00, now)], incomes: [earned('pay', 150_000_00, now), earned('side', 35_000_00, now, { categoryId: 'freelance' })] })} setBootstrap={vi.fn()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Показывать доходы' }))
    fireEvent.click(screen.getByRole('button', { name: 'Категория истории' }))
    const sheet = screen.getByRole('dialog', { name: 'Категории' })
    // Варианты — категории доходов в их общем порядке, скрытой без доходов среди них нет.
    expect(within(sheet).getAllByRole('option').map((node) => node.textContent)).toEqual(['Все категории', '💼 Зарплата', '💻 Подработка'])
    fireEvent.click(within(sheet).getByRole('option', { name: '💻 Подработка' }))
    fireEvent.click(within(sheet).getByRole('button', { name: 'Готово' }))
    expect([...document.querySelectorAll('.history-row strong')].map((node) => plain(node.textContent))).toEqual([expect.stringContaining('35 000')])
    // Назад к тратам — их фильтры не тронуты, а в аккаунт фильтры доходов не уходят.
    fireEvent.click(screen.getByRole('button', { name: 'Показывать доходы' }))
    expect([...document.querySelectorAll('.history-row strong')].map((node) => plain(node.textContent))).toEqual([expect.stringContaining('1 000')])
    expect(save).not.toHaveBeenCalled()
  })

  it('deletes an income by its swipe button with «Вернуть», which returns it as an income', async () => {
    let answer!: (value: null) => void
    const submit = vi.spyOn(workspaceApi, 'submitExpenseOperation').mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    const undo = vi.spyOn(workspaceApi, 'undoIncomeDeletion').mockImplementation(async (_userId, _workspaceId, deletion, _operationId, original, updatedAt) => {
      await deletion
      return { restored: { ...original, deletedAt: null, version: original.version + 2, updatedAt }, result: null }
    })
    const now = new Date().toISOString()
    let latest: WorkspaceBootstrap | null = null
    function Harness() {
      const [bootstrap, setBootstrap] = useState(bootstrapWith({ expenses: [spent('a', 1_000_00, now)], incomes: [earned('pay', 150_000_00, now)] }))
      useEffect(() => { latest = bootstrap }, [bootstrap])
      return <HistoryView {...historyProps} bootstrap={bootstrap} setBootstrap={setBootstrap}/>
    }
    const { container } = render(<Harness/>)
    fireEvent.click(screen.getByRole('button', { name: 'Показывать доходы' }))
    const row = container.querySelector('.history-expense')!
    fireEvent.pointerDown(row, { pointerType: 'mouse', button: 0, clientX: 300, clientY: 20 })
    fireEvent.pointerMove(row, { pointerType: 'mouse', clientX: 200, clientY: 20 })
    fireEvent.pointerUp(row, { pointerType: 'mouse', clientX: 200, clientY: 20 })
    fireEvent.click(row.querySelector('.history-row')!)
    fireEvent.click(screen.getByRole('button', { name: 'Удалить' }))
    expect(screen.getByText('Доход удалён')).not.toBeNull()
    expect(submit).toHaveBeenCalledWith('user-a', 'workspace-a', 'deleteIncome', expect.objectContaining({ id: 'pay' }), expect.any(String))
    await waitFor(() => expect(latest!.incomes?.[0]?.deletedAt).not.toBeNull())
    expect(latest!.expenses[0]?.deletedAt).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Вернуть' }))
    expect(undo).toHaveBeenCalledWith('user-a', 'workspace-a', expect.any(Promise), submit.mock.calls[0]?.[4], expect.objectContaining({ id: 'pay', version: 1 }), expect.any(String))
    await act(async () => { answer(null) })
    await waitFor(() => expect(latest!.incomes?.[0]).toMatchObject({ deletedAt: null, version: 3 }))
  })
})

const member = (id: string, displayName: string, sessionId: string): AuthenticatedSession => ({ authenticated: true, user: { id, displayName, recoveryConfigured: true, recoveryGeneration: 1 }, currentSessionId: sessionId, currentSessionExpiresAt: '2030-01-01T00:00:00.000Z', serverTime: at, restrictedToRecovery: false, workspaces: [bootstrapWith().workspace], legacyWorkspaceId: null })
const sasha = member('user-a', 'Саша', 'session-a')
const zhenya = member('user-b', 'Женя', 'session-b')

// Настройки на телефоне: `control.set` подменяет снимок пространства, как свежая загрузка, `control.data` — данные
// пространства, какими их сохранило бы приложение (и его кэш).
type SettingsControl = { set?: React.Dispatch<React.SetStateAction<WorkspaceBootstrap>>; data?: WorkspaceBootstrap }
function SettingsHarness({ initial, user = sasha, workspaceId, control }: { initial: WorkspaceBootstrap; user?: AuthenticatedSession; workspaceId?: string; control?: SettingsControl }) {
  const [bootstrap, setBootstrap] = useState(initial)
  if (control) { control.set = setBootstrap; control.data = bootstrap }
  return <SettingsView user={user} workspace={bootstrap.workspace} workspaceId={workspaceId ?? bootstrap.workspaceId} bootstrap={bootstrap} setBootstrap={setBootstrap} pendingCount={0} refreshPending={vi.fn()} onLogout={vi.fn()} onSession={vi.fn()} online/>
}

describe('income categories in the settings', () => {
  afterEach(() => { workspaceApi.setSessionContext(null) })
  const quietAccess = () => {
    workspaceApi.setSessionContext(sasha)
    vi.spyOn(workspaceApi, 'listInvitations').mockResolvedValue({ invitations: [] } as never)
    vi.spyOn(workspaceApi, 'listMembers').mockResolvedValue({ members: [] } as never)
    vi.spyOn(workspaceApi, 'listSessions').mockResolvedValue({ sessions: [] } as never)
  }
  const names = (sheet: HTMLElement) => [...sheet.querySelectorAll('h3, .drag-row')].map((node) => node.tagName === 'H3' ? `# ${node.textContent}` : node.querySelector('.category-name')?.textContent)

  it('lists income categories at the bottom in their own group, hides the archived ones and adds a new one', async () => {
    quietAccess()
    const create = vi.spyOn(workspaceApi, 'createIncomeCategory').mockImplementation(async (_workspaceId, category) => ({ ...salary, ...category, emoji: category.emoji ?? null, sortOrder: 3, version: 1 }))
    render(<SettingsHarness initial={bootstrapWith()}/>)
    // В строке — все открытые категории: и трат, и доходов.
    expect(screen.getByRole('button', { name: /^Категории/ }).textContent).toContain('3')
    fireEvent.click(screen.getByRole('button', { name: /^Категории/ }))
    const sheet = screen.getByRole('dialog', { name: 'Категории' })
    // Скрытая категория дохода ждёт ниже, её можно вернуть.
    expect(names(sheet)).toEqual(['Продукты', '# Доходы', 'Зарплата', 'Подработка', '# Скрытые доходы'])
    expect(within(sheet).getByText('Подарки').closest('.hidden-category')?.querySelector('button')?.textContent).toBe('Вернуть')
    expect(sheet.textContent).toContain('так плитки стоят, когда записываете доход')

    fireEvent.click(within(sheet).getByRole('button', { name: 'Новая категория дохода' }))
    const editor = screen.getByRole('dialog', { name: 'Новая категория дохода' })
    expect(within(editor).getByRole('button', { name: 'Значок 💼' })).not.toBeNull()
    fireEvent.change(within(editor).getByLabelText('Название'), { target: { value: 'Кешбэк' } })
    fireEvent.click(within(editor).getByRole('button', { name: 'Сохранить' }))
    await waitFor(() => expect(create).toHaveBeenCalledWith('workspace-a', expect.objectContaining({ name: 'Кешбэк', sortOrder: 2 })))
    await waitFor(() => expect(names(sheet)).toContain('Кешбэк'))
  })

  it('reorders income categories for everyone by the handle', async () => {
    quietAccess()
    const reorder = vi.spyOn(workspaceApi, 'reorderIncomeCategories').mockImplementation(async (_workspaceId, ids) => ({ categories: ids.map((id, index) => ({ ...(id === 'salary' ? salary : freelance), sortOrder: index, version: 2 })) }))
    render(<SettingsHarness initial={bootstrapWith()}/>)
    fireEvent.click(screen.getByRole('button', { name: /^Категории/ }))
    const sheet = screen.getByRole('dialog', { name: 'Категории' })
    fireEvent.keyDown(within(sheet).getAllByRole('button', { name: 'Перетащить, чтобы изменить порядок' })[1]!, { key: 'ArrowUp' })
    expect(names(sheet)).toEqual(['Продукты', '# Доходы', 'Подработка', 'Зарплата', '# Скрытые доходы'])
    await waitFor(() => expect(reorder).toHaveBeenCalledWith('workspace-a', ['freelance', 'salary'], expect.any(AbortSignal)))
  })

  describe('reordering income categories', () => {
    const cashback: IncomeCategory = { ...freelance, id: 'cashback', name: 'Кэшбэк', emoji: null, sortOrder: 2 }
    const all = [salary, freelance, cashback]
    const answer = (ids: string[]) => ({ categories: ids.map((id, index) => ({ ...all.find((item) => item.id === id)!, sortOrder: index, version: 2 })) })
    const open = () => {
      quietAccess()
      const control: SettingsControl = {}
      const initial = bootstrapWith({ incomeCategories: [...all, gifts] })
      const shown = render(<SettingsHarness initial={initial} control={control}/>)
      fireEvent.click(screen.getByRole('button', { name: /^Категории/ }))
      const sheet = screen.getByRole('dialog', { name: 'Категории' })
      // У единственной категории расходов ручки нет: ручки — только у доходов, по порядку строк.
      const up = (index: number) => fireEvent.keyDown(within(sheet).getAllByRole('button', { name: 'Перетащить, чтобы изменить порядок' })[index]!, { key: 'ArrowUp' })
      return { sheet, up, order: () => names(sheet).slice(2, 5), control, rerender: (props: { user?: AuthenticatedSession; workspaceId?: string }) => shown.rerender(<SettingsHarness initial={initial} control={control} {...props}/>) }
    }

    it('sends one reorder at a time, so a quick answer to the later one cannot be overwritten by the earlier one', async () => {
      // Первый ответ задерживается, следующие приходят сразу: отправленные вместе, они легли бы в обратном порядке.
      let answerFirst = () => {}
      const reorder = vi.spyOn(workspaceApi, 'reorderIncomeCategories')
        .mockImplementationOnce((_workspaceId, ids) => new Promise((resolve) => { answerFirst = () => resolve(answer(ids)) }))
        .mockImplementation(async (_workspaceId, ids) => answer(ids))
      const { up, order } = open()
      up(1)
      expect(order()).toEqual(['Подработка', 'Зарплата', 'Кэшбэк'])
      up(2)
      expect(order()).toEqual(['Подработка', 'Кэшбэк', 'Зарплата'])
      // Вторая перестановка ждёт ответа на первую.
      await waitFor(() => expect(reorder).toHaveBeenCalledTimes(1))
      await act(async () => { await Promise.resolve() })
      expect(reorder).toHaveBeenCalledTimes(1)
      await act(async () => { answerFirst() })
      await waitFor(() => expect(reorder).toHaveBeenCalledTimes(2))
      expect(reorder.mock.calls.map((call) => call[1])).toEqual([['freelance', 'salary', 'cashback'], ['freelance', 'cashback', 'salary']])
      expect(order()).toEqual(['Подработка', 'Кэшбэк', 'Зарплата'])
    })

    it('rolls back only its own reorder when the server refuses it, keeping a category added meanwhile', async () => {
      let refuse = () => {}
      vi.spyOn(workspaceApi, 'reorderIncomeCategories')
        .mockImplementationOnce(async (_workspaceId, ids) => answer(ids))
        .mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = () => reject(new workspaceApi.WorkspaceApiError(503, 'SERVICE_UNAVAILABLE', 'Сервер временно недоступен. Повторите позже.')) }))
      vi.spyOn(workspaceApi, 'createIncomeCategory').mockImplementation(async (_workspaceId, category) => ({ ...salary, ...category, emoji: category.emoji ?? null, sortOrder: 3, version: 1 }))
      const { sheet, up } = open()
      up(1)
      up(2)
      await waitFor(() => expect(workspaceApi.reorderIncomeCategories).toHaveBeenCalledTimes(2))
      fireEvent.click(within(sheet).getByRole('button', { name: 'Новая категория дохода' }))
      const editor = screen.getByRole('dialog', { name: 'Новая категория дохода' })
      fireEvent.change(within(editor).getByLabelText('Название'), { target: { value: 'Бонус' } })
      fireEvent.click(within(editor).getByRole('button', { name: 'Сохранить' }))
      await waitFor(() => expect(names(sheet)).toContain('Бонус'))
      await act(async () => { refuse() })
      // Первая перестановка сохранена, вторую сервер не принял: порядок — как после первой, новая категория на месте.
      expect(names(sheet).slice(2, 6)).toEqual(['Подработка', 'Зарплата', 'Кэшбэк', 'Бонус'])
      expect(await screen.findByText('Сервер временно недоступен. Повторите позже.')).not.toBeNull()
    })

    it('rolls back to the order of the latest snapshot, not to the one it started from', async () => {
      let refuse = () => {}
      vi.spyOn(workspaceApi, 'reorderIncomeCategories').mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = () => reject(new workspaceApi.WorkspaceApiError(400, 'VALIDATION', 'Проверьте заполненные данные.')) }))
      const { up, order, control } = open()
      up(1)
      expect(order()).toEqual(['Подработка', 'Зарплата', 'Кэшбэк'])
      await waitFor(() => expect(workspaceApi.reorderIncomeCategories).toHaveBeenCalledTimes(1))
      // Пока перестановка в пути, Женя поставила «Кэшбэк» первым и добавила «Бонус», и телефон получил свежий снимок.
      const bonus: IncomeCategory = { ...freelance, id: 'bonus', name: 'Бонус', emoji: null, sortOrder: 3 }
      const theirs = [{ ...cashback, sortOrder: 0, version: 2 }, { ...salary, sortOrder: 1, version: 2 }, { ...freelance, sortOrder: 2, version: 2 }, bonus, gifts]
      act(() => control.set!((data) => ({ ...data, incomeCategories: theirs, serverTime: '2026-11-20T15:00:00.000Z' })))
      expect(order()).toEqual(['Кэшбэк', 'Зарплата', 'Подработка'])
      await act(async () => { refuse() })
      expect(order()).toEqual(['Кэшбэк', 'Зарплата', 'Подработка'])
      expect(await screen.findByText('Проверьте заполненные данные.')).not.toBeNull()
    })

    it('keeps the order of a fresh snapshot when an older answer comes after it and the next reorder is refused', async () => {
      // Сервер принял первую перестановку, но её ответ задержался; вторая ждёт своей очереди.
      let answerFirst = () => {}
      let refuse = () => {}
      vi.spyOn(workspaceApi, 'reorderIncomeCategories')
        .mockImplementationOnce(() => new Promise((resolve) => { answerFirst = () => resolve({ categories: [{ ...freelance, sortOrder: 0, version: 2 }, { ...salary, sortOrder: 1, version: 2 }, cashback] }) }))
        .mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = () => reject(new workspaceApi.WorkspaceApiError(400, 'VALIDATION', 'Проверьте заполненные данные.')) }))
      const { sheet, up, order, control } = open()
      up(1)
      up(2)
      expect(order()).toEqual(['Подработка', 'Кэшбэк', 'Зарплата'])
      await waitFor(() => expect(workspaceApi.reorderIncomeCategories).toHaveBeenCalledTimes(1))
      // Тем временем Женя поставила «Кэшбэк» первым и добавила «Бонус» — у сдвинутых категорий версии выше, — и телефон
      // получил свежий снимок.
      const bonus: IncomeCategory = { ...freelance, id: 'bonus', name: 'Бонус', emoji: null, sortOrder: 3, version: 1 }
      const theirs = [{ ...cashback, sortOrder: 0, version: 2 }, { ...freelance, sortOrder: 1, version: 3 }, { ...salary, sortOrder: 2, version: 3 }, bonus, gifts]
      act(() => control.set!((data) => ({ ...data, incomeCategories: theirs, serverTime: '2026-11-20T15:00:00.000Z' })))
      // Старый ответ первой перестановки приходит после снимка, вторая уходит, и сервер её не принимает: «Бонуса» в ней нет.
      await act(async () => { answerFirst() })
      await waitFor(() => expect(workspaceApi.reorderIncomeCategories).toHaveBeenCalledTimes(2))
      await act(async () => { refuse() })
      expect(names(sheet).slice(2, 6)).toEqual(['Кэшбэк', 'Подработка', 'Зарплата', 'Бонус'])
      const stored = (control.data!.incomeCategories ?? []).filter((item) => !item.archivedAt).sort((a, b) => a.sortOrder - b.sortOrder).map((item) => [item.id, item.sortOrder, item.version])
      expect(stored).toEqual([['cashback', 0, 2], ['freelance', 1, 3], ['salary', 2, 3], ['bonus', 3, 1]])
      expect(await screen.findByText('Проверьте заполненные данные.')).not.toBeNull()
    })

    // Уход с экрана на другую вкладку перестановки не останавливает: это проверено в incomes-app.test.tsx на целом
    // приложении, как и смена пространства через переключатель.
    it.each([
      ['another person signs in on the phone', 'user', ['Зарплата', 'Подработка', 'Кэшбэк']],
      ['the phone switches to another workspace', 'workspace', ['Зарплата', 'Подработка', 'Кэшбэк']],
      // Первая перестановка дошла до сервера раньше, чем экран узнал о новой сессии: её порядок подтверждён.
      ['the session behind the screen changes', 'context', ['Подработка', 'Зарплата', 'Кэшбэк']],
    ])('does not send the reorders still waiting when %s and shows the confirmed order again', async (_name, change, confirmedOrder) => {
      let answerFirst = () => {}
      let firstSignal: AbortSignal | undefined
      const reorder = vi.spyOn(workspaceApi, 'reorderIncomeCategories')
        .mockImplementationOnce((_workspaceId, ids, signal) => { firstSignal = signal; return new Promise((resolve) => { answerFirst = () => resolve(answer(ids)) }) })
        .mockImplementation(async (_workspaceId, ids) => answer(ids))
      const { up, order, rerender, control } = open()
      up(1)
      up(2)
      await waitFor(() => expect(reorder).toHaveBeenCalledTimes(1))
      // Саша вышел, и на телефоне Женя; или он перешёл в другое пространство; или сессию сменили в другой вкладке.
      workspaceApi.setSessionContext(change === 'user' || change === 'context' ? zhenya : sasha)
      if (change === 'user') rerender({ user: zhenya })
      if (change === 'workspace') rerender({ workspaceId: 'workspace-b' })
      await act(async () => { answerFirst() })
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
      expect(reorder).toHaveBeenCalledTimes(1)
      expect(firstSignal?.aborted).toBe(change !== 'context')
      // Предварительный порядок второй перестановки не остаётся ни на экране, ни в данных пространства.
      expect(order()).toEqual(confirmedOrder)
      expect((control.data!.incomeCategories ?? []).filter((item) => !item.archivedAt).sort((a, b) => a.sortOrder - b.sortOrder).map((item) => item.name)).toEqual(confirmedOrder)
    })
  })

  it('shows no income group where the workspace knows no income categories', () => {
    quietAccess()
    render(<SettingsHarness initial={bootstrapWith({ incomeCategories: undefined })}/>)
    fireEvent.click(screen.getByRole('button', { name: /^Категории/ }))
    expect(names(screen.getByRole('dialog', { name: 'Категории' }))).toEqual(['Продукты'])
  })
})

describe('«Итог» in the analytics', () => {
  const view = (bootstrap: WorkspaceBootstrap, blocks?: { shown: string[]; hidden: string[]; small?: string[] }) => render(<AnalyticsView userId="user-a" workspaceId="workspace-a" bootstrap={bootstrap} theme="light" online={false} blocks={blocks}/>)
  const titles = (container: HTMLElement) => [...container.querySelectorAll('.chart-card h2')].map((node) => node.textContent)

  it('shows what came in, what went out and what is left this month, above the spending cards', () => {
    const now = new Date()
    const today = localDateKey(now)
    const bootstrap = bootstrapWith({ expenses: [spent('a', 40_000_00, now.toISOString())], incomes: [earned('pay', 100_000_00, now.toISOString()), earned('side', 20_000_00, now.toISOString(), { categoryId: 'freelance' })] })
    const { container } = view(bootstrap)
    expect(titles(container)[0]).toBe('Итог')
    const card = container.querySelector('.balance-card')!
    expect(card.textContent).toContain(balanceCaption({ from: today, kind: 'month' }, today))
    const rows = [...card.querySelectorAll('.balance-row')].map((row) => plain(row.textContent))
    expect(rows[0]).toMatch(/^Пришло\+120 000 RSD$/)
    expect(rows[1]).toMatch(/^Ушло−40 000 RSD$/)
    expect(rows[2]).toMatch(/^Осталось80 000 RSD67% дохода$/)
    // Источники видны, когда их больше одного.
    expect([...card.querySelectorAll('.balance-sources span')].map((node) => node.textContent)).toEqual(['💼 Зарплата', '💻 Подработка'])
    // Сумма в шапке аналитики — по-прежнему только траты.
    expect(plain(container.querySelector('.analytics-title h1')?.textContent)).toContain('40 000')
  })

  it('shows a month in minus calmly, with «в минус» in the warning colour and no red', () => {
    const now = new Date().toISOString()
    const minus = view(bootstrapWith({ expenses: [spent('a', 50_000_00, now)], incomes: [earned('pay', 30_000_00, now)] }))
    const net = minus.container.querySelector('.balance-row.net')!
    expect(plain(net.textContent)).toMatch(/^Осталось−20 000 RSDв минус$/)
    expect(net.querySelector('small')?.classList.contains('balance-minus')).toBe(true)
    expect(net.classList.contains('over')).toBe(false)
    expect(minus.container.textContent).not.toMatch(/ерерасход/)
    minus.unmount()

    const small = view(bootstrapWith({ expenses: [spent('a', 50_000_00, now)], incomes: [earned('pay', 30_000_00, now)] }), { shown: ['balance', 'trend'], hidden: [], small: ['balance'] })
    const card = small.container.querySelector('.chart-card.small.balance-card')!
    expect(card.querySelector('.pace-value')?.textContent).toMatch(/^−20/)
    expect(card.querySelector('.pace-value')?.classList.contains('income')).toBe(false)
    expect(card.querySelector('.mini-empty.balance-minus')?.textContent).toMatch(/^в минус за/)
  })

  it('stays away while nothing was earned and stands up by itself, first, once an income arrives', () => {
    const now = new Date().toISOString()
    const bootstrap = bootstrapWith({ expenses: [spent('a', 50_000_00, now)] })
    const { container, rerender } = view(bootstrap)
    expect(container.querySelector('.balance-card')).toBeNull()
    expect(titles(container)).not.toContain('Итог')
    rerender(<AnalyticsView userId="user-a" workspaceId="workspace-a" bootstrap={{ ...bootstrap, incomes: [earned('pay', 30_000_00, now)] }} theme="light" online={false}/>)
    expect(titles(container)[0]).toBe('Итог')
  })

  it('shows a small «Итог» with what is left', () => {
    const now = new Date().toISOString()
    const small = view(bootstrapWith({ expenses: [spent('a', 10_000_00, now)], incomes: [earned('pay', 30_000_00, now)] }), { shown: ['balance', 'trend'], hidden: [], small: ['balance'] })
    const card = small.container.querySelector('.chart-card.small.balance-card')!
    expect(card.querySelector('.pace-value')?.textContent).toMatch(/^\+20/)
    expect(card.textContent).toContain('осталось за')
  })

  it('keeps a card the person placed before any income, showing what went out and nothing come in yet', () => {
    const now = new Date().toISOString()
    const { container } = view(bootstrapWith({ expenses: [spent('a', 50_000_00, now)] }), { shown: ['balance', 'trend'], hidden: [] })
    const card = container.querySelector('.balance-card')!
    const rows = [...card.querySelectorAll('.balance-row')].map((row) => plain(row.textContent))
    expect(rows).toEqual(['Пришлопока ничего', 'Ушло−50 000 RSD'])
    expect(card.querySelector('.balance-row.net')).toBeNull()

    const nothing = view(bootstrapWith(), { shown: ['balance', 'trend'], hidden: [] })
    expect(nothing.container.querySelector('.balance-card .balance-empty')?.textContent).toBe('В этом месяце ещё нет записей')
  })

  it('names the sources by the current category list', () => {
    const now = new Date().toISOString()
    const renamed = { ...salary, name: 'ЗП', emoji: '💰' }
    const { container } = view(bootstrapWith({ incomeCategories: [renamed, freelance], incomes: [earned('pay', 100_000_00, now), earned('side', 20_000_00, now, { categoryId: 'freelance' })] }))
    expect([...container.querySelectorAll('.balance-sources span')].map((node) => node.textContent)).toEqual(['💰 ЗП', '💻 Подработка'])
  })

  const noSpending = (today: string) => ({ currency: 'RSD', from: today, to: today, totalMinor: 0, expenseCount: 0, convertedCount: 0, rateDate: null, missingCurrencies: [], daily: [], categories: [], tags: [], weekdays: [], calendar: [] })
  const answer = (period: { from: string; to: string; seriesFrom: string }, currency: string, incomeMinor: number) => ({ currency, timeZone: 'Europe/Belgrade', ...period, incomeMinor, incomeCount: 1, expenseMinor: 0, expenseCount: 0, missingCurrencies: [], months: [], incomeCategories: [] })
  const online = { userId: 'user-a', workspaceId: 'workspace-a', theme: 'light' as const, online: true }

  it('asks the server again for an open card when new rates or a fresh snapshot arrive', async () => {
    const now = new Date()
    const today = localDateKey(now)
    const rates = (eur: number) => ({ base: 'RSD' as const, date: today, ratesToRsd: { RSD: 1, EUR: eur }, daily: { [today]: { RSD: 1, EUR: eur } } })
    vi.spyOn(workspaceApi, 'getAnalytics').mockResolvedValue(noSpending(today))
    const sums = [11_700_00, 11_900_00, 12_000_00]
    const balance = vi.spyOn(workspaceApi, 'getBalance').mockImplementation(async (_workspaceId, period, currency) => answer(period, currency, sums[balance.mock.calls.length - 1]!))
    const first = bootstrapWith({ incomes: [earned('pay', 100_00, now.toISOString(), { currency: 'EUR' })], rates: rates(117) })
    const { container, rerender } = render(<AnalyticsView {...online} bootstrap={first}/>)
    const came = () => plain(container.querySelector('.balance-row')?.textContent)
    await waitFor(() => expect(came()).toBe('Пришло+11 700 RSD'))
    // Курс дня сменился со 117 на 119: ответ по старому курсу больше не верен.
    const second = { ...first, rates: rates(119) }
    rerender(<AnalyticsView {...online} bootstrap={second}/>)
    await waitFor(() => expect(came()).toBe('Пришло+11 900 RSD'))
    // Свежий снимок с теми же курсами — тоже: в нём могли измениться записи старше года, которых на телефоне нет.
    rerender(<AnalyticsView {...online} bootstrap={{ ...second, serverTime: new Date(now.getTime() + 60_000).toISOString() }}/>)
    await waitFor(() => expect(came()).toBe('Пришло+12 000 RSD'))
    expect(balance).toHaveBeenCalledTimes(3)
  })

  it('says the total of a period older than the phone was not counted and asks again on «Повторить»', async () => {
    const now = new Date()
    const today = localDateKey(now)
    vi.spyOn(workspaceApi, 'getAnalytics').mockResolvedValue(noSpending(today))
    const balance = vi.spyOn(workspaceApi, 'getBalance').mockRejectedValueOnce(new TypeError('Failed to fetch')).mockImplementation(async (_workspaceId, period, currency) => answer(period, currency, 100_000_00))
    // Траты на телефоне — только с завтрашнего дня: месяц начинается раньше, его итог считает лишь сервер.
    const bootstrap = bootstrapWith({ incomes: [earned('pay', 100_000_00, now.toISOString())], olderExpenses: 3, expensesSince: shiftDateKey(today, 1) })
    const { container } = render(<AnalyticsView {...online} bootstrap={bootstrap}/>)
    await waitFor(() => expect(container.querySelector('.balance-card .balance-empty')?.textContent).toBe('Не удалось посчитать итог за этот период. Повторить'))
    expect(container.querySelector('.balance-card')?.textContent).not.toContain('Считаем')
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }))
    await waitFor(() => expect(plain(container.querySelector('.balance-row')?.textContent)).toBe('Пришло+100 000 RSD'))
    expect(balance).toHaveBeenCalledTimes(2)
  })

  it('marks a small «Итог» incomplete when some records have no rate', () => {
    const now = new Date().toISOString()
    const { container } = view(bootstrapWith({ incomes: [earned('pay', 30_000_00, now), earned('odd', 5_00, now, { currency: 'XXX' })] }), { shown: ['balance', 'trend'], hidden: [], small: ['balance'] })
    const card = container.querySelector('.chart-card.small.balance-card')!
    expect(card.querySelector('.pace-value')?.textContent).toMatch(/^\+30/)
    // Без названия валюты: курс динара есть, не хватает курса другой.
    expect(card.querySelector('.mini-empty.balance-minus')?.textContent).toBe('Посчитано не всё')
  })

  it('takes the server total while online when the snapshot has no day rate of the analytics currency, and an incomplete one offline', async () => {
    const now = new Date()
    const today = localDateKey(now)
    // Валютой аналитики только что выбрали фунт: его курсов дня в снимке нет, а последний курс снимка — позже дня
    // записи, так что телефону её не перевести.
    const bootstrap = bootstrapWith({
      currencies: [...bootstrapWith().currencies, { code: 'GBP', name: 'Фунт', symbol: '£', decimals: 2 }],
      incomes: [earned('pay', 11_700_00, now.toISOString())],
      rates: { base: 'RSD', date: shiftDateKey(today, 1), ratesToRsd: { RSD: 1, EUR: 117, GBP: 117 / 0.9 }, daily: { [today]: { RSD: 1, EUR: 117 } } },
      settings: { analyticsCurrency: 'GBP' },
    })
    vi.spyOn(workspaceApi, 'getAnalytics').mockResolvedValue(noSpending(today))
    let answerNow = () => {}
    const balance = vi.spyOn(workspaceApi, 'getBalance')
      .mockRejectedValueOnce(new workspaceApi.WorkspaceApiError(503, 'SERVICE_UNAVAILABLE', 'Сервер временно недоступен. Повторите позже.'))
      .mockImplementation((_workspaceId, period, currency) => new Promise((resolve) => { answerNow = () => resolve(answer(period, currency, 80_00)) }))
    const { container, unmount } = render(<AnalyticsView {...online} bootstrap={bootstrap}/>)
    const card = () => container.querySelector('.balance-card')!
    // С сетью неполный итог телефона не показан: сервер не ответил — то же, что у периода старше телефона.
    await waitFor(() => expect(card().querySelector('.balance-empty')?.textContent).toBe('Не удалось посчитать итог за этот период. Повторить'))
    expect(card().querySelector('.balance-row')).toBeNull()
    expect(card().textContent).not.toContain('Не все суммы')
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }))
    await waitFor(() => expect(balance).toHaveBeenCalledTimes(2))
    expect(card().querySelector('.balance-empty')?.textContent).toBe('Считаем…')
    await act(async () => { answerNow() })
    expect(balance.mock.calls[1]?.[2]).toBe('GBP')
    expect(plain(card().querySelector('.balance-row')?.textContent)).toBe('Пришло+80 GBP')
    unmount()

    // Без сети итог считает телефон и говорит, что он неполный.
    const offline = view(bootstrap)
    const local = offline.container.querySelector('.balance-card')!
    expect(plain(local.querySelector('.balance-row')?.textContent)).toBe('Пришло+0 GBP')
    // Говорится, во что не удалось перевести, а не валюта записи: курс динара в снимке есть.
    expect(local.querySelector('.balance-note')?.textContent).toBe('Не все суммы удалось перевести в GBP')
    expect(local.textContent).not.toContain('Считаем')
  })

  it('switches to its own count when the network goes, without being opened again', async () => {
    const now = new Date()
    const today = localDateKey(now)
    const bootstrap = bootstrapWith({
      currencies: [...bootstrapWith().currencies, { code: 'GBP', name: 'Фунт', symbol: '£', decimals: 2 }],
      incomes: [earned('pay', 11_700_00, now.toISOString())],
      rates: { base: 'RSD', date: today, ratesToRsd: { RSD: 1, EUR: 117, GBP: 117 / 0.9 }, daily: { [today]: { RSD: 1, EUR: 117 } } },
      settings: { analyticsCurrency: 'GBP' },
    })
    vi.spyOn(workspaceApi, 'getAnalytics').mockResolvedValue(noSpending(today))
    vi.spyOn(workspaceApi, 'getBalance').mockImplementation(async (_workspaceId, period, currency) => answer(period, currency, 80_00))
    const { container, rerender } = render(<AnalyticsView {...online} bootstrap={bootstrap}/>)
    const card = () => container.querySelector('.balance-card')!
    await waitFor(() => expect(plain(card().querySelector('.balance-row')?.textContent)).toBe('Пришло+80 GBP'))
    // Сеть пропала: ответ сервера, полученный раньше, больше не показывается — итог считает телефон и говорит, что он неполный.
    rerender(<AnalyticsView {...online} online={false} bootstrap={bootstrap}/>)
    expect(plain(card().querySelector('.balance-row')?.textContent)).toBe('Пришло+0 GBP')
    expect(card().querySelector('.balance-note')?.textContent).toBe('Не все суммы удалось перевести в GBP')
  })

  it('asks the server when online and shows its answer', async () => {
    const now = new Date()
    const today = localDateKey(now)
    const bootstrap = bootstrapWith({ incomes: [earned('pay', 100_000_00, now.toISOString())] })
    const get = vi.spyOn(workspaceApi, 'getAnalytics').mockResolvedValue({ currency: 'RSD', from: today, to: today, totalMinor: 0, expenseCount: 0, convertedCount: 0, rateDate: null, missingCurrencies: [], daily: [], categories: [], tags: [], weekdays: [], calendar: [] })
    const balance = vi.spyOn(workspaceApi, 'getBalance').mockResolvedValue({ currency: 'RSD', timeZone: 'Europe/Belgrade', from: `${today.slice(0, 8)}01`, to: today, seriesFrom: today, incomeMinor: 100_000_00, incomeCount: 1, expenseMinor: 7_000_00, expenseCount: 2, missingCurrencies: [], months: [], incomeCategories: [] })
    const { container } = render(<AnalyticsView userId="user-a" workspaceId="workspace-a" bootstrap={bootstrap} theme="light" online/>)
    await waitFor(() => expect(balance).toHaveBeenCalled())
    expect(balance.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ from: `${today.slice(0, 8)}01`, to: today }))
    await waitFor(() => expect(plain(container.querySelector('.balance-row.net')?.textContent)).toMatch(/^Осталось93 000 RSD93% дохода$/))
    expect(get).toHaveBeenCalled()
  })

  // Остаток ровно на границе округления: 500,50 и −500,50 RSD. Разность дробных сумм дала бы 500,4999… и 500.
  const halves = [[1_000_04, 499_54, 'Осталось501 RSD50% дохода'], [499_54, 1_000_04, 'Осталось−501 RSDв минус']] as const

  it('rounds what is left from whole minor units on the phone', () => {
    const now = new Date().toISOString()
    for (const [came, went, left] of halves) {
      const { container, unmount } = view(bootstrapWith({ expenses: [spent('a', went, now)], incomes: [earned('pay', came, now)] }))
      expect(plain(container.querySelector('.balance-row.net')?.textContent)).toBe(left)
      unmount()
    }
  })

  it('rounds what is left from whole minor units in the answer of the server', async () => {
    const now = new Date()
    vi.spyOn(workspaceApi, 'getAnalytics').mockResolvedValue(noSpending(localDateKey(now)))
    const balance = vi.spyOn(workspaceApi, 'getBalance')
    for (const [came, went, left] of halves) {
      balance.mockImplementation(async (_workspaceId, period, currency) => ({ ...answer(period, currency, came), expenseMinor: went, expenseCount: 1 }))
      // На телефоне сумма другая: остаток — из ответа сервера.
      const { container, unmount } = render(<AnalyticsView {...online} bootstrap={bootstrapWith({ incomes: [earned('pay', 1_00, now.toISOString())] })}/>)
      await waitFor(() => expect(plain(container.querySelector('.balance-row.net')?.textContent)).toBe(left))
      unmount()
    }
  })
})
