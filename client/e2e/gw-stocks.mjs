// После stand.mjs demo. Два телефона WebKit 430×932, у Саши светлая тема, у Жени тёмная.
// node client/e2e/gw-stocks.mjs --port=4610 --shots=/tmp/10-shots
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { guard, pinLocalState, sleep } from './common.mjs'
import { GW_VIEWPORT, gwStand, openGwStand } from './gw-stand.mjs'
import { api, parseArgs } from './perf/common.mjs'

guard(240_000, 'gw-stocks')
const { flags } = parseArgs(process.argv.slice(2))
const port = Number(flags.port ?? 4610)
const shots = typeof flags.shots === 'string' ? flags.shots : null
if (shots) mkdirSync(shots, { recursive: true })
const stand = await gwStand(port)
const home = `/api/workspaces/${stand.workspaceId}`
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
const bootstrap = () => api(port, 'GET', `${home}/bootstrap?tz=${encodeURIComponent(zone)}`)
const data = await bootstrap()
const broker = data.places.find((item) => item.name === 'Брокер' && item.kind === 'shares')
assert.ok(broker, 'Нужен демо-«Брокер» по штукам. Запустите stand.mjs demo')
const positions = data.positions.filter((item) => item.placeId === broker.id && !item.archivedAt)
assert.deepEqual(positions.map((item) => item.name), ['Акция A', 'Акция B', 'Фонд C'])
assert.equal(broker.currency, 'RSD')
assert.deepEqual(positions.map((item) => item.currency), ['RUB', 'RUB', 'RUB'])
const now = new Date()
const today = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
const previous = new Date(`${today}T12:00:00Z`)
previous.setUTCDate(previous.getUTCDate() - 3)
const then = previous.toISOString().slice(0, 10)
const displayDate = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString('ru-RU', {
  day: 'numeric', month: 'long', timeZone: 'UTC', ...(today.slice(0, 4) === day.slice(0, 4) ? {} : { year: 'numeric' }),
}).replace(' г.', '')
const date = displayDate(then)
const prices = positions.map(({ id }) => data.positionDays.find((item) => item.positionId === id && item.day === then))
assert.deepEqual(prices.map((item) => item && [item.sharesE6, item.priceE4]), [
  [100_000_000, 18_020_000], [40_000_000, 24_300_000], [1_900_000_000, 270_000],
], 'В демо должны быть цены три дня назад')
const errors = []
const plain = (value) => (value ?? '').replace(/\s+/g, ' ').trim()
// Ожидаемые суммы считаем по курсам стенда из исходных сумм в рублях и долларах.
function rsd(amount, currency) {
  const rate = data.rates.daily?.[today]?.[currency] ?? data.rates.ratesToRsd[currency]
  assert.ok(rate > 0, 'Нет курса ' + currency)
  return plain(Math.round(Math.round(amount * rate * 100) / 100).toLocaleString('ru-RU'))
}
const totalInRsd = (amount, currency = 'RUB') => `Всего ≈ ${rsd(amount, currency)} RSD`
const gainInRsd = (rubles) => `▲ ≈ ${rsd(rubles, 'RUB')} RSD с ${date}`
const fundValue = rsd(5000, 'USD')
const fundTotal = totalInRsd(5000, 'USD')
const text = async (node) => plain(await node.textContent())
const dialog = (page, name) => page.getByRole('dialog', { name, exact: true })
const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const tile = (page, name) => page.locator('.money-place', { has: page.getByText(name, { exact: true }) })
const stock = (sheet, name) => sheet.getByRole('button').filter({ hasText: name })
const hint = (sheet) => sheet.getByRole('status', { name: '', exact: true })
const editor = (sheet) => sheet.getByRole('group', { name: 'Акция или фонд', exact: true })
const firstLine = (sheet) => editor(sheet).locator('.position')
const lineTotal = (sheet) => firstLine(sheet).locator(':scope > b')
const subtotal = (sheet) => editor(sheet).getByRole('status', { name: 'Стоимость акции' })
const types = (sheet) => sheet.getByRole('group', { name: 'Тип кошелька' })
const close = async (sheet, dirty = false) => {
  await button(sheet, 'Закрыть').click()
  if (dirty) {
    const question = sheet.page().getByRole('alertdialog', { name: 'Выйти без сохранения?' })
    await button(question, 'Выйти').click()
    await question.waitFor({ state: 'hidden' })
  }
  await sheet.waitFor({ state: 'hidden' })
}
const price = 'Цена за штуку'
const count = 'Сколько штук'

