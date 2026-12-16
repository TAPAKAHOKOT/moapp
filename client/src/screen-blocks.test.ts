import { describe, expect, it } from 'vitest'
import { BLOCK_SCREENS, SCREENS, hiddenBlockCount, hideBlock, isShown, isSmall, readyBlocks, reorderBlocks, screenBlocks, showBlock, toBlockLayout, toggleSize } from './screen-blocks'
import type { BlockCatalog } from './screen-blocks'
import type { BlockLayout, WorkspaceBootstrap } from './types'

const ids = (blocks: Array<{ id: string }>) => blocks.map((block) => block.id)

describe('screens made of blocks', () => {
  it('shows every block in the usual order to someone who never changed a screen', () => {
    const blocks = screenBlocks('analytics')
    // Новые блоки ждут среди убранных, пока человек их не поставит. «Итог» ждёт там же первого дохода.
    expect([ids(blocks.shown), ids(blocks.hidden), blocks.small]).toEqual([['trend', 'categories', 'tags', 'weekdays'], ['balance', 'money', 'loans', 'pace', 'top', 'calendar', 'incomes', 'money-months', 'year', 'split'], []])
    expect([ids(screenBlocks('entry').shown), ids(screenBlocks('entry').hidden)]).toEqual([['keypad', 'tiles', 'note', 'tags'], ['week', 'today', 'usual']])
    // Поставленный новый блок встаёт на своё место: «Темп» — сразу за «Динамикой».
    expect(ids(showBlock(blocks, 'pace').shown)).toEqual(['trend', 'pace', 'categories', 'tags', 'weekdays'])
    // «Деньги» — про сегодня, а не про период: встают первыми.
    expect(ids(showBlock(blocks, 'money').shown)).toEqual(['money', 'trend', 'categories', 'tags', 'weekdays'])
    expect(isShown(screenBlocks('history'), 'day-totals')).toBe(true)
  })

  it('follows the saved layout, skips unknown names and puts a block the layout does not know yet in its usual place', () => {
    const blocks = screenBlocks('analytics', { shown: ['weekdays', 'future', 'trend', 'weekdays'], hidden: ['categories', 'removed'] })
    expect(ids(blocks.shown)).toEqual(['weekdays', 'trend', 'tags'])
    expect(ids(blocks.hidden)).toEqual(['categories', 'balance', 'money', 'loans', 'pace', 'top', 'calendar', 'incomes', 'money-months', 'year', 'split'])
    // Раскладка «Расхода», сохранённая до того, как клавиатура и плитки стали блоками: они встают на свои места.
    expect(ids(screenBlocks('entry', { shown: ['tags'], hidden: ['note'] }).shown)).toEqual(['keypad', 'tiles', 'tags'])
  })

  it('keeps a block that cannot be removed on the screen even if a layout says otherwise', () => {
    const blocks = screenBlocks('entry', { shown: ['tags', 'tiles'], hidden: ['keypad', 'note'] })
    expect([ids(blocks.shown), ids(blocks.hidden)]).toEqual([['keypad', 'tags', 'tiles'], ['note', 'week', 'today', 'usual']])
    expect(hideBlock(blocks, 'keypad')).toBe(blocks)
  })

  it('hides a block at the top of the removed ones, brings it back to its usual place and reorders what is shown', () => {
    const start = screenBlocks('analytics')
    const hidden = hideBlock(start, 'categories')
    expect([ids(hidden.shown), ids(hidden.hidden)]).toEqual([['trend', 'tags', 'weekdays'], ['categories', 'balance', 'money', 'loans', 'pace', 'top', 'calendar', 'incomes', 'money-months', 'year', 'split']])
    const back = showBlock(hidden, 'categories')
    expect(ids(back.shown)).toEqual(['trend', 'categories', 'tags', 'weekdays'])
    // Переставленные блоки не мешают: вернувшийся встаёт сразу за тем, кто обычно стоит перед ним.
    const moved = hideBlock(reorderBlocks(start, ['weekdays', 'tags', 'trend', 'categories']), 'trend')
    expect(ids(showBlock(moved, 'trend').shown)).toEqual(['trend', 'weekdays', 'tags', 'categories'])
    // «Деньги» ждут первого места и, пока про них не решали, в раскладку не попадают.
    expect(toBlockLayout(reorderBlocks(back, ['categories', 'trend']))).toEqual({ shown: ['categories', 'trend', 'tags', 'weekdays'], hidden: ['pace', 'top', 'calendar', 'incomes', 'money-months', 'year', 'split'] })
    expect(showBlock(back, 'trend')).toBe(back)
  })

  it('remembers which cards are small, even for a removed card, and only for cards that can be small', () => {
    const blocks = screenBlocks('analytics', { shown: ['trend'], hidden: ['categories'], small: ['categories', 'categories', 'unknown'] })
    expect(blocks.small).toEqual(['categories'])
    const both = toggleSize(blocks, 'trend')
    expect([isSmall(both, 'trend'), isSmall(toggleSize(both, 'trend'), 'trend')]).toEqual([true, false])
    expect(toBlockLayout(both)).toEqual({ shown: ['trend', 'tags', 'weekdays'], hidden: ['categories', 'pace', 'top', 'calendar', 'incomes', 'money-months', 'year', 'split'], small: ['categories', 'trend'] })
    expect(screenBlocks('entry', { shown: [], hidden: [], small: ['tiles'] }).small).toEqual([])
  })

  it('считает весь пунктир, кроме карточек, которые уже встали сами', () => {
    expect(hiddenBlockCount('entry', undefined, trip, today)).toBe(3)
    const settings = { analyticsBlocks: { shown: ['trend'], hidden: ['weekdays'] } }
    expect(hiddenBlockCount('analytics', settings, trip, today)).toBe(11)
    const withIncome = { ...home, incomes: home.expenses }
    expect(hiddenBlockCount('analytics', settings, withIncome, today)).toBe(10)
    const all = SCREENS.analytics.blocks.map((block) => block.id)
    expect(hiddenBlockCount('analytics', { analyticsBlocks: { shown: all, hidden: [] } }, home, today)).toBe(0)
  })
})

