// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loansOf } from './loans'
import { moneyMonths, moneySummary } from '../../server/src/shared/wallets'
import { phoneBalance, yearPeriod } from './balance'
import { categoryBreakdown } from './breakdown'
import { buildHistoryCsv, combinedHistoryTotals, historyTotals } from './history'
import * as math from './money-math'
import { readyBlocks, screenBlocks } from './screen-blocks'
import { AnalyticsBlocksEditor, fallbackAnalytics } from './screens/Analytics'
import { EntryView, saveButtonLabel, todayTotal, usualExpenses, usualIncomes } from './screens/Entry'
import { exportHistoryCsv } from './screens/Settings'
import { CardReviewView } from './screens/Review'
import { HistoryView } from './screens/History'
import { LoansCard } from './screens/Loans'
import { categories, currency, expenses, goal, incomeCategories, incomes, now, record, timeZone } from './test/fixtures/february-2027'
import type { BlockLayout, CardTransaction, Expense, WorkspaceBootstrap } from './types'
import * as api from './workspace-api'

const today = '2027-02-15'
const workspace = { id: 'home', name: 'Дом', role: 'member' as const, version: 1, joinedAt: now.toISOString(), currency }
const currencies = [{ code: currency, decimals: 2, name: 'Динар', symbol: currency }, { code: 'EUR', decimals: 2, name: 'Евро', symbol: '€' }]
const rates = { base: 'RSD' as const, date: today, ratesToRsd: { RSD: 1 } }
const data: WorkspaceBootstrap = {
  workspaceId: workspace.id, workspace, defaultAnalyticsCurrency: currency, serverTime: now.toISOString(),
  categories, expenses, goal, incomeCategories, incomes, timeZone, rates, currencies,
}
const walletFields = { id: 'test', name: 'Счёт', currency, createdAt: now.toISOString(), createdByUserId: 'member', version: 1 }
const loanRecord = (day: string, amount = 200): Expense => ({
  ...record(day, 'loan' + amount, amount), categoryId: 'builtin:debt', returnedOn: null, tagIds: ['tag'], note: 'Залог',
})
const days = ['2026-11-15', '2026-12-15', '2027-01-15', '2027-02-01', '2027-02-14', today, '2027-02-28']
const extra = days.map((day) => loanRecord(day))
const foreign = { ...loanRecord(today, 50), currency: 'EUR' }
const linked: WorkspaceBootstrap = {
  ...data, expenses: [...expenses, ...extra, { ...foreign, returnedOn: today }],
  incomes: [...incomes, ...days.map((day) => loanRecord(day, 40)), { ...foreign, id: 'return' }],
}
const only = { ...data, incomes: [], expenses: [loanRecord(today)] }
const monthly = (source: WorkspaceBootstrap) => math.currentMonth(source, currency, today, timeZone)

afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('Обычные суммы совпадают до и после добавления займов, в том числе без курса', () => {
  const compare = (name: string, fn: (source: WorkspaceBootstrap) => unknown) =>
    it(name, () => expect(fn(linked)).toEqual(fn(data)))
  compare('отчёт, среднее, дни, календарь, недели, предыдущий период и разбивки', (source) =>
    [null, 'none', 'tag'].map((tag) => fallbackAnalytics(source, currency, '2027-02-01', today, null, tag, timeZone)))
  compare('детали категории и крупнейшие траты', ({ expenses }) =>
    categoryBreakdown(expenses.map((expense) => ({ expense, value: expense.amountMinor })), []))
  compare('Итог, история за год, доходы по категориям и дневные суммы', (source) => {
    const seen: string[] = []
    const balance = phoneBalance({ ...source, incomes: source.incomes!, incomeCategories }, currency, yearPeriod(today), timeZone, (item) => seen.push(item.id))
    return { balance, seen }
  })
  compare('обязательные, их средние и оставшиеся деньги', (source) => math.spendingByCategory(source, currency, today, timeZone))
  compare('месяц, прогноз и план', monthly)
  compare('неделя', (source) => math.weekLine(source, currency, today, timeZone))
  compare('темп', (source) => math.tempo(monthly(source)))
  compare('обязательные и остальные', (source) => math.splitFromMonth(monthly(source)))
  compare('цель и оценка', (source) => {
    const months = math.goalMonths(source, currency, today, timeZone)
    return { months, estimate: math.goalEstimate(months, 2), check: math.checkGoal(700, months) }
  })
  compare('список месяцев', (source) => math.monthsList(source, currency, today, timeZone))
  compare('Отложено за год', (source) => math.yearSavings({ currency, timeZone }, source, today))
  compare('источники доходов и разбивка', (source) => {
    const series = math.incomeSourcesByMonth({ ...source, incomes: source.incomes! }, currency, today, timeZone)
    return { series, detail: math.incomeBreakdown(series, incomeCategories, 2) }
  })
  compare('ожидаемые доходы', (source) => math.expectedIncomes('2027-02', now, source.incomes!, timeZone))
  compare('Сегодня и число покупок', (source) => todayTotal(source.expenses, today, timeZone, currencies, rates, currency))
  compare('Как обычно', (source) => [usualExpenses(source.expenses, categories, [], +now), usualIncomes(source.incomes!, incomeCategories)])
  compare('день и итог фильтра в обоих режимах', (source) => [source.expenses, source.incomes!].map((items) =>
    [items, items.filter((item) => item.occurredAt.startsWith(today))].map((shown) => historyTotals(shown, currencies, rates, currency))))
  compare('общая История', (source) => combinedHistoryTotals([...source.expenses, ...source.incomes!], new Set(source.incomes), currencies, rates, currency))
  compare('CSV', (source) => buildHistoryCsv(source.expenses, categories, currencies))
  compare('Кошельки и Деньги по месяцам', (source) => {
    const places = [{ ...walletFields, currency: 'EUR', kind: 'sum' as const, archivedAt: null, sortOrder: 0 }]
    const placeAmounts = [{ placeId: walletFields.id, day: '2026-12-01', amountMinor: 500000, scale: 2 }]
    const withWallet = { ...source, places, placeAmounts, amounts: placeAmounts, currency: 'EUR', today }
    return [moneySummary(withWallet), moneyMonths(withWallet, 'EUR', today)]
  })
})

it('«Займы» ждут первого займа, учитывают скрытие и не включают Деньги и Итог', () => {
  const ready = readyBlocks('analytics', { ...only, goal: undefined, expenses: [], incomes: [loanRecord(today)] }, today)
  expect(ready).toContain('loans')
  expect(ready).not.toContain('money')
  expect(ready).not.toContain('balance')
  expect(screenBlocks('analytics').undecided).toContain('loans')
  expect(screenBlocks('analytics', undefined, ready).shown.some((block) => block.id === 'loans')).toBe(true)
  expect(screenBlocks('analytics', { shown: [], hidden: ['loans'] }, ready).shown.some((block) => block.id === 'loans')).toBe(false)
  expect(readyBlocks('analytics', { ...only, expenses: [{ ...foreign, voidedAt: today }] }, today)).not.toContain('loans')
  expect(readyBlocks('analytics', { ...only, expenses: [{ ...foreign, returnedOn: today }] }, today)).toContain('loans')
})

it('при выборе «Займ» достаточно суммы и валюты, возврат можно сохранить в очередь', () => {
  expect(saveButtonLabel({ amount: '200', categoryId: 'builtin:debt', currency: 'EUR', currencies,
    dirty: true, editing: false }).label.replace(/\s/g, ' ')).toBe('Сохранить 200 €')
  expect(api.buildExpenseOperation('member', workspace.id, 'updateIncome', { ...loanRecord(today), returnedOn: today, version: 2 }, 'id', now.toISOString()))
    .toMatchObject({ status: 'queued', payload: { categoryId: 'builtin:debt', returnedOn: today, version: 1 } })
})