async function open(as, theme) {
  const device = await openGwStand({
    stand, as, theme, engine: 'webkit',
    setup: async (context) => {
      await pinLocalState(context)
      context.on('page', (page) => page.on('pageerror', (error) => errors.push(`${as} · ${error.message}`)))
    },
  })
  assert.deepEqual(device.page.viewportSize(), GW_VIEWPORT)
  return { ...device, theme }
}

async function foreground(page) {
  const fresh = page.waitForResponse((response) => response.ok() && new URL(response.url()).pathname === `${home}/bootstrap`)
  await page.evaluate(() => {
    for (const state of ['hidden', 'visible']) {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: state })
      Object.defineProperty(document, 'hidden', { configurable: true, value: state === 'hidden' })
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
    }
    delete document.visibilityState
    delete document.hidden
  })
  await fresh
}

async function shot({ page, theme }, figure) {
  if (!shots) return
  await sleep(500)
  const path = join(shots, `${theme}-${figure}.png`)
  await page.screenshot({ path, scale: 'css' })
  console.log(path)
}

async function choose(sheet, page, label, code) {
  await sheet.getByLabel(label, { exact: true }).click()
  const picker = dialog(page, label === 'Монета' ? 'Монета' : 'Валюта')
  await picker.getByRole('button', { name: new RegExp(code) }).click()
  await picker.waitFor({ state: 'hidden' })
}

async function fillNewAmount(sheet, label, value) {
  const field = sheet.getByLabel(label)
  const add = button(sheet, 'Добавить')
  const expected = /^≈ [\d ]+ RSD$/
  const layout = async () => ({ height: (await sheet.boundingBox()).height, addTop: (await add.boundingBox()).y })
  // Сравниваем при открытом поле, когда шторка уже на месте.
  await field.click()
  assert.equal(await field.inputValue(), '')
  const before = await layout()
  await field.fill(value[0])
  assert.match(await text(hint(sheet)), expected)
  assert.deepEqual(await layout(), before, `${label} · первая цифра`)
  await field.fill(value)
  assert.match(await text(hint(sheet)), expected)
  assert.deepEqual(await layout(), before, `${label} · вся сумма`)
}

async function assertStocksOnly(sheet) {
  await sheet.getByLabel('Название').waitFor()
  assert.equal(await sheet.getByRole('textbox').count(), 1)
  assert.equal(await sheet.getByLabel('Валюта счёта').count(), 0)
  assert.equal(await sheet.getByText(/Свободные .* на счёте|Сумма складывается из акций|Цену пока вписываете сами/).count(), 0)
}

// Шторка вырастает вверх. Внутри неё начало названия и правый край суммы остаются на месте.
const lineLayout = (line) => line.evaluate((node) => {
  const sheet = node.closest('[role="dialog"]').getBoundingClientRect()
  const title = node.querySelector('.stock-name')
  const font = getComputedStyle(title)
  const name = title.getBoundingClientRect()
  const amount = node.querySelector(':scope > b').getBoundingClientRect()
  return {
    font: [font.fontFamily, font.fontSize, font.fontWeight, font.lineHeight],
    left: name.left - sheet.left, top: name.top - sheet.top, height: name.height,
    right: sheet.right - amount.right, amountTop: amount.top - sheet.top, lineHeight: node.getBoundingClientRect().height,
  }
})

function sameLayout(before, after) {
  for (const [key, expected] of Object.entries(before)) {
    if (key === 'font') assert.deepEqual(after.font, expected)
    else assert.ok(Math.abs(after[key] - expected) <= 2, `${key} · ${expected} → ${after[key]}`)
  }
}

