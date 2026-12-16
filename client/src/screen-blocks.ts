import { isLoan } from './loans'
import { countsInTotals } from '../../server/src/shared/debts'
import { goalFor } from './money-math'
import { workspaceCurrency } from './utils'
import type { AccountSettings, BlockLayout, WorkspaceBootstrap } from './types'

/*
 * Экраны из блоков. Что стоит на «Расходе», «Истории» и «Аналитике», решает сам человек прямо на экране, в режиме
 * «Настройка экрана»: убирает блок, возвращает его, переставляет, а карточки аналитики делает маленькими. Раскладка
 * живёт в аккаунте и одна на все пространства. Основа экрана не убирается: без неё экран теряет смысл. Кто ничего не
 * трогал, видит блоки в исходном порядке — экраны как раньше.
 *
 * Ждущий блок (`waitsFor`) — новый блок, которому сначала нечего показать: «Итог» без доходов, «Деньги» без мест.
 * Стоит ли он на экране, решают данные пространства: есть что показать — стоит, нечего — ждёт пунктиром среди
 * убранных. Человек решает это сам только «＋» и «−», и тогда насовсем и во всех пространствах: раскладка одна на
 * аккаунт. Перестановка и размер карточки запоминаются (место — в `shown`, а сам блок числится в `waiting`), но
 * видимость не решают: в пространстве без данных блок не появится, пока его не поставят «＋».
 *
 * Имена, которых этот клиент не знает (блоки более новой версии), на экран не попадают, но при сохранении остаются в
 * раскладке на своих местах и со своим размером. Блок, которого раскладка не назвала совсем, сервер и сам оставляет
 * как был, а убранный не вернёт, пока его не поставят «＋».
 *
 * Подключить ждущий блок: поставить его в каталог экрана на его место (на это место он и встаёт сам) с
 * `optional: true` и условием `waitsFor(data, today)` по данным пространства, например первым в аналитике
 *   { id: 'balance', name: 'Итог', hint: '…', optional: true, resizable: true,
 *     waitsFor: (data) => (data.incomes ?? []).some((income) => countsInTotals(income) && !income.deletedAt) },
 * и нарисовать его на экране. Экраны уже передают сюда готовые блоки своего пространства (`readyBlocks`).
 */

export type BlockScreen = 'entry' | 'history' | 'analytics'

export type BlockInfo = {
  id: string
  name: string
  hint: string
  shownHint?: string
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
      { id: 'week', name: 'Неделя до цели', hint: 'по сколько тратить до конца месяца', optional: true,
        waitsFor: (data, today) => Boolean(goalFor(today.slice(0, 7), data, workspaceCurrency(data), today)) },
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
      { id: 'balance', name: 'Итог', hint: 'пришло, ушло, осталось и цель', optional: true, resizable: true,
        waitsFor: (data) => (data.incomes ?? []).some((income) => countsInTotals(income) && !income.deletedAt) },
      // «Деньги» — про сегодня, а не про период: стоят первыми, а с «Итогом» (этап 01) — сразу за ним. Ждут, пока в
      // пространстве не появится первое место (08-places.md).
      { id: 'money', name: 'Деньги', hint: 'где сколько лежит', optional: true, resizable: true,
        waitsFor: (data) => (data.places ?? []).some((place) => !place.archivedAt) },
      { id: 'loans', name: 'Займы', hint: 'сколько дали и сколько взяли', optional: true, resizable: true,
        waitsFor: (data) => data.expenses.some(isLoan) || Boolean(data.incomes?.some(isLoan)) },
      { id: 'trend', name: 'Динамика', hint: 'график трат по дням', resizable: true },
      { id: 'pace', name: 'Темп', hint: 'сколько выйдет к концу недели или месяца', optional: true, resizable: true },
      { id: 'categories', name: 'Категории', hint: 'круг и список категорий', resizable: true },
      { id: 'top', name: 'Крупные траты', hint: 'пять самых больших трат за период', optional: true, resizable: true },
      { id: 'tags', name: 'Теги', hint: 'круг и список тегов', resizable: true },
      { id: 'weekdays', name: 'По дням недели', hint: 'в какие дни тратите больше, за месяц', resizable: true },
      { id: 'calendar', name: 'Календарь', hint: 'дни, окрашенные по сумме трат', optional: true, resizable: true },
      { id: 'incomes', name: 'Доходы', hint: 'откуда пришло, полгода по источникам', optional: true, resizable: true },
      { id: 'money-months', name: 'Деньги по месяцам', hint: 'как растёт всё вместе', optional: true, resizable: true },
      { id: 'year', name: 'Отложено за год', hint: 'сколько откладывали каждый месяц и цель', shownHint: '12 месяцев и цель', optional: true, resizable: true },
      { id: 'split', name: 'Обязательные и остальные', hint: 'сколько ушло на остальное и сколько можно дальше', shownHint: 'сколько можно дальше', optional: true, resizable: true },
    ],
  },
}

