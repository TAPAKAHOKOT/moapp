// Этап 16, WebKit с касанием, 430×932. Запуск после demo:
// node client/e2e/gw-chart-numbers.mjs --port=4616 --shots=/tmp/gw-16
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { goTab, patchSettings, pinLocalState, SHOTS, touchDrag } from './common.mjs'
import { gwStand, openGwStand } from './gw-stand.mjs'
import { api, parseArgs } from './perf/common.mjs'

const { flags } = parseArgs(process.argv.slice(2))
const stand = await gwStand(flags.port ?? 4616)
const shots = flags.shots ?? join(SHOTS, 'gw-16')
mkdirSync(shots, { recursive: true })
const request = (method, path, body) => api(stand.port, method, `/api/workspaces/${stand.workspaceId}${path}`, body)
const saved = (await api(stand.port, 'GET', '/api/session')).settings ?? {}
const { categories, settings, defaultAnalyticsCurrency } = await request('GET', '/bootstrap')
const currency = settings?.analyticsCurrency ?? defaultAnalyticsCurrency
const charts = { trend: 'Динамика', weekdays: 'По дням недели', categories: 'Категории', tags: 'Теги', calendar: 'Календарь' }
const weekdays = ['Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье']
const cardFor = (page, id) => page.locator('.analytics-cards .chart-card').filter({ has: page.getByRole('heading', { name: charts[id], exact: true }) })
const plain = (text) => text.replace(/\s/g, ' ')
const value = (text) => Number(text.replace(/[^\d,]/g, '').replace(',', '.'))
const table = (card) => card.locator('tbody tr').evaluateAll((rows) => rows.map((row) => [...row.cells].map((cell) => cell.textContent)))
const center = (box) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 })

async function aim(page, card, id, tag) {
  const day = id === 'calendar'
  const target = day ? card.locator('.calendar-heat button.hot').first() : card.locator('canvas')
  await target.evaluate((node) => node.scrollIntoView({ block: 'center', inline: 'nearest' }))
  await page.waitForTimeout(400)
  const box = await target.boundingBox()
  const point = center(box)
  if (day) return point
  if (id === 'trend') return { x: box.x + box.width * .8, y: point.y }
  if (id === 'weekdays') {
    // Середина самого высокого столбика, в том числе у карточки без шкалы.
    return target.evaluate((canvas) => {
      const { width, height } = canvas
      const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data
      const rect = canvas.getBoundingClientRect()
      let best = { height: 0 }
      for (let x = 0; x < width; x += 2) {
        let top = height, bottom = 0
        for (let y = 0; y < height; y++) {
          const i = (y * width + x) * 4
          const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2]
          if (pixels[i + 3] > 180 && Math.max(r, g, b) - Math.min(r, g, b) > 12) {
            top = Math.min(top, y)
            bottom = y
          }
        }
        if (bottom - top > best.height) best = { x, y: (top + bottom) / 2, height: bottom - top }
      }
      if (!best.height) throw new Error('Не нашли столбик')
      return { x: rect.left + best.x * rect.width / width, y: rect.top + best.y * rect.height / height }
    })
  }
  // Дуги идут в порядке таблицы от верха по часовой стрелке.
  const rows = await table(card)
  const amounts = rows.map(([, amount]) => value(amount))
  const index = id === 'tags' ? rows.findIndex(([name]) => name === '#' + tag) : amounts.indexOf(Math.max(...amounts))
  assert.ok(index >= 0, 'временный тег есть на графике')
  const sum = (items) => items.reduce((a, b) => a + b, 0)
  const angle = 2 * Math.PI * (sum(amounts.slice(0, index)) + amounts[index] / 2) / sum(amounts)
  const radius = box.width * .43
  return { x: point.x + Math.sin(angle) * radius, y: point.y - Math.cos(angle) * radius }
}

// По радиусу проверяем и середину дуги, и оба края, где раньше появлялся второй контур.
function checkRing(before, after, rows, index) {
  const decode = (url) => PNG.sync.read(Buffer.from(url.split(',')[1], 'base64'))
  const { data, width, height } = decode(before)
  const next = decode(after).data
  const amounts = rows.map(([, amount]) => value(amount))
  const total = amounts.reduce((sum, amount) => sum + amount, 0)
  let start = 0
  const seen = new Set()
  for (const [i, amount] of amounts.entries()) {
    const angle = 2 * Math.PI * (start + amount / 2) / total
    start += amount
    for (let r = Math.floor(width / 3); r < width / 2; r++) {
      const x = Math.floor(width / 2 + r * Math.sin(angle))
      const y = Math.floor(height / 2 - r * Math.cos(angle))
      const p = (y * width + x) * 4
      const alpha = data[p + 3]
      assert.ok(Math.abs(next[p + 3] - alpha * (i === index ? 1 : .35)) <= 3,
        `Дуга ${i}: изменилась граница или неверная прозрачность`)
      if (alpha < 250) continue
      seen.add(i)
      for (let c = 0; c < 3; c++) {
        assert.ok(Math.abs(next[p + c] - data[p + c]) <= 4, `Дуга ${i}: цвет изменился или появилась обводка`)
      }
    }
  }
  assert.ok(seen.has(index) && seen.size > 1, 'проверены выбранная и приглушённые дуги')
}

