// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as api from './workspace-api'
import { EntryView } from './screens/Entry'
import { GoalSheet } from './screens/Goal'
import { categories, currency, expenses, goal, incomeCategories, incomes, now, record, timeZone } from './test/fixtures/february-2027'
import type { BlockLayout, WorkspaceBootstrap } from './types'

const today = '2027-02-15'
const workspace = { id: 'home', name: 'Дом', role: 'owner' as const, version: 1, joinedAt: now.toISOString(), currency }
const data: WorkspaceBootstrap = {
  workspaceId: workspace.id, workspace, defaultAnalyticsCurrency: currency, serverTime: now.toISOString(),
  categories, expenses, goal, incomeCategories, incomes, currencies: [{ code: currency, decimals: 2, name: 'Динар', symbol: currency }],
  rates: { base: 'RSD', date: today, ratesToRsd: { RSD: 1 } },
}
const early = { ...data, incomes: incomes.filter((item) => !item.occurredAt.startsWith('2027-02')) }
const less = { ...data, expenses: [...expenses, record('2027-02-16', 'products', 6_800)] }
const all = { shown: ['today', 'usual', 'keypad', 'tiles', 'note', 'tags'], hidden: [] }
const plain = (node: Element) => node.textContent!.replace(/\s/g, ' ')
const button = (name: string) => screen.getByRole('button', { name })
const week = () => button('Неделя до цели')
function open() {
  fireEvent.click(week())
  return screen.getByRole('dialog', { name: 'Неделя до цели' })
}

