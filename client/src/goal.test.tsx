// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AnalyticsView } from './screens/Analytics'
import { AccessSettings } from './screens/Settings'
import { GoalSheet } from './screens/Goal'
import * as api from './workspace-api'
import type { AuthenticatedSession, WorkspaceBootstrap } from './types'
import { currency, expenses, goal, incomeCategories, incomes, now, timeZone } from './test/fixtures/february-2027'

vi.mock('./AnalyticsCharts', () => ({ default: () => null }))

const today = '2027-02-15'
const workspace = { id: 'home', name: 'Дом', version: 1, role: 'member' as const, currency, joinedAt: now.toISOString() }
const data: WorkspaceBootstrap = {
  workspaceId: workspace.id, workspace, defaultAnalyticsCurrency: currency, serverTime: now.toISOString(),
  categories: [], incomes, expenses, incomeCategories,
  currencies: [{ code: 'RSD', decimals: 2, name: 'Динар', symbol: 'RSD' }],
  rates: { base: 'RSD', date: today, ratesToRsd: { RSD: 1 } },
}
const user: AuthenticatedSession = {
  user: { id: 'member', displayName: 'Участник', recoveryConfigured: true, recoveryGeneration: 1 },
  authenticated: true, workspaces: [workspace], currentSessionId: 'test', currentSessionExpiresAt: '2027-03-01T00:00:00Z',
  serverTime: data.serverTime, restrictedToRecovery: false, legacyWorkspaceId: null,
}
const plain = (element: Element) => element.textContent?.replace(/\s/g, ' ')
const input = () => screen.getByRole('textbox', { name: 'Откладывать каждый месяц' }) as HTMLInputElement
const type = (value: string) => fireEvent.change(input(), { target: { value } })
const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement
const save = () => button('Сохранить')
const marks = () => within(screen.getByRole('group', { name: 'По месяцам' })).getAllByRole('button')
  .filter((item) => item.textContent?.includes('✓')).map((item) => item.querySelector('small')?.textContent)

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function analytics(bootstrap: WorkspaceBootstrap, month = '2027-01', small = false) {
  return <AnalyticsView userId={user.user.id} workspaceId={workspace.id} theme="light" online={false} today={today}
    timeZone={timeZone} bootstrap={bootstrap} period="range" range={{ from: month + '-01', to: month + '-15' }}
    blocks={small ? { shown: ['balance'], hidden: [], small: ['balance'] } : undefined}/>
}