async function checkFirstLine(sheet) {
  const original = stock(sheet, 'Акция A')
  const line = firstLine(sheet)
  const name = line.getByLabel('Название')
  const before = await lineLayout(original)
  const closed = (await sheet.boundingBox()).height
  await original.click()
  await sleep(350)
  sameLayout(before, await lineLayout(line))
  assert.ok((await line.locator('.stock-name-target').boundingBox()).height >= 44)
  await line.locator('.stock-name-target').click({ position: { x: 6, y: 2 } })
  assert.ok(await name.evaluate((node) => document.activeElement === node))
  assert.equal(await name.inputValue(), 'Акция A')
  assert.equal(await text(lineTotal(sheet)), '184 000 ₽')
  const opened = (await sheet.boundingBox()).height
  await name.fill('Обновлённая акция')
  sameLayout(before, await lineLayout(line))
  sameLayout({ opened }, { opened: (await sheet.boundingBox()).height })
  await button(line, 'Свернуть акцию').click()
  await sleep(350)
  const renamed = stock(sheet, 'Обновлённая акция')
  sameLayout(before, await lineLayout(renamed))
  sameLayout({ closed }, { closed: (await sheet.boundingBox()).height })
  await renamed.click()
  await sleep(350)
  assert.equal(await name.inputValue(), 'Обновлённая акция')
  await name.fill('Акция A')
  await name.blur()
  sameLayout(before, await lineLayout(line))
  sameLayout({ opened }, { opened: (await sheet.boundingBox()).height })
}

async function checkPriceLayout(sheet, action, steps) {
  const input = editor(sheet).getByLabel(price)
  const save = button(sheet, action)
  const measure = async () => ({
    ...await lineLayout(firstLine(sheet)), rowHeight: (await editor(sheet).boundingBox()).height,
    sheetHeight: (await sheet.boundingBox()).height, buttonTop: (await save.boundingBox()).y,
  })
  await input.click()
  await sleep(350) // Дожидаемся раскрытия строки до замеров.
  const before = await measure()
  for (const [digits, total] of [['', '—'], ...steps]) {
    await input.fill(digits)
    assert.equal(await text(lineTotal(sheet)), total)
    assert.equal(Boolean(await text(subtotal(sheet))), !!digits)
    sameLayout(before, await measure())
  }
}

async function addDraftFund(page, sheet) {
  await button(sheet, '＋ Акция или фонд').click()
  const fund = editor(sheet)
  const name = firstLine(sheet).getByLabel('Название')
  await name.waitFor()
  assert.equal(await page.getByRole('dialog').count(), 1)
  assert.ok(await name.evaluate((node) => node === document.activeElement))
  assert.equal(await name.inputValue(), '')
  assert.equal(await text(lineTotal(sheet)), '—')
  assert.equal(await text(button(fund, 'Валюта')), 'RSD')
  await choose(fund, page, 'Валюта', 'USD')
  assert.equal(await text(button(fund, 'Валюта')), '$')
  await name.fill('Новый фонд')
  await fund.getByLabel(count).fill('10')
  await checkPriceLayout(sheet, 'Добавить', [['5', '50 $'], ['500', '5 000 $']])
  assert.equal(await text(subtotal(sheet)), '= 5 000 $')
}