const tap = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))
function Card({ initial, small = false }: { initial: WorkspaceBootstrap; small?: boolean }) {
  const [bootstrap, setBootstrap] = useState(initial)
  return <LoansCard bootstrap={bootstrap} userId="member" small={small} timeZone={timeZone}
    setBootstrap={setBootstrap} today={today}/>
}

it('выданные и взятые суммы не вычитаются, даты идут от новых к старым, без удалённых и отменённых', () => {
  const list = loansOf({ expenses: [loanRecord('2026-12-04'), foreign,
    { ...loanRecord(today, 7), voidedAt: now.toISOString() }, { ...loanRecord(today, 8), deletedAt: now.toISOString() }],
    incomes: [loanRecord('2027-01-05', 500), { ...loanRecord(today, 10), returnedOn: today }] })
  expect([...list.lent]).toEqual([[currency, 20000], ['EUR', 5000]])
  expect([...list.borrowed]).toEqual([[currency, 50000]])
  expect(list.open.map(({ record }) => record.amountMinor)).toEqual([5000, 50000, 20000])
  expect(list.returned).toHaveLength(1)
})

it('маленькая карточка показывает обе стороны, без кнопок и возвращённых сумм', () => {
  render(<Card small initial={{ ...only, incomes: [loanRecord(today), { ...foreign, returnedOn: today }] }}/>)
  expect([...document.querySelectorAll('.loans-card.small .loan-total')].map((node) => node.textContent?.replace(/\s/g, ' ')))
    .toEqual(['вам должны 200 RSD', 'вы должны 200 RSD'])
  expect(screen.queryByRole('button')).toBeNull()
})

it('у «Займов» одинаковый значок в настройке экрана и в пунктире', () => {
  const editor = (ready: string[]) => <AnalyticsBlocksEditor blocks={screenBlocks('analytics', undefined, ready)} onChange={vi.fn()}/>
  const { rerender } = render(editor(['loans']))
  const icon = screen.getByText('Займы').closest('.drag-row')?.querySelector('.block-icon path')?.getAttribute('d')
  expect(icon).toBeTruthy()
  rerender(editor([]))
  expect(screen.getByRole('button', { name: 'Вернуть «Займы»' }).querySelector('.block-icon path')?.getAttribute('d')).toBe(icon)
})

it('три новых займа в карточке, все суммы в одной строке и все записи в шторке', async () => {
  const send = vi.spyOn(api, 'submitExpenseOperation').mockResolvedValue(null)
  const older = { ...loanRecord('2026-12-05', 30), note: 'Прокат' }
  const paid = { ...loanRecord('2027-02-02', 60), returnedOn: today, note: 'Возврат' }
  render(<Card initial={{ ...only, expenses: [older, foreign, loanRecord('2027-01-03', 70), paid],
    incomes: [{ ...loanRecord('2027-02-10', 40), note: null }] }}/>)
  const labels = (root: ParentNode) => [...root.querySelectorAll('.loan-row b')].map((node) => node.textContent)
  expect(labels(document)).toEqual(['Залог', 'Займ', 'Залог'])
  expect(screen.getByText('вам должны 50 €, 100 RSD · вы должны 40 RSD')).toBeTruthy()
  expect(screen.getByText('Займ').closest('.loan-row')?.querySelector('strong')?.textContent).toMatch(/40\sRSD/)
  expect(document.querySelector('.loan-row small')?.textContent).toMatch(/^дал · 15 фев/)
  expect(document.querySelector('.loan-total')).toBeNull()
  expect(screen.getByRole('button', { name: 'Вернул' }).textContent).toBe('')
  tap('Все займы · 5')
  const sheet = screen.getByRole('dialog', { name: 'Все займы' })
  expect(labels(sheet)).toEqual(['Залог', 'Займ', 'Залог', 'Прокат', 'Возврат'])
  expect(within(sheet).getByRole('heading', { name: 'Вернули' })).toBeTruthy()
  const caption = within(sheet).getByText('Возврат').closest('.loan-row')?.querySelector('small')
  expect(caption?.textContent).toBe('дал · 2 февр. · вернули 15 февр.')
  expect([...caption!.querySelectorAll('time')].map((time) => time.dateTime)).toEqual(['2027-02-02', today])
  const fourth = within(sheet).getByText('Прокат').closest<HTMLElement>('.loan-row')!
  fireEvent.click(within(fourth).getByRole('button', { name: 'Вернули' }))
  const undo = await within(sheet).findByRole('button', { name: 'Отменить' })
  expect(within(sheet).getAllByRole('button', { name: 'Не вернули' })).toHaveLength(2)
  expect(send.mock.calls[0]![3]).toMatchObject({ id: older.id, returnedOn: today })
  fireEvent.click(undo)
  await waitFor(() => expect(within(sheet).getAllByRole('button', { name: 'Не вернули' })).toHaveLength(1))
  expect(send.mock.calls[1]![3]).toMatchObject({ id: older.id, returnedOn: null })
  expect(labels(sheet)).toEqual(['Залог', 'Займ', 'Залог', 'Прокат', 'Возврат'])
})