async function checkBar(card, index, point) {
  const frame = await card.locator('.chart-selection').boundingBox()
  const canvas = card.locator('canvas')
  if (await card.locator('.mini-chart').count()) {
    // В маленькой карточке нет шкалы слева, семь дней занимают весь холст.
    const box = await canvas.boundingBox()
    const step = box.width / weekdays.length
    const left = box.x + index * step
    assert.ok(frame.x >= left - .5 && frame.x + frame.width <= left + step + .5,
      'рамка выбранного дня не заходит на соседние столбики')
    return
  }
  const gaps = await canvas.evaluate((node, { frame, point }) => {
    const box = node.getBoundingClientRect()
    const scale = node.width / box.width
    const y = Math.floor((point.y - box.y) * scale)
    const row = node.getContext('2d').getImageData(0, y, node.width, 1).data
    let left = Math.floor((frame.x + frame.width / 2 - box.x) * scale)
    let right = left
    while (row[4 * (left - 1) + 3] > 180) left--
    while (row[4 * right + 3] > 180) right++
    return [box.x + left / scale - frame.x, frame.x + frame.width - box.x - right / scale]
  }, { frame, point })
  assert.ok(gaps.every((gap) => gap >= 7 && gap <= 9), `у большого столбика по бокам около 8 px: ${gaps}`)
}

async function checkChart(page, id, tag, prefix) {
  const card = cardFor(page, id)
  const point = await aim(page, card, id, tag)
  const popup = card.locator('.chart-numbers')
  const tap = () => page.touchscreen.tap(point.x, point.y)
  const height = (await card.boundingBox()).height
  const circle = id === 'categories' || id === 'tags'
  const pixels = () => card.locator('canvas').evaluate((canvas) => canvas.toDataURL())
  const before = circle && await pixels()
  await tap()
  await popup.waitFor()
  const title = plain(await popup.locator(':scope > b').textContent())
  const amount = plain(await popup.locator('div b').first().textContent())
  const box = await popup.boundingBox()
  const nav = await page.locator('.bottom-nav').boundingBox()
  const header = await page.locator('.workspace-header').boundingBox()
  assert.ok(box.x >= 0 && box.x + box.width <= 430 && box.y >= header.y + header.height && box.y + box.height <= nav.y,
    `${id}: плашка за краем, под шапкой или под вкладками: ${JSON.stringify(box)}`)
  if (prefix.endsWith('-small')) {
    const graph = await card.locator('.mini-chart, .calendar-heat, .calendar-year').first().boundingBox()
    if (graph.y >= header.y + header.height + box.height + 14 || graph.y + graph.height + box.height + 20 <= nav.y) {
      assert.ok(box.y + box.height <= graph.y || box.y >= graph.y + graph.height, 'плашка оставляет график открытым')
    }
  }
  assert.equal((await card.boundingBox()).height, height, 'высота при выборе')
  const rows = await table(id === 'calendar' ? cardFor(page, 'trend') : card)
  if (circle || id === 'trend') assert.equal(await card.locator('.chart-selection').count(), 0, 'нет рамки выбора')
  if (circle) {
    if (id === 'tags') assert.equal(title, '#' + tag)
    const index = rows.findIndex(([name]) => name === title)
    assert.ok(index >= 0)
    checkRing(before, await pixels(), rows, index)
    assert.equal(value(amount), value(rows[index][1]))
    assert.equal(await popup.locator('div b').last().textContent(), await card.locator('.legend-row small').nth(index).textContent())
    assert.equal(await card.locator('.legend-row[aria-expanded="true"]').count(), 0)
  } else {
    const index = id === 'weekdays' ? weekdays.indexOf(title) : parseInt(title, 10) - 1
    assert.ok(rows[index], `нет такого дня: ${title}`)
    assert.equal(value(amount), value(rows[index][1]))
    if (id === 'calendar') assert.equal(plain(await card.locator('[aria-pressed=true]').getAttribute('aria-label')), title)
    else if (id === 'weekdays') await checkBar(card, index, point)
    else {
      const marked = await card.locator('.chart-day').evaluate((node) => {
        const line = getComputedStyle(node)
        const dot = getComputedStyle(node, '::before')
        const card = getComputedStyle(node.closest('.chart-card'))
        return line.width === '1px' && line.boxShadow === 'none' && line.borderLeftWidth === '0px'
          && line.outlineStyle === 'none' && parseFloat(dot.width) > 8 && dot.backgroundColor === line.color
          && dot.boxShadow.includes(card.backgroundColor)
      })
      assert.ok(marked, 'крупная точка с кольцом цвета карточки и тонкая линия без обводки')
    }
  }
  assert.ok(amount.includes(new Intl.NumberFormat('ru-RU', { style: 'currency', currency }).formatToParts(1).find((part) => part.type === 'currency').value))
  await page.screenshot({ path: join(shots, `${prefix}-${id}.png`), scale: 'css' })
  await tap()
  await popup.waitFor({ state: 'detached' })
  if (circle) assert.ok(await pixels() === before, 'повторное касание сняло подсветку')
  else assert.equal(await card.locator('.chart-day, .chart-selection, [aria-pressed=true]').count(), 0)
  await tap()
  await popup.waitFor()
  await card.locator('h2').tap()
  await popup.waitFor({ state: 'detached' })
  assert.equal((await card.boundingBox()).height, height, 'высота после закрытия')
  if (id === 'trend' || id === 'weekdays') {
    const canvas = await card.locator('canvas').boundingBox()
    const bottom = canvas.y + canvas.height - 2
    await page.touchscreen.tap(point.x, bottom)
    assert.equal(plain(await popup.locator(':scope > b').textContent()), title, 'в ряду подписей выбран тот же день')
    await page.touchscreen.tap(point.x, bottom)
    await popup.waitFor({ state: 'detached' })
    await page.touchscreen.tap(canvas.x + 2, center(canvas).y)
    const first = await popup.locator(':scope > b').textContent()
    assert.ok(id === 'trend' ? parseInt(first, 10) === 1 : first === weekdays[0], 'у левого края выбран первый день')
    await page.touchscreen.tap(canvas.x + 2, bottom)
    await popup.waitFor({ state: 'detached' })
  }
  console.log(prefix, charts[id], title, amount)
}

