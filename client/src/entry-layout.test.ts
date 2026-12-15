import { describe, expect, it } from 'vitest'
import { entryGeometry, entryLayouts } from './entry-layout'

const all = ['week', 'today', 'usual', 'tags', 'keypad', 'tiles', 'note']
const base = ['keypad', 'tiles', 'note', 'tags']
const keyHeight = ({ keypad, padding, gap, shortPad }: ReturnType<typeof entryGeometry>) => {
  const rows = shortPad ? 3 : 4
  return (keypad - 2 * padding - (rows - 1) * gap) / rows
}

describe('Общая клавиатура расхода и дохода', () => {
  it('на высокой странице оставляет клавиши по 59 и 52 с одной и тремя строками', () => {
    const measure = (ids: string[]) => entryGeometry(430, 786, entryLayouts(ids, true), 5, 2)
    expect(keyHeight(measure(['week', ...base]))).toBe(59)
    expect(keyHeight(measure(all))).toBe(52)
    expect(measure(base).keypad).toBeGreaterThan(measure(['today', 'usual', ...base]).keypad)
  })

  it('учитывает чипы дохода и плитки обоих видов, даже когда теги уехали над цифрами', () => {
    const normal = entryGeometry(375, 521, entryLayouts(base, true), 3, 6)
    expect(normal.before).toBe(44)
    expect(normal.after).toBe((normal.tile + 6) * 2 + normal.extra)
    const moved = entryGeometry(375, 521, entryLayouts(['tiles', 'tags', 'keypad', 'note'], true), 3, 6)
    expect(moved.before).toBe(44 + (moved.tile + 6) * 2)
    expect(moved.after).toBe(moved.extra)
    expect(moved.head + moved.above).not.toBe(normal.head + normal.above)
  })

  it('сначала уменьшает поля, затем отдаёт прокрутке только ряды по сторонам клавиатуры', () => {
    const layouts = entryLayouts(all, true)
    const large = entryGeometry(375, 786, layouts, 4, 2)
    const snug = entryGeometry(375, 670, layouts, 4, 2)
    expect(snug.head).toBeLessThan(large.head)
    expect(keyHeight(snug)).toBe(keyHeight(large))
    expect(keyHeight(entryGeometry(375, 648, layouts, 4, 2))).toBe(keyHeight(snug))
    const low = entryGeometry(320, 422, layouts, 4, 2)
    expect(keyHeight(low)).toBe(44)
    expect(low.above).toBeLessThan(low.before)
    expect(low.below).toBeLessThan(low.after)
  })

  it.each([
    [375, 667, 46], // Крупный текст, обычная подсказка
    [375, 667, 62], // Крупный текст, цель не выйдет, ввод в EUR
    [320, 568, 54], // Та же подсказка с обычным текстом
    [320, 568, 62.5],
    [320, 546, 62],
    [667, 375, 62],
    [568, 320, 108],
  ])('на %i×%i оставляет неделе все %f px до или после цифр', (width, height, measured) => {
    for (const ids of [['week', ...base], all, ['tags', 'tiles', 'keypad', 'week', 'today', 'usual', 'note']]) {
      // Шапка и капсула с полями занимают 146 px.
      const box = entryGeometry(width, height - 146, entryLayouts(ids, true), 5, 2, measured)
      const above = ids.indexOf('week') < ids.indexOf('keypad')
      if (height === 320) expect(box.weekColumn).toBe(above ? 'above' : 'below')
      else expect(box.weekColumn).toBeNull()
      const visible = box.weekColumn ? box.keypad : above ? box.above : box.below
      expect(visible).toBeGreaterThanOrEqual(Math.ceil(measured))
      expect(above ? box.below : box.above).toBeGreaterThan(0)
      expect(keyHeight(box)).toBeGreaterThanOrEqual(44)
      expect(box.head + box.above + box.below + box.save + (box.side ? 0 : box.keypad)).toBe(height - 146)
    }
  })

  it.each([base, all, ['tiles', 'note', 'keypad', 'week', 'today', 'tags', 'usual'], ['tiles', 'keypad']].map(ids => [ids]))(
    'при смене высоты страницы и повороте цифры и кнопка остаются в границах, порядок %j', (ids) => {
      const layouts = entryLayouts(ids, true)
      for (const [width, height] of [[430, 786], [430, 593], [414, 590], [375, 521], [320, 422], [667, 229], [568, 174]]) {
        const box = entryGeometry(width, height, layouts, 5, 2)
        expect(box.side).toBe(width > height)
        expect(keyHeight(box)).toBeGreaterThanOrEqual(44)
        expect(box.head + box.above + box.below + box.save + (box.side ? 0 : box.keypad)).toBe(height)
        expect(box.save).toBeGreaterThanOrEqual(44)
        if (box.before) expect(box.above).toBeGreaterThan(0)
        if (box.after) expect(box.below).toBeGreaterThan(0)
      }
    })
})
