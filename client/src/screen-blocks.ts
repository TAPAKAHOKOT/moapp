import type { AccountSettings, BlockLayout, WorkspaceBootstrap } from './types'

/*
 * Экраны из блоков. Что стоит на «Расходе», «Истории» и «Аналитике», решает сам человек прямо на экране, в режиме
 * «Настройка экрана»: убирает блок, возвращает его, переставляет, а карточки аналитики делает маленькими. Раскладка
 * живёт в аккаунте и одна на все пространства. Основа экрана не убирается: без неё экран теряет смысл. Кто ничего не
 * трогал, видит блоки в исходном порядке — экраны как раньше.
 *
 * Ждущий блок (`waitsFor`) — новый блок, которому сначала нечего показать: «Итог» без доходов, «Деньги» без мест.
 * Пока человек про него не решал, блок ждёт пунктиром среди убранных и сам встаёт на своё место в каталоге, как только
 * в пространстве появилось, что показать. Решения человека — «＋», «−», перестановка самого блока, размер карточки —
 * сохраняются в раскладке как у любого блока; до тех пор блок в раскладку не попадает. Поэтому раскладка, сохранённая
 * до появления данных или в другом пространстве, не прячет его навсегда, а убранный больше сам не встаёт.
 *
 * Подключить ждущий блок: поставить его в каталог экрана на его место (на это место он и встаёт сам) с
 * `optional: true` и условием `waitsFor(data, today)` по данным пространства, например первым в аналитике
 *   { id: 'balance', name: 'Итог', hint: '…', optional: true, resizable: true,
 *     waitsFor: (data) => (data.incomes ?? []).some((income) => !income.deletedAt) },
 * и нарисовать его на экране. Экраны уже передают сюда готовые блоки своего пространства (`readyBlocks`).
 */

export type BlockScreen = 'entry' | 'history' | 'analytics'

export type BlockInfo = {
  id: string
  name: string
  hint: string
  /** Всегда на экране: только переставляется (клавиатура и плитки на «Расходе»). */
  fixed?: boolean
  /** Место не меняется: суммы по дням живут у дат. */
  pinned?: boolean
  /** Новый блок: стоит на экране только у того, кто его поставил. */
  optional?: boolean
  /** Карточка бывает маленькой — в полширины, две в ряд. */
  resizable?: boolean
  /**
   * Ждущий блок (всегда ещё и `optional`): есть ли ему что показать — по данным пространства и сегодняшнему дню
   * (ключ даты по часовому поясу устройства). Пока человек про блок не решал, он стоит на экране, только когда условие
   * выполнено, а иначе ждёт среди убранных.
   */
  waitsFor?: (data: WorkspaceBootstrap, today: string) => boolean
}

/** Блоки экрана в порядке по умолчанию. */
export type BlockCatalog = readonly BlockInfo[]

type ScreenInfo = {
  title: string
  setting: 'entryBlocks' | 'historyBlocks' | 'analyticsBlocks'
  /** Порядок по умолчанию: так экран выглядит у того, кто его не трогал, и сюда возвращается убранный блок. */
  blocks: BlockInfo[]
}

export const SCREENS: Readonly<Record<BlockScreen, ScreenInfo>> = {
  entry: {
    title: 'Расход', setting: 'entryBlocks',
    blocks: [
      { id: 'today', name: 'Сегодня', hint: 'сколько потрачено за день', optional: true },
      { id: 'usual', name: 'Как обычно', hint: 'частые траты в одно касание', optional: true },
      { id: 'keypad', name: 'Клавиатура', hint: 'цифры для суммы', fixed: true },
      { id: 'tiles', name: 'Плитки', hint: 'категории одним касанием', fixed: true },
      { id: 'note', name: 'Заметка', hint: 'кнопка «＋ Заметка»' },
      { id: 'tags', name: 'Теги', hint: 'ряд тегов' },
    ],
  },
  history: {
    title: 'История', setting: 'historyBlocks',
    blocks: [
      { id: 'filters', name: 'Фильтры и поиск', hint: 'даты, категории, валюты и теги' },
      { id: 'total', name: 'Итог', hint: 'сумма и число записей' },
      { id: 'day-totals', name: 'Суммы по дням', hint: 'сколько потрачено за день, рядом с датой', pinned: true },
    ],
  },
  analytics: {
    title: 'Аналитика', setting: 'analyticsBlocks',
    blocks: [
      { id: 'trend', name: 'Динамика', hint: 'график трат по дням', resizable: true },
      { id: 'pace', name: 'Темп', hint: 'сколько выйдет к концу недели или месяца', optional: true, resizable: true },
      { id: 'categories', name: 'Категории', hint: 'круг и список категорий', resizable: true },
      { id: 'top', name: 'Крупные траты', hint: 'пять самых больших трат за период', optional: true, resizable: true },
      { id: 'tags', name: 'Теги', hint: 'круг и список тегов', resizable: true },
      { id: 'weekdays', name: 'По дням недели', hint: 'в какие дни тратите больше, за месяц', resizable: true },
      { id: 'calendar', name: 'Календарь', hint: 'дни, окрашенные по сумме трат', optional: true, resizable: true },
    ],
  },
}