// Если видна только верхняя строка календаря, у плашки нет места под выбранным днём.
async function nearTabs(page) {
  const card = cardFor(page, 'calendar')
  const day = card.locator('.calendar-heat button').first()
  const nav = await page.locator('.bottom-nav').boundingBox()
  await day.evaluate((node, y) => {
    const rect = node.getBoundingClientRect()
    node.closest('.page-slot').scrollTop += rect.top + rect.height / 2 - y
  }, nav.y - 24)
  await page.waitForTimeout(200)
  const point = center(await day.boundingBox())
  assert.ok(Math.abs(point.y - (nav.y - 24)) < 2, 'день у верхнего края капсулы')
  await page.touchscreen.tap(point.x, point.y)
  const popup = card.locator('.chart-numbers')
  await popup.waitFor()
  const box = await popup.boundingBox()
  assert.ok(box.y + box.height < nav.y, 'плашка над вкладками')
  await page.touchscreen.tap(point.x, point.y)
  await popup.waitFor({ state: 'detached' })
}

// В мобильном WebKit Playwright посылает настоящий tap, но не pan. Сам touchDrag не двигает
// нативную ленту. Проверяем touch-action и отмену событий, затем воспроизводим смещение браузера.
async function pan(page, point, dx, dy) {
  await page.evaluate(({ point, dx }) => {
    const target = document.elementFromPoint(point.x, point.y)
    if (!target.matches('canvas, .calendar-heat button')) throw new Error('Жест попал мимо графика')
    const slot = target.closest('.page-slot')
    const scroller = dx ? slot.closest('.pager') : slot
    const style = getComputedStyle(scroller)
    if (!['auto', 'scroll'].includes(dx ? style.overflowX : style.overflowY)) throw new Error('Прокрутка выключена')
    for (let el = target; el; el = el.parentElement) {
      const action = getComputedStyle(el).touchAction
      if (action === 'none' || action === (dx ? 'pan-y' : 'pan-x')) throw new Error('Жест запрещён: ' + action)
      if (el === scroller) break
    }
    const events = []
    const record = (event) => events.push(event)
    for (const type of ['touchstart', 'touchmove', 'touchend']) target.addEventListener(type, record, true)
    window.finishPan = () => {
      for (const type of ['touchstart', 'touchmove', 'touchend']) target.removeEventListener(type, record, true)
      if (!events.some((event) => event.type === 'touchmove') || events.some((event) => event.defaultPrevented)) throw new Error('График перехватил жест')
      if (target.closest('.chart-card').querySelector('.chart-numbers')) throw new Error('На свайпе появилась плашка')
      const first = events[0].touches[0], last = events.at(-1).changedTouches[0]
      scroller.scrollBy(first.clientX - last.clientX, first.clientY - last.clientY)
    }
  }, { point, dx })
  await touchDrag(page, null, point, { x: point.x + dx, y: point.y + dy })
  await page.evaluate(() => { window.finishPan(); delete window.finishPan })
}