it('одна отметка, отмена и возврат из списка меняют только нужную запись, в том числе в очереди', async () => {
  const send = vi.spyOn(api, 'submitExpenseOperation').mockResolvedValue(null)
  render(<Card initial={{ ...only, incomes: [{ ...loanRecord(today), note: null }] }}/>)
  expect(screen.getByText('Займ')).toBeTruthy()
  tap('Вернули')
  await screen.findByText('вы должны 200 RSD')
  expect(send.mock.calls[0]!.slice(2)).toMatchObject(['updateExpense', { returnedOn: today, version: 2 }])
  tap('Отменить')
  await screen.findByText('вам должны 200 RSD · вы должны 200 RSD')
  expect(send.mock.calls[1]!.slice(2)).toMatchObject(['updateExpense', { returnedOn: null, version: 3 }])
  tap('Вернул')
  await screen.findByText('вам должны 200 RSD')
  expect(send.mock.calls[2]!.slice(2)).toMatchObject(['updateIncome', { returnedOn: today, version: 2 }])
  tap('Все займы · 2')
  const sheet = screen.getByRole('dialog', { name: 'Все займы' })
  const cross = within(sheet).getByRole('button', { name: 'Не вернули' })
  expect(cross.textContent).toBe('')
  const check = within(sheet).getByRole('button', { name: 'Вернули' })
  expect(cross.className).toBe(check.className)
  const glyph = (node: HTMLElement) => node.querySelector('svg[aria-hidden="true"] path')!.getAttribute('d')
  expect(glyph(cross)).not.toBe(glyph(check))
  expect(cross.closest('.loan-row')?.querySelector('small')?.textContent).toBe('взял · 15 февр. · вернули 15 февр.')
  tap('Не вернули')
  await waitFor(() => expect(within(sheet).queryByRole('heading', { name: 'Вернули' })).toBeNull())
  expect(within(sheet).getByRole('button', { name: 'Вернул' })).toBeTruthy()
  expect(send.mock.calls[3]!.slice(2)).toMatchObject(['updateIncome', { returnedOn: null, version: 3 }])
  tap('Закрыть')
  expect(screen.getAllByText('Займ')).toHaveLength(1)
})

it('последний займ остаётся доступным в возвращённых, снятие отметки возвращает строку', async () => {
  const loan = only.expenses[0]!
  const send = vi.spyOn(api, 'submitExpenseOperation').mockResolvedValueOnce({
    operationId: 'op', status: 'applied', expense: { ...loan, returnedOn: today, version: 2 },
  }).mockResolvedValueOnce({
    operationId: 'undo', status: 'applied', expense: { ...loan, returnedOn: null, version: 3 },
  })
  render(<Card initial={only}/>)
  tap('Вернули')
  await screen.findByText('Все займы возвращены')
  expect(document.querySelector('.loan-total, .loan-row')).toBeNull()
  tap('Все займы · 1')
  expect(screen.getByText('Залог')).toBeTruthy()
  tap('Не вернули')
  await screen.findByText('вам должны 200 RSD')
  expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Вернули' })).toBeTruthy()
  tap('Закрыть')
  expect(send.mock.calls[1]![3]).toMatchObject({ id: loan.id, version: 3, returnedOn: null })
})