export const BLOCK_SCREENS = Object.keys(SCREENS) as BlockScreen[]

export const blockInfo = (screen: BlockScreen, id: string) => SCREENS[screen].blocks.find((block) => block.id === id)!

/** Экран — его каталог; тесты передают свой каталог вместо имени экрана. */
const catalogOf = (screen: BlockScreen | BlockCatalog): BlockCatalog => typeof screen === 'string' ? SCREENS[screen].blocks : screen

/**
 * `small` — какие карточки человек сделал маленькими; размер помнится и у убранной карточки. `undecided` — ждущие
 * блоки, видимость которых решают данные: такой стоит в `shown`, если ему есть что показать, иначе ждёт в `hidden`.
 * `saved` — раскладка, из которой собран экран: в ней места ждущих блоков, которые сейчас ждут, и всё, чего этот
 * клиент не знает; при сохранении это не теряется.
 */
export type Blocks = { catalog: BlockCatalog; shown: BlockInfo[]; hidden: BlockInfo[]; small: string[]; undecided: string[]; saved: BlockLayout }

const NONE: readonly string[] = Object.freeze([])
const NO_LAYOUT: BlockLayout = Object.freeze({ shown: [], hidden: [] }) as BlockLayout
/** Столько блоков сервер принимает в одном списке раскладки. */
const MAX_LAYOUT_BLOCKS = 24

/** Поставить блок на его место по умолчанию: сразу за ближайшим, кто стоит перед ним в каталоге. */
function placeAtDefault(catalog: BlockCatalog, list: BlockInfo[], block: BlockInfo) {
  const rank = catalog.indexOf(block)
  let at = 0
  list.forEach((item, index) => { if (catalog.indexOf(item) < rank) at = index + 1 })
  return [...list.slice(0, at), block, ...list.slice(at)]
}

/** Поставить ждущий блок на его место из раскладки: сразу за тем, кто стоял перед ним там и стоит на экране сейчас. */
function placeAtSaved(blocks: Blocks, block: BlockInfo) {
  let anchor = -1
  for (const id of blocks.saved.shown) {
    if (id === block.id) break
    const index = blocks.shown.findIndex((item) => item.id === id)
    if (index >= 0) anchor = index
  }
  return [...blocks.shown.slice(0, anchor + 1), block, ...blocks.shown.slice(anchor + 1)]
}

/** Ждущие блоки экрана, которым есть что показать в этом пространстве. Пустой ответ — всегда один и тот же массив. */
export function readyBlocks(screen: BlockScreen | BlockCatalog, data: WorkspaceBootstrap, today: string): readonly string[] {
  const ready = catalogOf(screen).filter((block) => block.waitsFor?.(data, today)).map((block) => block.id)
  return ready.length ? ready : NONE
}

