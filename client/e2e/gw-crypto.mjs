// Этап 09 после stand.mjs demo. WebKit, iPhone 16 Plus, обе темы.
//   node client/e2e/gw-crypto.mjs --port=4609 --shots=/tmp/09-shots
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { guard, pinLocalState, sleep } from './common.mjs'
import { GW_VIEWPORT, gwStand, openGwStand } from './gw-stand.mjs'
import { api, parseArgs } from './perf/common.mjs'

guard(240_000, 'gw-crypto')
const { flags } = parseArgs(process.argv.slice(2))
const port = Number(flags.port ?? 4609)
const shots = typeof flags.shots === 'string' ? flags.shots : null
if (shots) mkdirSync(shots, { recursive: true })
const stand = await gwStand(port)
const home = `/api/workspaces/${stand.workspaceId}`
const bootstrap = `${home}/bootstrap?tz=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone)}`
const data = await api(port, 'GET', bootstrap)
const rates = data.rates.pending ? (await api(port, 'GET', bootstrap + '&afterRates=1')).rates : data.rates
function priceNote(code) {
  const today = new Date().toLocaleDateString('sv-SE')
  const day = [rates.quoteDates?.[code] ?? rates.date, rates.quoteDates?.RSD ?? rates.date].sort()[0]
  if (!day || day >= today) return ''
  const year = day.slice(0, 4) === today.slice(0, 4) ? undefined : 'numeric'
  const label = new Date(day).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year, timeZone: 'UTC' })
  return ' · курс на ' + plain(label).replace(' г.', '')
}
const wallet = 'Холодный кошелёк'
const original = data.places.find((place) => place.name === wallet && place.currency === 'BTC')
const firstAmount = data.placeAmounts.find((amount) => amount.placeId === original?.id)
assert.ok(firstAmount, 'Нужны данные stand.mjs demo')
const errors = []
const plain = (text) => (text ?? '').replace(/\s+/g, ' ').trim()
const text = async (node) => plain(await node.textContent())
const row = (page, name) => page.locator('.money-place', { has: page.getByText(name, { exact: true }) })
const dialog = (page, name) => page.getByRole('dialog', { name, exact: true })
const button = (scope, name) => scope.getByRole('button', { name, exact: true })

// В одной строке прямоугольники текста пересекаются по вертикали даже при разных начертаниях.
async function assertOneLine(locator, count) {
  const rows = await locator.evaluateAll((nodes) => nodes.map((node) => {
    const range = document.createRange()
    range.selectNodeContents(node)
    const rects = [...range.getClientRects()].filter((rect) => rect.width && rect.height)
    const top = Math.max(...rects.map((rect) => rect.top))
    const bottom = Math.min(...rects.map((rect) => rect.bottom))
    return { text: node.textContent, singleLine: rects.length > 0 && top < bottom }
  }))
  assert.equal(rows.length, count)
  for (const row of rows) assert.ok(row.singleLine, `Текст «${plain(row.text)}» должен помещаться в одну строку`)
}

async function assertWalletColumn(sheet, expected) {
  const rows = sheet.getByRole('group', { name: 'Раньше' }).locator('.place-history-row')
  await assertOneLine(rows, expected.length)
  const amounts = await rows.evaluateAll((lines) => lines.map((line) => {
    const amount = line.querySelector('b')
    const { right } = amount.getBoundingClientRect()
    return { text: amount.textContent, right, gap: line.getBoundingClientRect().right - right }
  }))
  assert.deepEqual(amounts.map((amount) => plain(amount.text)), expected)
  // На 5.3 справа от суммы остаются 10 px отступа и 76 px для разницы.
  assert.ok(Math.abs(amounts[0].gap - 86) <= 1, 'Сумма BTC должна стоять в средней колонке')
  for (const amount of amounts.slice(1)) {
    assert.ok(Math.abs(amount.right - amounts[0].right) <= 1, 'Суммы BTC должны стоять друг под другом')
  }
}

async function open(as, theme) {
  const opened = await openGwStand({
    stand, as, theme,
    setup: async (context) => {
      await pinLocalState(context)
      context.on('page', (page) => page.on('pageerror', (error) => errors.push(`${as} · ${theme} · ${error.message}`)))
    },
  })
  assert.deepEqual(opened.page.viewportSize(), GW_VIEWPORT)
  return opened
}