it('при отказе сервера отметка не ставится', async () => {
  vi.spyOn(api, 'submitExpenseOperation').mockRejectedValue(new Error())
  render(<Card initial={only}/>)
  tap('Вернули')
  await screen.findByRole('alert')
  expect(screen.getByText('вам должны 200 RSD')).toBeTruthy()
  tap('Все займы · 1')
  expect(screen.queryByRole('heading', { name: 'Вернули' })).toBeNull()
})

it('в Истории займ и обычная запись открываются касанием строки без второй кнопки', () => {
  const edit = vi.fn()
  const ordinary = record(today, 'products', 10)
  render(<HistoryView userId="member" workspaceId={workspace.id} bootstrap={{ ...only, expenses: [...only.expenses, ordinary] }}
    setBootstrap={vi.fn()} today={today} timeZone={timeZone} edit={edit} createNew={vi.fn()} refreshPending={vi.fn()}/>)
  expect(document.querySelector('.history-row .debt-muted')).toBeTruthy()
  expect(document.querySelectorAll('.history-swipe > button')).toHaveLength(2)
  tap(/Займ · Залог/)
  tap(/Продукты.*10/)
  expect(edit.mock.calls).toEqual([[only.expenses[0]!.id], [ordinary.id]])
})

it('во «Всех» займы в EUR и RUB не добавляют валюту в итог, обычная категория добавляет', () => {
  const bootstrap = {
    ...data, currencies: [...currencies, { code: 'RUB', decimals: 2, name: 'Рубль', symbol: '₽' }],
    rates: { ...rates, ratesToRsd: { RSD: 1, EUR: 117, RUB: 1.2 } },
    expenses: [record(today, 'products', 500), foreign],
    incomes: [record(today, 'salary', 600), { ...loanRecord(today, 3000), currency: 'RUB' }],
  }
  const props = { userId: 'member', workspaceId: workspace.id, setBootstrap: vi.fn(), today, timeZone,
    edit: vi.fn(), createNew: vi.fn(), refreshPending: vi.fn() }
  const { container, rerender } = render(<HistoryView {...props} bootstrap={bootstrap}/>)
  fireEvent.click(screen.getByRole('radio', { name: 'Все' }))
  const label = (selector: string) => container.querySelector(selector)?.textContent?.replace(/\s/g, ' ')
  expect(container.querySelectorAll('.debt-muted')).toHaveLength(2)
  expect(label('.history-total')).toBe('+600 · −500 RSD')
  expect(label('.history-date b')).toBe('+600 · −500 RSD')
  expect(container.querySelector('.history-total')?.hasAttribute('aria-expanded')).toBe(false)

  const lent = { ...loanRecord('2025-12-31', 100), currency: 'EUR' }
  const paid = { ...loanRecord('2025-12-31', 60), currency: 'EUR', returnedOn: today }
  const ordinary = { ...record('2025-12-31', 'products', 40), currency: 'EUR' }
  rerender(<HistoryView {...props} bootstrap={{ ...bootstrap,
    expenses: [...bootstrap.expenses, lent, ordinary], incomes: [...bootstrap.incomes, paid] }}/>)
  expect(screen.getByText(/вернули 15 фев/)).toBeTruthy()
  expect(label('.history-total')).toBe('≈ +600 · −5 180 RSD')
  expect(label('.history-date b')).toBe('+600 · −500 RSD')
  expect(label('[data-date="2025-12-31"] .history-date b')).toBe('−40 €')
  tap(/Сумма показанных записей/)
  expect(label('.history-total-parts')).toBe('+600 RSD · −500 RSD · −40 €')
  tap('Категория истории')
  fireEvent.click(screen.getByRole('option', { name: 'Займ' }))
  tap('Готово')
  expect(container.querySelectorAll('.history-row')).toHaveLength(4)
  expect(container.querySelector('.history-total, .history-date b')).toBeNull()
})