async function openPlaces(device) {
  const { page } = device
  await page.locator('.bottom-nav button:has-text("Аналитика")').click()
  const card = page.locator('.analytics-cards > .money-card:not(.small)')
  await button(card, 'Добавить кошелёк').waitFor()
  await sleep(600)
  await card.evaluate((node) => {
    const slot = node.closest('.page-slot')
    slot.scrollTop += node.getBoundingClientRect().top - slot.getBoundingClientRect().top - 10
  })
  await tile(page, 'Т-Банк').click()
  const sum = dialog(page, 'Т-Банк')
  await sum.getByLabel('Сколько сейчас').fill('52300')
  assert.equal(await types(sum).count(), 0)
  assert.match(await text(hint(sum)), /^≈ [\d ]+ RSD ▲ 7 340 ₽ с /)
  await shot(device, '4.2')
  await close(sum, true)

  await button(card, 'Добавить кошелёк').click()
  const sheet = dialog(page, 'Новый кошелёк')
  const title = sheet.getByLabel('Название')
  await title.fill('Наличные')
  assert.equal(await button(types(sheet), 'Валюта').getAttribute('aria-pressed'), 'true')
  await choose(sheet, page, 'Валюта', 'EUR')
  await fillNewAmount(sheet, 'Сколько сейчас', '800')
  await title.focus()
  await shot(device, '4.3-sum')

  await button(types(sheet), 'Крипта').click()
  assert.equal(await title.inputValue(), 'Наличные')
  await title.fill('Холодный кошелёк')
  await choose(sheet, page, 'Монета', 'BTC')
  await fillNewAmount(sheet, 'Сколько монет', '0,12')
  await title.focus()
  await shot(device, '4.3-crypto')

  await button(types(sheet), 'Акции').click()
  assert.equal(await title.inputValue(), 'Холодный кошелёк')
  await title.fill('Брокер')
  await assertStocksOnly(sheet)
  await addDraftFund(page, sheet)
  assert.equal(await text(hint(sheet)), fundTotal)
  await editor(sheet).getByLabel(price).blur()
  await shot(device, '4.3-shares')
  await close(sheet, true)

  // 1. Демо до обновления цен. Участники открывают один и тот же кошелёк.
  const hasToday = data.positionDays.some((day) => day.day === today && positions.some((item) => item.id === day.positionId))
  assert.equal(await text(tile(page, 'Брокер').locator('b')), rsd(328700, 'RUB'))
  if (!hasToday) assert.equal(await text(tile(page, 'Брокер').locator('small')), '3 дня назад')
  await tile(page, 'Брокер').click()
  const list = dialog(page, 'Брокер')
  await assertStocksOnly(list)
  assert.equal(await types(list).count(), 0)
  assert.equal(await text(hint(list)), totalInRsd(328700))
  assert.match(await text(stock(list, 'Акция A')), /100 шт\. × 1 802 ₽/)
}

async function saveWallet(sheet) {
  await button(sheet, 'Сохранить').click()
  await sheet.waitFor({ state: 'hidden' })
}

async function edit(sheet, name, label, value) {
  await stock(sheet, name).click()
  await editor(sheet).getByLabel(label).fill(value)
}

// Размер «Крупный» включаем только на этой странице после обычных снимков.
async function checkNarrowHints(page) {
  await page.setViewportSize({ width: 375, height: 812 })
  await page.evaluate(() => { document.documentElement.dataset.textSize = 'large' })
  const bank = data.places.find((item) => item.name === 'Т-Банк')
  const last = data.placeAmounts.filter((item) => item.placeId === bank.id && item.day < today).map((item) => item.day).sort().at(-1)
  for (const [name, total, change] of [
    ['Т-Банк', /^≈ [\d ]+ RSD$/, '▲ 7 340 ₽ с ' + displayDate(last)],
    ['Брокер', new RegExp('^' + totalInRsd(331890) + '$'), gainInRsd(3190)],
  ]) {
    await tile(page, name).click()
    const sheet = dialog(page, name)
    const status = hint(sheet)
    let reserved
    if (name === 'Т-Банк') {
      const field = sheet.getByLabel('Сколько сейчас')
      await field.click()
      await field.fill('')
      assert.equal(await text(status), '')
      reserved = await status.evaluate((node) => node.getBoundingClientRect().height)
      await field.fill('52300')
    } else {
      await assertStocksOnly(sheet)
    }
    await status.scrollIntoViewIfNeeded()
    const layout = await status.evaluate((node) => {
      const box = node.getBoundingClientRect()
      const range = document.createRange()
      range.selectNodeContents(node)
      const rects = [...range.getClientRects()].filter((rect) => rect.width && rect.height)
      return {
        lines: node.innerText.split('\n'), font: parseFloat(getComputedStyle(node).fontSize),
        height: box.height, width: node.clientWidth, contentWidth: node.scrollWidth,
        visible: rects.length > 0 && rects.every((rect) =>
          rect.left >= Math.max(0, box.left) && rect.right <= Math.min(innerWidth, box.right) &&
          rect.top >= Math.max(0, box.top) && rect.bottom <= Math.min(innerHeight, box.bottom)),
      }
    })
    assert.ok(layout.font >= 14, name + ' · крупный текст')
    assert.equal(layout.lines.length, 2, name)
    assert.match(plain(layout.lines[0]), total)
    assert.equal(plain(layout.lines[1]), plain(change))
    if (reserved !== undefined) assert.equal(layout.height, reserved, name + ' · высота при вводе')
    assert.ok(layout.contentWidth <= layout.width, name + ' · текст шире подсказки')
    assert.ok(layout.visible, name + ' · часть подсказки за краем')
    if (name === 'Брокер') {
      await stock(sheet, 'Акция A').click()
      const field = editor(sheet).getByLabel(price)
      await field.fill('450000,123')
      await sheet.locator('.stock-price.stacked').waitFor()
      await sleep(350)
      assert.ok(await field.evaluate((node) => node.scrollWidth <= node.clientWidth + 1))
      assert.equal(plain(await field.inputValue()), '450 000,123')
    }
    await close(sheet, true)
  }
}