describe('Цель в «Итоге»', () => {
  it('до первого дохода строки нет, без цели остаётся доля дохода, «Поставить» открывает проверку даже без сети', () => {
    const view = render(analytics({ ...data, incomes: [], goal }))
    expect(screen.queryByText('Итог')).toBeNull()
    view.rerender(analytics(data))
    expect(screen.getByText('9% дохода')).toBeTruthy()
    expect(marks()).toEqual([])
    fireEvent.click(button(/Цель.*Поставить/))
    const sheet = screen.getByRole('dialog', { name: 'Цель месяца' })
    expect(sheet.textContent).not.toContain('Отложено —')
    expect(within(sheet).getByRole('heading', { name: 'Прошлые месяцы' })).toBeTruthy()
    expect(screen.getByText('Впишите сумму, чтобы проверить.')).toBeTruthy()
    type('60000')
    expect(plain(screen.getByText(/Вышло бы/))).toBe('Вышло бы в 0 из 6')
    type('40000')
    expect(plain(screen.getByText(/Вышло бы/))).toBe('Вышло бы в 4 из 6')
    expect(save().disabled).toBe(true)
    expect(screen.getByText('Без сети цель не меняется.')).toBeTruthy()
    expect(screen.queryByText('Убрать цель')).toBeNull()
  })

  it('в январе показывает недостачу и четыре отметки, в феврале только прошлые отметки, в маленьком виде сумму цели', () => {
    const source = { ...data, goal }
    const view = render(analytics(source))
    expect(screen.getByText('до цели не хватило 19 000')).toBeTruthy()
    expect(plain(button(/Цель января/))).toContain('вышла в 4 из 6 месяцев40 000 RSD')
    expect(marks()).toEqual(['авг', 'сен', 'окт', 'дек'])
    view.rerender(analytics(source, '2027-02'))
    expect(plain(button(/Цель февраля/))).toContain('месяц ещё идёт40 000 RSD')
    expect(marks()).toEqual(['сен', 'окт', 'дек'])
    expect(screen.queryByText(/до цели не хватило/)).toBeNull()
    view.rerender(analytics(source, '2027-02', true))
    expect(screen.getByText('81 300')).toBeTruthy()
    expect(screen.getByText('цель 40 000')).toBeTruthy()
    view.rerender(analytics(data, '2027-02', true))
    expect(screen.getByText('осталось за февраль')).toBeTruthy()
  })

  it('оставляет «цель вышла» в подписи для читалки, а в заголовке плашки показывает только месяц и год', () => {
    render(analytics({ ...data, goal }))
    fireEvent.click(button('октябрь 2026, цель вышла'))
    const popup = within(screen.getByRole('group', { name: 'По месяцам' })).getByRole('status')
    expect(within(popup).getByText('октябрь 2026')).toBeTruthy()
    expect(popup.textContent).not.toContain('цель вышла')
  })

  it('при смене валюты пространства с RSD на EUR в феврале сохраняет ✓ декабря и оставляет январь без ✓', () => {
    const view = render(analytics({ ...data, goal }))
    const before = marks()
    expect(before).toContain('дек')
    expect(before).not.toContain('янв')
    expect(screen.getByText('до цели не хватило 19 000')).toBeTruthy()

    const quote = { RSD: 1, EUR: 200 }
    const dates = [...incomes, ...expenses].map((item) => item.occurredAt.slice(0, 10))
    dates.push('2026-08-31', '2026-09-30', '2026-10-31', '2026-11-30', '2026-12-31', '2027-01-31', today)
    const euro = {
      ...data, workspace: { ...workspace, currency: 'EUR' }, defaultAnalyticsCurrency: 'EUR',
      currencies: [...data.currencies, { code: 'EUR', name: 'Евро', symbol: '€', decimals: 2 }],
      rates: { ...data.rates, ratesToRsd: quote, daily: Object.fromEntries(dates.map((date) => [date, quote])) },
      goal: { plans: [...goal.plans, { fromMonth: '2027-02', amountMinor: 350_00, currency: 'EUR' }] },
    }
    view.rerender(analytics(euro))
    expect(marks()).toEqual(before)
    expect(plain(button(/Цель января/))).toContain('200 €')
    expect(screen.getByText('до цели не хватило 95')).toBeTruthy()
    view.rerender(analytics(euro, '2027-02'))
    expect(plain(button(/Цель февраля/))).toContain('350 €')
  })

  it('после отмены предлагает поставить цель, сохраняет ✓ и оставляет без отметки месяц без доходов', () => {
    const removed = { plans: [...goal.plans, { fromMonth: '2027-02', amountMinor: null, currency }] }
    const view = render(analytics({ ...data, goal: removed }, '2027-02'))
    expect(button(/Поставить/)).toBeTruthy()
    expect(marks()).toEqual(['сен', 'окт', 'дек'])
    view.rerender(analytics({ ...data, goal, incomes: incomes.filter((item) => !item.occurredAt.startsWith('2027-01')) }))
    expect(screen.queryByText(/не хватило/)).toBeNull()
    expect(marks()).toEqual(['авг', 'сен', 'окт', 'дек'])
    view.rerender(analytics({ ...data, goal }, '2026-01'))
    expect(screen.queryByRole('button', { name: /Цель/ })).toBeNull()
  })

  it('оставляет «в минус» рядом с недостачей и показывает цель в маленьком виде ещё до зарплаты', () => {
    const view = render(analytics({ ...data, goal }, '2026-11'))
    expect(screen.getByText('в минус')).toBeTruthy()
    expect(screen.getByText('до цели не хватило 48 000')).toBeTruthy()
    view.rerender(analytics({ ...data, goal, incomes: incomes.slice(0, -1) }, '2027-02', true))
    expect(screen.getByText('Доходов за февраль нет')).toBeTruthy()
    expect(screen.getByText('цель 40 000')).toBeTruthy()
    expect(screen.queryByText(/не хватило/)).toBeNull()
  })

  it('при отсутствии курса показывает исходную валюту цели без отметок', () => {
    render(analytics({ ...data, goal: { plans: [{ fromMonth: '0000-01', amountMinor: 300_00, currency: 'EUR' }] } }))
    expect(plain(button(/Цель января/))).toContain('300 €')
    expect(marks()).toEqual([])
    expect(screen.queryByText(/не хватило/)).toBeNull()
  })
})