export const BLOCK_SCREENS = Object.keys(SCREENS) as BlockScreen[]

export const blockInfo = (screen: BlockScreen, id: string) => SCREENS[screen].blocks.find((block) => block.id === id)!

/** Экран — его каталог; тесты передают свой каталог вместо имени экрана. */
const catalogOf = (screen: BlockScreen | BlockCatalog): BlockCatalog => typeof screen === 'string' ? SCREENS[screen].blocks : screen

/**
 * `small` — какие карточки человек сделал маленькими; размер помнится и у убранной карточки. `undecided` — ждущие
 * блоки, про которые человек ещё не решал: такой стоит в `shown`, если ему есть что показать, иначе ждёт в `hidden`,
 * и в раскладку не сохраняется ни там, ни там.
 */
export type Blocks = { catalog: BlockCatalog; shown: BlockInfo[]; hidden: BlockInfo[]; small: string[]; undecided: string[] }

const NONE: readonly string[] = Object.freeze([])

/** Поставить блок на его место по умолчанию: сразу за ближайшим, кто стоит перед ним в каталоге. */
function placeAtDefault(catalog: BlockCatalog, list: BlockInfo[], block: BlockInfo) {
  const rank = catalog.indexOf(block)
  let at = 0
  list.forEach((item, index) => { if (catalog.indexOf(item) < rank) at = index + 1 })
  return [...list.slice(0, at), block, ...list.slice(at)]
}

/** Ждущие блоки экрана, которым есть что показать в этом пространстве. Пустой ответ — всегда один и тот же массив. */
export function readyBlocks(screen: BlockScreen | BlockCatalog, data: WorkspaceBootstrap, today: string): readonly string[] {
  const ready = catalogOf(screen).filter((block) => block.waitsFor?.(data, today)).map((block) => block.id)
  return ready.length ? ready : NONE
}

/**
 * Блоки экрана у этого человека. Незнакомые имена пропускаются. Блок, о котором сохранённая раскладка ещё не знает
 * (появился в приложении позже), встаёт на своё место по умолчанию, а новый необязательный — ждёт среди убранных.
 * Ждущий блок, про который человек не решал, встаёт на своё место, если он среди готовых (`ready`), а иначе ждёт.
 * Неубираемый блок в списке убранных (раскладка другой версии приложения) всё равно стоит на экране.
 */
export function screenBlocks(screen: BlockScreen | BlockCatalog, saved?: BlockLayout, ready: readonly string[] = NONE): Blocks {
  const catalog = catalogOf(screen)
  const byId = new Map(catalog.map((block) => [block.id, block]))
  const taken = new Set<string>()
  const pick = (ids: string[] = []) => ids.flatMap((id) => {
    const block = byId.get(id)
    if (!block || taken.has(id)) return []
    taken.add(id)
    return [block]
  })
  let shown = pick(saved?.shown)
  const hidden = pick(saved?.hidden).filter((block) => {
    if (!block.fixed) return true
    shown = placeAtDefault(catalog, shown, block)
    return false
  })
  const undecided: string[] = []
  for (const block of catalog) {
    if (taken.has(block.id)) continue
    if (block.waitsFor) undecided.push(block.id)
    if (block.waitsFor ? !ready.includes(block.id) : block.optional) hidden.push(block)
    else shown = placeAtDefault(catalog, shown, block)
  }
  const small = [...new Set(saved?.small ?? [])].filter((id) => byId.get(id)?.resizable)
  return { catalog, shown, hidden, small, undecided }
}

export const blocksOf = (screen: BlockScreen, settings?: AccountSettings) => screenBlocks(screen, settings?.[SCREENS[screen].setting])