function Entry({ bootstrap = data, day = today, editing = false, layout }: {
  bootstrap?: WorkspaceBootstrap; day?: string; editing?: boolean; layout?: BlockLayout
}) {
  const [blocks, setBlocks] = useState(layout)
  return <EntryView userId="member" workspaceId={workspace.id} workspace={workspace} bootstrap={bootstrap}
    active today={day} timeZone={timeZone} editing={editing} blocks={blocks} onScreensChange={(patch) => setBlocks(patch.entryBlocks ?? undefined)}
    setBootstrap={vi.fn()} currentId={null} setCurrentId={vi.fn()} refreshPending={vi.fn()} onDraftDirtyChange={vi.fn()}/>
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Строка недели на «Расходе»', () => {
  it('над «Сегодня» и «Как обычно» показывает те же суммы, по касанию — слагаемые и недели', () => {
    vi.setSystemTime(now)
    render(<Entry layout={all}/>)
    expect(plain(week())).toContain('Дальше по 20 650 в неделю тратили по 30 000')
    const todayLine = screen.getByText('Сегодня трат ещё нет')
    expect(week().compareDocumentPosition(todayLine) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByRole('group', { name: 'Как обычно' })).toBeTruthy()
    const sheet = open()
    const text = plain(sheet)
    for (const part of ['по 20 650 в неделю', 'до 28 февраля, чтобы отложить 40 000. Тратили по 30 000.',
      'Пришло · 5-го+210 000', 'Обязательные · 3 категории−68 700', 'Цель февраля−40 000',
      'Остальные траты · с 1 февраля−60 000', 'На 14 дней41 300 RSD÷ 14 × 7 = 20 650 в неделю',
      'Остальные траты по неделям', '30 4001–7', '29 6008–14', 'можно 20 65015–21 · эта', 'можно 20 65022–28']) {
      expect(text).toContain(part)
    }
    fireEvent.click(within(sheet).getByRole('button', { name: 'Закрыть' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('radio', { name: 'Доход' }))
    expect(screen.queryByText('Дальше')).toBeNull()
    fireEvent.click(screen.getByRole('radio', { name: 'Расход' }))
    expect(week()).toBeTruthy()
  })

  it('пересчитывает место цифр по области ввода при повороте и перестановке, без замера при смене вида', () => {
    let size = { width: 375, height: 521 }
    let measure = vi.fn()
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: () => void) {}
      observe(node: HTMLElement) {
        if (!node.classList.contains('entry-view')) return
        Object.defineProperties(node, {
          clientWidth: { configurable: true, get: () => size.width },
          clientHeight: { configurable: true, get: () => size.height },
        })
        measure = vi.fn(this.callback)
        measure()
      }
      disconnect() {}
    })
    const view = (layout: BlockLayout) => <EntryView userId="member" workspaceId={workspace.id} workspace={workspace}
      bootstrap={data} active today={today} timeZone={timeZone} blocks={layout} setBootstrap={vi.fn()} currentId={null}
      setCurrentId={vi.fn()} refreshPending={vi.fn()} onDraftDirtyChange={vi.fn()}/>
    const { rerender } = render(view(all))
    const region = screen.getByRole('region', { name: 'Ввод суммы' })
    const pad = screen.getByLabelText('Клавиатура суммы')
    const original = region.style.cssText
    expect(region.dataset.density).toBe('tight')
    const firstMeasure = measure
    fireEvent.click(screen.getByRole('radio', { name: 'Доход' }))
    fireEvent.click(button('1'))
    expect(screen.getByLabelText('Клавиатура суммы')).toBe(pad)
    expect(region.style.cssText).toBe(original)
    expect(measure).toBe(firstMeasure)
    expect(measure).toHaveBeenCalledTimes(1)
    size = { width: 667, height: 229 }
    act(() => { measure() })
    expect(region.hasAttribute('data-side')).toBe(true)
    const rotated = region.style.cssText
    fireEvent.click(screen.getByRole('radio', { name: 'Расход' }))
    expect(region.style.cssText).toBe(rotated)
    size = { width: 375, height: 521 }
    act(() => { measure() })
    expect(region.style.cssText).toBe(original)
    rerender(view({ shown: ['tiles', 'keypad', 'note'], hidden: ['week', 'today', 'usual', 'tags'] }))
    expect(region.style.cssText).not.toBe(original)
    expect(screen.getByLabelText('Клавиатура суммы')).toBe(pad)
  })

  it('при крупном тексте и вводе в EUR отдаёт место переносу miss и сохраняет клавиши при смене вида', () => {
    let width = 375
    let height = 667
    let measured = 46
    const observers = new Map<Element, () => void>()
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: () => void) {}
      observe(node: HTMLElement) {
        if (node.classList.contains('entry-view')) {
          Object.defineProperties(node, {
            clientWidth: { get: () => width },
            clientHeight: { get: () => height - 146 },
          })
        } else if (node.classList.contains('entry-week')) {
          node.getBoundingClientRect = () => new DOMRect(0, 0, width - 24, measured)
        } else return
        observers.set(node, () => this.callback())
        this.node = node
        this.callback()
      }
      private node?: Element
      disconnect() { if (this.node) observers.delete(this.node) }
    })
    const currencies = [...data.currencies, { code: 'EUR', decimals: 2, name: 'Евро', symbol: '€' }]
    const base = { ...data, currencies, settings: { lastCurrency: 'EUR' } }
    const { rerender } = render(<Entry bootstrap={base}/>)
    const region = screen.getByRole('region', { name: 'Ввод суммы' })
    const pixels = (key: string) => parseFloat(region.style.getPropertyValue(`--entry-${key}`))
    const keys = () => [pixels('head') + pixels('above'), pixels('keypad')]
    expect(pixels('above')).toBeGreaterThanOrEqual(46)
    // Подсказка выросла без изменения размеров страницы. Размеры из замеров WebKit.
    rerender(<Entry bootstrap={{ ...base, expenses: [...expenses, record(today, 'products', 43_800)] }}/>)
    expect(plain(week())).toContain('чтобы не уйти в минус — по 18 750 RSD в неделю')
    measured = 62
    act(() => observers.get(week())!())
    const check = () => {
      expect(pixels('above')).toBeGreaterThanOrEqual(measured)
      expect((pixels('keypad') - 3 * pixels('gap') - 2 * pixels('padding')) / 4).toBeGreaterThanOrEqual(44)
      const start = keys()
      fireEvent.click(screen.getByRole('radio', { name: 'Доход' }))
      act(() => observers.get(region)!())
      expect(keys()).toEqual(start)
      fireEvent.click(screen.getByRole('radio', { name: 'Расход' }))
      expect(keys()).toEqual(start)
    }
    check()
    width = 320
    height = 568
    act(() => observers.get(region)!())
    check()
    measured = 54
    act(() => observers.get(week())!())
    expect(pixels('above')).toBe(54)
    check()
  })

  it('подписывает неделю в валюте пространства, когда вводим в другой валюте', () => {
    const currencies = [...data.currencies, { code: 'EUR', decimals: 2, name: 'Евро', symbol: '€' }]
    render(<Entry bootstrap={{ ...data, currencies, settings: { lastCurrency: 'EUR' } }}/>)
    expect(plain(week())).toContain('по 20 650 RSD в неделю тратили по 30 000 RSD')
    expect(plain(open())).toContain('по 20 650 RSD в неделю')
  })

  it('применяет свою цель и обязательную аренду после общего сохранения в сетке, пока зарплату ещё ждём', async () => {
    vi.setSystemTime(now)
    // В феврале аренду ещё не платили. После отметки отложим на неё 50 000 по прошлым месяцам.
    const initial = {
      ...early, expenses: expenses.filter((item) => item.categoryId !== 'rent' || !item.occurredAt.startsWith('2027-02')),
      categories: categories.map((item) => item.id === 'rent' ? { ...item, obligatory: false } : item),
    }
    const february = { month: '2027-02', amountMinor: 50_000_00, currency }
    vi.spyOn(api, 'putGoal').mockResolvedValue({ ...goal, months: [february, ...goal.months], categories })
    function Phone() {
      const [bootstrap, setBootstrap] = useState<WorkspaceBootstrap>(initial)
      const [editing, setEditing] = useState(true)
      return <>
        <Entry bootstrap={bootstrap}/>
        {editing && <GoalSheet bootstrap={bootstrap} setBootstrap={setBootstrap} online today={today}
          timeZone={timeZone} onClose={() => setEditing(false)}/>}
      </>
    }
    render(<Phone/>)
    fireEvent.click(screen.getByRole('button', { name: /^Февраль 2027/ }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Только на февраль 2027' }), { target: { value: '50000' } })
    fireEvent.click(screen.getByRole('button', { name: /^Обязательные траты/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Аренда/ }))
    expect(plain(screen.getByRole('button', { name: 'Неделя до цели', hidden: true }))).toContain('по 45 650 в неделю')
    await act(async () => { fireEvent.click(button('Сохранить')) })
    expect(plain(week())).toContain('по 15 650 в неделю если придёт доход')
    const text = plain(open())
    expect(text).toContain('Обязательные · 3 категории−68 700')
    expect(text).toContain('Цель февраля−50 000')
  })

  it('без обязательных категорий показывает все траты в остальных и пропускает пустую строку', () => {
    const ordinary = categories.map((category) => ({ ...category, obligatory: false }))
    render(<Entry bootstrap={{ ...data, categories: ordinary }}/>)
    const text = plain(open())
    expect(text).not.toContain('Обязательные')
    expect(text).toContain('Остальные траты · с 1 февраля−128 700')
    expect(text).toContain('На 14 дней41 300 RSD')
  })

  it('18-го в идущей неделе есть факт и «можно ещё», после холодильника — только факт', () => {
    const day = '2027-02-18'
    const view = render(<Entry bootstrap={less} day={day}/>)
    expect(plain(week())).toContain('по 21 950 в неделю тратили по 27 500')
    expect(plain(open())).toContain('6 800можно ещё 12 55015–21 · эта')
    fireEvent.click(button('Закрыть'))
    const fridge = { ...less, expenses: [...less.expenses, record(day, 'products', 45_000)] }
    view.rerender(<Entry bootstrap={fridge} day={day}/>)
    expect(plain(week())).toBe('Цель февраля не выйдет чтобы не уйти в минус — по 18 750 в неделю')
    const sheet = plain(open())
    expect(sheet).toContain('До цели не хватает10 500 RSD')
    expect(sheet).toContain('51 80015–21 · эта')
    expect(sheet).not.toContain('можно')
  })

  it('учитывает 5-е включительно, просроченную зарплату, несколько источников и записанный доход', () => {
    const view = render(<Entry day="2027-02-02" bootstrap={early}/>)
    expect(plain(week())).toContain('по 25 500 в неделю если придёт доход · тратили по 35 000')
    expect(plain(open())).toContain('Ждём · 5-го+210 000')
    fireEvent.click(button('Закрыть'))
    view.rerender(<Entry day="2027-02-05" bootstrap={early}/>)
    expect(plain(week())).toContain('если придёт доход')
    view.rerender(<Entry day="2027-02-06" bootstrap={early}/>)
    expect(plain(week())).toContain('если придёт доход · тратили')
    view.rerender(<Entry bootstrap={{ ...early, incomes: [...early.incomes, record('2026-12-10', 'freelance', 500)] }}/>)
    expect(plain(week())).toContain('если придут доходы · тратили')
    view.rerender(<Entry/>)
    expect(plain(week())).not.toContain('если')
  })

  it('разделяет уже пришедшее и ожидаемое, складывает их только в расчёте', () => {
    const mixed = { ...early, incomes: [...early.incomes, record('2027-02-02', 'freelance', 500)] }
    render(<Entry day="2027-02-02" bootstrap={mixed}/>)
    const text = plain(open())
    expect(text).toContain('Пришло · 2-го+500Ждём · 5-го+210 000')
    expect(text).toContain('На 27 дней98 800 RSD')
  })

  it('до дня будущей записи не предлагает повторить её, в сам день учитывает один раз', () => {
    const view = render(<Entry day="2027-02-02"/>)
    expect(plain(week())).toContain('Доход записан на 5-е')
    expect(plain(open())).not.toMatch(/Запишите|210 000/)
    view.rerender(<Entry day="2027-02-05"/>)
    const sheet = plain(screen.getByRole('dialog'))
    expect(sheet).toContain('Пришло · 5-го+210 000')
    expect(sheet).not.toMatch(/Ждём|записан/)
  })

  it.each([
    [32_450, 'До конца февраля можно 8 850', '3 дня, включая сегодня'],
    [50_000, 'Цель февраля не выйдет', 'чтобы не уйти в минус — до конца 31 300'],
    [81_300, 'Цель февраля не выйдет', 'на остальное до конца февраля — 0'],
    [89_300, 'Цель февраля не выйдет', 'месяц уже в минус на 8 000'],
  ] as const)('26-го после траты %i показывает сумму до конца месяца', (spent, title, hint) => {
    const day = '2027-02-26'
    render(<Entry day={day} bootstrap={{ ...data, expenses: [...expenses, record(day, 'products', spent)] }}/>)
    expect(plain(week())).toBe(title + ' ' + hint)
    expect(plain(open())).toContain(hint)
  })

  it('закрывает расчёт при удалении цели, без курса не показывает ложную доступную сумму', () => {
    const view = render(<Entry/>)
    open()
    view.rerender(<Entry bootstrap={{ ...data, goal: undefined }}/>)
    expect(screen.queryByRole('dialog')).toBeNull()
    view.rerender(<Entry bootstrap={{ ...data, expenses: [...expenses, { ...record(today, 'products', 30), currency: 'EUR' }] }}/>)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(plain(week())).toContain('не хватает курса')
    expect(plain(open())).toContain('Не хватает курса для пересчёта сумм.')
  })

  it('ждёт цель, открывает «Доход» без поступлений и не занимает места после отмены цели даже после «＋»', () => {
    const first = { ...data, incomes: [] }
    const view = render(<Entry day="2027-02-01" bootstrap={first}/>)
    const add = button('Запишите доход февраля')
    expect(plain(add)).toContain('— тогда посчитаю неделю')
    fireEvent.click(add)
    expect(screen.getByLabelText('Сумма дохода')).toBeTruthy()
    fireEvent.click(screen.getByRole('radio', { name: 'Расход' }))
    view.rerender(<Entry editing/>)
    fireEvent.click(button('Убрать «Неделя до цели»'))
    expect(plain(button('Вернуть «Неделя до цели»'))).toContain('по сколько тратить до конца месяца')
    view.rerender(<Entry/>)
    expect(screen.queryByText('Дальше')).toBeNull()
    view.rerender(<Entry editing/>)
    fireEvent.click(button('Вернуть «Неделя до цели»'))
    expect(button('Переставить «Неделя до цели»')).toBeTruthy()
    view.rerender(<Entry/>)
    expect(week()).toBeTruthy()
    view.rerender(<Entry bootstrap={{ ...data, goal: undefined }}/>)
    expect(screen.queryByText('Дальше')).toBeNull()
    expect(screen.queryByText('Неделя до цели')).toBeNull()
  })

  it('пересчитывает после траты и дохода в очереди, учитывает ответ сервера и откатывает отказ', async () => {
    vi.setSystemTime(now)
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduced-motion') }))
    const submit = vi.spyOn(api, 'submitExpenseOperation').mockResolvedValue(null)
    function Phone() {
      const [bootstrap, setBootstrap] = useState(data)
      return <EntryView userId="member" workspaceId={workspace.id} workspace={workspace} bootstrap={bootstrap}
        active today={today} timeZone={timeZone} currentId={null} setBootstrap={setBootstrap}
        setCurrentId={vi.fn()} refreshPending={vi.fn()} onDraftDirtyChange={vi.fn()}/>
    }
    render(<Phone/>)
    const save = async (category: string) => {
      for (const key of '5000') fireEvent.click(button(key))
      if (category === 'Продукты') fireEvent.click(button('Ещё 2'))
      fireEvent.click(button(category))
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Сохранить 5\s000/ })) })
    }
    await save('Продукты')
    expect(plain(week())).toContain('по 18 150 в неделю')
    fireEvent.click(screen.getByRole('radio', { name: 'Доход' }))
    await save('Подработка')
    fireEvent.click(screen.getByRole('radio', { name: 'Расход' }))
    expect(plain(week())).toContain('по 20 650 в неделю')
    submit.mockResolvedValueOnce({ status: 'applied', operationId: 'saved', expense: record(today, 'products', 6_000) })
    await save('Продукты')
    expect(plain(week())).toContain('по 17 650 в неделю')
    submit.mockRejectedValueOnce(new api.WorkspaceApiError(422, 'CATEGORY_INVALID', 'Категория недоступна'))
    await save('Продукты')
    expect(screen.getByText('Категория недоступна')).toBeTruthy()
    expect(plain(week())).toContain('по 17 650 в неделю')
  })

  it('после перестановки ниже плиток при свайпе вторая строка — только неживое превью', () => {
    const layout = { shown: ['keypad', 'tiles', 'week', 'note', 'tags'], hidden: [] }
    render(<Entry layout={layout}/>)
    const section = screen.getByRole('region', { name: 'Ввод суммы' })
    fireEvent.pointerDown(section, { pointerType: 'mouse', button: 0, clientX: 100, clientY: 20 })
    fireEvent.pointerMove(section, { pointerType: 'mouse', clientX: 180, clientY: 20 })
    expect(screen.getAllByText('по 20 650 в неделю')).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: 'Неделя до цели', hidden: true })).toHaveLength(1)
    fireEvent.pointerCancel(section)
  })
})