function Settings({ initial, online = true }: { initial: WorkspaceBootstrap; online?: boolean }) {
  const [bootstrap, setBootstrap] = useState(initial)
  return <AccessSettings user={user} workspace={workspace} bootstrap={bootstrap} setBootstrap={setBootstrap}
    today={today} timeZone={timeZone} pendingCount={0} online={online} onNotice={vi.fn()} onSession={vi.fn()} onBusyChange={vi.fn()}/>
}

function openSettings(initial: WorkspaceBootstrap) {
  vi.spyOn(api, 'listMembers').mockResolvedValue({ members: [] } as never)
  vi.spyOn(api, 'listSessions').mockResolvedValue({ sessions: [] } as never)
  return render(<Settings initial={initial}/>)
}

describe('Общая шторка цели', () => {
  it('доступна участнику, проверяет на каждом вводе и показывает ответ сервера', async () => {
    const put = vi.spyOn(api, 'putGoal').mockResolvedValue(goal)
    openSettings(data)
    fireEvent.click(button(/Цель месяца.*нет/))
    for (const value of ['', '0', '-1', '0,5', '1.1', '100000000000000000']) {
      type(value)
      expect(save().disabled).toBe(true)
    }
    type('40 000')
    expect(screen.getByText('4 из 6')).toBeTruthy()
    type('21000')
    expect(screen.getByText('5 из 6')).toBeTruthy()
    fireEvent.click(save())
    expect(plain(await screen.findByRole('button', { name: /Цель месяца/ }))).toContain('40 000 RSD')
    expect(put).toHaveBeenCalledWith(workspace.id, 21_000_00, timeZone)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each([
    { records: [], hint: 'Доходов за прошлые месяцы нет.' },
    { records: incomes.map((item) => ({ ...item, currency: 'EUR' })), hint: 'Нет курсов за прошлые месяцы.' },
  ])('объясняет пустую проверку одной строкой «$hint»', ({ records, hint }) => {
    openSettings({ ...data, incomes: records })
    fireEvent.click(button(/Цель месяца/))
    expect(screen.getByText('Проверить пока не на чем')).toBeTruthy()
    expect(screen.getByText(hint)).toBeTruthy()
    expect(screen.queryByText(/Впишите сумму/)).toBeNull()
  })

  it('с доходом только за текущий месяц разрешает сохранить цель и сообщает об ошибке', async () => {
    vi.spyOn(api, 'putGoal').mockRejectedValue(new Error('offline'))
    openSettings({ ...data, incomes: incomes.slice(-1) })
    fireEvent.click(button(/Цель месяца/))
    type('40000')
    expect(screen.getByText('Проверить пока не на чем')).toBeTruthy()
    expect(screen.getByText('Доходы есть только за февраль.')).toBeTruthy()
    fireEvent.click(save())
    expect(plain(await screen.findByRole('alert'))).toContain('Не удалось сохранить цель')
    expect(input().value.replace(/\s/g, '')).toBe('40000')
    expect(save().disabled).toBe(false)
  })

  it('отменяет удаление или убирает цель после подтверждения', async () => {
    const remove = vi.spyOn(api, 'deleteGoal').mockResolvedValue({ plans: [...goal.plans, { fromMonth: '2027-02', amountMinor: null, currency }] })
    openSettings({ ...data, goal })
    fireEvent.click(button(/Цель месяца/))
    expect(input().value.replace(/\s/g, '')).toBe('40000')
    fireEvent.click(button('Убрать цель'))
    const confirm = () => screen.getByRole('alertdialog', { name: 'Убрать цель?' })
    expect(plain(confirm())).toContain('Отметки ✓ у прошлых месяцев останутся.')
    fireEvent.click(button('Отмена'))
    expect(remove).not.toHaveBeenCalled()
    fireEvent.click(button('Убрать цель'))
    fireEvent.click(within(confirm()).getByRole('button', { name: 'Убрать' }))
    expect(await screen.findByRole('button', { name: /Цель месяца.*нет/ })).toBeTruthy()
    expect(remove).toHaveBeenCalledWith(workspace.id, timeZone)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('показывает сохранённую сумму без сети и не даёт менять её', () => {
    render(<GoalSheet bootstrap={{ ...data, goal }} setBootstrap={vi.fn()} today={today} timeZone={timeZone} online={false} onClose={vi.fn()}/>)
    expect(input().value.replace(/\s/g, '')).toBe('40000')
    expect(button('Убрать цель').disabled).toBe(true)
    expect(save().disabled).toBe(true)
  })
})

describe('По месяцам', () => {
  const group = () => screen.getByRole('group', { name: 'По месяцам' })
  const march = () => within(group()).getByRole('button', { name: /Март\s*2027/ })
  const monthInput = (name = 'Отложить в марте') => screen.getByRole('textbox', { name }) as HTMLInputElement
  const reset = () => button(/Как в остальные месяцы/)
  const open = (initial: WorkspaceBootstrap = { ...data, goal }) => {
    openSettings(initial)
    fireEvent.click(button(/Цель месяца/))
  }

  it('2 февраля до зарплаты показывает «пока —», без ожидаемых 145 000', () => {
    const early = { ...data, goal, incomes: incomes.filter((item) => item.occurredAt < '2027-02-01') }
    render(<GoalSheet bootstrap={early} setBootstrap={vi.fn()} today="2027-02-02" timeZone={timeZone} online onClose={vi.fn()}/>)
    const february = plain(button(/Февраль\s*2027/))
    expect(february).toContain('пока —')
    expect(february).not.toContain('145 000')
  })

  it('подписывает год у первой строки и каждого января', () => {
    open()
    const years = within(group()).getAllByText(/^\d{4}$/)
    expect(years.map((year) => plain(year.parentElement!)?.split(',')[0]))
      .toEqual(['Февраль 2026', 'Январь 2027', 'Январь 2028'])
  })

  it('открывает список из «Итога», оставляет прошлые месяцы без кнопок, при правке общей суммы возвращает проверку', () => {
    render(analytics({ ...data, goal }, '2027-02'))
    fireEvent.click(button(/Цель февраля/))
    expect(screen.getByRole('heading', { name: 'По месяцам' })).toBeTruthy()
    expect(screen.queryByText(/Жирным/)).toBeNull()
    expect(screen.queryByText('Прошлые месяцы')).toBeNull()
    expect(within(group()).getAllByRole('button')).toHaveLength(13)
    expect(within(group()).queryByRole('button', { name: /Январь\s*2027/ })).toBeNull()
    expect(plain(group())).toMatch(/Декабрь 2026.*40 00044 000 ✓Январь 2027.*40 00021 000Февраль 2027/)
    expect(plain(button(/Февраль\s*2027/))).toContain('40 000пока 81 300')
    expect(plain(within(march()).getByRole('strong'))).toBe('60 000')
    expect(plain(within(button(/Июнь\s*2027/)).getByRole('strong'))).toBe('20 000')
    type('45000')
    expect(screen.queryByRole('heading', { name: 'По месяцам' })).toBeNull()
    expect(screen.getByText('Прошлые месяцы')).toBeTruthy()
    expect(plain(screen.getByText(/Вышло бы/))).toBe('Вышло бы в 2 из 6')
    type('40000')
    expect(march()).toBeTruthy()
  })

  it('сохраняет только март, показывает ответ сервера, сбрасывает свою сумму без правки общей', async () => {
    const legacy = { plans: goal.plans }
    const put = vi.spyOn(api, 'putGoalMonth').mockResolvedValueOnce(goal).mockResolvedValueOnce({ ...legacy, months: [] })
    open({ ...data, goal: legacy })
    fireEvent.click(march())
    expect(screen.getByRole('dialog', { name: 'Цель на март' })).toBeTruthy()
    expect(screen.getByText('Только на март 2027.')).toBeTruthy()
    expect(plain(screen.getByText(/В среднем оставалось/))).toBe('В среднем оставалось 35 100, больше всего — 55 000 в июне.')
    expect(screen.queryByText(/Как в остальные/)).toBeNull()
    expect(monthInput().value.replace(/\s/g, '')).toBe('40000')
    for (const value of ['0', '10,5', '-1', '']) {
      fireEvent.change(monthInput(), { target: { value } })
      expect(save().disabled).toBe(true)
    }
    fireEvent.change(monthInput(), { target: { value: '60 000' } })
    fireEvent.click(save())
    await screen.findByRole('dialog', { name: 'Цель месяца' })
    expect(put).toHaveBeenCalledWith(workspace.id, '2027-03', 60_000_00, timeZone)
    expect(plain(within(march()).getByRole('strong'))).toBe('60 000')
    expect(plain(button(/Июнь\s*2027/))).toContain('20 000')
    expect(input().value.replace(/\s/g, '')).toBe('40000')
    fireEvent.click(march())
    expect(monthInput().value.replace(/\s/g, '')).toBe('60000')
    expect(plain(reset())).toBe('Как в остальные месяцы — 40 000')
    fireEvent.click(reset())
    await screen.findByRole('dialog', { name: 'Цель месяца' })
    expect(put).toHaveBeenLastCalledWith(workspace.id, '2027-03', null, timeZone)
    expect(plain(march())).toContain('40 000')
    expect(within(march()).queryByRole('strong')).toBeNull()
  })

  it('для текущего месяца показывает свою цель в «Итоге», общую в поле, для прошлого сравнивает со своей', () => {
    const source = { ...data, goal: { ...goal, months: [
      { month: '2027-01', amountMinor: 21_000_00, currency },
      { month: '2027-02', amountMinor: 50_000_00, currency },
    ] } }
    const view = render(analytics(source))
    expect(plain(button(/Цель января/))).toContain('21 000 RSD')
    expect(marks()).toContain('янв')
    view.rerender(analytics(source, '2027-02', true))
    expect(screen.getByText('цель 50 000')).toBeTruthy()
    view.rerender(analytics(source, '2027-02'))
    expect(plain(button(/Цель февраля/))).toContain('50 000 RSD')
    fireEvent.click(button(/Цель февраля/))
    expect(input().value.replace(/\s/g, '')).toBe('40000')
    fireEvent.click(button(/Февраль\s*2027/))
    expect(monthInput('Отложить в феврале').value.replace(/\s/g, '')).toBe('50000')
    expect(plain(reset())).toContain('40 000')
  })

  it('предлагает сброс даже при равенстве сумм, без трёх прошлых месяцев не подсказывает среднее', () => {
    open({ ...data, incomes: incomes.slice(-3), goal: { ...goal, months: [{ month: '2027-03', amountMinor: 40_000_00, currency }] } })
    expect(plain(within(march()).getByRole('strong'))).toBe('40 000')
    fireEvent.click(march())
    expect(reset().disabled).toBe(false)
    expect(screen.queryByText(/В среднем/)).toBeNull()
    fireEvent.click(button('Закрыть'))
    fireEvent.click(button(/Февраль\s*2028/))
    expect(screen.getByText('Только на февраль 2028.')).toBeTruthy()
  })

  it('без сети показывает данные и блокирует обе кнопки', () => {
    render(<GoalSheet bootstrap={{ ...data, goal }} setBootstrap={vi.fn()} today={today} timeZone={timeZone} online={false} onClose={vi.fn()}/>)
    fireEvent.click(march())
    expect(monthInput().value.replace(/\s/g, '')).toBe('60000')
    expect(within(screen.getByRole('dialog')).getByText('Без сети цель не меняется.')).toBeTruthy()
    expect(save().disabled).toBe(true)
    expect(reset().disabled).toBe(true)
  })

  it('при ошибке оставляет поле и прежнюю сумму, сообщает о закрытом месяце', async () => {
    vi.spyOn(api, 'putGoalMonth').mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new api.WorkspaceApiError(409, 'GOAL_MONTH_CLOSED', 'closed'))
    open()
    fireEvent.click(march())
    fireEvent.change(monthInput(), { target: { value: '25000' } })
    fireEvent.click(save())
    expect(plain(await screen.findByRole('alert'))).toContain('Не удалось сохранить цель')
    expect(monthInput().value.replace(/\s/g, '')).toBe('25000')
    fireEvent.click(reset())
    expect(await screen.findByText('Этот месяц уже закончился.')).toBeTruthy()
    fireEvent.click(button('Закрыть'))
    expect(plain(march())).toContain('60 000')
  })
})