async function brokerShots(device) {
  const { page } = device
  const list = dialog(page, 'Брокер')
  await hint(list).filter({ hasText: totalInRsd(331890) }).waitFor()
  assert.ok((await text(hint(list))).endsWith(gainInRsd(3190)))
  for (const [name, suffix] of [['Акция A', '▲ 2,1%'], ['Акция B', '▼ 0,8%'], ['Фонд C', '▲ 0,4%']]) {
    const line = stock(list, name)
    assert.ok((await text(line)).endsWith(suffix))
    assert.ok((await line.boundingBox()).height >= 44)
  }
  await checkFirstLine(list)
  assert.equal(await button(editor(list), 'Валюта').count(), 0)
  assert.equal(await text(subtotal(list)), '= 184 000 ₽ · ▲ 2,1%')
  assert.equal(await page.getByRole('dialog').count(), 1)
  await shot(device, '5.4')
  await close(list)
}

// Архивировать акцию можно только один раз. Повторяем покупку на копии тех же трёх
// бумаг и удаляем Фонд C там, чтобы следующий прогон начинался с целого демо.
async function checkRemoval(first, second) {
  const name = `Проверка ${Date.now().toString(36)}`
  const initial = prices.map((row, index) => ({
    id: randomUUID(), name: positions[index].name, currency: 'RUB', shares: row.sharesE6 / 1e6, price: row.priceE4 / 1e4,
  }))
  const { place } = await api(port, 'POST', `${home}/places`, { name, kind: 'shares', day: then, positions: initial })
  const path = `${home}/places/${place.id}`
  try {
    await api(port, 'PUT', path, { day: today, positions: initial.map(({ id }, index) => ({
      id, shares: [110, 40, 1900][index], price: [1840, 2410, 27.10][index],
    })) })
    await foreground(first)
    await tile(first, name).click()
    const sheet = dialog(first, name)
    const before = totalInRsd(350290) + ' ' + gainInRsd(3190)
    assert.equal(await text(hint(sheet)), before)
    const removeFund = async () => {
      await stock(sheet, 'Фонд C').click()
      await button(editor(sheet), 'Убрать акцию').click()
      assert.equal(await first.getByRole('alertdialog').count(), 0)
      assert.equal(await text(hint(sheet)), totalInRsd(298800) + ' ' + gainInRsd(3000))
    }
    await removeFund()
    await button(sheet, 'Вернуть').click()
    assert.equal(await text(hint(sheet)), before)
    await removeFund()
    await saveWallet(sheet)
    const saved = await bootstrap()
    const fund = initial[2].id
    assert.equal(saved.positions.find((item) => item.id === fund).archivedDay, today)
    assert.ok(saved.positionDays.some((item) => item.positionId === fund && item.day === then && item.sharesE6 === 1900_000_000 && item.priceE4 === 27_0000))
    await foreground(second)
    await tile(second, name).click()
    const other = dialog(second, name)
    assert.equal(await text(hint(other)), totalInRsd(298800) + ' ' + gainInRsd(3000))
    assert.equal(await stock(other, 'Фонд C').count(), 0)
    await close(other)
  } finally {
    await api(port, 'DELETE', path, {})
  }
}