async function shot(page, theme, figure) {
  if (!shots) return
  await sleep(500)
  const path = join(shots, `${theme}-${figure}.png`)
  await page.screenshot({ path, scale: 'css' })
  console.log(path)
}

async function analytics(page) {
  await page.locator('.bottom-nav button:has-text("Аналитика")').click()
  const card = page.locator('.analytics-cards > .money-card:not(.small)')
  await card.locator('.money-add').waitFor()
  await sleep(600)
  await card.evaluate((node) => {
    const slot = node.closest('.page-slot')
    slot.scrollTop += node.getBoundingClientRect().top - slot.getBoundingClientRect().top - 10
  })
  return card
}

async function addPlace(page, sheet) {
  const created = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === `${home}/places`)
  await button(sheet, 'Добавить').click()
  const response = await created
  assert.equal(response.status(), 201)
  return response.json()
}

async function removePlace(page, tile, name) {
  await tile.click()
  await button(dialog(page, name), 'Удалить кошелёк').click()
  await button(page.getByRole('alertdialog', { name: `Удалить «${name}»?` }), 'Удалить').click()
  await tile.waitFor({ state: 'detached' })
}

async function foreground(page) {
  const fresh = page.waitForResponse((response) => response.ok() && new URL(response.url()).pathname === `${home}/bootstrap` && !new URL(response.url()).searchParams.has('afterRates'))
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

for (const theme of ['light', 'dark']) {
  const sasha = await open('Саша', theme)
  let zhenya, createdId
  try {
    zhenya = await open('Женя', theme)
    const page = sasha.page
    const partner = zhenya.page
    const card = await analytics(page)
    await analytics(partner)
    assert.match(await text(row(page, wallet)), /0,12 BTC · 20 дней назад$/)
    assert.match(await text(row(page, 'Биржа')), /1 500 USDT · 20 дней назад$/)
    const bounds = await card.boundingBox()
    assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= (await page.locator('.bottom-nav').boundingBox()).y, 'вся карточка над капсулой')
    await shot(page, theme, '4.1')

    await button(card, 'Добавить кошелёк').click()
    const sheet = dialog(page, 'Новый кошелёк')
    await sheet.getByLabel('Название').fill(wallet)
    await button(sheet, 'Крипта').click()
    await button(sheet, 'Монета').click()
    const picker = dialog(page, 'Монета')
    await picker.waitFor()
    assert.deepEqual(await picker.locator('.currency-list b').allTextContents(), ['BTC', 'ETH', 'USDT', 'USDC', 'SOL'])
    const btc = picker.getByRole('button', { name: /BTC/ })
    await btc.click()
    assert.equal(await text(button(sheet, 'Монета')), 'BTC · биткоин')
    await button(sheet, 'Монета').click()
    assert.equal(await btc.getAttribute('aria-pressed'), 'true')
    await assertOneLine(picker.locator('.currency-list small'), 5)
    await shot(page, theme, '5.1')
    await btc.click()

    const input = sheet.getByLabel('Сколько монет')
    await input.fill('0,1')
    assert.match((await text(sheet.locator('.place-hint'))).replace(priceNote('BTC'), ''), /^≈ [\d ]+ RSD$/)
    await input.fill('0,12')
    assert.equal(await input.inputValue(), '0,12')
    const converted = await text(row(page, wallet).locator('b'))
    assert.equal(await text(sheet.locator('.place-hint')), `≈ ${converted} RSD${priceNote('BTC')}`)
    await shot(page, theme, '5.2')

    // Для двух строк «Раньше» делаем копию с сегодняшней суммой. Кошелёк из demo остаётся для 5.3.
    const copy = (scope) => row(scope, wallet).filter({ hasText: '0,24 BTC · сегодня' })
    await input.fill('0,24')
    const { place, amount } = await addPlace(page, sheet)
    createdId = place.id
    assert.equal(place.kind, 'sum')
    assert.deepEqual([place.currency, amount.amountMinor, amount.scale], ['BTC', 24_000_000, 8])
    await sheet.waitFor({ state: 'detached' })
    await api(port, 'PUT', `${home}/places/${createdId}/amounts/${firstAmount.day}`, { amountMinor: firstAmount.amountMinor })
    await foreground(partner)
    await copy(partner).click()
    const history = dialog(partner, wallet)
    await history.getByText('▲ 0,12', { exact: true }).waitFor()
    await assertWalletColumn(history, ['0,24 BTC', '0,12 BTC'])
    await button(history, 'Закрыть').click()
    await history.waitFor({ state: 'detached' })

    await removePlace(page, copy(page), wallet)
    createdId = null
    await foreground(partner)
    await copy(partner).waitFor({ state: 'detached' })

    await row(page, wallet).click()
    const detail = dialog(page, wallet)
    const quantity = detail.getByLabel('Сколько сейчас')
    const hint = detail.locator('.place-hint')
    const savedHint = await text(hint)
    assert.equal(await quantity.inputValue(), '0,12')
    assert.match(savedHint.replace(priceNote('BTC'), ''), /^≈ [\d ]+ RSD ▲ [\d ]+ с \d+ [а-я]+(?: \d{4})?$/)
    await detail.getByRole('img', { name: /^В динарах, с / }).waitFor()
    assert.match(await text(detail.getByRole('group', { name: 'Раньше' })), /кошелёк добавлен\s*0,12 BTC/)
    await quantity.blur()
    await assertWalletColumn(detail, ['0,12 BTC'])
    await shot(page, theme, '5.3')
    await quantity.fill('0,24')
    assert.equal(await quantity.inputValue(), '0,24')
    assert.match((await text(hint)).replace(priceNote('BTC'), ''), /^≈ [\d ]+ RSD$/)
    await quantity.fill('0,12')
    assert.equal(await text(hint), savedHint)
    await button(detail, 'Закрыть').click()
    await detail.waitFor({ state: 'detached' })

    await row(partner, 'Биржа').click()
    const exchange = dialog(partner, 'Биржа')
    assert.equal(plain(await exchange.getByLabel('Сколько сейчас').inputValue()), '1 500')
    await exchange.getByRole('img', { name: /^В динарах, с / }).waitFor()
    const added = exchange.getByRole('group', { name: 'Раньше' }).locator('.place-history-row')
    assert.match(await text(added), /кошелёк добавлен\s*1 500 USDT$/)
    await assertOneLine(added, 1)
    await button(exchange, 'Закрыть').click()

    await button(card, 'Добавить кошелёк').click()
    const name = `Запас ADA ${Date.now().toString(36)}`
    await sheet.getByLabel('Название').fill(name)
    await button(sheet, 'Крипта').click()
    await button(sheet, 'Монета').click()
    await button(picker, 'Другая монета…').click()
    const search = picker.getByLabel('Поиск монеты')
    await search.fill('ADA')
    const ada = picker.getByRole('button', { name: /ADA.*Cardano/ })
    await ada.waitFor()
    await shot(page, theme, '5.1-ada')
    await ada.click()
    assert.equal(await text(button(sheet, 'Монета')), 'ADA · Cardano')
    await input.fill('10')
    const price = rates.ratesToRsd.ADA
    assert.ok(price > 0, 'В demo нужен курс ADA')
    const value = plain(Math.round(10 * price).toLocaleString('ru-RU'))
    assert.equal(await text(sheet.locator('.place-hint')), `≈ ${value} RSD${priceNote('ADA')}`)
    const addedAda = await addPlace(page, sheet)
    createdId = addedAda.place.id
    assert.deepEqual([addedAda.place.currency, addedAda.amount.amountMinor, addedAda.amount.scale], ['ADA', 1_000_000_000, 8])
    await sheet.waitFor({ state: 'detached' })
    const tile = row(page, name)
    assert.equal(await text(tile.locator('b')), value)
    assert.equal(await text(tile.locator('small')), '10 ADA · сегодня')
    await removePlace(page, tile, name)
    createdId = null

    await page.locator('.bottom-nav button:has-text("Расход")').click()
    await page.locator('.entry-view .entry-card:not(.aside) .amount-row button').click()
    const fiat = dialog(page, 'Валюта')
    await fiat.waitFor()
    assert.equal(await fiat.getByText('Крипта').count(), 0)
    await button(fiat, 'Другая валюта…').click()
    for (const code of ['BTC', 'ADA']) {
      await fiat.getByLabel('Поиск валюты').fill(code)
      await fiat.getByText(/валют не найдено/).waitFor()
      assert.equal(await fiat.locator('.currency-list button').count(), 0)
    }
    assert.deepEqual(errors, [])
    console.log(`${theme} · Саша и Женя · 4.1, 5.1–5.3, поиск ADA и «Расход» проверены`)
  } finally {
    await sasha.close()
    await zhenya?.close()
    if (createdId) await api(port, 'DELETE', `${home}/places/${createdId}`, {})
  }
}
