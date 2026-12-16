// Клавиатура и «Сохранить» всегда на месте. Блоки до и после клавиатуры
// сохраняют порядок человека, включая раздельные ряды тегов и заметки.
export type EntryUnit = { key: string; ids: string[] }

export function entryUnits(ids: string[]) {
  const before: EntryUnit[] = []
  const after: EntryUnit[] = []
  let rows = before
  for (const id of ids) {
    if (id === 'keypad') {
      rows = after
      continue
    }
    const last = rows.at(-1)
    const extra = id === 'note' || id === 'tags'
    if (extra && last?.key.startsWith('extras-')) {
      last.ids.push(id)
      last.key = 'extras'
    } else rows.push({ key: extra ? `extras-${id}` : id, ids: [id] })
  }
  return { before, after }
}

export function entryLayouts(ids: string[], incomeChips: boolean) {
  const shared = ids.filter((id) => id === 'keypad' || id === 'tiles' || id === 'note' || id === 'extras-return')
  return {
    expense: entryUnits(ids),
    income: entryUnits(incomeChips ? ['usual', ...shared] : shared),
  }
}

// Размеры в точках вместе с полями. Сначала отдаём поля и уменьшаем
// сумму, затем — высоту клавиш. Последними сжимаются области прокрутки.
const sizes = [
  { density: 'full', head: 174, save: 70, weekGap: 4, today: 26, usual: 44, extra: 40, tile: 67, gap: 6, padding: 6 },
  { density: 'snug', head: 132, save: 54, weekGap: 0, today: 20, usual: 44, extra: 34, tile: 54, gap: 6, padding: 6 },
  { density: 'tight', head: 96, save: 48, weekGap: 0, today: 20, usual: 44, extra: 34, tile: 48, gap: 4, padding: 3 },
]

export function entryGeometry(width: number, height: number, layouts: ReturnType<typeof entryLayouts>,
  expenseTiles: number, incomeTiles: number, measuredWeek = 0) {
  const side = height < 410 && width >= 500
  const columns = Math.max(4, Math.floor(((side ? width / 2 : width) - 26) / 82))
  const { expense, income } = layouts
  const blocks = [...expense.before, ...expense.after].map((unit) => unit.key)
  const week = blocks.includes('week')
  // Измеряем кнопку без внешнего поля. До первого замера действует min-height из CSS.
  const weekHeight = week ? Math.max(44, Math.ceil(measuredWeek)) : 0
  const keyHeight = blocks.includes('today') && blocks.includes('usual') ? 52 : 59
  const preferred = week ? 4 * keyHeight + 30 : 236

  function measure(size: typeof sizes[number]) {
    function rows(units: EntryUnit[], tiles: number) {
      return units.reduce((sum, { key }) => {
        if (key === 'tiles') return sum + Math.ceil(tiles / columns) * (size.tile + 6)
        if (key === 'week') return sum + weekHeight + size.weekGap
        if (key === 'today' || key === 'usual') return sum + size[key]
        return sum + size.extra
      }, 0)
    }
    const before = Math.max(rows(expense.before, expenseTiles), rows(income.before, incomeTiles))
    const after = Math.max(rows(expense.after, expenseTiles), rows(income.after, incomeTiles))
    const free = height - size.head - size.save
    return { ...size, before, after, free, available: free - before - after }
  }
  const roomy = measure(sizes[0]!)
  const compact = measure(sizes[1]!)
  const size = !side && roomy.available >= preferred ? roomy
    : !side && compact.available >= preferred ? compact : measure(sizes[2]!)
  const { available, before, after, free, gap, padding } = size
  // У четырёх рядов цифр есть нижний предел. Если с ним сама неделя
  // заняла бы весь остаток, используем ту же раскладку, что на низком экране.
  const fourRows = 4 * 44 + 3 * gap + 2 * padding
  const shortPad = side ? height < fourRows : height < 400 || (week && free - fourRows <= weekHeight)
  const keyRows = shortPad ? 3 : 4
  const gutters = (keyRows - 1) * gap + 2 * padding
  const minimum = keyRows * 44 + gutters
  // Без недели, как прежде, лишнюю высоту делят клавиатура и область суммы.
  const target = week ? keyHeight * keyRows + gutters : Math.min(382, Math.floor((available + preferred) / 2))
  const keypad = side ? height : Math.max(minimum, Math.min(target, available))
  const space = Math.max(0, free - (side ? 0 : keypad))
  // При нехватке места оставляем хотя бы по одной доступной строке с обеих
  // сторон, даже если человек перенёс много плиток на одну сторону.
  const floor = Math.min(44, Math.floor(space / 2))
  let below = before + after <= space ? after : Math.min(after, space - Math.min(floor, before),
    Math.max(floor, space - before, Math.round(space * after / (before + after))))
  // При тесной раскладке сначала отдаём место неделе, даже когда она выше
  // половины свободной области. Остальные ряды доступны прокруткой.
  const weekAbove = expense.before.some(({ key }) => key === 'week')
  // На 568×320 между суммой и кнопкой всего 30 px. Только в таком
  // случае отдаём группе с неделей отдельную колонку на всю высоту.
  const weekColumn = side && week && space <= weekHeight ? (weekAbove ? 'above' : 'below') : null
  if (week && !weekColumn) {
    const reserved = Math.min(space, weekHeight)
    below = weekAbove ? Math.min(below, space - reserved) : Math.max(below, reserved)
  }
  return { ...size, side, shortPad, columns, keypad, below, above: space - below, weekColumn }
}