// Этап 15 привязал две демо-строки. Для проверки ручных цен возвращаем исходные
// значения этапа 10 до открытия телефонов, в конце восстанавливаем привязки.
const linked = positions.filter((item) => item.moex)
let sasha
let zhenya, createdId
const name = `Счёт ${Date.now().toString(36)}`
const changed = new Set()
try {
  for (const item of linked) {
    const { sharesE6, priceE4 } = prices[positions.indexOf(item)]
    await api(port, 'DELETE', `${home}/positions/${item.id}/moex`, {})
    await api(port, 'PUT', `${home}/positions/${item.id}/days/${today}`, { shares: sharesE6 / 1e6, price: priceE4 / 1e4 })
  }
  sasha = await open(stand.set.profile.members[0].key, 'light')
  zhenya = await open('Женя', 'dark')
  const first = sasha.page
  const second = zhenya.page
  for (const device of [sasha, zhenya]) await openPlaces(device)
  const list = dialog(first, 'Брокер')
  const other = dialog(second, 'Брокер')

  // 2. Изменилась только цена A. Проверяем на обоих телефонах без перезагрузки.
  changed.add(0)
  await stock(list, 'Акция A').click()
  await checkPriceLayout(list, 'Сохранить', [['1', '100 ₽'], ['1840', '184 000 ₽']])
  assert.equal(await text(subtotal(list)), '= 184 000 ₽ · ▲ 2,1%')
  const growth = gainInRsd(3800)
  assert.equal(await text(hint(list)), totalInRsd(332500) + ' ' + growth)
  assert.equal(await text(hint(other)), totalInRsd(328700))
  await saveWallet(list)
  await foreground(second)
  await hint(other).filter({ hasText: growth }).waitFor()
  assert.match(await text(stock(other, 'Акция A')), /▲ 2,1%$/)

  // 3. Докупку записывает Женя, а Саша видит те же 3 800 ₽.
  await edit(other, 'Акция A', count, '110')
  assert.equal(await text(lineTotal(other)), '202 400 ₽')
  assert.equal(await text(hint(other)), totalInRsd(350900) + ' ' + growth)
  await saveWallet(other)
  await foreground(first)
  await tile(first, 'Брокер').filter({ hasText: rsd(350900, 'RUB') }).click()
  assert.equal(await text(hint(list)), totalInRsd(350900) + ' ' + growth)
  const saved = (await bootstrap()).positionDays.filter((item) => item.positionId === positions[0].id)
  assert.deepEqual(saved.filter((item) => item.day === today).map((item) => item.sharesE6), [110_000_000])
  assert.deepEqual(saved.find((item) => item.day === then), prices[0])

  // Три правки в открытом кошельке, одно сохранение. Цена A уже сохранена.
  await edit(list, 'Акция A', count, '100')
  changed.add(1)
  await edit(list, 'Акция B', price, '2410')
  changed.add(2)
  await edit(list, 'Фонд C', price, '27,10')
  assert.equal(await editor(list).count(), 1)
  assert.equal(await text(hint(list)), totalInRsd(331890) + ' ' + gainInRsd(3190))
  const put = first.waitForResponse((response) => response.request().method() === 'PUT' && new URL(response.url()).pathname === `${home}/places/${broker.id}`)
  await saveWallet(list)
  const responseBody = (await put).request().postDataJSON()
  assert.equal(responseBody.positions.length, 3)
  await foreground(second)
  for (const device of [sasha, zhenya]) {
    await tile(device.page, 'Брокер').filter({ hasText: rsd(331890, 'RUB') }).click()
    await brokerShots(device)
  }
  await checkRemoval(first, second)

  // 4. Фонд сохраняется вместе с кошельком. На обоих телефонах сразу 10 шт. × 500 $.
  await button(first.locator('.money-card'), 'Добавить кошелёк').click()
  const add = dialog(first, 'Новый кошелёк')
  await add.getByLabel('Название').fill(name)
  await button(types(add), 'Акции').click()
  await assertStocksOnly(add)
  await addDraftFund(first, add)
  assert.equal(await text(hint(add)), fundTotal)
  const created = first.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === `${home}/places`)
  await button(add, 'Добавить').click()
  const response = await created
  const { place, amount, positions: added } = await response.json()
  createdId = place.id
  assert.equal(Object.hasOwn(response.request().postDataJSON(), 'amountMinor'), false)
  assert.equal(amount.amountMinor, 0)
  assert.equal(place.kind, 'shares')
  assert.equal(place.currency, 'RSD')
  assert.deepEqual(added.map((item) => [item.name, item.currency]), [['Новый фонд', 'USD']])
  await add.waitFor({ state: 'hidden' })
  await tile(first, name).filter({ hasText: fundValue }).waitFor()
  assert.equal(await dialog(first, name).count(), 0)
  await foreground(second)
  await tile(second, name).filter({ hasText: fundValue }).click()
  const shared = dialog(second, name)
  assert.ok((await text(stock(shared, 'Новый фонд'))).includes('10 шт. × 500 $'))
  assert.equal(await text(hint(shared)), fundTotal)
  assert.equal(await text(tile(second, name).locator('small')), 'сегодня')
  await close(shared)

  // Саша меняет только название кошелька с фондом. Женя видит новое имя и прежнюю сумму.
  const renamed = `${name} с фондом`
  await tile(first, name).click()
  const account = dialog(first, name)
  await account.getByLabel('Название').fill(renamed)
  await button(account, 'Сохранить').click()
  await tile(first, renamed).waitFor()
  await foreground(second)
  await tile(second, renamed).filter({ hasText: fundValue }).waitFor()
  await tile(second, name).waitFor({ state: 'detached' })

  await tile(first, renamed).click()
  const portfolio = dialog(first, renamed)
  await stock(portfolio, 'Новый фонд').click()
  await button(editor(portfolio), 'Убрать акцию').click()
  assert.equal(await text(hint(portfolio)), 'Всего ≈ 0 RSD')
  await saveWallet(portfolio)
  await tile(first, renamed).click()
  await hint(portfolio).filter({ hasText: 'Всего ≈ 0 RSD' }).waitFor()
  assert.equal(await types(portfolio).count(), 0)
  await assertStocksOnly(portfolio)
  await button(portfolio, 'Удалить кошелёк').click()
  await button(first.getByRole('alertdialog', { name: `Удалить «${renamed}»?` }), 'Удалить').click()
  await tile(first, renamed).waitFor({ state: 'detached' })
  createdId = null
  for (const page of [first, second]) await checkNarrowHints(page)
  assert.deepEqual(errors, [])
  console.log('Саша и Женя · 4.2, 4.3, 5.4 · правка в строке, цены, докупка, создание кошелька, переименование и удаление проверены')
} finally {
  await sasha?.close()
  await zhenya?.close()
  if (createdId) await api(port, 'DELETE', `${home}/places/${createdId}`, {})
  // Возвращаем цены и штуки для повторного прогона. Записи за сегодня останутся в истории.
  for (const index of changed) {
    const { positionId, sharesE6, priceE4 } = prices[index]
    await api(port, 'PUT', `${home}/positions/${positionId}/days/${today}`, { shares: sharesE6 / 1e6, price: priceE4 / 1e4 })
  }
  for (const { id, moex: { secid, board } } of linked) {
    await api(port, 'POST', `${home}/positions/${id}/moex`, { secid, board, tz: zone })
  }
}