async function holdCard(page, id) {
  const point = await aim(page, cardFor(page, id), id)
  // В режиме настройки карточка исчезает. Проверяем и время до открытия настройки.
  const watch = await page.evaluateHandle(({ x, y, id }) => {
    const target = document.elementFromPoint(x, y)
    if (!target.matches(id === 'trend' ? 'canvas' : '.calendar-heat button')) throw new Error('Удержание мимо графика')
    const card = target.closest('.chart-card')
    let selected = false
    const observer = new MutationObserver(() => { if (card.querySelector('.chart-numbers')) selected = true })
    observer.observe(card, { childList: true, subtree: true })
    return () => { observer.disconnect(); return selected }
  }, { ...point, id })
  await touchDrag(page, null, point, point, { steps: 1, holdMs: 650 })
  // touchDrag не посылает клик при отпускании пальца. Приложение должно его погасить.
  const cancelled = await page.evaluate(({ x, y }) => !document.elementFromPoint(x, y).dispatchEvent(
    new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y })), point)
  assert.ok(cancelled, 'клик после удержания погашен')
  await page.locator('.analytics.arranging .edit-cards').waitFor()
  assert.equal(await watch.evaluate((finish) => finish()), false, 'при удержании не было выбора')
  await watch.dispose()
  await page.locator('.screen-edit-done').click()
  await page.locator('.analytics-cards').waitFor()
  assert.equal(await page.locator('.analytics .chart-numbers, .analytics .chart-day, .analytics .chart-selection').count(), 0)
}

async function gestures(page, small) {
  const trend = cardFor(page, 'trend')
  const slot = page.locator('.page-slot:has(.analytics-cards)')
  const top = () => slot.evaluate((node) => node.scrollTop)
  const start = await aim(page, trend, 'trend')
  const before = await top()
  await pan(page, start, 0, -90)
  assert.ok(await top() > before, 'страница прокрутилась')
  assert.equal(await page.locator('.analytics-cards .chart-numbers').count(), 0)
  const from = await aim(page, cardFor(page, 'weekdays'), 'weekdays')
  await pan(page, from, from.x > 215 ? -240 : 240, 0)
  await page.locator('.bottom-nav button[aria-current="page"]', { hasText: from.x > 215 ? 'Настройки' : 'История' }).waitFor()
  await goTab(page, 'Аналитика')
  await holdCard(page, 'trend')
  await holdCard(page, 'calendar')
  console.log(small ? 'Маленькие' : 'Большие', '— прокрутка, свайп и удержание прошли')
}

async function checkTheme(theme, tag) {
  const { page, close } = await openGwStand({ stand, theme, setup: pinLocalState })
  try {
    for (const small of [false, true]) {
      const ids = Object.keys(charts)
      const shown = ['balance', 'money', ...ids, 'top', 'pace']
      await patchSettings(page, { analyticsPeriod: 'month', analyticsBlocks: { shown, hidden: [], small: small ? ids : [] } })
      await page.reload()
      await page.waitForSelector('.app-shell .bottom-nav')
      await goTab(page, 'Аналитика')
      await page.locator('.analytics-period button.selected', { hasText: 'Месяц' }).waitFor()
      await page.locator('.analytics-cards canvas').first().waitFor()
      for (const id of ids) {
        const card = cardFor(page, id)
        await card.waitFor()
        assert.equal(await card.evaluate((node) => node.classList.contains('small')), small)
        if (small && ['categories', 'tags'].includes(id)) {
          await card.locator('.mini-list').waitFor()
          assert.equal(await card.locator('canvas').count(), 0)
        } else await checkChart(page, id, tag, `${theme}-${small ? 'small' : 'big'}`)
      }
      await nearTabs(page)
      await gestures(page, small)
    }
  } finally { await close() }
}

const tag = await request('POST', '/tags', { id: randomUUID(), name: 'проба-' + randomUUID().slice(0, 5) })
let expense
try {
  expense = await request('POST', '/expenses', {
    id: randomUUID(), amountMinor: 2_345_678, currency, categoryId: categories.find((c) => !c.archivedAt).id,
    occurredAt: new Date().toISOString(), tagIds: [tag.id],
  })
  for (const theme of ['light', 'dark']) await checkTheme(theme, tag.name)
} finally {
  const { analyticsPeriod = null, analyticsBlocks = null, theme = null } = saved
  try {
    if (expense) await request('DELETE', '/expenses/' + expense.id, { version: expense.version })
  } finally {
    try { await request('DELETE', '/tags/' + tag.id, { version: tag.version }) }
    finally { await api(stand.port, 'PATCH', '/api/me/settings', { settings: { analyticsPeriod, analyticsBlocks, theme } }) }
  }
}
console.log('gw-chart-numbers: ok —', shots)
