// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AnalyticsView, EntryView, HistoryView, SettingsView } from './App'
import { balanceCaption, balanceMonths, balancePeriod, fallbackBalance } from './balance'
import { money } from './format'
import * as february from './test/fixtures/february-2027'
import { SyncIssuesSheet } from './screens/Access'
import * as offline from './workspace-offline'
import { DateSheet, usualIncomes } from './screens/Entry'
import * as workspaceApi from './workspace-api'
import type { AuthenticatedSession, BlockLayout, Expense, Income, IncomeCategory, WorkspaceBootstrap } from './types'
import { isoToLocalInput, localDateKey, shiftDateKey } from './utils'

vi.mock('./AnalyticsCharts', () => ({ default: () => null }))

// Разряды в ru-RU разделены неразрывным пробелом: в проверках он обычный.
const plain = (text: string | null | undefined) => (text ?? '').replace(/\s/g, ' ')

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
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
  it('берёт месяц конца периода, в идущем месяце — по сегодня', () => {
    expect(balancePeriod('2027-01-14', '2027-02-15')).toEqual({ from: '2027-01-01', to: '2027-01-31', seriesFrom: '2026-08-01' })
    expect(balancePeriod('2027-02-02', '2027-02-15')).toEqual({ from: '2027-02-01', to: '2027-02-15', seriesFrom: '2026-09-01' })
    expect(balanceMonths('2026-10-15', '2027-01-02')).toEqual(['2026-10', '2026-11', '2026-12', '2027-01'])
    expect(balanceCaption({ from: '2027-02-01' }, '2027-02-15')).toBe('За февраль, по 15-е')
    expect(balanceCaption({ from: '2026-05-01' }, '2027-02-15')).toBe('За май 2026')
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
  it('берёт самую свежую сумму каждой открытой категории без ограничения по давности', () => {
    const items = usualIncomes([
      earned('new', 300_00, '2026-12-03T10:00:00Z', { currency: 'EUR' }),
      earned('old', 200_00, '2026-12-01T10:00:00Z'),
      earned('gone', 400_00, '2026-12-04T10:00:00Z', { deletedAt: at }),
      earned('side', 100_00, '2024-01-01T10:00:00Z', { categoryId: 'freelance' }),
      earned('hidden', 600_00, '2026-12-01T10:00:00Z', { categoryId: 'gifts' }),
    ], [salary, freelance, gifts])
    expect(items.map((item) => [item.categoryId, item.amountMinor, item.currency])).toEqual([['salary', 300_00, 'EUR'], ['freelance', 100_00, 'RSD']])
  })
})

// «Расход» с настоящим состоянием: сохранённый доход попадает в свой список, а не к тратам.
function EntryHarness({ initial, onChange, openId = null, blocks, active = true, incomeRequest }: { active?: boolean; incomeRequest?: number; initial: WorkspaceBootstrap; onChange?: (next: WorkspaceBootstrap) => void; openId?: string | null; blocks?: BlockLayout }) {
  const [bootstrap, setBootstrap] = useState(initial)
  const [currentId, setCurrentId] = useState<string | null>(openId)
  outside = { setBootstrap, currentId, setCurrentId }
  useEffect(() => { onChange?.(bootstrap) }, [bootstrap, onChange])
  return <EntryView userId="user-a" workspaceId="workspace-a" workspace={bootstrap.workspace} bootstrap={bootstrap} setBootstrap={setBootstrap} currentId={currentId} setCurrentId={setCurrentId} refreshPending={vi.fn()} onDraftDirtyChange={vi.fn()} active={active} incomeRequest={incomeRequest} blocks={blocks}/>
}
let outside: { setBootstrap: React.Dispatch<React.SetStateAction<WorkspaceBootstrap>>; currentId: string | null; setCurrentId: (id: string | null) => void }

const checkedKind = () => within(screen.getByRole('radiogroup', { name: 'Что записываем' })).getAllByRole('radio').find((node) => node.getAttribute('aria-checked') === 'true')?.textContent

it('«Когда» сохраняет время и меняет дату только по «Готово» в одной шторке', () => {
  vi.useFakeTimers({ now: new Date('2027-04-15T12:30') })
  const pick = vi.fn(), close = vi.fn()
  render(<DateSheet value="2027-04-12T09:40" onPick={pick} onClose={close}/>)
  const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))
  press('Другая дата')
  expect(screen.getAllByRole('dialog')).toHaveLength(1)
  press('Предыдущий месяц')
  press('Вчера')
  expect(screen.getByRole('button', { name: /· 14 апреля 2027/, pressed: true })).toBeTruthy()
  const field = screen.getByLabelText(/Дата и время/) as HTMLInputElement
  expect(field.value).toBe('2027-04-14T09:40')
  fireEvent.change(field, { target: { value: '2027-03-01T10:20' } })
  press(/· 4 марта 2027/)
  expect(pick).not.toHaveBeenCalled()
  expect(close).not.toHaveBeenCalled()
  expect(field.value).toBe('2027-03-04T10:20')
  press('Готово')
  expect(pick).toHaveBeenCalledExactlyOnceWith('2027-03-04T10:20')
})