/**
 * Блоки экрана у этого человека. Незнакомые имена пропускаются. Блок, о котором сохранённая раскладка ещё не знает
 * (появился в приложении позже), встаёт на своё место по умолчанию, а новый необязательный — ждёт среди убранных.
 * Ждущий блок, про который человек не решал (его нет в раскладке или он в `waiting`), стоит на экране, если он среди
 * готовых (`ready`): на своём месте из раскладки или, если места нет, на месте по умолчанию. Иначе он ждёт.
 * Неубираемый блок в списке убранных (раскладка другой версии приложения) всё равно стоит на экране.
 */
export function screenBlocks(screen: BlockScreen | BlockCatalog, saved?: BlockLayout, ready: readonly string[] = NONE): Blocks {
  const catalog = catalogOf(screen)
  const byId = new Map(catalog.map((block) => [block.id, block]))
  const waiting = new Set(saved?.waiting ?? [])
  const taken = new Set<string>()
  const pick = (ids: string[] = []) => ids.flatMap((id) => {
    const block = byId.get(id)
    if (!block || taken.has(id)) return []
    taken.add(id)
    return [block]
  })
  const undecided = new Set<string>()
  const parked = new Set<string>()
  let shown = pick(saved?.shown).filter((block) => {
    if (!block.waitsFor || !waiting.has(block.id)) return true
    undecided.add(block.id)
    if (ready.includes(block.id)) return true
    parked.add(block.id)
    return false
  })
  const hidden = pick(saved?.hidden).filter((block) => {
    if (!block.fixed) return true
    shown = placeAtDefault(catalog, shown, block)
    return false
  })
  for (const block of catalog) {
    if (parked.has(block.id)) { hidden.push(block); continue }
    if (taken.has(block.id)) continue
    if (block.waitsFor) undecided.add(block.id)
    if (block.waitsFor ? !ready.includes(block.id) : block.optional) hidden.push(block)
    else shown = placeAtDefault(catalog, shown, block)
  }
  const small = [...new Set(saved?.small ?? [])].filter((id) => byId.get(id)?.resizable)
  return { catalog, shown, hidden, small, undecided: catalog.filter((block) => undecided.has(block.id)).map((block) => block.id), saved: saved ?? NO_LAYOUT }
}

export const isShown = (blocks: Blocks, id: string) => blocks.shown.some((block) => block.id === id)

export const isSmall = (blocks: Blocks, id: string) => blocks.small.includes(id)

const decided = (blocks: Blocks, id: string) => blocks.undecided.includes(id) ? blocks.undecided.filter((item) => item !== id) : blocks.undecided

/** Убрать с экрана: первым в списке убранных. Ждущий блок с этих пор убран насовсем. Неубираемый остаётся на месте. */
export function hideBlock(blocks: Blocks, id: string): Blocks {
  const block = blocks.shown.find((item) => item.id === id)
  return block && !block.fixed
    ? { ...blocks, shown: blocks.shown.filter((item) => item !== block), hidden: [block, ...blocks.hidden], undecided: decided(blocks, id) }
    : blocks
}

/**
 * Вернуть на экран — на его место по умолчанию, рядом с теми, кто стоял там же. Ждущий блок, у которого есть место в
 * раскладке, встаёт на него. С этих пор он стоит насовсем, есть ему что показать или нет.
 */
export function showBlock(blocks: Blocks, id: string): Blocks {
  const block = blocks.hidden.find((item) => item.id === id)
  if (!block) return blocks
  const shown = blocks.undecided.includes(id) && blocks.saved.shown.includes(id) ? placeAtSaved(blocks, block) : placeAtDefault(blocks.catalog, blocks.shown, block)
  return { ...blocks, shown, hidden: blocks.hidden.filter((item) => item !== block), undecided: decided(blocks, id) }
}

export const toggleBlock = (blocks: Blocks, id: string) => isShown(blocks, id) ? hideBlock(blocks, id) : showBlock(blocks, id)

