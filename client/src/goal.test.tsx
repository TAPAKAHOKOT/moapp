// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AnalyticsView } from './screens/Analytics'
import { AccessSettings } from './screens/Settings'
import { GoalSheet } from './screens/Goal'
import * as api from './workspace-api'
import type { AuthenticatedSession, WorkspaceBootstrap } from './types'
import { categories, currency, expenses, goal, incomeCategories, incomes, now, record, timeZone, variableUtilities } from './test/fixtures/february-2027'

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
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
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
    expect(input().readOnly).toBe(true)
    expect(save().disabled).toBe(true)
    expect(screen.getByText('Без сети цель не меняется.')).toBeTruthy()
    expect(screen.queryByText('Убрать цель')).toBeNull()
  })

  it('в январе показывает недостачу и четыре отметки, в феврале — неделю в обоих размерах и только прошлые отметки', () => {
    const source = { ...data, goal, categories }
    const view = render(analytics(source))
    expect(screen.getByText('до цели не хватило 19 000')).toBeTruthy()
    expect(plain(button(/Цель января/))).toContain('вышла в 4 из 6 месяцев40 000 RSD')
    expect(marks()).toEqual(['авг', 'сен', 'окт', 'дек'])
    view.rerender(analytics(source, '2027-02'))
    expect(plain(button(/Цель февраля/))).toContain('дальше по 20 650 в неделю40 000 RSD')
    expect(marks()).toEqual(['сен', 'окт', 'дек'])
    expect(screen.queryByText(/до цели не хватило/)).toBeNull()
    view.rerender(analytics(source, '2027-02', true))
    expect(screen.getByText('81 300')).toBeTruthy()
    expect(screen.getByText('дальше по 20 650 в неделю')).toBeTruthy()
    const high = { ...source, goal: { ...goal, months: [{ month: '2027-02', amountMinor: 90_000_00, currency }] } }
    view.rerender(analytics(high, '2027-02'))
    expect(plain(button(/Цель февраля/))).toContain('в феврале не выйдет90 000 RSD')
    view.rerender(analytics(high, '2027-02', true))
    expect(screen.getByText('в феврале не выйдет')).toBeTruthy()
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

  it('оставляет «в минус» рядом с недостачей и считает неделю с ожидаемой зарплатой, оставляя «Итог» по записям', () => {
    const view = render(analytics({ ...data, goal }, '2026-11'))
    expect(screen.getByText('в минус')).toBeTruthy()
    expect(screen.getByText('до цели не хватило 48 000')).toBeTruthy()
    view.rerender(analytics({ ...data, goal, incomes: incomes.slice(0, -1) }, '2027-02', true))
    expect(screen.getByText('Доходов за февраль нет')).toBeTruthy()
    expect(screen.getByText('дальше по 20 650 в неделю')).toBeTruthy()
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
  it('снимает занятость при зависшем теле ответа, сохраняет ввод и игнорирует поздний успех', async () => {
    vi.useFakeTimers()
    try {
      let finish!: () => void
      const body = new Promise((resolve) => { finish = () => resolve(goal) })
      const send = vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => body })
      vi.stubGlobal('fetch', send)
      const close = vi.fn(), apply = vi.fn()
      render(<GoalSheet bootstrap={data} setBootstrap={apply} today={today} timeZone={timeZone} online onClose={close}/>)
      type('42000')
      const line = document.querySelector('.goal-actions .place-error')
      fireEvent.click(save())
      await act(async () => vi.advanceTimersByTimeAsync(7999))
      expect(input().disabled).toBe(true)
      await act(async () => vi.advanceTimersByTimeAsync(1))
      expect(save().disabled).toBe(false)
      expect(input().value.replace(/\s/g, '')).toBe('42000')
      expect(screen.getByRole('alert')).toBe(line)
      expect(line?.textContent).toBe('Нет ответа. Попробуйте ещё раз.')
      expect(line?.nextElementSibling).toBe(save())
      await act(async () => finish())
      expect(send).toHaveBeenCalledTimes(1)
      expect(apply).not.toHaveBeenCalled()
      expect(close).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it.each([
    { view: 'первая цель', saved: false, categories: false, height: 420 },
    { view: 'обязательные траты первой цели', saved: false, categories: true, height: 420 },
    { view: 'планировщик', saved: true, categories: false, height: 462 },
  ])('$view — при смене экрана учитывает уход клавиатуры ровно один раз', ({ saved, categories, height }) => {
    vi.useFakeTimers()
    const viewport = Object.assign(new EventTarget(), { height: window.innerHeight, offsetTop: 0 })
    vi.stubGlobal('visualViewport', viewport)
    const resize = (keyboard: number) => {
      viewport.height = window.innerHeight - keyboard
      act(() => { viewport.dispatchEvent(new Event('resize')); vi.advanceTimersByTime(17) })
    }
    render(<GoalSheet bootstrap={saved ? { ...data, goal } : data} setBootstrap={vi.fn()} today={today}
      timeZone={timeZone} online onClose={vi.fn()}/>)
    if (saved) fireEvent.click(button(/Каждый месяц/))
    type('35000')
    resize(300)
    const form = screen.getByRole('dialog')
    expect(form.parentElement?.style.getPropertyValue('--sheet-bottom')).toBe('300px')
    vi.spyOn(form, 'offsetHeight', 'get').mockReturnValue(height)
    fireEvent.click(button(categories ? /Обязательные траты/ : 'Закрыть'))
    const next = categories ? screen.getByRole('dialog', { name: 'Обязательные траты' }) : screen.getByRole('alertdialog')
    expect(next.style.height).toBe(`${height}px`)
    resize(0)
    expect(next.style.height).toBe(`${height}px`)
    expect(next.parentElement?.hasAttribute('data-keyboard')).toBe(false)
  })

  it.each([data, { ...data, goal }])('сохраняет фокус при выборе обязательных трат и озвучивает валюту', (source) => {
    render(<GoalSheet bootstrap={source} setBootstrap={vi.fn()} today={today} timeZone={timeZone} online onClose={vi.fn()}/>)
    if (source.goal) fireEvent.click(button(/Каждый месяц/))
    expect(screen.getByRole('textbox', { description: 'RSD' })).toBe(input())
    fireEvent.click(button(/Обязательные траты/))
    expect(document.activeElement).toBe(button('К цели'))
    fireEvent.click(button('К цели'))
    expect(document.activeElement).toBe(button(/Обязательные траты/))
  })

  it('Б4 — первая цель без сетки и вкладок, проверяет на каждом вводе и показывает ответ сервера', async () => {
    const put = vi.spyOn(api, 'putGoal').mockResolvedValue(goal)
    openSettings(data)
    fireEvent.click(button(/Цель месяца.*нет/))
    expect(screen.queryByRole('button', { name: 'Прошлые месяцы' })).toBeNull()
    expect(screen.queryByRole('group', { name: 'По месяцам' })).toBeNull()
    expect(screen.getByText('Обязательные траты')).toBeTruthy()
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
    expect(put).toHaveBeenCalledWith(workspace.id, { amountMinor: 21_000_00 }, timeZone)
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
    expect(plain(button(/Каждый месяц/))).toContain('40 000')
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
})

describe('Сетка месяцев', () => {
  const group = () => screen.getByRole('group', { name: 'По месяцам' })
  const march = () => button(/Март 2027/)
  const shared = () => button(/Каждый месяц/)
  const reset = () => button(/Как в остальные месяцы/)
  const edit = (value: string) => fireEvent.change(screen.getByRole('textbox'), { target: { value } })
  const value = (name = 'Только на март 2027') => (screen.getByRole('textbox', { name }) as HTMLInputElement).value.replace(/\s/g, '')
  const open = (initial: WorkspaceBootstrap = { ...data, goal }) => {
    openSettings(initial)
    fireEvent.click(button(/Цель месяца/))
  }

  it('Б1 — из «Итога» открывает текущий и 12 следующих месяцев, подписывает только свои суммы и следующий год', () => {
    render(analytics({ ...data, goal }, '2027-02'))
    fireEvent.click(button(/Цель февраля/))
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByText('Пока отложили в феврале')).toBeTruthy()
    expect(plain(screen.getByRole('dialog'))).toContain('81 300 RSD')
    expect(plain(shared())).toContain('40 000')
    expect(within(group()).getAllByRole('button')).toHaveLength(14)
    expect(plain(button(/Февраль 2027/))).toContain('40 000')
    expect(plain(march())).toBe('Март60 000')
    expect(plain(button(/Апрель 2027/))).toBe('Апрель')
    expect(plain(button(/Июнь 2027/))).toBe('Июнь20 000')
    expect(plain(button(/Январь 2028/))).toBe('Январь 2028')
    expect(plain(button(/Февраль 2028/))).toBe('Февраль 2028')
    expect(screen.getByText('Обязательные траты')).toBeTruthy()
    expect(save().disabled).toBe(true)
  })

  it('под «Сохранить» всегда есть место для удаления, но сама кнопка только на «Целях»', () => {
    open()
    const slot = save().nextElementSibling
    expect(slot?.contains(button('Убрать цель'))).toBe(true)
    fireEvent.click(button('Прошлые месяцы'))
    expect(save().nextElementSibling).toBe(slot)
    expect(slot?.childElementCount).toBe(0)
    fireEvent.click(button('Цели'))
    fireEvent.click(button(/Обязательные траты/))
    expect(save().nextElementSibling?.className).toBe('goal-remove')
    expect(screen.queryByRole('button', { name: 'Убрать цель' })).toBeNull()
  })

  it('2 февраля до зарплаты показывает прочерк, без ожидаемых 145 000', () => {
    const early = { ...data, goal, incomes: incomes.filter((item) => item.occurredAt < '2027-02-01') }
    render(<GoalSheet bootstrap={early} setBootstrap={vi.fn()} today="2027-02-02" timeZone={timeZone} online onClose={vi.fn()}/>)
    expect(plain(screen.getByRole('dialog'))).toContain('Пока отложили в феврале—')
    expect(plain(screen.getByRole('dialog'))).not.toContain('145 000')
  })

  it('Б2 — выделяет месяц, показывает прикидку и не закрепляет общую сумму при простом касании', () => {
    open()
    fireEvent.click(march())
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(value()).toBe('60000')
    expect(document.activeElement).toBe(screen.getByRole('textbox'))
    expect(march().getAttribute('aria-pressed')).toBe('true')
    expect(plain(screen.getByText(/В среднем оставалось/))).toBe('В среднем оставалось 35 100, больше всего — 55 000 в июне.')
    expect(plain(reset())).toBe('Как в остальные месяцы — 40 000')
    edit('55000')
    expect(plain(march())).toContain('55 000')
    expect(save().disabled).toBe(false)
    edit('60000')
    fireEvent.click(button(/Апрель 2027/))
    expect(value('Только на апрель 2027')).toBe('40000')
    expect(screen.queryByText(/Как в остальные/)).toBeNull()
    expect(save().disabled).toBe(true)
    edit('4')
    edit('40000')
    expect(save().disabled).toBe(false)
    expect(button(/Апрель 2027, своя цель/)).toBeTruthy()
    fireEvent.click(reset())
    expect(save().disabled).toBe(true)
  })

  it('Б3 — общая сумма меняет февраль, апрель, май. В истории остаются прежние цели и отметки', () => {
    open()
    fireEvent.click(shared())
    expect(input().value.replace(/\s/g, '')).toBe('40000')
    expect(plain(screen.getByText(/Вышло бы/))).toBe('Вышло бы в 4 из 6')
    type('45000')
    expect(plain(screen.getByText(/Вышло бы/))).toBe('Вышло бы в 2 из 6')
    for (const name of [/Февраль 2027/, /Апрель 2027/, /Май 2027/]) expect(plain(button(name))).toContain('45 000')
    expect(plain(march())).toContain('60 000')
    expect(plain(button(/Июнь 2027/))).toContain('20 000')
    fireEvent.click(button('Прошлые месяцы'))
    const history = within(screen.getByRole('table', { name: 'Прошлые месяцы' }))
    expect(history.getAllByRole('row')).toHaveLength(13)
    expect(history.queryByRole('button')).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
    const cells = (name: RegExp) => within(history.getByRole('row', { name })).getAllByRole('cell').map(plain)
    expect(cells(/Ноябрь 2026/)).toEqual(['−8 000', '40 000'])
    expect(cells(/Декабрь 2026/)).toEqual(['44 000 ✓', '40 000'])
    expect(cells(/Январь 2027/)).toEqual(['21 000', '40 000'])
    expect(history.queryByRole('row', { name: /Февраль 2027/ })).toBeNull()
    fireEvent.click(button('Цели'))
    expect(value('Откладывать каждый месяц')).toBe('45000')
    type('40000')
    expect(save().disabled).toBe(true)
  })

  it('отправляет общую, две свои суммы и сброс одним запросом. Переключение вкладок и отмена выхода сохраняют ввод', async () => {
    const put = vi.spyOn(api, 'putGoal').mockResolvedValue(goal)
    open()
    fireEvent.click(shared())
    type('45000')
    fireEvent.click(march())
    edit('55000')
    fireEvent.click(button(/Февраль 2028/))
    edit('25000')
    fireEvent.click(button(/Июнь 2027/))
    expect(plain(reset())).toContain('45 000')
    fireEvent.click(reset())
    expect(value('Только на июнь 2027')).toBe('45000')
    expect(plain(button(/Июнь 2027/))).toBe('Июнь')
    fireEvent.click(button('Прошлые месяцы'))
    fireEvent.click(button('Закрыть'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('alertdialog', { name: 'Выйти без сохранения?' })).toBeTruthy()
    fireEvent.click(button('Отмена'))
    fireEvent.click(button('Цели'))
    fireEvent.click(march())
    expect(value()).toBe('55000')
    expect(put).not.toHaveBeenCalled()
    fireEvent.click(save())
    expect(plain(await screen.findByRole('button', { name: /Цель месяца/ }))).toContain('40 000 RSD')
    expect(put).toHaveBeenCalledTimes(1)
    expect(put).toHaveBeenCalledWith(workspace.id, { amountMinor: 45_000_00, months: [
      { month: '2027-03', amountMinor: 55_000_00 },
      { month: '2028-02', amountMinor: 25_000_00 },
      { month: '2027-06', amountMinor: null },
    ] }, timeZone)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('запись отдельного месяца и сброс не перезаписывают общую сумму', async () => {
    const legacy = { plans: goal.plans }
    const put = vi.spyOn(api, 'putGoal').mockResolvedValueOnce(goal).mockResolvedValueOnce({ ...legacy, months: [] })
    open({ ...data, goal: legacy })
    fireEvent.click(march())
    for (const amount of ['0', '10,5', '-1', '']) {
      edit(amount)
      expect(save().disabled).toBe(true)
    }
    fireEvent.click(shared())
    type('45000')
    expect(save().disabled).toBe(true)
    type('40000')
    fireEvent.click(march())
    edit('60 000')
    fireEvent.click(save())
    fireEvent.click(await screen.findByRole('button', { name: /Цель месяца/ }))
    expect(put).toHaveBeenCalledWith(workspace.id, { months: [{ month: '2027-03', amountMinor: 60_000_00 }] }, timeZone)
    expect(plain(button(/Июнь 2027/))).toContain('20 000')
    fireEvent.click(march())
    fireEvent.click(reset())
    expect(value()).toBe('40000')
    fireEvent.click(save())
    await screen.findByRole('button', { name: /Цель месяца/ })
    expect(put).toHaveBeenLastCalledWith(workspace.id, { months: [{ month: '2027-03', amountMinor: null }] }, timeZone)
  })

  it('в «Итоге» и плитке текущего месяца показывает свою цель, для прошлого сравнивает со своей', () => {
    const source = { ...data, goal: { ...goal, months: [
      { month: '2027-01', amountMinor: 21_000_00, currency },
      { month: '2027-02', amountMinor: 50_000_00, currency },
    ] } }
    const view = render(analytics(source))
    expect(plain(button(/Цель января/))).toContain('21 000 RSD')
    expect(marks()).toContain('янв')
    view.rerender(analytics(source, '2027-02', true))
    expect(screen.getByText('дальше по 15 650 в неделю')).toBeTruthy()
    view.rerender(analytics(source, '2027-02'))
    expect(plain(button(/Цель февраля/))).toContain('50 000 RSD')
    fireEvent.click(button(/Цель февраля/))
    expect(plain(shared())).toContain('40 000')
    fireEvent.click(button(/Февраль 2027/))
    expect(value('Только на февраль 2027')).toBe('50000')
    expect(plain(reset())).toContain('40 000')
  })

  it('предлагает сброс равной суммы, без трёх прошлых месяцев нет прикидки, выход теряет только черновик', () => {
    open({ ...data, incomes: incomes.slice(-3), goal: { ...goal, months: [{ month: '2027-03', amountMinor: 40_000_00, currency }] } })
    fireEvent.click(march())
    expect(reset().disabled).toBe(false)
    expect(screen.queryByText(/В среднем/)).toBeNull()
    fireEvent.click(reset())
    fireEvent.click(button('Убрать цель'))
    expect(plain(screen.getByRole('alertdialog'))).toContain('Правки не сохранятся.')
    fireEvent.click(button('Отмена'))
    expect(screen.queryByText(/Как в остальные/)).toBeNull()
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(button('Выйти'))
    fireEvent.click(button(/Цель месяца/))
    expect(plain(march())).toContain('40 000')
    fireEvent.click(button('Закрыть'))
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('без сети разрешает просмотр, блокирует ввод, сброс, удаление и сохранение', () => {
    render(<GoalSheet bootstrap={{ ...data, goal }} setBootstrap={vi.fn()} today={today} timeZone={timeZone} online={false} onClose={vi.fn()}/>)
    fireEvent.click(march())
    expect(value()).toBe('60000')
    expect((screen.getByRole('textbox') as HTMLInputElement).readOnly).toBe(true)
    expect(screen.getByText('Без сети цель не меняется.')).toBeTruthy()
    expect(save().disabled).toBe(true)
    expect(reset().disabled).toBe(true)
    expect(button('Убрать цель').disabled).toBe(true)
    fireEvent.click(button('Прошлые месяцы'))
    expect(screen.getByRole('table')).toBeTruthy()
  })

  it('при потере сети не даёт сохранить черновик, при возврате сети оставляет все правки', () => {
    const sheet = (online: boolean) => <GoalSheet bootstrap={{ ...data, goal }} setBootstrap={vi.fn()} today={today}
      timeZone={timeZone} online={online} onClose={vi.fn()}/>
    const view = render(sheet(true))
    fireEvent.click(march())
    edit('55000')
    view.rerender(sheet(false))
    expect(save().disabled).toBe(true)
    expect(reset().disabled).toBe(true)
    view.rerender(sheet(true))
    expect(value()).toBe('55000')
    expect(save().disabled).toBe(false)
  })

  it('называет неверный месяц и возвращает к его полю из истории и обязательных трат', () => {
    open()
    fireEvent.click(march())
    edit('0')
    fireEvent.click(shared())
    type('42')
    fireEvent.click(button('Прошлые месяцы'))
    const jump = () => fireEvent.click(button('Март · нужна целая сумма больше нуля'))
    jump()
    expect(value()).toBe('0')
    expect(document.activeElement).toBe(screen.getByRole('textbox'))
    fireEvent.click(button(/Обязательные траты/))
    jump()
    expect(march().getAttribute('aria-pressed')).toBe('true')
    expect(save().disabled).toBe(true)
    edit('12')
    expect(save().disabled).toBe(false)
    expect(plain(shared())).toContain('42')
  })

  it.each(['2027', '2028'])('различает по году два февраля в сетке и возвращает к сумме за февраль %s', (year) => {
    open()
    const tile = () => button(new RegExp(`^Февраль ${year},`))
    fireEvent.click(tile())
    edit('0')
    fireEvent.click(march())
    fireEvent.click(button(`Февраль ${year} · нужна целая сумма больше нуля`))
    expect(tile().getAttribute('aria-pressed')).toBe('true')
    expect(value(`Только на февраль ${year}`)).toBe('0')
  })

  it('при смене месяца неверный ввод в исчезнувшей плитке не блокирует остальные суммы', async () => {
    const put = vi.spyOn(api, 'putGoal').mockResolvedValue(goal)
    const form = (day: string) => <GoalSheet bootstrap={{ ...data, goal }} setBootstrap={vi.fn()} today={day}
      timeZone={timeZone} online onClose={vi.fn()}/>
    const view = render(form(today))
    fireEvent.click(shared())
    type('42')
    fireEvent.click(button(/Февраль 2027/))
    edit('0')
    expect(save().disabled).toBe(true)
    view.rerender(form('2027-03-01'))
    expect(screen.getByRole('alert').textContent).toBe('Февраль уже закончился.')
    expect(save().disabled).toBe(false)
    await act(async () => { fireEvent.click(save()) })
    expect(put).toHaveBeenCalledWith(workspace.id, { amountMinor: 4200 }, timeZone)
  })

  it('при ошибке сохраняет весь ввод, после 409 исключает только закрытый месяц и позволяет сохранить остальное', async () => {
    const put = vi.spyOn(api, 'putGoal').mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new api.WorkspaceApiError(409, 'GOAL_MONTH_CLOSED', 'closed', { month: '2027-02' }))
      .mockResolvedValueOnce(goal)
    open()
    fireEvent.click(shared())
    type('45000')
    fireEvent.click(march())
    edit('55000')
    fireEvent.click(button(/Февраль 2027/))
    edit('25000')
    fireEvent.click(save())
    expect(plain(await screen.findByRole('alert'))).toContain('Не удалось сохранить цель')
    expect(value('Только на февраль 2027')).toBe('25000')
    fireEvent.click(save())
    fireEvent.click(await screen.findByText('Февраль 2027 уже закончился.'))
    expect(button(/Февраль 2027,/).getAttribute('aria-pressed')).toBe('true')
    expect(put.mock.calls[1]).toEqual(put.mock.calls[0])
    expect(plain(march())).toContain('55 000')
    expect(save().disabled).toBe(false)
    fireEvent.click(save())
    await screen.findByRole('button', { name: /Цель месяца/ })
    expect(put).toHaveBeenLastCalledWith(workspace.id, { amountMinor: 45_000_00, months: [{ month: '2027-03', amountMinor: 55_000_00 }] }, timeZone)
  })
})

describe('Обязательные траты', () => {
  const row = () => button(/^Обязательные траты/)
  const sheet = () => screen.getByRole('dialog', { name: 'Обязательные траты' })
  const option = (name: RegExp) => within(sheet()).getByRole('checkbox', { name }) as HTMLButtonElement
  const unmarked = categories.map(({ obligatory: _, ...category }) => category)
  const summary = () => plain(within(sheet()).getByText(/в месяц\./))
  const open = (source: WorkspaceBootstrap) => {
    openSettings(source)
    fireEvent.click(button(/Цель месяца/))
    fireEvent.click(row())
  }

  it('из «Итога» открывает только активные категории трат, показывает средние и итог по выбранным', () => {
    const extra = [
      { ...categories[0], id: 'empty', name: 'Новая', obligatory: false },
      { ...categories[1], id: 'hidden', name: 'Скрытая', archivedAt: now.toISOString() },
    ]
    render(analytics({ ...data, goal, categories: [...categories, ...extra] }, '2027-02'))
    fireEvent.click(button(/Цель февраля/))
    expect(plain(row())).toContain('≈ 68 700')
    expect(plain(row())).not.toContain('Скрытая')
    fireEvent.click(row())
    expect(within(sheet()).getAllByRole('checkbox')).toHaveLength(5)
    expect(plain(sheet())).not.toMatch(/Скрытая|Зарплата|Подработка|строке недели|То, на что/)
    for (const [name, amount] of [[/Аренда/, '≈ 50 000'], [/Коммуналка/, '≈ 12 000'], [/Связь/, '≈ 6 700']] as const) {
      expect(plain(option(name))).toContain(amount)
      expect(option(name).getAttribute('aria-checked')).toBe('true')
    }
    expect(plain(option(/Новая/))).toContain('—')
    expect(option(/Продукты/).getAttribute('aria-checked')).toBe('false')
    expect(summary()).toBe('≈ 68 700 в месяц. На остальное за весь месяц ≈ 101 300.')
    expect(screen.queryByText('Готово')).toBeNull()
    expect(save().disabled).toBe(true)
    expect(option(/Аренда/).disabled).toBe(true)
    expect(within(sheet()).getByText('Без сети категории не меняются')).toBeTruthy()
  })

  it('в строке категории показывает взвешенное «≈», в сумме месяца учитывает уже записанную трату', () => {
    open({ ...data, categories, goal, expenses: [...variableUtilities, record(today, 'utilities', 2_000)] })
    expect(plain(option(/Коммуналка/))).toContain('≈ 12 400')
    expect(summary()).toBe('≈ 58 700 в месяц. На остальное за весь месяц ≈ 111 300.')
  })

  it('Б4 — возвращается к первой сумме и сохраняет её вместе с отметками', async () => {
    const put = vi.spyOn(api, 'putGoal').mockResolvedValue({ ...goal, categories })
    openSettings({ ...data, categories: unmarked })
    fireEvent.click(button(/Цель месяца/))
    expect(plain(row())).toContain('не отмечены')
    type('40000')
    fireEvent.click(row())
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(within(sheet()).getAllByRole('checkbox', { checked: false })).toHaveLength(4)
    fireEvent.click(within(sheet()).getByText('Аренда'))
    expect(summary()).toBe('≈ 50 000 в месяц. На остальное за весь месяц ≈ 120 000.')
    fireEvent.click(option(/Коммуналка/))
    fireEvent.click(within(option(/Связь/)).getByText(/≈/))
    expect(summary()).toBe('≈ 68 700 в месяц. На остальное за весь месяц ≈ 101 300.')
    fireEvent.click(button('К цели'))
    expect(plain(row())).toContain('≈ 68 700')
    expect(input().value.replace(/\s/g, '')).toBe('40000')
    expect(put).not.toHaveBeenCalled()
    fireEvent.click(save())
    await screen.findByRole('button', { name: /Цель месяца/ })
    expect(put).toHaveBeenCalledTimes(1)
    expect(put).toHaveBeenCalledWith(workspace.id, { amountMinor: 40_000_00, obligatoryCategoryIds: ['rent', 'utilities', 'phone'] }, timeZone)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('без цели сохраняет только отметки из списка, после ошибки даёт повторить и показывает ответ сервера', async () => {
    const saved = [{ ...categories[0], name: 'Жильё' }, ...unmarked.slice(1)]
    const put = vi.spyOn(api, 'putGoal').mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ plans: [], months: [], categories: saved })
    open({ ...data, categories: unmarked })
    fireEvent.click(option(/Аренда/))
    expect(summary()).toBe('≈ 50 000 в месяц.')
    fireEvent.click(save())
    expect(plain(await screen.findByRole('alert'))).toContain('Не удалось сохранить')
    expect(within(sheet()).getAllByRole('checkbox', { checked: true })).toEqual([option(/Аренда/)])
    expect(save().disabled).toBe(false)
    fireEvent.click(save())
    fireEvent.click(await screen.findByRole('button', { name: /Цель месяца.*нет/ }))
    expect(put).toHaveBeenCalledTimes(2)
    expect(put).toHaveBeenLastCalledWith(workspace.id, { obligatoryCategoryIds: ['rent'] }, timeZone)
    expect(input().value).toBe('')
    expect(plain(row())).toContain('≈ 50 000')
    fireEvent.click(row())
    expect(option(/Жильё/).getAttribute('aria-checked')).toBe('true')
  })

  it('Б1 — считает с целью текущего месяца из черновика, сохраняет суммы, сброс и весь набор сразу', async () => {
    const put = vi.spyOn(api, 'putGoal').mockResolvedValue({ ...goal, categories })
    openSettings({ ...data, categories, goal })
    fireEvent.click(button(/Цель месяца/))
    fireEvent.click(button(/Каждый месяц/))
    type('45000')
    fireEvent.click(button(/Февраль 2027/))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '50000' } })
    fireEvent.click(button(/Июнь 2027/))
    fireEvent.click(button(/Как в остальные месяцы/))
    fireEvent.click(row())
    expect(screen.queryByRole('group', { name: 'По месяцам' })).toBeNull()
    expect(summary()).toBe('≈ 68 700 в месяц. На остальное за весь месяц ≈ 91 300.')
    fireEvent.click(option(/Связь/))
    fireEvent.click(button('К цели'))
    expect(plain(row())).toContain('≈ 62 000')
    expect(plain(button(/Февраль 2027/))).toContain('50 000')
    expect(plain(button(/Июнь 2027/))).toBe('Июнь')
    fireEvent.click(row())
    expect(option(/Связь/).getAttribute('aria-checked')).toBe('false')
    expect(put).not.toHaveBeenCalled()
    fireEvent.click(save())
    await screen.findByRole('button', { name: /Цель месяца/ })
    expect(put).toHaveBeenCalledTimes(1)
    expect(put).toHaveBeenCalledWith(workspace.id, {
      amountMinor: 45_000_00, months: [{ month: '2027-02', amountMinor: 50_000_00 }, { month: '2027-06', amountMinor: null }],
      obligatoryCategoryIds: ['rent', 'utilities'],
    }, timeZone)
  })

  it('после сброса своей суммы считает по новой общей, позволяет снять все отметки', async () => {
    const put = vi.spyOn(api, 'putGoal').mockResolvedValue({ ...goal, categories: unmarked })
    open({ ...data, categories, goal: { ...goal, months: [{ month: '2027-02', amountMinor: 50_000_00, currency }] } })
    expect(summary()).toBe('≈ 68 700 в месяц. На остальное за весь месяц ≈ 91 300.')
    fireEvent.click(button('К цели'))
    fireEvent.click(button(/Каждый месяц/))
    type('45000')
    fireEvent.click(button(/Февраль 2027/))
    fireEvent.click(button(/Как в остальные месяцы/))
    fireEvent.click(row())
    expect(summary()).toBe('≈ 68 700 в месяц. На остальное за весь месяц ≈ 96 300.')
    for (const item of within(sheet()).getAllByRole('checkbox', { checked: true })) fireEvent.click(item)
    fireEvent.click(button('К цели'))
    expect(plain(row())).toContain('не отмечены')
    fireEvent.click(save())
    await screen.findByRole('button', { name: /Цель месяца/ })
    expect(put).toHaveBeenCalledWith(workspace.id, {
      amountMinor: 45_000_00, months: [{ month: '2027-02', amountMinor: null }], obligatoryCategoryIds: [],
    }, timeZone)
  })

  it('спрашивает о выходе при изменении одних отметок, отмена сохраняет выбор, выход его сбрасывает', () => {
    const put = vi.spyOn(api, 'putGoal')
    open({ ...data, categories, goal })
    expect(save().disabled).toBe(true)
    fireEvent.click(option(/Связь/))
    fireEvent.click(button('Закрыть'))
    expect(screen.getByRole('alertdialog', { name: 'Выйти без сохранения?' })).toBeTruthy()
    fireEvent.click(button('Отмена'))
    expect(option(/Связь/).getAttribute('aria-checked')).toBe('false')
    fireEvent.click(option(/Связь/))
    expect(save().disabled).toBe(true)
    fireEvent.click(option(/Связь/))
    fireEvent.click(button('К цели'))
    fireEvent.click(button('Закрыть'))
    fireEvent.click(button('Выйти'))
    fireEvent.click(button(/Цель месяца/))
    expect(plain(row())).toContain('≈ 68 700')
    expect(put).not.toHaveBeenCalled()
  })

  it('без цели или дохода оставляет только сумму обязательных', () => {
    open({ ...data, categories })
    expect(summary()).toBe('≈ 68 700 в месяц.')
    cleanup()
    open({ ...data, categories, goal, incomes: [] })
    expect(summary()).toBe('≈ 68 700 в месяц.')
  })
})
