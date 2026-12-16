// После demo. Для прямого сравнения с таким же стендом main добавьте --main-port=N.
// node client/e2e/gw-entry-actions.mjs --port=4618 --shots=/tmp/gw-entry-actions
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { guard, pinClock, pinLocalState, SHOTS } from './common.mjs'
import { gwStand, openGwStand } from './gw-stand.mjs'

guard(180_000, 'gw-entry-actions')
const { values } = parseArgs({ options: {
  port: { type: 'string', default: '4618' }, 'main-port': { type: 'string' },
  shots: { type: 'string', default: join(SHOTS, 'gw-entry-actions') },
} })
const stand = await gwStand(values.port)
const main = values['main-port'] && await gwStand(values['main-port'])
const viewport = { width: 390, height: 844 }
const live = '.entry-card:not(.aside)'
mkdirSync(values.shots, { recursive: true })

function near(actual, expected, label) {
  assert.ok(Math.abs(actual - expected) <= 1, `${label} — ${actual}, ожидалось ${expected} ± 1 px`)
}

// Как в touchDrag, но палец остаётся на месте до конца замера и снимка, сколько бы ни занял WebKit.
async function touch(area, type, x) {
  await area.evaluate((node, { type, x }) => {
    const box = node.getBoundingClientRect()
    const y = Math.round(box.top + box.height / 2)
    const point = document.createTouch ? document.createTouch(window, node, 1, x, y, x, y, x, y)
      : new Touch({ identifier: 1, target: node, clientX: x, clientY: y, pageX: x, pageY: y, screenX: x, screenY: y })
    const list = (...points) => document.createTouchList ? document.createTouchList(...points) : points
    const changedTouches = list(point)
    const touches = type === 'touchend' ? list() : changedTouches
    node.dispatchEvent(new TouchEvent(type, { touches, targetTouches: touches, changedTouches, bubbles: true, cancelable: true }))
  }, { type, x })
}

function measure(entry, selector, onMain = false) {
  return entry.evaluate((root, { selector, onMain }) => {
    const card = root.querySelector(selector)
    const box = (node) => {
      const { left, top, width, height } = node.getBoundingClientRect()
      return { x: left + width / 2, y: top + height / 2, width, height }
    }
    const title = box(card.querySelector('.eyebrow'))
    const saved = !!card.querySelector('.topline-edit')
    const actions = (onMain ? root : card).querySelector('.entry-actions')
    const result = { title, saved, date: box(card.querySelector('.date-chip span')), amount: box(card.querySelector('.amount-value')) }
    if (!actions) return result
    const add = actions.querySelector('.entry-new')
    const remove = actions.querySelector('.entry-delete')
    return {
      ...result, add: box(add), remove: box(remove), inert: !!actions.closest('[inert]'),
      opacity: [actions, add, remove].map((node) => Number(getComputedStyle(node).opacity)),
      hit: [add, remove].every((button) => button.contains(document.elementFromPoint(box(button).x, box(button).y))),
    }
  }, { selector, onMain })
}

function checkMotion(before, half, dx) {
  const shift = half.title.x - before.title.x
  near(shift, dx, 'Сдвиг заголовка')
  assert.equal(half.saved, before.saved)
  if (!before.saved) {
    assert.ok(!before.add && !half.add, 'На черновике нет кнопок записи')
    return
  }
  assert.equal(half.inert, true, 'Во время свайпа кнопки недоступны')
  assert.deepEqual(half.opacity, [1, 1, 1])
  for (const key of ['add', 'remove']) {
    near(half[key].x - before[key].x, shift, `Сдвиг центра ${key} вместе с заголовком`)
    near(half[key].y, before[key].y, `Высота центра ${key}`)
  }
}