it('«Займ» завершает список категорий в каждом режиме Истории', () => {
  const bootstrap = { ...only, expenses: [...only.expenses, record(today, 'products', 10)],
    incomes: [loanRecord(today, 50), record(today, 'salary', 20)] }
  render(<HistoryView userId="member" workspaceId={workspace.id} bootstrap={bootstrap} setBootstrap={vi.fn()}
    today={today} timeZone={timeZone} edit={vi.fn()} createNew={vi.fn()} refreshPending={vi.fn()}/>)
  for (const [name, ...expected] of [['Расходы', 'Продукты'], ['Доходы', 'Зарплата'], ['Все', 'Продукты', 'Доходы', 'Зарплата']] as const) {
    fireEvent.click(screen.getByRole('radio', { name }))
    tap('Категория истории')
    const sheet = screen.getByRole('dialog', { name: 'Категории' })
    expect([...sheet.querySelectorAll('[role="option"], h3')].map((node) => node.textContent))
      .toEqual(['Все категории', ...expected, 'Займ'])
    tap('Закрыть')
  }
})

it('ранние записи займа попадают в Историю только вместе с остальным месяцем', () => {
  const earlier = loanRecord('2025-09-10', 3)
  const bootstrap = { ...only, expenses: [...only.expenses, earlier], incomes: [loanRecord('2025-09-11', 1)] }
  const older = { count: 3, since: '2026-02-01', busy: false, load: vi.fn() }
  const props = { userId: 'member', workspaceId: workspace.id, bootstrap, setBootstrap: vi.fn(), today, timeZone,
    edit: vi.fn(), createNew: vi.fn(), refreshPending: vi.fn() }
  const { rerender } = render(<HistoryView {...props} older={older}/>)
  expect(loansOf(bootstrap).open).toHaveLength(3)
  expect(screen.getAllByText('Займ · Залог')).toHaveLength(1)
  expect(screen.getByText(/Ещё 4 записи/)).toBeTruthy()
  tap('Показать')
  expect(older.load).toHaveBeenCalledOnce()
  rerender(<HistoryView {...props}/>)
  expect(screen.getAllByText('Займ · Залог')).toHaveLength(2)
})

it('Настройки сообщают число экспортированных расходов без займов', () => {
  vi.useFakeTimers()
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL() { return 'blob:test' }
    static revokeObjectURL() {}
  })
  try {
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    expect(exportHistoryCsv(linked)).toBe(expenses.length)
    expect(exportHistoryCsv(only)).toBe(0)
    vi.runAllTimers()
  } finally { vi.useRealTimers(); vi.unstubAllGlobals() }
})

it('в «Не разобрано» записывает займ из «Ещё» без выбора человека', async () => {
  const transaction: CardTransaction = {
    id: 'card', source: 'tbank', txnId: null, orderNo: null, type: 'purchase', amountMinor: 100,
    currency, merchantName: 'Магазин', merchantCountry: null, merchantCity: null, mccCode: null,
    merchantCategory: null, occurredAt: now.toISOString(), reviewStatus: 'pending', expenseId: null, settled: true,
  }
  vi.spyOn(api, 'listCardTransactions').mockResolvedValue({ transactions: [transaction], pendingCount: 1 })
  const expense = loanRecord(today, 1)
  const classify = vi.spyOn(api, 'classifyCardTransaction').mockResolvedValue({ transaction, expense, expenses: [expense], pendingCount: 0 })
  const apply = vi.fn()
  render(<CardReviewView bootstrap={{ ...only, expenses: [loanRecord('2001-01-01')] }} workspaceId={workspace.id} categories={categories} currencies={currencies}
    online onExpenses={apply} onExpensesUndo={vi.fn()} onStatus={vi.fn()}/>)
  const more = await screen.findByText('Ещё 2')
  fireEvent.click(more)
  expect(screen.getAllByRole('dialog')).toHaveLength(1)
  tap('Займ')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.querySelector('.review-save small, .debt-chip')).toBeNull()
  tap(/Сохранить 1/)
  await waitFor(() => expect(apply).toHaveBeenCalledWith([expense]))
  expect(classify.mock.calls[0]![2]).toBe('builtin:debt')
})