// Тестовый экран: два ждущих блока стоят в каталоге, как «Итог» и «Деньги» в аналитике, — первым и сразу за ним, —
// дальше обычные блоки и новый необязательный «Темп». Условия — по данным пространства: «Итогу» есть что показать,
// когда в пространстве есть теги, «Деньгам» — когда сегодня записан расход.
const catalog: BlockCatalog = [
  { id: 'balance', name: 'Итог', hint: 'ждёт тегов', optional: true, resizable: true, waitsFor: (data) => Boolean(data.tags?.length) },
  { id: 'money', name: 'Деньги', hint: 'ждёт расхода за сегодня', optional: true, resizable: true, waitsFor: (data, today) => data.expenses.some((expense) => expense.occurredAt.startsWith(today)) },
  { id: 'trend', name: 'Динамика', hint: '', resizable: true },
  { id: 'pace', name: 'Темп', hint: '', optional: true, resizable: true },
  { id: 'categories', name: 'Категории', hint: '', resizable: true },
  { id: 'weekdays', name: 'По дням недели', hint: '', resizable: true },
]

const today = '2027-02-15'
const workspace = (id: string, fields: Partial<WorkspaceBootstrap> = {}): WorkspaceBootstrap => ({
  workspaceId: id, workspace: { id, name: id, role: 'owner', version: 1, joinedAt: '2027-01-01T00:00:00.000Z' },
  expenses: [], categories: [], tags: [], currencies: [], rates: { base: 'RSD', date: null, ratesToRsd: { RSD: 1 } },
  defaultAnalyticsCurrency: 'RSD', serverTime: `${today}T08:40:00.000Z`, ...fields,
})
// Одна раскладка аккаунта на два пространства: в «Доме» блокам есть что показать, в «Поездке» — нечего.
const home = workspace('home', {
  tags: [{ id: 'trip', name: 'отпуск', color: null, sortOrder: 0, version: 1, createdAt: '2027-01-01T00:00:00.000Z', updatedAt: '2027-01-01T00:00:00.000Z' }],
  expenses: [{ id: 'coffee', amountMinor: 30_000, currency: 'RSD', categoryId: 'eating-out', note: null, occurredAt: `${today}T07:30:00.000Z`, createdAt: `${today}T07:30:00.000Z`, updatedAt: `${today}T07:30:00.000Z`, version: 1, deletedAt: null }],
})
const trip = workspace('trip')

