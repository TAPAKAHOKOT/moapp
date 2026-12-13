import { describe, expect, it } from 'vitest'
import { BLOCK_SCREENS, SCREENS, hiddenBlockCount, hideBlock, isShown, isSmall, readyBlocks, reorderBlocks, screenBlocks, showBlock, toBlockLayout, toggleSize } from './screen-blocks'
import type { BlockCatalog } from './screen-blocks'
import type { BlockLayout, WorkspaceBootstrap } from './types'

const ids = (blocks: Array<{ id: string }>) => blocks.map((block) => block.id)

describe('screens made of blocks', () => {
  it('shows every block in the usual order to someone who never changed a screen', () => {
    const blocks = screenBlocks('analytics')
    // Новые блоки ждут среди убранных, пока человек их не поставит.
    expect([ids(blocks.shown), ids(blocks.hidden), blocks.small]).toEqual([['trend', 'categories', 'tags', 'weekdays'], ['pace', 'top', 'calendar'], []])
    expect([ids(screenBlocks('entry').shown), ids(screenBlocks('entry').hidden)]).toEqual([['keypad', 'tiles', 'note', 'tags'], ['today', 'usual']])
    // Поставленный новый блок встаёт на своё место: «Темп» — сразу за «Динамикой».
    expect(ids(showBlock(blocks, 'pace').shown)).toEqual(['trend', 'pace', 'categories', 'tags', 'weekdays'])
    expect(isShown(screenBlocks('history'), 'day-totals')).toBe(true)
  })

  it('follows the saved layout, skips unknown names and puts a block the layout does not know yet in its usual place', () => {
    const blocks = screenBlocks('analytics', { shown: ['weekdays', 'future', 'trend', 'weekdays'], hidden: ['categories', 'removed'] })
    expect(ids(blocks.shown)).toEqual(['weekdays', 'trend', 'tags'])
    expect(ids(blocks.hidden)).toEqual(['categories', 'pace', 'top', 'calendar'])
    // Раскладка «Расхода», сохранённая до того, как клавиатура и плитки стали блоками: они встают на свои места.
    expect(ids(screenBlocks('entry', { shown: ['tags'], hidden: ['note'] }).shown)).toEqual(['keypad', 'tiles', 'tags'])
  })

  it('keeps a block that cannot be removed on the screen even if a layout says otherwise', () => {
    const blocks = screenBlocks('entry', { shown: ['tags', 'tiles'], hidden: ['keypad', 'note'] })
    expect([ids(blocks.shown), ids(blocks.hidden)]).toEqual([['keypad', 'tags', 'tiles'], ['note', 'today', 'usual']])
    expect(hideBlock(blocks, 'keypad')).toBe(blocks)
  })

  it('hides a block at the top of the removed ones, brings it back to its usual place and reorders what is shown', () => {
    const start = screenBlocks('analytics')
    const hidden = hideBlock(start, 'categories')
    expect([ids(hidden.shown), ids(hidden.hidden)]).toEqual([['trend', 'tags', 'weekdays'], ['categories', 'pace', 'top', 'calendar']])
    const back = showBlock(hidden, 'categories')
    expect(ids(back.shown)).toEqual(['trend', 'categories', 'tags', 'weekdays'])
    // Переставленные блоки не мешают: вернувшийся встаёт сразу за тем, кто обычно стоит перед ним.
    const moved = hideBlock(reorderBlocks(start, ['weekdays', 'tags', 'trend', 'categories']), 'trend')
    expect(ids(showBlock(moved, 'trend').shown)).toEqual(['trend', 'weekdays', 'tags', 'categories'])
    expect(toBlockLayout(reorderBlocks(back, ['categories', 'trend']))).toEqual({ shown: ['categories', 'trend', 'tags', 'weekdays'], hidden: ['pace', 'top', 'calendar'] })
    expect(showBlock(back, 'trend')).toBe(back)
  })

  it('remembers which cards are small, even for a removed card, and only for cards that can be small', () => {
    const blocks = screenBlocks('analytics', { shown: ['trend'], hidden: ['categories'], small: ['categories', 'categories', 'unknown'] })
    expect(blocks.small).toEqual(['categories'])
    const both = toggleSize(blocks, 'trend')
    expect([isSmall(both, 'trend'), isSmall(toggleSize(both, 'trend'), 'trend')]).toEqual([true, false])
    expect(toBlockLayout(both)).toEqual({ shown: ['trend', 'tags', 'weekdays'], hidden: ['categories', 'pace', 'top', 'calendar'], small: ['categories', 'trend'] })
    expect(screenBlocks('entry', { shown: [], hidden: [], small: ['tiles'] }).small).toEqual([])
  })

  it('counts what was removed from all screens', () => {
    expect(hiddenBlockCount()).toBe(0)
    expect(hiddenBlockCount({ entryBlocks: { shown: [], hidden: ['note', 'tags'] }, analyticsBlocks: { shown: ['trend'], hidden: ['weekdays'] } })).toBe(3)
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
  it('wait among the removed ones, marked apart, and stay out of the saved layout until the person decides', () => {
    const blocks = screenBlocks(catalog)
    expect([ids(blocks.shown), ids(blocks.hidden), blocks.undecided]).toEqual([['trend', 'categories', 'weekdays'], ['balance', 'money', 'pace'], ['balance', 'money']])
    // Новый необязательный «Темп» сохраняется среди убранных, как раньше, а ждущие — нет.
    expect(toBlockLayout(blocks)).toEqual({ shown: ['trend', 'categories', 'weekdays'], hidden: ['pace'] })
    // Размер ждущей карточки без места на экране не сохраняется: сервер принимает размер только у блоков раскладки.
    expect(toBlockLayout(toggleSize(blocks, 'balance'))).toEqual({ shown: ['trend', 'categories', 'weekdays'], hidden: ['pace'] })
    // «＋» на пунктире — решение: блок встаёт на своё место и сохраняется.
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
    expect(removed).toEqual({ shown: ['trend', 'categories', 'weekdays'], hidden: ['balance', 'pace'] })
    const later = screenBlocks(catalog, removed, ['balance', 'money'])
    expect([ids(later.shown), ids(later.hidden), later.undecided]).toEqual([['money', 'trend', 'categories', 'weekdays'], ['balance', 'pace'], ['money']])
    expect(toBlockLayout(showBlock(later, 'balance'))).toEqual({ shown: ['balance', 'trend', 'categories', 'weekdays'], hidden: ['pace'] })
  })

  it('follow each workspace of the account: stand where there is something to show and wait where there is nothing', () => {
    expect(readyBlocks(catalog, home, today)).toEqual(['balance', 'money'])
    expect(readyBlocks(catalog, home, '2027-02-16')).toEqual(['balance'])
    expect(readyBlocks(catalog, trip, today)).toEqual([])
    expect(readyBlocks(catalog, trip, today)).toBe(readyBlocks('analytics', home, today))
    const atHome = (layout?: BlockLayout) => screenBlocks(catalog, layout, readyBlocks(catalog, home, today))
    const onTrip = (layout?: BlockLayout) => screenBlocks(catalog, layout, readyBlocks(catalog, trip, today))
    expect(ids(atHome().shown)).toEqual(['balance', 'money', 'trend', 'categories', 'weekdays'])
    expect(ids(onTrip().shown)).toEqual(['trend', 'categories', 'weekdays'])

    // Раскладка, сохранённая там, где показывать нечего, не прячет блоки там, где есть что.
    const fromTrip = toBlockLayout(reorderBlocks(onTrip(), ['weekdays', 'trend', 'categories']))
    expect(ids(atHome(fromTrip).shown)).toEqual(['balance', 'money', 'weekdays', 'trend', 'categories'])
    // Перестановка других карточек там, где блоки стоят, не ставит их туда, где показывать нечего.
    const fromHome = toBlockLayout(reorderBlocks(atHome(), ['balance', 'money', 'categories', 'trend', 'weekdays']))
    expect(fromHome).toEqual({ shown: ['categories', 'trend', 'weekdays'], hidden: ['pace'] })
    expect([ids(onTrip(fromHome).shown), onTrip(fromHome).undecided]).toEqual([['categories', 'trend', 'weekdays'], ['balance', 'money']])
    // Убранный в одном пространстве убран во всех.
    const withoutMoney = toBlockLayout(hideBlock(atHome(), 'money'))
    expect([ids(atHome(withoutMoney).shown), atHome(withoutMoney).undecided]).toEqual([['balance', 'trend', 'categories', 'weekdays'], ['balance']])
    expect([ids(onTrip(withoutMoney).hidden), onTrip(withoutMoney).undecided]).toEqual([['money', 'pace', 'balance'], ['balance']])
  })

  it('are saved where the person moved or resized them, and keep their spot when a neighbour leaves', () => {
    const atHome = screenBlocks(catalog, undefined, ['balance', 'money'])
    // «Деньги» унесли вниз: они сохраняются там, а нетронутый «Итог» по-прежнему не сохраняется.
    const moved = toBlockLayout(reorderBlocks(atHome, ['balance', 'trend', 'categories', 'money', 'weekdays']))
    expect(moved).toEqual({ shown: ['trend', 'categories', 'money', 'weekdays'], hidden: ['pace'] })
    expect(ids(screenBlocks(catalog, moved, ['balance', 'money']).shown)).toEqual(['balance', 'trend', 'categories', 'money', 'weekdays'])
    expect(ids(screenBlocks(catalog, moved, []).shown)).toEqual(['trend', 'categories', 'money', 'weekdays'])
    // Маленький «Итог» — тоже решение: и блок, и размер сохраняются.
    expect(toBlockLayout(toggleSize(atHome, 'balance'))).toEqual({ shown: ['balance', 'trend', 'categories', 'weekdays'], hidden: ['pace'], small: ['balance'] })
    // «Итог» стоит вторым, «Деньги» сразу за ним. Убрали «Итог» — «Деньги» не прыгают наверх, а остаются на месте.
    const second = screenBlocks(catalog, { shown: ['trend', 'balance', 'categories', 'weekdays'], hidden: ['pace'] }, ['balance', 'money'])
    expect(toBlockLayout(hideBlock(second, 'balance'))).toEqual({ shown: ['trend', 'money', 'categories', 'weekdays'], hidden: ['balance', 'pace'] })
  })
})

describe('the block catalog', () => {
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