describe('правка с двух телефонов', () => {
  it.each(['expense', 'income'])('отправляет версию, показанную перед началом правки %s', async (kind) => {
    const submit = vi.spyOn(workspaceApi, 'submitExpenseOperation').mockResolvedValue(null)
    const data = (version: number) => {
      const fields = { version, note: `Пометка ${version}` }
      return bootstrapWith(kind === 'expense' ? { expenses: [spent('item', 400, at, fields)] } : { incomes: [earned('item', 400, at, fields)] })
    }
    render(<EntryHarness initial={data(1)} openId="item"/>)
    act(() => outside.setBootstrap(data(2)))
    fireEvent.click(screen.getByRole('button', { name: '5' }))
    act(() => outside.setBootstrap(data(3)))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Сохранить 45 RSD/ })) })
    const [user, workspace, type, record] = submit.mock.calls[0]!
    expect(workspaceApi.buildExpenseOperation(user, workspace, type, record, 'op', at).payload)
      .toMatchObject({ version: 2, amountMinor: 4500, note: 'Пометка 2' })
  })

  it('после конфликта не выдаёт свою правку за новую версию с сервера', async () => {
    const current = spent('item', 400, at, { version: 2, note: 'Общая покупка', updatedAt: '2026-08-02T10:00:00Z' })
    const submit = vi.spyOn(workspaceApi, 'submitExpenseOperation').mockResolvedValueOnce({ operationId: 'op', status: 'conflict', current }).mockResolvedValue(null)
    render(<EntryHarness initial={bootstrapWith({ expenses: [spent('item', 400, at)] })} openId="item"/>)
    const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))
    click('5')
    await act(async () => { click(/^Сохранить 45 RSD/) })
    click('6')
    await act(async () => { click(/^Сохранить 46 RSD/) })
    expect(submit.mock.calls[1]![3]).toMatchObject({ version: 3, note: 'Общая покупка' })
  })

  it('не выдаёт продолженный ввод за правку чужой версии и после отмены берёт свежую', async () => {
    const current = spent('item', 400, at, { version: 2, note: 'Общая покупка' })
    let finish!: () => void
    const submit = vi.spyOn(workspaceApi, 'submitExpenseOperation')
      .mockImplementationOnce(() => new Promise((resolve) => {
        finish = () => resolve({ operationId: 'op', status: 'conflict', current })
      })).mockResolvedValue(null)
    render(<EntryHarness initial={bootstrapWith({ expenses: [spent('item', 400, at)] })} openId="item"/>)
    const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))
    click('5')
    click(/^Сохранить 45 RSD/)
    click('6')
    await act(async () => finish())
    expect(screen.getByRole('button', { name: 'Сохранить 456 RSD' })).toBeTruthy()
    click('Отменить')
    click('7')
    await act(async () => { click(/^Сохранить 47 RSD/) })
    expect(submit.mock.calls[1]![3]).toMatchObject({ version: 3, note: 'Общая покупка' })
  })

  it('сравнивает заметки и теги обеих версий в «Не отправлено»', async () => {
    const bootstrap = bootstrapWith({ tags: ['дом', 'сад'].map((name, index) => ({
      id: String(index), name, sortOrder: index, color: null, version: 1, createdAt: at, updatedAt: at,
    })) })
    const item = workspaceApi.buildExpenseOperation('u', 'w', 'updateExpense',
      spent('item', 400, at, { note: 'На неделю', tagIds: ['0'], version: 2 }), 'op', at)
    vi.spyOn(offline, 'readOutbox').mockResolvedValue([{ ...item, status: 'conflict',
      current: spent('item', 400, at, { note: 'На лето', tagIds: ['1'], version: 2 }) }])
    render(<SyncIssuesSheet userId="u" workspaceId="w" online bootstrap={bootstrap} onClose={vi.fn()} onRetry={vi.fn()} onDiscard={vi.fn()}/>)
    expect(await screen.findByText(/На сервере сейчас.*На лето · #сад/)).toBeTruthy()
    expect(screen.getByText(/На неделю · #дом/)).toBeTruthy()
  })
})

describe('ввод прошлых доходов', () => {
  const start = (withSalary = true) => {
    vi.useFakeTimers({ now: new Date('2027-04-15T09:40:00+02:00') })
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduced-motion') }))
    const submit = vi.spyOn(workspaceApi, 'submitExpenseOperation').mockResolvedValue(null)
    const initial = bootstrapWith({ incomes: withSalary ? [february.record('2027-04-05', 'salary', 210_000)] : [] })
    const props = { initial, blocks: { shown: ['today', 'keypad', 'tiles'], hidden: ['usual'] } }
    const { rerender } = render(<EntryHarness {...props}/>)
    expect(screen.getByText('Сегодня трат ещё нет')).toBeTruthy()
    fireEvent.click(screen.getByRole('radio', { name: 'Доход' }))
    expect(screen.queryByText('Сегодня трат ещё нет')).toBeNull()
    return { submit, props, rerender }
  }
  const setMarch = (day: number) => {
    fireEvent.click(screen.getByRole('button', { name: /15 апреля 2027/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Другая дата' }))
    const calendar = within(screen.getByRole('dialog', { name: 'Когда' }))
    fireEvent.click(calendar.getByRole('button', { name: 'Предыдущий месяц' }))
    fireEvent.click(calendar.getByRole('button', { name: new RegExp('· ' + day + ' марта 2027') }))
    fireEvent.click(calendar.getByRole('button', { name: 'Готово' }))
  }
  const repeat = () => {
    fireEvent.click(screen.getByRole('button', { name: /^Как обычно: \+210\s000, Зарплата/ }))
    fireEvent.click(screen.getByRole('button', { name: /^Сохранить 210\s000 RSD$/ }))
  }

  it('после первого сохранения достаточно чипа и кнопки, даже с выключенным «Как обычно»', async () => {
    const { submit } = start(false)
    expect(screen.queryByRole('group', { name: 'Как обычно' })).toBeNull()
    setMarch(5)
    fireEvent.click(screen.getByRole('button', { name: '5' }))
    fireEvent.click(screen.getByRole('button', { name: 'Зарплата' }))
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить 5 RSD' }))
    fireEvent.click(screen.getByRole('button', { name: 'Как обычно: +5, Зарплата' }))
    expect(submit).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить 5 RSD' }))
    expect(submit.mock.calls.map((call) => [call[2], call[3].categoryId, call[3].amountMinor])).toEqual([['createIncome', 'salary', 500], ['createIncome', 'salary', 500]])
    await act(async () => {})
  })

  it('записывает 12 зарплат подряд с одного выбора даты, сохраняет время при смене пояса на летний', async () => {
    const { submit } = start()
    setMarch(5)
    for (let i = 0; i < 12; i++) repeat()
    expect(submit.mock.calls.map((call) => isoToLocalInput(call[3].occurredAt))).toEqual([
      '2027-03-05T09:40', '2027-02-05T09:40', '2027-01-05T09:40', '2026-12-05T09:40',
      '2026-11-05T09:40', '2026-10-05T09:40', '2026-09-05T09:40', '2026-08-05T09:40',
      '2026-07-05T09:40', '2026-06-05T09:40', '2026-05-05T09:40', '2026-04-05T09:40',
    ])
    expect(checkedKind()).toBe('Доход')
    expect(screen.getByRole('button', { name: /5 марта 2026/ })).toBeTruthy()
    await act(async () => {})
  })

  it('помнит первое число серии после короткого месяца', async () => {
    start()
    setMarch(31)
    for (const date of [/28 февраля 2027/, /31 января 2027/, /31 декабря 2026/, /30 ноября 2026/]) {
      repeat()
      expect(screen.getByRole('button', { name: date })).toBeTruthy()
    }
    await act(async () => {})
  })

  it.each(['вкладка', 'бездействие'])('сегодняшний доход оставляет «Доход» и «Сейчас» до выхода — %s', async (reason) => {
    const { props, rerender } = start()
    repeat()
    expect(checkedKind()).toBe('Доход')
    expect(screen.getByRole('button', { name: /15 апреля 2027/ })).toBeTruthy()
    if (reason === 'вкладка') {
      rerender(<EntryHarness {...props} active={false}/>)
      rerender(<EntryHarness {...props}/>)
    } else act(() => vi.advanceTimersByTime(10 * 60_000))
    expect(checkedKind()).toBe('Расход')
    await act(async () => {})
  })

  it.each(['выбранная дата', 'дата серии'])('уход и десять минут без действий сохраняют черновик дохода — %s', async (source) => {
    const { submit, props, rerender } = start()
    setMarch(5)
    if (source === 'дата серии') repeat()
    fireEvent.click(screen.getByRole('button', { name: '5' }))
    fireEvent.click(screen.getByRole('button', { name: 'Подработка' }))
    rerender(<EntryHarness {...props} active={false}/>)
    rerender(<EntryHarness {...props}/>)
    act(() => vi.advanceTimersByTime(10 * 60_000))
    expect(checkedKind()).toBe('Доход')
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить 5 RSD' }))
    const call = submit.mock.calls.at(-1)!
    expect(call[2]).toBe('createIncome')
    expect(call[3]).toMatchObject({ amountMinor: 500, categoryId: 'freelance' })
    expect(isoToLocalInput(call[3].occurredAt)).toBe(source === 'дата серии' ? '2027-02-05T09:40' : '2027-03-05T09:40')
    await act(async () => {})
  })

  it.each(['вкладка', 'переключатель', 'бездействие'])('после 31 марта предлагает 28 февраля, возвращает «Расход» и «Сейчас» — %s', async (reason) => {
    const { props, rerender } = start()
    setMarch(31)
    repeat()
    expect(screen.getByRole('button', { name: /28 февраля 2027/ })).toBeTruthy()
    if (reason === 'вкладка') {
      rerender(<EntryHarness {...props} active={false}/>)
      rerender(<EntryHarness {...props}/>)
    } else if (reason === 'переключатель') {
      fireEvent.click(screen.getByRole('radio', { name: 'Расход' }))
    } else {
      act(() => vi.advanceTimersByTime(9 * 60_000))
      fireEvent.click(screen.getByRole('button', { name: /28 февраля 2027/ }))
      fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }))
      act(() => vi.advanceTimersByTime(9 * 60_000))
      expect(checkedKind()).toBe('Доход')
      act(() => vi.advanceTimersByTime(60_000))
    }
    expect(checkedKind()).toBe('Расход')
    expect(screen.getByRole('button', { name: /15 апреля 2027/ })).toBeTruthy()
    await act(async () => {})
  })

  it('сбрасывает выбранную прошлую дату при переключении до первого сохранения', () => {
    start()
    setMarch(5)
    fireEvent.click(screen.getByRole('radio', { name: 'Расход' }))
    expect(screen.getByRole('button', { name: /15 апреля 2027/ })).toBeTruthy()
  })

  it('открывает пустую карточку дохода по запросу приложения', () => {
    const initial = bootstrapWith()
    const { rerender } = render(<EntryHarness initial={initial}/>)
    rerender(<EntryHarness initial={initial} incomeRequest={1}/>)
    expect(checkedKind()).toBe('Доход')
    expect(screen.getByRole('button', { name: 'Зарплата' })).toBeTruthy()
  })
})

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
    expect(checkedKind()).toBe('Доход')
    expect(screen.getByRole('button', { name: 'Зарплата' })).not.toBeNull()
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
    // После сохранения у пустой карточки остаётся тот же вид, id исчезнувшей записи отпущен.
    await waitFor(() => expect(outside.currentId).toBeNull())
    expect(checkedKind()).toBe('Доход')
    expect(container.querySelector('.entry-card:not(.aside) .amount-value')?.textContent).toBe('+0')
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

  it('показывает две самые свежие категории и их последние суммы между карточкой и той же клавиатурой', () => {
    const initial = bootstrapWith({
      incomeCategories: [salary, freelance, { ...gifts, archivedAt: null }],
      incomes: [
        february.record('2027-02-12', 'gifts', 125),
        february.record('2027-02-11', 'gifts', 25),
        february.record('2027-02-05', 'salary', 210_000),
        february.record('2027-02-09', 'freelance', 500),
      ],
    })
    render(<EntryHarness initial={initial}/>)
    const keypad = screen.getByLabelText('Клавиатура суммы')
    fireEvent.click(screen.getByRole('radio', { name: 'Доход' }))
    const chips = screen.getByRole('group', { name: 'Как обычно' })
    expect(within(chips).getAllByRole('button').map((chip) => plain(chip.getAttribute('aria-label'))))
      .toEqual(['Как обычно: +125, Подарки', 'Как обычно: +500, Подработка'])
    expect(chips.compareDocumentPosition(keypad) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByLabelText('Клавиатура суммы')).toBe(keypad)
    fireEvent.click(within(keypad).getByRole('button', { name: '5' }))
    fireEvent.click(screen.getByRole('radio', { name: 'Расход' }))
    expect(screen.queryByRole('group', { name: 'Как обычно' })).toBeNull()
    expect(screen.getByLabelText('Клавиатура суммы')).toBe(keypad)
    expect(screen.getByLabelText('Сумма').textContent).toBe('5')
  })

  it('offers the usual incomes in «Как обычно» while the card writes an income', () => {
    const now = Date.now()
    const incomes = [earned('nov', 210_000_00, new Date(now - 15 * 86_400_000).toISOString()), earned('oct', 210_000_00, new Date(now - 46 * 86_400_000).toISOString())]
    const { container } = render(<EntryHarness initial={bootstrapWith({ incomes })} blocks={{ shown: ['usual', 'keypad', 'tiles', 'note', 'tags'], hidden: [] }}/>)
    // Расходу повторять пока нечего.
    expect(container.querySelector('.usual-empty')?.textContent).toBe('Здесь появятся траты, которые повторяются')
    fireEvent.click(screen.getByRole('radio', { name: 'Доход' }))
    fireEvent.click(screen.getByRole('button', { name: /^Как обычно: \+210/ }))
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
  it('скрывает только нулевую дробную часть', () => {
    const { currencies } = bootstrapWith()
    expect(plain(money(4520_00, 'RSD', currencies))).toBe('4 520 RSD')
    expect(plain(money(12_50, 'EUR', currencies))).toBe('12,50 €')
    expect(plain(money(1_05, 'RSD', currencies))).toBe('1,05 RSD')
  })

  it('показывает суммы со знаком плюс у доходов за всё время и за день', () => {
    const bootstrap = bootstrapWith({ incomes: february.incomes, incomeCategories: february.incomeCategories })
    const { container } = render(<HistoryView {...historyProps} today="2027-02-15" timeZone={february.timeZone} bootstrap={bootstrap} setBootstrap={vi.fn()}/>)
    fireEvent.click(screen.getByRole('radio', { name: 'Доходы' }))
    expect([...container.querySelectorAll('.history-chip-strip button')].map((item) => item.textContent)).toEqual(['Даты', 'Категория'])
    expect(plain(screen.getByLabelText(/Сумма показанных доходов/).textContent)).toBe('+2 765 000 RSD')
    expect(screen.getByText('· 14 записей')).toBeTruthy()
    expect(plain(container.querySelector('.history-date b')?.textContent)).toBe('+210 000 RSD')
  })

  it('keeps incomes apart from spending and switches between «Расходы» and «Доходы»', () => {
    const now = new Date().toISOString()
    const bootstrap = bootstrapWith({ expenses: [spent('a', 1_000_00, now)], incomes: [earned('pay', 150_000_00, now)] })
    const { container } = render(<HistoryView {...historyProps} bootstrap={bootstrap} setBootstrap={vi.fn()}/>)
    const amounts = () => [...container.querySelectorAll('.history-row strong')].map((node) => plain(node.textContent))
    expect(amounts().some((text) => text?.includes('1 000'))).toBe(true)
    expect(amounts().some((text) => text?.includes('150 000'))).toBe(false)

    const incomeRadio = screen.getByRole('radio', { name: 'Доходы' })
    fireEvent.click(incomeRadio)
    expect(incomeRadio.getAttribute('aria-checked')).toBe('true')
    expect(amounts().some((text) => text?.includes('150 000'))).toBe(true)
    expect(amounts().some((text) => text?.includes('1 000') && !text.includes('150'))).toBe(false)
    expect(container.querySelector('.history-row strong.income')?.textContent).toContain('+')

    fireEvent.click(incomeRadio)
    expect(incomeRadio.getAttribute('aria-checked')).toBe('true')
    fireEvent.keyDown(incomeRadio, { key: 'ArrowLeft' })
    expect(amounts().some((text) => text?.includes('150 000'))).toBe(false)
  })

  it('shows the «Расходы · Доходы · Все» switch before the first income, with a list of its own', () => {
    const onNewIncome = vi.fn()
    render(<HistoryView {...historyProps} onNewIncome={onNewIncome} bootstrap={bootstrapWith({ expenses: [spent('a', 1_000_00, new Date().toISOString())] })} setBootstrap={vi.fn()}/>)
    fireEvent.click(screen.getByRole('radio', { name: 'Доходы' }))
    const empty = screen.getByRole('status', { name: '' })
    expect(empty.textContent).toContain('Доходов пока нет')
    fireEvent.click(within(empty).getByRole('button', { name: 'Записать доход' }))
    expect(onNewIncome).toHaveBeenCalledOnce()
    expect(screen.queryByRole('button', { name: 'Добавить первый расход' })).toBeNull()
    fireEvent.click(screen.getByRole('radio', { name: 'Расходы' }))
    expect(screen.queryByText('Доходов пока нет')).toBeNull()
  })

  it('shows the «Расходы · Доходы · Все» switch alone in a workspace with no records at all, unless the person removed the filters', () => {
    const { container, unmount } = render(<HistoryView {...historyProps} bootstrap={bootstrapWith()} setBootstrap={vi.fn()}/>)
    const incomeRadio = screen.getByRole('radio', { name: 'Доходы' })
    expect([...container.querySelectorAll('.history-toolbar button')]).toEqual([screen.getByRole('radio', { name: 'Расходы', checked: true }), incomeRadio, screen.getByRole('radio', { name: 'Все' })])
    expect(container.querySelector('.history-total-line')).toBeNull()
    expect(screen.getByText('История пока пуста')).not.toBeNull()
    fireEvent.click(incomeRadio)
    expect(incomeRadio.getAttribute('aria-checked')).toBe('true')
    expect(screen.getByText('Доходов пока нет')).not.toBeNull()
    unmount()

    render(<HistoryView {...historyProps} bootstrap={bootstrapWith()} setBootstrap={vi.fn()} blocks={{ shown: ['total', 'day-totals'], hidden: ['filters'] }}/>)
    expect(screen.queryByRole('radio', { name: 'Доходы' })).toBeNull()
  })

  it('даёт открыть доход даже без фильтров и итога, сохраняет вид списка и убирает поиск', () => {
    const edit = vi.fn()
    const bootstrap = bootstrapWith({ expenses: [spent('food', 400, at)], incomes: [earned('pay', 800, at)] })
    const props = { ...historyProps, bootstrap, edit, setBootstrap: vi.fn() }
    const view = render(<HistoryView {...props}/>)
    fireEvent.click(screen.getByRole('radio', { name: 'Доходы' }))
    fireEvent.click(screen.getByRole('button', { name: 'Поиск' }))
    fireEvent.change(screen.getByLabelText('Поиск по истории'), { target: { value: 'нет такого' } })
    expect(screen.getByText('Ничего не найдено')).toBeTruthy()
    view.rerender(<HistoryView {...props} blocks={{ shown: [], hidden: ['filters', 'total', 'day-totals'] }}/>)
    expect(screen.queryByLabelText('Поиск по истории')).toBeNull()
    expect(screen.getByRole('radio', { name: 'Доходы', checked: true })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Зарплата/ }))
    expect(edit).toHaveBeenCalledWith('pay')
    fireEvent.click(screen.getByRole('radio', { name: 'Все' }))
    expect(view.container.querySelectorAll('.history-row')).toHaveLength(2)
  })

  it('has no «Расходы · Доходы · Все» switch where the workspace knows no income categories, like an old copy of the data', () => {
    render(<HistoryView {...historyProps} bootstrap={bootstrapWith({ expenses: [spent('a', 1_000_00, new Date().toISOString())], incomeCategories: undefined, incomes: undefined })} setBootstrap={vi.fn()}/>)
    expect(screen.queryByRole('radio', { name: 'Доходы' })).toBeNull()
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
    fireEvent.click(screen.getByRole('radio', { name: 'Доходы' }))
    fireEvent.click(within(screen.getByLabelText('Выбрать доход Зарплата')).getByRole('checkbox'))
    expect(screen.getByRole('toolbar', { name: 'Выбранные доходы' })).not.toBeNull()
    act(() => update((data) => ({ ...data, incomes: [] })))
    expect(screen.queryByRole('toolbar', { name: /Выбранные/ })).toBeNull()
    expect(screen.getByRole('radio', { name: 'Доходы' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByText('Доходов пока нет')).not.toBeNull()
  })

  it('«Даты» общие для расходов и доходов, переключение вида сохраняет период и категории своего списка', () => {
    const save = vi.spyOn(workspaceApi, 'saveMemberSettings').mockImplementation(() => {})
    const bootstrap = bootstrapWith({ incomes: february.incomes, incomeCategories: february.incomeCategories, expenses: february.expenses })
    render(<HistoryView {...historyProps} today="2027-02-15" timeZone={february.timeZone} bootstrap={bootstrap} setBootstrap={vi.fn()}/>)
    const choosePeriod = (name: string) => {
      fireEvent.click(screen.getByRole('button', { name: 'Период истории' }))
      fireEvent.click(screen.getByRole('button', { name }))
    }
    choosePeriod('Этот месяц')
    expect(plain(screen.getByLabelText(/Сумма показанных расходов/).textContent)).toBe('128 700 RSD')
    fireEvent.click(screen.getByRole('radio', { name: 'Доходы' }))
    expect(plain(screen.getByLabelText(/Сумма показанных доходов/).textContent)).toBe('+210 000 RSD')
    fireEvent.keyDown(screen.getByRole('radio', { name: 'Доходы' }), { key: 'ArrowRight' })
    expect(screen.getByRole('radio', { name: 'Все', checked: true })).toBeTruthy()
    expect(plain(screen.getByLabelText(/Сумма показанных записей/).textContent)).toBe('+210 000 · −128 700 RSD')
    choosePeriod('Сегодня')
    expect(save).toHaveBeenLastCalledWith('user-a', 'workspace-a', expect.objectContaining({ historyFilters: expect.objectContaining({ period: 'today' }) }))
    fireEvent.click(screen.getByRole('radio', { name: 'Расходы' }))
    expect(screen.getByRole('button', { name: 'Период истории' }).textContent).toBe('Сегодня')
    expect(screen.getByText('Ничего не найдено')).toBeTruthy()
    fireEvent.click(screen.getByRole('radio', { name: 'Доходы' }))
    fireEvent.click(screen.getByRole('button', { name: 'Сбросить' }))
    fireEvent.click(screen.getByRole('radio', { name: 'Расходы' }))
    expect(screen.getByRole('button', { name: 'Период истории' }).textContent).toBe('Даты')
  })

  it('во «Всех» группирует оба вида по дням, открывает записи и не показывает нулевую часть', () => {
    const pay = february.record('2027-02-05', 'salary', 210_000)
    const groceries = { ...february.record('2027-02-05', 'products', 500), occurredAt: '2027-02-05T08:00:00Z' }
    const bootstrap = bootstrapWith({
      expenses: [groceries, february.record('2027-02-07', 'products', 400)],
      incomes: [pay, february.record('2027-02-01', 'freelance', 150)],
    })
    const edit = vi.fn()
    const { container } = render(<HistoryView {...historyProps} edit={edit} today="2027-02-15" timeZone={february.timeZone} bootstrap={bootstrap} setBootstrap={vi.fn()}/>)
    expect(screen.getAllByRole('radio').map((node) => node.textContent)).toEqual(['Расходы', 'Доходы', 'Все'])
    fireEvent.click(screen.getByRole('radio', { name: 'Все' }))
    expect(plain(screen.getByLabelText(/Сумма показанных записей/).textContent)).toBe('+210 150 · −900 RSD')
    expect(screen.getByText('· 4 записи')).toBeTruthy()
    expect([...container.querySelectorAll('.history-date b')].map((day) => plain(day.textContent)))
      .toEqual(['−400 RSD', '+210 000 · −500 RSD', '+150 RSD'])
    const rows = container.querySelectorAll('.history-row')
    expect([...rows].map((row) => plain(row.querySelector('strong')?.textContent))).toEqual(['400 RSD', '+210 000 RSD', '500 RSD', '+150 RSD'])
    fireEvent.click(rows[1]!)
    fireEvent.click(rows[2]!)
    expect(edit.mock.calls).toEqual([[pay.id], [groceries.id]])
  })

  it('без курса показывает исходные суммы за день и период в расходах, доходах и во «Всех»', () => {
    const date = '2027-02-05'
    const bootstrap = bootstrapWith({
      rates: { base: 'RSD', date, ratesToRsd: { RSD: 1 } },
      expenses: [february.record(date, 'products', 500), { ...february.record(date, 'phone', 12.50), currency: 'EUR' }],
      incomes: [february.record(date, 'salary', 600), { ...february.record(date, 'freelance', 2), currency: 'EUR' }],
    })
    const { container } = render(<HistoryView {...historyProps} bootstrap={bootstrap} today={date} setBootstrap={vi.fn()}/>)
    for (const [mode, expected] of [['Расходы', '500 RSD + 12,50 €'], ['Доходы', '+600 RSD + 2 €'],
      ['Все', '+600 RSD · +2 € · −500 RSD · −12,50 €']] as const) {
      fireEvent.click(screen.getByRole('radio', { name: mode }))
      expect(plain(container.querySelector('.history-total')?.textContent)).toBe(expected)
      expect(plain(container.querySelector('.history-date b')?.textContent)).toBe(expected)
    }
  })

  it('во «Всех» пересчёт за день и за весь период округляется так же, как в списках своего вида', () => {
    const date = '2027-02-05'
    const bootstrap = bootstrapWith({
      rates: { base: 'RSD', date, ratesToRsd: { RSD: 1, EUR: 117.1 } },
      expenses: [february.record(date, 'products', 500), { ...february.record(date, 'phone', 12.50), currency: 'EUR' }],
      incomes: [february.record(date, 'salary', 210_000), { ...february.record(date, 'freelance', 2.00), currency: 'EUR' }],
    })
    const { container } = render(<HistoryView {...historyProps} bootstrap={bootstrap} today="2027-02-15" timeZone={february.timeZone} setBootstrap={vi.fn()}/>)
    const total = () => plain(container.querySelector('.history-total')?.textContent)
    expect(total()).toBe('≈ 1 964 RSD')
    fireEvent.click(screen.getByRole('radio', { name: 'Доходы' }))
    expect(total()).toBe('≈ +210 234 RSD')
    fireEvent.click(screen.getByRole('radio', { name: 'Все' }))
    expect(total()).toBe('≈ +210 234 · −1 964 RSD')
    expect(plain(container.querySelector('.history-date b')?.textContent)).toBe(total())
    fireEvent.click(screen.getByLabelText(/Сумма показанных записей/))
    expect(plain(container.querySelector('.history-total-parts')?.textContent)).toContain('−12,50 €')
  })

  it('во «Всех» различает категории разных видов с одним id, а выбор помнит только в этом списке', () => {
    const save = vi.spyOn(workspaceApi, 'saveMemberSettings').mockImplementation(() => {})
    const bootstrap = bootstrapWith({
      expenses: [february.record('2027-02-05', 'products', 500)],
      incomes: [february.record('2027-02-01', 'products', 150)],
      incomeCategories: [{ ...salary, id: 'products' }],
    })
    const { container } = render(<HistoryView {...historyProps} today="2027-02-15" bootstrap={bootstrap} setBootstrap={vi.fn()}/>)
    const pick = (name: string) => fireEvent.click(screen.getByRole('radio', { name }))
    pick('Все')
    fireEvent.click(screen.getByRole('button', { name: 'Категория истории' }))
    const sheet = screen.getByRole('dialog', { name: 'Категории' })
    expect([...sheet.querySelectorAll('[role="option"], h3')].map((node) => node.textContent))
      .toEqual(['Все категории', 'Продукты', 'Доходы', '💼 Зарплата'])
    fireEvent.click(within(sheet).getByRole('option', { name: '💼 Зарплата' }))
    fireEvent.click(within(sheet).getByRole('button', { name: 'Готово' }))
    expect(plain(container.querySelector('.history-total')?.textContent)).toBe('+150 RSD')
    pick('Расходы')
    expect(screen.getByRole('button', { name: 'Категория истории' }).textContent).toBe('Категория')
    pick('Все')
    expect(container.querySelectorAll('.history-row')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Категория истории' }).textContent).toContain('Зарплата')
    expect(save).not.toHaveBeenCalled()
  })

  it('удаляет смешанный выбор и возвращает обе записи одной кнопкой', async () => {
    const submit = vi.spyOn(workspaceApi, 'submitExpenseOperations').mockResolvedValue([null])
    vi.spyOn(workspaceApi, 'undoExpenseDeletions').mockImplementation(async (_u, _w, _p, items) => items.map((kept) => ({ kept })))
    vi.spyOn(workspaceApi, 'undoIncomeDeletions').mockImplementation(async (_u, _w, _p, items) => items.map((kept) => ({ kept })))
    function Harness() {
      const [bootstrap, setBootstrap] = useState(bootstrapWith({
        expenses: [february.record('2027-02-05', 'products', 500)], incomes: [february.record('2027-02-05', 'salary', 210_000)],
      }))
      return <HistoryView {...historyProps} today="2027-02-15" bootstrap={bootstrap} setBootstrap={setBootstrap}/>
    }
    render(<Harness/>)
    fireEvent.click(screen.getByRole('radio', { name: 'Все' }))
    for (const name of ['Выбрать доход Зарплата', 'Выбрать расход Продукты']) {
      fireEvent.click(within(screen.getByLabelText(name)).getByRole('checkbox'))
    }
    fireEvent.click(screen.getByRole('button', { name: 'Удалить выбранные записи: 2' }))
    expect(submit.mock.calls.map((call) => [call[2], call[3][0]?.categoryId])).toEqual([['deleteExpense', 'products'], ['deleteIncome', 'salary']])
    expect(screen.queryByLabelText(/Сумма показанных записей/)).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Вернуть' })) })
    expect(plain(screen.getByLabelText(/Сумма показанных записей/).textContent)).toBe('+210 000 · −500 RSD')
  })

  it('keeps income categories apart from the saved categories of spending', () => {
    const save = vi.spyOn(workspaceApi, 'saveMemberSettings').mockImplementation(() => {})
    const now = new Date().toISOString()
    render(<HistoryView {...historyProps} bootstrap={bootstrapWith({ expenses: [spent('a', 1_000_00, now)], incomes: [earned('pay', 150_000_00, now), earned('side', 35_000_00, now, { categoryId: 'freelance' })] })} setBootstrap={vi.fn()}/>)
    fireEvent.click(screen.getByRole('radio', { name: 'Доходы' }))
    fireEvent.click(screen.getByRole('button', { name: 'Категория истории' }))
    const sheet = screen.getByRole('dialog', { name: 'Категории' })
    // Варианты — категории доходов в их общем порядке, скрытой без доходов среди них нет.
    expect(within(sheet).getAllByRole('option').map((node) => node.textContent)).toEqual(['Все категории', '💼 Зарплата', '💻 Подработка'])
    fireEvent.click(within(sheet).getByRole('option', { name: '💻 Подработка' }))
    fireEvent.click(within(sheet).getByRole('button', { name: 'Готово' }))
    expect([...document.querySelectorAll('.history-row strong')].map((node) => plain(node.textContent))).toEqual([expect.stringContaining('35 000')])
    // Назад к тратам — их фильтры не тронуты, а в аккаунт категории доходов не уходят.
    fireEvent.click(screen.getByRole('radio', { name: 'Расходы' }))
    expect([...document.querySelectorAll('.history-row strong')].map((node) => plain(node.textContent))).toEqual([expect.stringContaining('1 000')])
    expect(save).not.toHaveBeenCalled()
  })

  it.each(['Доходы', 'Все'])('удаляет доход свайпом и возвращает в тот же список — %s', async (name) => {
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
    fireEvent.click(screen.getByRole('radio', { name }))
    const row = container.querySelector('.history-expense[data-id="pay"]')!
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
function SettingsHarness({ initial, online = true }: { initial: WorkspaceBootstrap; online?: boolean }) {
  const [bootstrap, setBootstrap] = useState(initial)
  return <SettingsView user={sasha} workspace={bootstrap.workspace} workspaceId={bootstrap.workspaceId} bootstrap={bootstrap} setBootstrap={setBootstrap} pendingCount={0} refreshPending={vi.fn()} onLogout={vi.fn()} onSession={vi.fn()} online={online}/>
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

  it('показывает категории открытой вкладки и создаёт в ней новую', async () => {
    quietAccess()
    const create = vi.spyOn(workspaceApi, 'createIncomeCategory').mockImplementation(async (_workspaceId, category) => ({ ...salary, ...category, emoji: category.emoji ?? null, sortOrder: 3, version: 1 }))
    render(<SettingsHarness initial={bootstrapWith()}/>)
    // В строке все открытые категории, включая «Займ» в обоих списках.
    expect(screen.getByRole('button', { name: /^Категории/ }).textContent).toContain('5')
    fireEvent.click(screen.getByRole('button', { name: /^Категории/ }))
    const sheet = screen.getByRole('dialog', { name: 'Категории' })
    // Скрытая категория дохода ждёт ниже, её можно вернуть.
    expect(names(sheet)).toEqual(['Продукты'])
    fireEvent.click(within(sheet).getByRole('radio', { name: 'Доходы' }))
    expect(names(sheet)).toEqual(['Зарплата', 'Подработка', '# Скрытые'])
    expect(within(sheet).getByText('Подарки').closest('.hidden-category')?.querySelector('button')?.textContent).toBe('Вернуть')
    expect(within(sheet).queryByRole('button', { name: 'Перетащить, чтобы изменить порядок' })).toBeNull()
    expect(within(sheet).getAllByRole('button', { name: /^Новая категория/ })).toHaveLength(1)
    fireEvent.click(within(sheet).getByRole('button', { name: 'Новая категория' }))
    const editor = screen.getByRole('group', { name: 'Новая категория' })
    expect(within(editor).queryByRole('radio')).toBeNull()
    fireEvent.change(within(editor).getByLabelText('Название'), { target: { value: 'Кешбэк' } })
    expect(within(editor).getByRole('button', { name: 'Значок 💼' })).not.toBeNull()
    fireEvent.click(within(editor.closest('form')!).getByRole('button', { name: 'Сохранить' }))
    await waitFor(() => expect(create).toHaveBeenCalledWith('workspace-a', expect.objectContaining({ name: 'Кешбэк', sortOrder: 2 })))
    await waitFor(() => expect(names(sheet)).toContain('Кешбэк'))
  })

  it('при повторной отправке новой категории сохраняет её id для каждого вида до закрытия редактора', async () => {
    quietAccess()
    const expense = vi.spyOn(workspaceApi, 'createCategory').mockRejectedValue(new Error())
    const income = vi.spyOn(workspaceApi, 'createIncomeCategory').mockRejectedValue(new Error())
    render(<SettingsHarness initial={bootstrapWith()}/>)
    fireEvent.click(screen.getByRole('button', { name: /^Категории/ }))
    const open = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Новая категория' }))
      const editor = within(screen.getByRole('group', { name: 'Новая категория' }))
      fireEvent.change(editor.getByLabelText('Название'), { target: { value: 'Кешбэк' } })
      expect(editor.queryByRole('radio')).toBeNull()
      return within(screen.getByRole('dialog', { name: 'Категории' }))
    }
    for (const name of ['Расходы', 'Доходы']) {
      fireEvent.click(screen.getByRole('radio', { name }))
      const editor = open()
      for (let i = 0; i < 2; i++) await act(async () => { fireEvent.click(editor.getByRole('button', { name: 'Сохранить' })) })
      fireEvent.click(editor.getByRole('button', { name: 'Закрыть' }))
    }
    const ids = expense.mock.calls.map((call) => call[1].id)
    const earnings = income.mock.calls.map((call) => call[1].id)
    expect(ids).toEqual([expect.any(String), ids[0]])
    expect(earnings).toEqual([expect.any(String), earnings[0]])
    expect(earnings[0]).not.toBe(ids[0])
    fireEvent.click(screen.getByRole('radio', { name: 'Расходы' }))
    const next = open()
    await act(async () => { fireEvent.click(next.getByRole('button', { name: 'Сохранить' })) })
    expect(expense.mock.calls[2]![1].id).not.toBe(ids[0])
  })

  it('объясняет недоступность категорий только без сети', () => {
    quietAccess()
    const initial = bootstrapWith()
    const { rerender } = render(<SettingsHarness initial={initial} online={false}/>)
    fireEvent.click(screen.getByRole('button', { name: /^Категории/ }))
    fireEvent.click(screen.getByRole('radio', { name: 'Доходы' }))
    expect(screen.getByText('Без сети категории не меняются')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Новая категория' }).hasAttribute('disabled')).toBe(true)
    rerender(<SettingsHarness initial={initial}/>)
    expect(screen.queryByText('Без сети категории не меняются')).toBeNull()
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

  it('с первым местом «Деньги» встают сразу после «Итога»', () => {
    const bootstrap = bootstrapWith({ expenses: february.expenses, incomes: february.incomes, incomeCategories: february.incomeCategories })
    const props = { ...historyProps, today: '2027-02-15', timeZone: february.timeZone, theme: 'light' as const, online: false }
    const { container, rerender } = render(<AnalyticsView {...props} bootstrap={bootstrap}/>)
    expect(titles(container)).not.toContain('Деньги')
    const places: WorkspaceBootstrap['places'] = [{ id: 'cash', name: 'Наличные', currency: 'RSD', kind: 'sum', sortOrder: 0, version: 1, createdAt: at, createdByUserId: null, archivedAt: null }]
    rerender(<AnalyticsView {...props} bootstrap={{ ...bootstrap, places }}/>)
    expect(titles(container).slice(0, 2)).toEqual(['Итог', 'Деньги'])
  })

  it('в «Датах» показывает весь последний месяц, в феврале — один источник в строке и остаток без плюса', () => {
    const bootstrap = bootstrapWith({ expenses: february.expenses, incomes: february.incomes, incomeCategories: february.incomeCategories })
    const props = { ...historyProps, bootstrap, today: '2027-02-15', timeZone: february.timeZone, theme: 'light' as const, online: false }
    const { container, rerender } = render(<AnalyticsView {...props} period="range" range={{ from: '2026-12-29', to: '2027-01-07' }}/>)
    const card = () => container.querySelector('.balance-card')!
    expect(plain(card().textContent)).toContain('За январьПришло+245 000 RSDЗарплата210 000Подработка35 000Ушло−224 000 RSDОсталось21 000 RSD9% дохода')
    rerender(<AnalyticsView {...props} period="month"/>)
    expect(plain(card().textContent)).toContain('За февраль, по 15-еПришло · Зарплата+210 000 RSDУшло−128 700 RSDПока осталось81 300 RSDмесяц ещё идёт')
    rerender(<AnalyticsView {...props} period="month" blocks={{ shown: ['balance'], hidden: [], small: ['balance'] }}/>)
    expect([...card().querySelectorAll('p')].map((item) => plain(item.textContent))).toEqual(['пока осталось', '81 300', 'осталось за февраль'])
  })

  it('обрезает «Даты» по сегодня, даже если период кончается в следующем месяце', () => {
    const bootstrap = bootstrapWith({ expenses: february.expenses, incomes: february.incomes })
    const { container } = render(<AnalyticsView {...historyProps} bootstrap={bootstrap} today="2027-02-15" timeZone={february.timeZone} theme="light" online={false} period="range" range={{ from: '2027-02-10', to: '2027-03-09' }}/>)
    const card = container.querySelector('.balance-card')!
    expect(card.textContent).toContain('За февраль, по 15-е')
    expect(plain(card.querySelector('.balance-row.net')?.textContent)).toContain('Пока осталось81 300 RSD')
  })

  it.each([
    ['2027-01', 'осталось', '21 000', 'за январь'],
    ['2026-11', 'в минус', '−8 000', 'за ноябрь 2026'],
  ])('маленький «Итог» за %s показывает месяц без повтора первой строки', (month, label, value, caption) => {
    const bootstrap = bootstrapWith({ expenses: february.expenses, incomes: february.incomes })
    const { container } = render(<AnalyticsView {...historyProps} bootstrap={bootstrap} today="2027-02-15" timeZone={february.timeZone} theme="light" online={false} period="range" range={{ from: month + '-01', to: month + '-15' }} blocks={{ shown: ['balance'], hidden: [], small: ['balance'] }}/>)
    expect([...container.querySelectorAll('.balance-card p')].map((item) => plain(item.textContent))).toEqual([label, value, caption])
  })

  const showChart = (onEditScreen = vi.fn()) => {
    const bootstrap = bootstrapWith({ expenses: february.expenses, incomes: february.incomes, incomeCategories: february.incomeCategories })
    render(<AnalyticsView {...historyProps} bootstrap={bootstrap} today="2027-02-15" timeZone={february.timeZone} theme="light" online={false} period="month" onEditScreen={onEditScreen}/>)
    return within(screen.getByRole('group', { name: 'По месяцам' }))
  }

  it('показывает суммы выбранного месяца поверх «Итога», повторное касание и касание мимо убирают их', () => {
    const chart = showChart()
    const january = chart.getByRole('button', { name: 'январь 2027' })
    const feb = chart.getByRole('button', { name: 'февраль 2027' })
    expect(chart.queryByRole('status')).toBeNull()
    fireEvent.click(january)
    expect(january.getAttribute('aria-pressed')).toBe('true')
    expect(plain(chart.getByRole('status').textContent)).toBe('январь 2027Пришло245 000 RSDУшло224 000 RSDОсталось21 000 RSD')
    expect(screen.getByText('За февраль, по 15-е')).toBeTruthy()
    fireEvent.click(feb)
    expect(january.getAttribute('aria-pressed')).toBe('false')
    expect(plain(chart.getByRole('status').textContent)).toBe('февраль 2027Пришло210 000 RSDУшло128 700 RSDОсталось81 300 RSD')
    fireEvent.click(feb)
    expect(chart.queryByRole('status')).toBeNull()
    fireEvent.click(january)
    fireEvent.click(screen.getByText('Пока осталось'))
    expect(chart.queryByRole('status')).toBeNull()
    fireEvent.click(january)
    fireEvent.keyDown(january, { key: 'Escape' })
    expect(chart.queryByRole('status')).toBeNull()
    fireEvent.click(january)
    fireEvent.click(screen.getByRole('button', { name: 'Предыдущий месяц' }))
    expect(screen.getByText('За январь')).toBeTruthy()
    expect(screen.queryByText('Пока осталось')).toBeNull()
    expect(within(screen.getByRole('group', { name: 'По месяцам' })).queryByRole('status')).toBeNull()
  })

  it('не перехватывает свайп по месяцу, удержание по-прежнему открывает настройку экрана', () => {
    vi.useFakeTimers({ now: february.now })
    const edit = vi.fn()
    const chart = showChart(edit)
    const january = chart.getByRole('button', { name: 'январь 2027' })
    const start = () => fireEvent.touchStart(january, { touches: [{ clientX: 120, clientY: 200 }] })
    start()
    expect(fireEvent.touchMove(january, { touches: [{ clientX: 20, clientY: 200 }] })).toBe(true)
    act(() => vi.advanceTimersByTime(500))
    fireEvent.touchEnd(january)
    expect(edit).not.toHaveBeenCalled()
    expect(chart.queryByRole('status')).toBeNull()
    start()
    act(() => vi.advanceTimersByTime(500))
    fireEvent.touchEnd(january)
    fireEvent.click(january)
    expect(edit).toHaveBeenCalledWith('analytics', 'hold')
    expect(chart.queryByRole('status')).toBeNull()
  })

  it('shows what came in, what went out and what is left this month, above the spending cards', () => {
    const now = new Date()
    const today = localDateKey(now)
    const bootstrap = bootstrapWith({ expenses: [spent('a', 40_000_00, now.toISOString())], incomes: [earned('pay', 100_000_00, now.toISOString()), earned('side', 20_000_00, now.toISOString(), { categoryId: 'freelance' })] })
    const { container } = view(bootstrap)
    expect(titles(container)[0]).toBe('Итог')
    const card = container.querySelector('.balance-card')!
    expect(card.textContent).toContain(balanceCaption({ from: today }, today))
    const rows = [...card.querySelectorAll('.balance-row')].map((row) => plain(row.textContent))
    expect(rows[0]).toMatch(/^Пришло\+120 000 RSD$/)
    expect(rows[1]).toMatch(/^Ушло−40 000 RSD$/)
    expect(rows[2]).toMatch(/^Пока осталось80 000 RSDмесяц ещё идёт$/)
    // Источники видны, когда их больше одного.
    expect([...card.querySelectorAll('.balance-sources span')].map((node) => node.textContent)).toEqual(['💼 Зарплата', '💻 Подработка'])
    // Сумма в шапке аналитики — по-прежнему только траты.
    expect(plain(container.querySelector('.analytics-title h1')?.textContent)).toContain('40 000')
  })

  it('shows a month in minus calmly, with «в минус» in the warning colour and no red', () => {
    const now = new Date().toISOString()
    const minus = view(bootstrapWith({ expenses: [spent('a', 50_000_00, now)], incomes: [earned('pay', 30_000_00, now)] }))
    const net = minus.container.querySelector('.balance-row.net')!
    expect(plain(net.textContent)).toMatch(/^Пока осталось−20 000 RSDв минус · месяц ещё идёт$/)
    expect(net.querySelector('small')?.classList.contains('balance-minus')).toBe(true)
    expect(net.classList.contains('over')).toBe(false)
    expect(minus.container.textContent).not.toMatch(/ерерасход/)
    minus.unmount()

    const small = view(bootstrapWith({ expenses: [spent('a', 50_000_00, now)], incomes: [earned('pay', 30_000_00, now)] }), { shown: ['balance', 'trend'], hidden: [], small: ['balance'] })
    const card = small.container.querySelector('.chart-card.small.balance-card')!
    expect(card.querySelector('.pace-value')?.textContent).toMatch(/^−20/)
    expect(card.querySelector('.pace-value')?.classList.contains('income')).toBe(false)
    expect(card.querySelector('.balance-minus')?.textContent).toBe('в минус')
    expect(card.querySelector('.mini-empty')?.textContent).toMatch(/^за /)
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
    expect(card.querySelector('.pace-value')?.textContent).toMatch(/^20/)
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
    expect(card.querySelector('.pace-value')?.textContent).toMatch(/^30/)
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
    await waitFor(() => expect(plain(container.querySelector('.balance-row.net')?.textContent)).toMatch(/^Пока осталось93 000 RSDмесяц ещё идёт$/))
    expect(get).toHaveBeenCalled()
  })

  // Остаток ровно на границе округления: 500,50 и −500,50 RSD. Разность дробных сумм дала бы 500,4999… и 500.
  const halves = [[1_000_04, 499_54, 'Пока осталось501 RSDмесяц ещё идёт'], [499_54, 1_000_04, 'Пока осталось−501 RSDв минус · месяц ещё идёт']] as const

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

describe('«Доходы» в аналитике', () => {
  const today = localDateKey(february.now, february.timeZone)
  const bootstrap = bootstrapWith({ incomes: february.incomes, incomeCategories: [salary, freelance] })
  const blocks = { shown: ['incomes'], hidden: ['balance', 'trend', 'categories', 'tags', 'weekdays'] }
  const props = { ...historyProps, bootstrap, today, timeZone: february.timeZone, theme: 'light' as const, online: false, blocks }

  it('показывает шесть месяцев без сети, по касанию января — обе суммы, в маленьком виде — только февраль', () => {
    const { rerender } = render(<AnalyticsView {...props}/>)
    expect(screen.getByText('За февраль и полгода по источникам')).toBeTruthy()
    expect(plain(screen.getByText('Зарплата').parentElement?.textContent)).toBe('Зарплата · 5-го+210 000')
    expect(plain(screen.getByText('Подработка').parentElement?.textContent)).toBe('Подработка · в феврале не было0')
    expect(plain(screen.getByText(/В среднем/).textContent)).toBe('В среднем 215 800 в месяц за полгода')
    const chart = screen.getByRole('group', { name: 'Доходы по месяцам' })
    expect(within(chart).getAllByRole('button').map((item) => item.textContent)).toEqual(['сен', 'окт', 'ноя', 'дек', 'янв', 'фев'])
    fireEvent.click(within(chart).getByRole('button', { name: 'январь 2027' }))
    expect(plain(within(chart).getByRole('status').textContent)).toBe('январь 2027Зарплата210 000 RSDПодработка35 000 RSD')
    rerender(<AnalyticsView {...props} theme="dark" blocks={{ ...blocks, small: ['incomes'] }}/>)
    expect(plain(screen.getByRole('heading', { name: 'Доходы' }).parentElement?.textContent)).toBe('Доходыза февраль+210 000Зарплата')
  })

  it('разделяет плашки «Итога» и «Доходов», оставляет ✓ только у месяцев «Итога»', () => {
    const data = { ...bootstrap, expenses: february.expenses, goal: february.goal }
    render(<AnalyticsView {...props} bootstrap={data} blocks={{ shown: ['balance', 'incomes'], hidden: [] }}/>)
    const balance = within(screen.getByRole('group', { name: 'По месяцам' }))
    const incomes = within(screen.getByRole('group', { name: 'Доходы по месяцам' }))
    const december = balance.getByRole('button', { name: 'декабрь 2026, цель вышла' })
    expect(december.textContent).toContain('✓')
    expect(incomes.getByRole('button', { name: 'декабрь 2026' }).textContent).toBe('дек')
    fireEvent.click(december)
    expect(plain(balance.getByRole('status').textContent)).toBe('декабрь 2026Пришло210 000 RSDУшло166 000 RSDОсталось44 000 RSD')
    fireEvent.click(incomes.getByRole('button', { name: 'январь 2027' }))
    expect(balance.queryByRole('status')).toBeNull()
    expect(plain(incomes.getByRole('status').textContent)).toBe('январь 2027Зарплата210 000 RSDПодработка35 000 RSD')
    fireEvent.click(balance.getByRole('button', { name: 'январь 2027' }))
    expect(incomes.queryByRole('status')).toBeNull()
    expect(plain(balance.getByRole('status').textContent)).toContain('Осталось21 000 RSD')
    expect(december.textContent).toContain('✓')
  })

  it('берёт месяц конца недели и своих дат, обрезанных по сегодня, и не добавляет ожидаемое', () => {
    // Неделя 29 марта — 4 апреля. В месяце окончания ещё ничего не записано.
    const { rerender } = render(<AnalyticsView {...props} period="week" today="2027-04-05"/>)
    fireEvent.click(screen.getByRole('button', { name: 'Предыдущая неделя' }))
    expect(screen.getByText('За апрель и полгода по источникам')).toBeTruthy()
    rerender(<AnalyticsView {...props} period="month" today="2027-02-02"/>)
    expect(plain(screen.getByText('Зарплата').parentElement?.textContent)).toBe('Зарплата · в феврале не было0')
    rerender(<AnalyticsView {...props} period="range" range={{ from: '2026-12-29', to: '2027-01-07' }}/>)
    expect(screen.getByText('За январь и полгода по источникам')).toBeTruthy()
    expect(plain(screen.getByText('Подработка').parentElement?.textContent)).toBe('Подработка+35 000')
    rerender(<AnalyticsView {...props} period="range" range={{ from: '2027-02-10', to: '2027-03-09' }}/>)
    expect(screen.getByText('За февраль и полгода по источникам')).toBeTruthy()
  })

  it.each([false, true])('оставляет заголовок пустых доходов за пределами кнопки (маленькая %s)', (small) => {
    const onNewIncome = vi.fn()
    render(<AnalyticsView {...props} bootstrap={{ ...bootstrap, incomes: [] }} onNewIncome={onNewIncome}
      blocks={{ ...blocks, small: small ? ['incomes'] : [] }}/>)
    const heading = screen.getByRole('heading', { name: 'Доходы', level: 2 })
    expect(heading.closest('button')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Записать доход' }))
    expect(onNewIncome).toHaveBeenCalledOnce()
  })

  it('не выдаёт непереведённую зарплату за отсутствие записи', () => {
    const data = { ...bootstrap, incomes: [{ ...february.record('2027-02-01', 'salary', 100), currency: 'GBP' }] }
    const { rerender } = render(<AnalyticsView {...props} bootstrap={data}/>)
    expect(screen.getByText('Не все суммы удалось перевести в RSD')).toBeTruthy()
    expect(screen.queryByText(/не было/)).toBeNull()
    rerender(<AnalyticsView {...props} bootstrap={data} blocks={{ ...blocks, small: ['incomes'] }}/>)
    expect(screen.getByText('Посчитано не всё')).toBeTruthy()
    expect(screen.getByText('—')).toBeTruthy()
  })

  it('при добавлении к «Итогу» запрашивает источники заново, без сети возвращается к данным телефона', async () => {
    const base = fallbackBalance({ ...bootstrap, incomes: [], incomeCategories: [] }, 'RSD', balancePeriod(today, today), february.timeZone)
    vi.spyOn(workspaceApi, 'getAnalytics').mockResolvedValue({ currency: 'RSD', from: today, to: today, totalMinor: 0, expenseCount: 0, convertedCount: 0, rateDate: null, missingCurrencies: [], daily: [], categories: [], tags: [], weekdays: [], calendar: [] })
    const get = vi.spyOn(workspaceApi, 'getBalance').mockResolvedValueOnce(base).mockResolvedValue({
      ...base, complete: true, sourcesByMonth: base.months.map(({ month }) => ({
        month, sources: month === '2027-02' ? [{ categoryId: 'salary', amountMinor: 310_000_00, lastDay: 7 }] : [],
      })),
    })
    const both = { shown: ['balance', 'incomes'], hidden: [] }
    const { rerender } = render(<AnalyticsView {...props} blocks={undefined} online/>)
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1))
    expect(get.mock.calls[0]?.[1].sources).toBeUndefined()
    expect(screen.queryByRole('heading', { name: 'Доходы' })).toBeNull()
    rerender(<AnalyticsView {...props} blocks={both} online/>)
    await screen.findByText('+310 000')
    expect(get).toHaveBeenCalledTimes(2)
    expect(get.mock.calls[1]?.[1]).toMatchObject({ sources: 6, from: '2027-02-01', to: today, seriesFrom: '2026-09-01' })
    rerender(<AnalyticsView {...props} blocks={both}/>)
    expect(screen.getByText('+210 000')).toBeTruthy()
    expect(screen.queryByText('+310 000')).toBeNull()

    // Даже шесть пустых месяцев сервера не заменяют записи телефона при неполном ответе.
    get.mockResolvedValueOnce({ ...base, complete: false, sourcesByMonth: base.months.map(({ month }) => ({ month, sources: [] })) })
    rerender(<AnalyticsView {...props} blocks={both} bootstrap={{ ...bootstrap, serverTime: february.now.toISOString() }} online/>)
    await waitFor(() => expect(get).toHaveBeenCalledTimes(3))
    expect(screen.getByText('+210 000')).toBeTruthy()
  })
})