describe('blocks that wait until they have something to show', () => {
  it('wait among the removed ones, marked apart, and stay out of the saved layout until they have a place on the screen', () => {
    const blocks = screenBlocks(catalog)
    expect([ids(blocks.shown), ids(blocks.hidden), blocks.undecided]).toEqual([['trend', 'categories', 'weekdays'], ['balance', 'money', 'pace'], ['balance', 'money']])
    // Новый необязательный «Темп» сохраняется среди убранных, как раньше, а ждущие — нет.
    expect(toBlockLayout(blocks)).toEqual({ shown: ['trend', 'categories', 'weekdays'], hidden: ['pace'] })
    // Размер ждущей карточки без места на экране не сохраняется: сервер принимает размер только у блоков раскладки.
    expect(toBlockLayout(toggleSize(blocks, 'balance'))).toEqual({ shown: ['trend', 'categories', 'weekdays'], hidden: ['pace'] })
    // «＋» на пунктире — решение: блок встаёт на своё место и стоит насовсем, уже не среди ждущих.
    expect(toBlockLayout(showBlock(blocks, 'money'))).toEqual({ shown: ['money', 'trend', 'categories', 'weekdays'], hidden: ['pace'] })
  })

  it('stand up by themselves in their catalog place once there is something to show, even after a layout was saved without them', () => {
    // Перестановка другой карточки, пока данных нет, сохраняет раскладку без ждущих блоков.
    const saved = toBlockLayout(reorderBlocks(screenBlocks(catalog), ['categories', 'trend', 'weekdays']))
    expect(saved).toEqual({ shown: ['categories', 'trend', 'weekdays'], hidden: ['pace'] })
    // Данные появились: «Итог» встаёт первым, «Деньги» — сразу за ним.
    expect(ids(screenBlocks(catalog, saved, ['balance']).shown)).toEqual(['balance', 'categories', 'trend', 'weekdays'])
    expect(ids(screenBlocks(catalog, saved, ['money']).shown)).toEqual(['money', 'categories', 'trend', 'weekdays'])
    const both = screenBlocks(catalog, saved, ['balance', 'money'])
    expect([ids(both.shown), ids(both.hidden), both.undecided]).toEqual([['balance', 'money', 'categories', 'trend', 'weekdays'], ['pace'], ['balance', 'money']])
    // «Сразу за «Итогом»» — где бы «Итог» ни стоял.
    expect(ids(screenBlocks(catalog, { shown: ['trend', 'balance', 'categories'], hidden: [] }, ['balance', 'money']).shown)).toEqual(['trend', 'balance', 'money', 'categories', 'weekdays'])
  })

  it('never come back by themselves once removed, only by «＋»', () => {
    const removed = toBlockLayout(hideBlock(screenBlocks(catalog, undefined, ['balance', 'money']), 'balance'))
    expect(removed).toEqual({ shown: ['money', 'trend', 'categories', 'weekdays'], hidden: ['balance', 'pace'], waiting: ['money'] })
    const later = screenBlocks(catalog, removed, ['balance', 'money'])
    expect([ids(later.shown), ids(later.hidden), later.undecided]).toEqual([['money', 'trend', 'categories', 'weekdays'], ['balance', 'pace'], ['money']])
    expect(toBlockLayout(showBlock(later, 'balance'))).toEqual({ shown: ['balance', 'money', 'trend', 'categories', 'weekdays'], hidden: ['pace'], waiting: ['money'] })
  })

  it('follow each workspace of the account: stand where there is something to show and wait where there is nothing', () => {
    expect(readyBlocks(catalog, home, today)).toEqual(['balance', 'money'])
    expect(readyBlocks(catalog, home, '2027-02-16')).toEqual(['balance'])
    expect(readyBlocks(catalog, trip, today)).toEqual([])
    expect(readyBlocks('analytics', home, today)).toEqual([])
    const atHome = (layout?: BlockLayout) => screenBlocks(catalog, layout, readyBlocks(catalog, home, today))
    const onTrip = (layout?: BlockLayout) => screenBlocks(catalog, layout, readyBlocks(catalog, trip, today))
    expect(ids(atHome().shown)).toEqual(['balance', 'money', 'trend', 'categories', 'weekdays'])
    expect(ids(onTrip().shown)).toEqual(['trend', 'categories', 'weekdays'])

    // Дома «Итог», «Деньги» и «Динамика» стоят сами; «Динамику» подняли наверх. В «Поездке», где ни доходов, ни мест,
    // ни «Итога», ни «Денег» от этого не появилось: место запомнено, видимость — нет.
    const fromHome = toBlockLayout(reorderBlocks(atHome(), ['trend', 'balance', 'money', 'categories', 'weekdays']))
    expect(fromHome).toEqual({ shown: ['trend', 'balance', 'money', 'categories', 'weekdays'], hidden: ['pace'], waiting: ['balance', 'money'] })
    expect([ids(onTrip(fromHome).shown), onTrip(fromHome).undecided]).toEqual([['trend', 'categories', 'weekdays'], ['balance', 'money']])
    expect(ids(atHome(fromHome).shown)).toEqual(['trend', 'balance', 'money', 'categories', 'weekdays'])
    // Перестановка в «Поездке» не теряет их мест: они едут за «Динамикой», за которой стояли.
    const fromTrip = toBlockLayout(reorderBlocks(onTrip(fromHome), ['categories', 'trend', 'weekdays']))
    expect(fromTrip).toEqual({ shown: ['categories', 'trend', 'balance', 'money', 'weekdays'], hidden: ['pace'], waiting: ['balance', 'money'] })
    expect(ids(atHome(fromTrip).shown)).toEqual(['categories', 'trend', 'balance', 'money', 'weekdays'])
    // Раскладка, сохранённая там, где показывать нечего и мест ещё нет, не прячет блоки там, где есть что.
    const untouched = toBlockLayout(reorderBlocks(onTrip(), ['weekdays', 'trend', 'categories']))
    expect(untouched).toEqual({ shown: ['weekdays', 'trend', 'categories'], hidden: ['pace'] })
    expect(ids(atHome(untouched).shown)).toEqual(['balance', 'money', 'weekdays', 'trend', 'categories'])

    // Переставленный «Итог» убрали — он убран во всех пространствах, а «Деньги» по-прежнему решают данные.
    const withoutBalance = toBlockLayout(hideBlock(reorderBlocks(atHome(fromHome), ['trend', 'money', 'categories', 'balance', 'weekdays']), 'balance'))
    expect(withoutBalance).toEqual({ shown: ['trend', 'money', 'categories', 'weekdays'], hidden: ['balance', 'pace'], waiting: ['money'] })
    expect([ids(atHome(withoutBalance).shown), atHome(withoutBalance).undecided]).toEqual([['trend', 'money', 'categories', 'weekdays'], ['money']])
    expect([ids(onTrip(withoutBalance).shown), onTrip(withoutBalance).undecided]).toEqual([['trend', 'categories', 'weekdays'], ['money']])
  })

  it('keep their place and size where there is nothing to show, without standing there, until «＋» puts them there', () => {
    const atHome = screenBlocks(catalog, undefined, ['balance', 'money'])
    // «Деньги» унесли вниз: место запомнено, но там, где показывать нечего, они не стоят.
    const moved = toBlockLayout(reorderBlocks(atHome, ['balance', 'trend', 'categories', 'money', 'weekdays']))
    expect(moved).toEqual({ shown: ['balance', 'trend', 'categories', 'money', 'weekdays'], hidden: ['pace'], waiting: ['balance', 'money'] })
    expect(ids(screenBlocks(catalog, moved, ['balance', 'money']).shown)).toEqual(['balance', 'trend', 'categories', 'money', 'weekdays'])
    const trip = screenBlocks(catalog, moved, [])
    expect([ids(trip.shown), ids(trip.hidden)]).toEqual([['trend', 'categories', 'weekdays'], ['pace', 'balance', 'money']])
    // Маленький «Итог»: размер запомнен, а стоит он по-прежнему только там, где есть что показать.
    const small = toBlockLayout(toggleSize(atHome, 'balance'))
    expect(small).toEqual({ shown: ['balance', 'money', 'trend', 'categories', 'weekdays'], hidden: ['pace'], small: ['balance'], waiting: ['balance', 'money'] })
    expect([ids(screenBlocks(catalog, small, []).shown), isSmall(screenBlocks(catalog, small, ['balance']), 'balance')]).toEqual([['trend', 'categories', 'weekdays'], true])
    // «＋» в пространстве без данных ставит блок на запомненное место — и с этих пор насовсем.
    const placed = showBlock(trip, 'money')
    expect([ids(placed.shown), placed.undecided]).toEqual([['trend', 'categories', 'money', 'weekdays'], ['balance']])
    expect(toBlockLayout(placed)).toEqual({ shown: ['balance', 'trend', 'categories', 'money', 'weekdays'], hidden: ['pace'], waiting: ['balance'] })
    // «Итог» стоит вторым, «Деньги» сразу за ним. Убрали «Итог» — «Деньги» не прыгают наверх, а остаются на месте.
    const second = screenBlocks(catalog, { shown: ['trend', 'balance', 'categories', 'weekdays'], hidden: ['pace'] }, ['balance', 'money'])
    expect(toBlockLayout(hideBlock(second, 'balance'))).toEqual({ shown: ['trend', 'money', 'categories', 'weekdays'], hidden: ['balance', 'pace'], waiting: ['money'] })
  })

  it('leave names this app does not know where they were, with their size, and only skip them on the screen', () => {
    const saved: BlockLayout = { shown: ['future', 'trend', 'balance', 'categories', 'weekdays'], hidden: ['pace', 'gone'], small: ['future', 'gone', 'trend'], waiting: ['future', 'balance'] }
    const blocks = screenBlocks(catalog, saved, [])
    expect([ids(blocks.shown), blocks.small]).toEqual([['trend', 'categories', 'weekdays'], ['trend']])
    expect(toBlockLayout(reorderBlocks(blocks, ['categories', 'trend', 'weekdays']))).toEqual({
      shown: ['future', 'categories', 'trend', 'balance', 'weekdays'], hidden: ['pace', 'gone'], small: ['trend', 'future', 'gone'], waiting: ['future', 'balance'],
    })
    expect(toBlockLayout(hideBlock(blocks, 'trend'))).toEqual({
      shown: ['future', 'balance', 'categories', 'weekdays'], hidden: ['trend', 'pace', 'gone'], small: ['trend', 'future', 'gone'], waiting: ['future', 'balance'],
    })
    // Среди убранных незнакомое имя тоже остаётся на своём месте, а не уходит в конец.
    const removedFirst = screenBlocks(catalog, { shown: ['trend', 'categories', 'weekdays'], hidden: ['future', 'pace', 'gone'] }, [])
    expect(toBlockLayout(removedFirst).hidden).toEqual(['future', 'pace', 'gone'])
    // Сервер хранит до 24 имён в списке: лишними становятся незнакомые, а не блоки этого экрана.
    const old = (count: number) => Array.from({ length: count }, (_, index) => `old${'x'.repeat(index)}`)
    const crowded = screenBlocks(catalog, { shown: [...old(23), 'trend'], hidden: [] })
    const fitted = toBlockLayout(crowded).shown
    expect([fitted.length, fitted.filter((id) => !id.startsWith('old'))]).toEqual([24, ['trend', 'categories', 'weekdays']])
    // И среди маленьких: 24 незнакомые маленькие карточки и только что уменьшенная «Динамика».
    const smallOnes = screenBlocks(catalog, { shown: ['trend', ...old(12)], hidden: old(24).slice(12), small: old(24) }, [])
    const resized = toBlockLayout(toggleSize(smallOnes, 'trend')).small ?? []
    expect([resized.length, resized.includes('trend'), resized.filter((id) => id.startsWith('old')).length]).toEqual([24, true, 23])
  })
})