export const isShown = (blocks: Blocks, id: string) => blocks.shown.some((block) => block.id === id)

export const isSmall = (blocks: Blocks, id: string) => blocks.small.includes(id)

const decided = (blocks: Blocks, id: string) => blocks.undecided.includes(id) ? blocks.undecided.filter((item) => item !== id) : blocks.undecided

/**
 * Нетронутый ждущий блок стоит там, куда его ставит каталог, поэтому в раскладку его можно не сохранять: из неё он
 * встанет на то же место. Если перестановка или уход соседа сдвинули его с этого места, это уже решение человека: блок
 * остаётся, где стоит, и с этих пор сохраняется в раскладке. Нетронутыми остаются как можно больше блоков.
 */
function settle(blocks: Blocks): Blocks {
  const open = blocks.catalog.filter((block) => blocks.undecided.includes(block.id) && blocks.shown.includes(block))
  if (!open.length) return blocks
  const rebuilds = (kept: BlockInfo[]) => kept
    .reduce((list, block) => placeAtDefault(blocks.catalog, list, block), blocks.shown.filter((block) => !kept.includes(block)))
    .every((block, index) => block === blocks.shown[index])
  // Наборы от больших к меньшим; пустой подходит всегда.
  const kept = Array.from({ length: 2 ** open.length }, (_, mask) => open.filter((_, bit) => mask & (2 ** bit)))
    .sort((left, right) => right.length - left.length)
    .find(rebuilds)!
  const moved = open.filter((block) => !kept.includes(block)).map((block) => block.id)
  return moved.length ? { ...blocks, undecided: blocks.undecided.filter((id) => !moved.includes(id)) } : blocks
}

/** Убрать с экрана: первым в списке убранных. Неубираемый блок остаётся на месте. */
export function hideBlock(blocks: Blocks, id: string): Blocks {
  const block = blocks.shown.find((item) => item.id === id)
  return block && !block.fixed
    ? settle({ ...blocks, shown: blocks.shown.filter((item) => item !== block), hidden: [block, ...blocks.hidden], undecided: decided(blocks, id) })
    : blocks
}

/** Вернуть на экран — на его место по умолчанию, рядом с теми, кто стоял там же. */
export function showBlock(blocks: Blocks, id: string): Blocks {
  const block = blocks.hidden.find((item) => item.id === id)
  return block
    ? settle({ ...blocks, shown: placeAtDefault(blocks.catalog, blocks.shown, block), hidden: blocks.hidden.filter((item) => item !== block), undecided: decided(blocks, id) })
    : blocks
}

export const toggleBlock = (blocks: Blocks, id: string) => isShown(blocks, id) ? hideBlock(blocks, id) : showBlock(blocks, id)

/** Размер карточки на экране — решение про неё: ждущая карточка с этих пор сохраняется в раскладке. */
export const toggleSize = (blocks: Blocks, id: string): Blocks => ({
  ...blocks,
  small: isSmall(blocks, id) ? blocks.small.filter((item) => item !== id) : [...blocks.small, id],
  undecided: isShown(blocks, id) ? decided(blocks, id) : blocks.undecided,
})

export function reorderBlocks(blocks: Blocks, ids: string[]): Blocks {
  const rank = new Map(ids.map((id, index) => [id, index]))
  const last = blocks.shown.length
  return settle({ ...blocks, shown: [...blocks.shown].sort((left, right) => (rank.get(left.id) ?? last) - (rank.get(right.id) ?? last)) })
}

/** Раскладка для аккаунта. Ждущие блоки, про которые человек не решал, в неё не попадают; размер — только у сохранённых. */
export function toBlockLayout(blocks: Blocks): BlockLayout {
  const saved = (list: BlockInfo[]) => list.filter((block) => !blocks.undecided.includes(block.id)).map((block) => block.id)
  const shown = saved(blocks.shown)
  const hidden = saved(blocks.hidden)
  const small = blocks.small.filter((id) => shown.includes(id) || hidden.includes(id))
  return { shown, hidden, ...(small.length ? { small } : {}) }
}

/** Сколько блоков человек убрал со всех экранов — значение строки «Мои экраны». Не поставленные новые блоки не в счёт. */
export const hiddenBlockCount = (settings?: AccountSettings) => BLOCK_SCREENS.reduce((sum, screen) => sum + blocksOf(screen, settings).hidden.filter((block) => !block.optional).length, 0)