function entry(initial: WorkspaceBootstrap, currentId: string | null = null, online = true, blocks?: BlockLayout) {
  return render(<EntryView blocks={blocks} online={online} userId="member" workspaceId={workspace.id} workspace={workspace} bootstrap={initial}
    setBootstrap={vi.fn()} currentId={currentId} setCurrentId={vi.fn()} refreshPending={vi.fn()} onDraftDirtyChange={vi.fn()}
    timeZone={timeZone} today={today} active/>)
}

it('последний займ в другой валюте не меняет валюту Дохода и подпись «Как обычно»', async () => {
  entry({ ...data, incomes: [foreign, record('2027-02-05', 'salary', 210000)] })
  fireEvent.click(screen.getByRole('radio', { name: 'Доход' }))
  const salary = await screen.findByRole('button', { name: /^Как обычно: \+210\s000, Зарплата/ })
  expect(screen.getAllByRole('button', { name: /^Как обычно:/ })).toEqual([salary])
  fireEvent.click(salary)
  expect(screen.getByRole('button', { name: /^Сохранить 210\s000 RSD/ })).toBeTruthy()
})

it('в полном ряду Расхода и Дохода «Займ» за «Ещё» с остальными категориями', () => {
  const extra = ['Первая', 'Вторая', 'Третья'].map((name) => ({ ...incomeCategories[0]!, id: name, name }))
  entry({ ...only, incomeCategories: [...incomeCategories, ...extra] })
  for (const income of [false, true]) {
    if (income) fireEvent.click(screen.getByRole('radio', { name: 'Доход' }))
    expect(document.querySelectorAll('.entry-lower-live .main-categories button')).toHaveLength(4)
    expect(document.querySelector('.entry-lower-live .entry-save small')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Займ' })).toBeNull()
    tap(income ? 'Ещё 3' : 'Ещё 2')
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(screen.getByRole('button', { name: income ? 'Третья' : 'Продукты' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Займ' }).classList.contains('debt-tile')).toBe(true)
    tap('Займ')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('button', { name: 'Займ' }).className).toBe('selected')
    expect(screen.queryByText(/Кому|Укажите кому/)).toBeNull()
    expect(screen.queryByRole('switch', { name: 'Вернули' })).toBeNull()
    expect(document.querySelector('.entry-lower-live .entry-save small')).toBeNull()
    tap(income ? 'Зарплата' : 'Аренда')
  }
})

it('с переставленной плитки записывает займ без имени даже без сети', async () => {
  const send = vi.spyOn(api, 'submitExpenseOperation').mockResolvedValue(null)
  const order = { shown: ['builtin:debt', 'products'], more: [] }
  entry({ ...only, settings: { categoryOrder: order } }, null, false)
  const first = document.querySelector('.entry-lower-live .main-categories button')
  expect(first?.classList.contains('debt-tile')).toBe(true)
  tap('Займ')
  expect(first?.className).toBe('selected')
  tap('1')
  tap(/^Сохранить/)
  await waitFor(() => expect(send.mock.calls[0]!.slice(2)).toMatchObject(['createExpense', {
    categoryId: 'builtin:debt', currency, returnedOn: null, note: null,
  }]))
})

it('скрытая плитка пропадает с «Расхода» и из «Ещё», а на «Доходе» остаётся на своём месте', () => {
  const order = { shown: ['builtin:debt'], more: [] }
  entry({ ...only, settings: { categoryOrder: order, incomeCategoryOrder: order, expenseDebtHidden: true } })
  expect(screen.queryByRole('button', { name: 'Займ' })).toBeNull()
  tap('Ещё 4')
  expect(screen.queryByRole('button', { name: 'Займ' })).toBeNull()
  tap('Закрыть')
  fireEvent.click(screen.getByRole('radio', { name: 'Доход' }))
  tap('Займ')
  expect(screen.getByRole('button', { name: 'Займ' }).className).toBe('selected')
})

it('выбор категории вместо займа убирает отметку, оставляет точное время', async () => {
  const send = vi.spyOn(api, 'submitExpenseOperation').mockResolvedValue(null)
  const returned = { ...loanRecord(today, 50), returnedOn: today, occurredAt: '2027-02-15T08:40:35.123Z' }
  entry({ ...only, incomes: [returned] }, returned.id)
  expect(screen.getByRole('button', { name: 'Займ' }).className).toBe('selected')
  tap('Зарплата')
  tap(/^Сохранить/)
  await waitFor(() => expect(send.mock.calls[0]!.slice(2)).toMatchObject(['updateIncome', {
    id: returned.id, categoryId: 'salary', occurredAt: returned.occurredAt,
  }]))
  expect(send.mock.calls[0]![3]).not.toHaveProperty('returnedOn')
})

it.each([null, '2027-02-13'])('полная правка меняет отметку %s, не трогает дату выдачи и сумму', async (returnedOn) => {
  const send = vi.spyOn(api, 'submitExpenseOperation').mockResolvedValue(null)
  const loan = { ...foreign, returnedOn }
  entry({ ...only, expenses: [loan] }, loan.id)
  const toggle = screen.getByRole('switch', { name: 'Вернули' })
  expect(document.querySelector('.entry-card .loan-switch')).toBeNull()
  expect(document.querySelector('.extras-row')?.firstElementChild).toBe(toggle)
  expect(toggle.getAttribute('aria-checked')).toBe(String(Boolean(returnedOn)))
  fireEvent.click(toggle)
  expect(toggle.getAttribute('aria-checked')).toBe(String(!returnedOn))
  if (!returnedOn) expect(toggle.textContent).toMatch(/15 фев/)
  tap(/^Сохранить/)
  await waitFor(() => expect(send.mock.calls[0]!.slice(2)).toMatchObject(['updateExpense', {
    id: loan.id, returnedOn: returnedOn ? null : today, amountMinor: loan.amountMinor, occurredAt: loan.occurredAt,
  }]))
})

it.each([
  { income: false, shown: ['tags', 'keypad', 'tiles', 'note'], hidden: [] },
  { income: false, shown: ['keypad', 'tiles'], hidden: ['note', 'tags'] },
  { income: true, shown: ['keypad', 'tiles', 'tags'], hidden: ['note'] },
  { income: true, shown: ['keypad', 'tiles'], hidden: ['note', 'tags'] },
])('один чип «Вернули» в первом ряду при раскладке $shown, доход $income', ({ income, shown, hidden }) => {
  const loan = { ...foreign, returnedOn: today }
  entry(income ? { ...only, incomes: [loan] } : { ...only, expenses: [loan] }, loan.id, true, { shown, hidden })
  const toggle = screen.getByRole('switch', { name: 'Вернули' })
  expect(document.querySelector('.extras-row')?.firstElementChild).toBe(toggle)
  expect(Boolean(document.querySelector('.extra-note'))).toBe(shown.includes('note'))
  expect(Boolean(document.querySelector('.tag-strip'))).toBe(!income && shown.includes('tags'))
  expect(toggle.querySelector('time')?.dateTime).toBe(today)
  fireEvent.click(toggle)
  expect(toggle.querySelector('time')).toBeNull()
})