/** Размер карточки. У ждущей он запоминается, но видимость не решает. */
export const toggleSize = (blocks: Blocks, id: string): Blocks => ({
  ...blocks,
  small: isSmall(blocks, id) ? blocks.small.filter((item) => item !== id) : [...blocks.small, id],
})

/** Переставить блоки на экране. Место ждущего блока запоминается, но видимость он не получает. */
export function reorderBlocks(blocks: Blocks, ids: string[]): Blocks {
  const rank = new Map(ids.map((id, index) => [id, index]))
  const last = blocks.shown.length
  return { ...blocks, shown: [...blocks.shown].sort((left, right) => (rank.get(left.id) ?? last) - (rank.get(right.id) ?? last)) }
}

/**
 * Порядок списка для сохранения: блоки экрана как стоят, а то, чего на экране нет, но что надо помнить (ждущий блок,
 * которому здесь нечего показать, и незнакомые имена), — сразу за тем блоком, за которым оно стояло в раскладке.
 */
function mergeOrder(saved: readonly string[], onScreen: readonly string[], keep: (id: string) => boolean): string[] {
  const visible = new Set(onScreen)
  const after = new Map<string | null, string[]>()
  let anchor: string | null = null
  for (const id of saved) {
    if (visible.has(id)) { anchor = id; continue }
    if (keep(id)) after.set(anchor, [...(after.get(anchor) ?? []), id])
  }
  return [...(after.get(null) ?? []), ...onScreen.flatMap((id) => [id, ...(after.get(id) ?? [])])]
}

/** Список не длиннее, чем примет сервер: лишними считаются незнакомые имена, с конца. */
function fit(list: string[], unknown: (id: string) => boolean) {
  const result = [...list]
  for (let index = result.length - 1; result.length > MAX_LAYOUT_BLOCKS && index >= 0; index -= 1) if (unknown(result[index]!)) result.splice(index, 1)
  return result
}

/**
 * Раскладка для аккаунта. Ждущий блок, про который человек не решал, сохраняется с местом в `shown` и в `waiting`,
 * если у него есть место (стоит на экране или стоял в раскладке), а иначе не сохраняется вовсе. Незнакомые имена
 * остаются, где были, и среди стоящих, и среди убранных. Размер — только у блоков, которые есть в раскладке. Каждый
 * список не длиннее, чем примет сервер, и лишними в нём становятся незнакомые имена.
 */
export function toBlockLayout(blocks: Blocks): BlockLayout {
  const known = new Set(blocks.catalog.map((block) => block.id))
  const unknown = (id: string) => !known.has(id)
  const waits = (id: string) => blocks.undecided.includes(id)
  const savedWaiting = new Set(blocks.saved.waiting ?? [])
  const shown = fit(mergeOrder(blocks.saved.shown, blocks.shown.map((block) => block.id), (id) => unknown(id) || waits(id)), unknown)
  const hidden = fit(mergeOrder(blocks.saved.hidden, blocks.hidden.filter((block) => !waits(block.id)).map((block) => block.id), unknown), unknown)
  const waiting = shown.filter((id) => unknown(id) ? savedWaiting.has(id) : waits(id))
  const small = fit([...new Set([...blocks.small, ...(blocks.saved.small ?? []).filter(unknown)])].filter((id) => shown.includes(id) || hidden.includes(id)), unknown)
  return { shown, hidden, ...(small.length ? { small } : {}), ...(waiting.length ? { waiting } : {}) }
}

// Считаем весь пунктир в настройке экрана. Карточки, которые уже встали сами, в него не входят.
export function hiddenBlockCount(screen: BlockScreen, settings: AccountSettings | undefined, data: WorkspaceBootstrap, today: string) {
  return screenBlocks(screen, settings?.[SCREENS[screen].setting], readyBlocks(screen, data, today)).hidden.length
}