async function swipe(page, direction, shot) {
  const entry = page.locator('.entry-view')
  const area = entry.locator('.swipe-area')
  const preview = entry.locator('.entry-lower-preview')
  const neighbour = `.entry-card.aside.${direction}`
  const cards = [live, neighbour]
  const read = () => Promise.all(cards.map((selector) => measure(entry, selector)))
  const before = shot && await read()
  const width = await entry.locator('.entry-track').evaluate((track) => track.clientWidth)
  assert.equal(width, viewport.width)
  const dx = (direction === 'older' ? 1 : -1) * (width + 18) / 2
  const start = dx > 0 ? 80 : 310
  await touch(area, 'touchstart', start)
  await touch(area, 'touchmove', start + dx)
  await preview.waitFor({ state: 'attached' })
  if (shot) {
    const half = await read()
    await page.screenshot({ path: join(values.shots, `${shot}.png`), scale: 'css' })
    cards.forEach((_, i) => checkMotion(before[i], half[i], dx))
  }
  await touch(area, 'touchend', start + dx)
  await preview.waitFor({ state: 'detached' })
}

async function checkRest(entry, current, reference) {
  assert.equal(current.inert, false)
  assert.equal(current.hit, true, 'Центры обеих кнопок принимают касание')
  assert.deepEqual(current.opacity, [1, 1, 1])
  // Геометрия main (b4dca91). Отступы считаются от всей .entry-view, даже если кнопки внутри карточки.
  const { right, top } = await entry.evaluate((node) => {
    const box = node.getBoundingClientRect()
    return { right: box.right - 20, top: box.top + (node.dataset.density === 'tight' ? 0 : 19) }
  })
  near(current.remove.x, right - 22, 'Корзина в покое')
  near(current.add.x, right - 44 - 7 - current.add.width / 2, '«Новый» в покое')
  for (const button of [current.add, current.remove]) {
    near(button.y, top + 22, 'Центр кнопки в покое')
    assert.ok(button.width >= 44 && button.height === 44)
  }
  if (reference) {
    for (const key of ['title', 'date', 'amount', 'add', 'remove']) {
      for (const prop of ['x', 'y', 'width', 'height']) near(current[key][prop], reference[key][prop], `${key}.${prop} на main`)
    }
  }
}

async function scenario(server, theme, reference) {
  const onMain = server === main
  const { page, close } = await openGwStand({ stand: server, engine: 'webkit', viewport, theme, setup: async (context) => {
    await pinClock(context)
    await pinLocalState(context)
  } })
  const rest = {}
  try {
    const entry = page.locator('.page-slot[aria-hidden="false"] .entry-view')
    const card = entry.locator(live)
    await card.locator('.kind-switch').waitFor()
    await page.evaluate(() => document.fonts.ready.then(() => true))
    for (const [kind, label] of [['expense', 'расход'], ['income', 'доход']]) {
      const radio = card.locator(`[data-kind="${kind}"]`)
      await radio.tap()
      assert.equal(await radio.getAttribute('aria-checked'), 'true')
      await entry.locator('.aside.older .topline-edit').waitFor({ state: 'attached' })
      const name = `${theme}-${kind}`
      await swipe(page, 'older', !onMain && `${name}-from-draft`)
      await card.locator('.topline-edit').waitFor()
      rest[kind] = await measure(entry, live, onMain)
      if (!onMain) {
        await checkRest(entry, rest[kind], reference?.[kind])
        await swipe(page, 'older', `${name}-older`)
        await swipe(page, 'newer', `${name}-newer`)
        await checkRest(entry, await measure(entry, live), rest[kind])
        assert.equal(await entry.getByRole('button', { name: `Удалить ${label}`, exact: true }).count(), 1)
      }
      await entry.getByRole('button', { name: `Новый ${label}`, exact: true }).tap()
      await card.locator('.kind-switch').waitFor()
      await entry.locator('.entry-lower-preview').waitFor({ state: 'detached' })
      assert.equal(await card.locator('.entry-actions').count(), 0)
      console.log(`✓ ${name} ${onMain ? 'main' : 'свайп и покой'}`)
    }
    return rest
  } finally { await close() }
}

for (const theme of ['light', 'dark']) {
  const reference = main && await scenario(main, theme)
  await scenario(stand, theme, reference)
}