describe('the block catalog', () => {
  it('ставит неделю перед «Сегодня» при появлении цели и помнит личное решение', () => {
    const goal = { plans: [{ fromMonth: '2027-02', amountMinor: 40_000_00, currency: 'RSD' }] }
    const data = workspace('home', { goal })
    const before = toBlockLayout(showBlock(screenBlocks('entry'), 'today'))
    expect(before.hidden).not.toContain('week')
    expect(readyBlocks('entry', data, '2027-01-31')).toEqual([])
    const ready = readyBlocks('entry', data, today)
    const entry = screenBlocks('entry', before, ready)
    expect(ids(entry.shown).slice(0, 2)).toEqual(['week', 'today'])
    const moved = toBlockLayout(reorderBlocks(entry, ['tiles', 'week']))
    expect(isShown(screenBlocks('entry', moved, readyBlocks('entry', trip, today)), 'week')).toBe(false)
    expect(ids(screenBlocks('entry', moved, ready).shown).slice(0, 2)).toEqual(['tiles', 'week'])
    const removed = screenBlocks('entry', toBlockLayout(hideBlock(entry, 'week')), ready)
    expect(isShown(removed, 'week')).toBe(false)
    expect(ids(showBlock(removed, 'week').shown)[0]).toBe('week')
  })

  // «Деньги» (08-places.md): ждут, пока в пространстве не появится живое место, и встают первыми — с «Итогом» этапа 01
  // окажутся сразу за ним. Кэш, записанный до «Денег», полей мест не знает: показывать нечего.
  it('stands «Деньги» up first once the workspace has a live place; a deleted place does not count', () => {
    const place = (id: string, archivedAt: string | null) => ({ id, name: id, currency: 'EUR', kind: 'sum' as const, sortOrder: 0, version: 1, createdAt: `${today}T08:00:00.000Z`, createdByUserId: null, archivedAt })
    expect(readyBlocks('analytics', workspace('home'), today)).toEqual([])
    expect(readyBlocks('analytics', workspace('home', { places: [] }), today)).toEqual([])
    expect(readyBlocks('analytics', workspace('home', { places: [place('old', `${today}T09:00:00.000Z`)] }), today)).toEqual([])
    const ready = readyBlocks('analytics', workspace('home', { places: [place('old', `${today}T09:00:00.000Z`), place('cash', null)] }), today)
    expect(ready).toEqual(['money'])
    const blocks = screenBlocks('analytics', undefined, ready)
    // Про «Итог» тоже не решали, но он ждёт первого дохода и без доходов не стоит.
    expect([ids(blocks.shown), blocks.undecided]).toEqual([['money', 'trend', 'categories', 'tags', 'weekdays'], ['balance', 'money', 'loans']])
    // Стоит сама, пока про неё не решали; раскладка помнит её место и что она ждёт.
    expect(toBlockLayout(toggleSize(blocks, 'money'))).toEqual({ shown: ['money', 'trend', 'categories', 'tags', 'weekdays'], hidden: ['pace', 'top', 'calendar', 'incomes', 'money-months', 'year', 'split'], small: ['money'], waiting: ['money'] })
    // «−» — решение: убрана насовсем, хотя места есть.
    const removed = toBlockLayout(hideBlock(blocks, 'money'))
    expect(removed).toEqual({ shown: ['trend', 'categories', 'tags', 'weekdays'], hidden: ['money', 'pace', 'top', 'calendar', 'incomes', 'money-months', 'year', 'split'] })
    expect(isShown(screenBlocks('analytics', removed, ready), 'money')).toBe(false)
  })

  // Решение владельца по вопросу 3 ТЗ 08: «Деньги» в каталоге сразу за «Итогом» — и когда оба встали сами, и с «+».
  it('stands «Деньги» right after «Итог»', () => {
    const at = `${today}T08:00:00.000Z`
    const income = { id: 'salary', amountMinor: 100_000, currency: 'EUR', categoryId: 'work', note: null, occurredAt: at, createdAt: at, updatedAt: at, version: 1, deletedAt: null }
    const place = { id: 'cash', name: 'cash', currency: 'EUR', kind: 'sum' as const, sortOrder: 0, version: 1, createdAt: at, createdByUserId: null, archivedAt: null }
    const ready = readyBlocks('analytics', workspace('home', { incomes: [income], places: [place] }), today)
    expect(ready).toEqual(['balance', 'money'])
    expect(ids(screenBlocks('analytics', undefined, ready).shown)).toEqual(['balance', 'money', 'trend', 'categories', 'tags', 'weekdays'])
    const byHand = showBlock(showBlock(screenBlocks('analytics'), 'balance'), 'money')
    expect(ids(byHand.shown)).toEqual(['balance', 'money', 'trend', 'categories', 'tags', 'weekdays'])
  })

  it('adds «Займы» after «Деньги» without reordering or resizing the saved cards', () => {
    const shown = ['balance', 'trend', 'categories', 'weekdays', 'money', 'pace']
    const saved = { shown, small: shown, hidden: ['tags', 'top', 'calendar'] }
    const ready = ['balance', 'money', 'loans']
    const blocks = screenBlocks('analytics', saved, ready)
    const layout = toBlockLayout(showBlock(blocks, 'incomes'))
    expect(layout.shown).toEqual(['balance', 'trend', 'categories', 'weekdays', 'money', 'loans', 'pace', 'incomes'])
    expect(layout.small).toEqual(shown)
    expect(layout.waiting).toEqual(['loans'])

    const moved = toBlockLayout(reorderBlocks(blocks, ['loans', ...shown]))
    expect(ids(screenBlocks('analytics', moved, ready).shown)).toEqual(['loans', ...shown])
  })

  it('keeps ids the server stores and waiting blocks that can always be removed', () => {
    for (const screen of BLOCK_SCREENS) {
      const blocks = SCREENS[screen].blocks
      expect(new Set(blocks.map((block) => block.id)).size, screen).toBe(blocks.length)
      expect(blocks.length, screen).toBeLessThanOrEqual(24)
      for (const block of blocks) {
        expect(block.id, screen).toMatch(/^[a-z][a-z-]{0,29}$/)
        if (block.waitsFor) expect({ id: block.id, optional: block.optional === true, fixed: Boolean(block.fixed), pinned: Boolean(block.pinned) }).toEqual({ id: block.id, optional: true, fixed: false, pinned: false })
      }
    }
  })
})
