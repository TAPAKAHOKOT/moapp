// После stand.mjs demo. node client/e2e/gw-debts.mjs --port=4617 --shots=/tmp/gw-debts
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { goTab, guard, pinLocalState, sleep } from './common.mjs'
import { gwStand, openGwStand } from './gw-stand.mjs'
import { api } from './perf/common.mjs'
import { dateKey, GW_WORKSPACE, TZ } from './perf/gw-plan.mjs'
import { parseArgs } from 'node:util'

guard(5 * 60_000, 'gw-debts.mjs')
const { values } = parseArgs({ options: { port: { type: 'string', default: '4617' }, shots: { type: 'string' } } })
const port = Number(values.port)
const stand = await gwStand(port)
const [member, other] = stand.set.profile.members
const viewport = { width: 390, height: 844 }
const home = '/api/workspaces/' + stand.workspaceId
const query = '?tz=' + encodeURIComponent(TZ)
const today = dateKey(new Date())
const plain = (text) => text.replace(/\s+/g, ' ').trim()
const get = (who, path) => api(port, 'GET', path, undefined, who)
const snapshot = (who) => get(who, home + '/bootstrap' + query)
const patch = (who, settings, prefix = '/api') => api(port, 'PATCH', prefix + '/me/settings', { settings }, who)
const account = { analyticsBlocks: null, historyBlocks: null, entryBlocks: null, analyticsPeriod: 'month', textSize: null, theme: null }
const personal = { lastCurrency: 'EUR', analyticsCurrency: 'EUR', historyFilters: null, categoryOrder: null, incomeCategoryOrder: null, expenseDebtHidden: null, incomeDebtHidden: null }
const pick = (settings, keys) => Object.fromEntries(Object.keys(keys).map((key) => [key, settings?.[key] ?? null]))
const before = await snapshot(member)
const loanCategory = 'builtin:debt'
const demoLoans = [...before.expenses, ...before.incomes].filter((row) => row.categoryId === loanCategory)
assert.equal(demoLoans.length, 4, 'Нужен стенд после demo')
assert.equal(demoLoans.filter((item) => item.returnedOn).length, 1)
const saved = await Promise.all([member, other].map(async (who) => ({
  who, account: pick((await get(who, '/api/session')).settings, account), personal: pick((await snapshot(who)).settings, personal),
})))
if (values.shots) mkdirSync(values.shots, { recursive: true })

async function reports(who) {
  const range = query + '&currency=EUR&afterRates=1&from=' + today.slice(0, 7) + '-01&to=' + today
  const [spending, balance] = await Promise.all([
    get(who, home + '/analytics' + range), get(who, home + '/analytics/balance' + range + '&split=1&sources=6'),
  ])
  return { spending, balance }
}

const button = (root, name) => root.getByRole('button', { name, exact: true })
const entry = (page) => page.locator('.entry-view .entry-lower-live')
const loans = (phone) => phone.locator('.analytics-cards .loans-card')
const dialog = (page, name) => page.getByRole('dialog', { name, exact: true })
async function checkSpending(page, report) {
  const expected = Math.round(report.spending.totalMinor / 100)
  await page.waitForFunction((amount) => {
    const title = document.querySelector('.analytics-title h1')?.textContent ?? ''
    const digits = title.replace(/\D/g, '')
    return digits.length > 0 && Number(digits) === amount
  }, expected)
}

async function foreground(page) {
  await page.evaluate(() => {
    for (const state of ['hidden', 'visible']) {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => state === 'hidden' })
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
    }
    delete document.visibilityState
    delete document.hidden
  })
}
async function open(who, theme, errors) {
  await patch(who, account)
  // Три основные категории и «Ещё» занимают весь ряд на телефоне.
  const shown = before.categories.filter((item) => !item.archivedAt).slice(0, 3).map((item) => item.id)
  // На втором телефоне «Займ» уже перенесли на первое место.
  if (who === other) shown.splice(0, 1, 'builtin:debt')
  await patch(who, { ...personal, categoryOrder: { shown, more: [] } }, home)
  const phone = await openGwStand({ stand, as: who.name, engine: 'webkit', viewport, theme, setup: async (context) => {
    await pinLocalState(context)
    // В demo нет необработанного платежа. Подменяем только два чтения очереди,
    // ничего из «Не разобрано» не отправляем на сервер.
    if (who === member) {
      const queue = '**' + home + '/integrations/card-queue'
      await context.route(queue, (route) => route.fulfill({ json: { pendingCount: 1 } }))
      await context.route(queue + '/transactions**', (route) => route.fulfill({ json: { pendingCount: 1,
        transactions: [{ id: 'sample', source: 'tbank', type: 'purchase', currency: 'EUR', amountMinor: 100,
          merchantName: 'Проверка', occurredAt: new Date().toISOString(), reviewStatus: 'pending', settled: true }],
      } }))
    }
    context.on('page', (page) => page.on('pageerror', (error) => errors.push(error.message)))
  } })
  try {
    const { page } = phone
    assert.deepEqual(page.viewportSize(), viewport)
    const switcher = page.locator('.workspace-name-button')
    if (plain(await switcher.textContent()) !== GW_WORKSPACE.name) {
      await switcher.tap()
      await page.locator('.workspace-option').filter({ hasText: /^Дом\s*(Владелец|Участник)/ }).tap()
      await switcher.filter({ hasText: GW_WORKSPACE.name }).waitFor()
    }
    return phone
  } catch (error) { await phone.close(); throw error }
}

async function geometry(page) {
  await page.evaluate(() => document.fonts.ready.then(() => true))
  await sleep(350)
  const boxes = await entry(page).locator('.keypad button, .entry-save .primary').evaluateAll((nodes) => nodes.map((node) => {
    const { x, y, width, height } = node.getBoundingClientRect()
    return { x, y, width, height }
  }))
  assert.equal(boxes.length, 13)
  const nav = await page.locator('.bottom-nav').boundingBox()
  for (const { x, y, width, height } of boxes) {
    assert.ok(width > 0 && height > 0 && x >= 0 && x + width <= viewport.width + 1 && y >= 0 && y + height <= nav.y + 1,
      'Клавиши и кнопка целиком над вкладками ' + JSON.stringify(boxes))
  }
  const { y, height } = await entry(page).locator('.extras-row').boundingBox()
  return { boxes, chips: { y, height }, save: await saveGeometry(entry(page).locator('.entry-save .primary')) }
}

async function returnChipGeometry(page) {
  const chips = entry(page).locator('.extras-row')
  assert.equal(await page.locator('.entry-card .loan-switch').count(), 0)
  assert.equal(await chips.locator(':scope > .loan-switch:first-child').count(), 1)
  const controls = await chips.locator('.loan-switch, .loan-switch span, .loan-switch svg, .extra-note, .tag-strip button:first-child').evaluateAll((nodes) =>
    nodes.map((node) => {
      const { x, y, width, height } = node.getBoundingClientRect()
      return { x, y, width, height }
    }))
  assert.equal(controls.length, 5)
  const [toggle, label, mark, note, tag] = controls
  assert.ok(label.x >= toggle.x && label.x + label.width < mark.x && mark.x + mark.width <= toggle.x + toggle.width)
  assert.equal(toggle.height, note.height)
  assert.equal(toggle.y, note.y)
  assert.equal(toggle.height, tag.height)
  assert.equal(toggle.y, tag.y)
  assert.ok(toggle.x + toggle.width <= note.x && note.x + note.width <= tag.x, 'Отметка перед заметкой и тегами')
  return controls
}

async function chooseDebt(page, lower, review = false) {
  const frame = lower.locator('.tile-frame')
  const tiles = frame.locator('.main-categories > button')
  await tiles.first().waitFor()
  assert.equal(await tiles.count(), 4)
  const height = (await frame.boundingBox()).height
  assert.equal(height, (await tiles.first().boundingBox()).height, 'Как в main, один ряд плиток')
  // В main высота одного ряда равна --entry-tile. При переходе между
  // плотностями сама высота плитки меняется с доступным местом над вкладками.
  if (!review) assert.equal(height, await frame.evaluate((node) => parseFloat(getComputedStyle(node).getPropertyValue('--entry-tile'))))
  assert.equal(await button(lower, 'В долг').count(), 0)
  assert.equal(await button(lower, 'Займ').count(), 0)
  assert.equal(await lower.locator('.debt-chip').count(), 0)
  const chips = lower.locator('.extras-row')
  const row = await chips.boundingBox()
  const more = frame.getByRole('button', { name: /^Ещё [0-9]+$/ })
  const count = Number((await more.innerText()).match(/[0-9]+/)[0])
  await more.tap()
  const sheet = dialog(page, 'Другие категории')
  await sheet.waitFor()
  assert.equal(await sheet.locator('.category-grid button').count(), count)
  assert.equal(await page.locator('.bottom-sheet[aria-modal=true]').count(), 1)
  const tile = button(sheet, 'Займ')
  assert.equal(await tile.evaluate((node) => getComputedStyle(node).borderStyle), 'dashed')
  await tile.tap()
  await sheet.waitFor({ state: 'detached' })
  assert.equal(await chips.getByText(/Кому/).count(), 0)
  assert.equal(await lower.locator('.debt-chip').count(), 0)
  assert.deepEqual(await chips.boundingBox(), row)
  assert.equal(await frame.locator('input').count(), 0)
  assert.equal(await button(frame, 'Займ').getAttribute('aria-pressed'), 'true')
  assert.equal(await button(frame, 'Займ').evaluate((node) => getComputedStyle(node).borderStyle), 'solid')
  const primary = lower.locator(review ? '.review-save' : '.entry-save .primary')
  assert.match(plain(await primary.innerText()), /^Сохранить /)
  assert.ok(await primary.isEnabled())
  assert.equal(await page.locator('.bottom-sheet[aria-modal=true]').count(), 0)
  assert.equal((await frame.boundingBox()).height, height)
}

async function saveGeometry(save) {
  assert.equal(await save.locator('small, .debt-hint').count(), 0)
  const metrics = await save.evaluate((node) => {
    // У обычной записи и у займа одна текстовая строка без подзаголовка.
    const range = document.createRange()
    range.selectNodeContents(node.firstChild)
    const text = range.getBoundingClientRect()
    const { x, y, width, height } = node.getBoundingClientRect()
    return { x, y, width, height, labelX: Math.round((text.left + text.right) / 2), labelY: (text.top + text.bottom) / 2 }
  })
  const { y, height, labelY } = metrics
  assert.ok(Math.abs(metrics.labelX - metrics.x - metrics.width / 2) <= 1, 'Подпись по центру кнопки по горизонтали')
  assert.ok(Math.abs(labelY - (y + height / 2)) <= 2, 'Подпись по центру кнопки ' + JSON.stringify(metrics))
  return metrics
}

async function checkHistoryPositions(page) {
  const rows = page.locator('.history-expense:not(.voided) .history-row:not(:has(.debt-muted))')
  const first = rows.first()
  await first.scrollIntoViewIfNeeded()
  await sleep(550)
  const positions = () => rows.locator('strong').evaluateAll((nodes) => nodes.slice(0, 5).map((node) => {
    const { x, right } = node.getBoundingClientRect()
    return { id: node.closest('.history-expense').dataset.id, x, right }
  }))
  const initial = await positions()
  assert.ok(initial.length > 0 && initial.every(({ right }) => Math.abs(right - 370) < 0.5),
    'В main при 390×844 правый край обычных сумм на 370 px ' + JSON.stringify(initial))
  const rect = await first.boundingBox()
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2)
  await page.mouse.down()
  try { await page.locator('.history-list.selecting').waitFor() } finally { await page.mouse.up() }
  assert.deepEqual(await positions(), initial, 'Вход в выбор не двигает суммы')
  await sleep(550)
  assert.deepEqual(await positions(), initial, 'Суммы на месте после входа в выбор')
  await button(page.locator('.history-selectbar'), 'Отмена').tap()
  await sleep(550)
  assert.deepEqual(await positions(), initial, 'Выход из выбора не двигает суммы')
}

async function input(page, currency, amount, income) {
  await goTab(page, 'Расход')
  const face = page.locator('.entry-view .entry-card:not(.aside)')
  const radio = face.getByRole('radio', { name: income ? 'Доход' : 'Расход', exact: true })
  if (await radio.getAttribute('aria-checked') !== 'true') await radio.tap()
  await sleep(400)
  await face.locator('.amount-row button').tap()
  const sheet = dialog(page, 'Валюта')
  const row = sheet.locator('.currency-list button').filter({ hasText: currency }).first()
  await sheet.waitFor()
  if (!await row.count()) {
    await sheet.locator('.currency-more').tap()
    await sheet.getByLabel('Поиск валюты').fill(currency)
  }
  await row.tap()
  await sheet.waitFor({ state: 'detached' })
  const lower = entry(page)
  for (const digit of amount) await button(lower.locator('.keypad'), digit).tap()
  const boxes = await geometry(page)
  await lower.locator('.main-categories button').first().tap()
  assert.deepEqual(await geometry(page), boxes, 'Обычная категория')
  await chooseDebt(page, lower)
  assert.equal(await lower.getByRole('switch', { name: 'Вернули' }).count(), 0, 'На новой записи отметки нет')
  assert.deepEqual(await geometry(page), boxes, 'Займ — клавиши, чипы, кнопка и её подпись на месте')
  assert.equal(await page.locator('[aria-modal=true]').count(), 0)
  return boxes
}

async function filter(page, label) {
  await button(page, 'Категория истории').tap()
  const sheet = dialog(page, 'Категории')
  await sheet.getByRole('option', { name: label, exact: true }).tap()
  await button(sheet, 'Готово').tap()
  await sheet.waitFor({ state: 'detached' })
  await sleep(400)
}

// С открытой шторкой измеряем и карточку под ней. Все координаты — от края экрана.
async function checkLoanRows(page, previewCount, sheetCount = 0) {
  const rows = await page.locator('.analytics-cards .loan-row').evaluateAll((nodes) => nodes.map((node) => {
    const box = node.getBoundingClientRect()
    const amount = node.querySelector('strong').getBoundingClientRect()
    const button = node.querySelector('button')
    const touch = button.getBoundingClientRect()
    const icon = button.querySelector('svg')
    const circle = icon.getBoundingClientRect()
    const caption = node.querySelector('small')
    const style = getComputedStyle(caption)
    const midY = (rect) => rect.top + rect.height / 2
    return {
      sheet: Boolean(node.closest('.loan-list')), height: box.height, y: midY(box),
      right: amount.right, amountY: midY(amount), x: touch.left + touch.width / 2, buttonY: midY(touch),
      circleX: circle.left + circle.width / 2, circleY: midY(circle), size: [circle.width, circle.height],
      hit: [touch.width, touch.height], afterAmount: touch.left >= amount.right,
      round: getComputedStyle(icon).borderTopLeftRadius === '50%',
      label: button.getAttribute('aria-label'), text: button.textContent, caption: caption.textContent,
      singleLine: style.whiteSpace === 'nowrap' && style.overflowX === 'hidden' && style.textOverflow === 'ellipsis',
    }
  }))
  assert.equal(rows.filter((row) => !row.sheet).length, previewCount)
  assert.equal(rows.filter((row) => row.sheet).length, sheetCount)
  const aligned = (values, what) => assert.ok(Math.max(...values) - Math.min(...values) <= 1,
    what + ' с точностью до 1 px ' + JSON.stringify(values))
  aligned(rows.map((row) => row.height), 'Высоты строк')
  aligned(rows.map((row) => row.right), 'Правые края сумм')
  aligned(rows.flatMap((row) => [row.x, row.circleX]), 'Центры кнопок по горизонтали')
  for (const row of rows) {
    aligned([row.y, row.amountY, row.buttonY, row.circleY], 'Центры строки, суммы и кнопки по вертикали')
    assert.deepEqual(row.size, [32, 32], 'Видимый круг')
    assert.deepEqual(row.hit, [44, 44], 'Область касания')
    assert.ok(row.afterAmount && row.round, 'Круглая кнопка справа от суммы')
    assert.equal(row.text, '')
    assert.ok(row.singleLine, 'Подпись в одну строку с многоточием при нехватке места')
    const caption = plain(row.caption)
    assert.match(caption, /^(дал|взял) · /)
    const returned = caption.includes(' · вернули ')
    assert.equal(row.label, returned ? 'Не вернули' : caption.startsWith('взял') ? 'Вернул' : 'Вернули')
    if (returned) assert.ok(row.sheet, 'Возвращённые займы только в шторке')
  }
}

async function allLoans(page, total, returned) {
  await button(loans(page), 'Все займы · ' + total).tap()
  const sheet = dialog(page, 'Все займы')
  await sheet.getByRole('heading', { name: 'Вернули', exact: true }).waitFor()
  await sleep(450)
  assert.equal(await page.locator('[aria-modal=true]').count(), 1)
  await checkLoanRows(page, Math.min(3, total - returned), total)
  assert.equal(await button(sheet, 'Не вернули').count(), returned)
  const order = await sheet.locator('.loan-list h3, .loan-row button').evaluateAll((nodes) =>
    nodes.map((node) => node.tagName === 'H3' ? 'Вернули' : node.getAttribute('aria-label') === 'Не вернули' ? '×' : '✓'))
  assert.deepEqual(order, [...Array(total - returned).fill('✓'), 'Вернули', ...Array(returned).fill('×')])
  return sheet
}

async function scenario(theme) {
  const errors = []
  const phones = []
  const records = new Map()
  const shot = async (page, name, target) => {
    if (target) await target.evaluate((node) => node.scrollIntoView({ block: 'center', inline: 'nearest' }))
    await sleep(450)
    if (target && await target.evaluate((node) => node.classList.contains('loans-card'))) {
      const box = await target.boundingBox()
      const nav = await page.locator('.bottom-nav').boundingBox()
      assert.ok(box.y >= 0 && box.y + box.height <= nav.y + 1, 'Карточка целиком над вкладками ' + name)
    }
    if (values.shots) await page.screenshot({ path: join(values.shots, theme + '-' + name + '.png'), scale: 'css' })
  }
  try {
    phones.push(await open(member, theme, errors))
    phones.push(await open(other, theme, errors))
    const [page, peer] = phones.map((phone) => phone.page)
    const save = async (target, type) => {
      const [answer] = await Promise.all([
        page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === home + '/sync'
          && response.request().postDataJSON().operations.some((op) => op.type === type)),
        target.tap(),
      ])
      const operations = answer.request().postDataJSON().operations
      const op = operations.find((op) => op.type === type)
      const result = (await answer.json()).results.find((item) => item.operationId === op.operationId)
      assert.equal(result.status, 'applied', JSON.stringify(result.error))
      const record = result.expense ?? result.income
      const table = result.expense ? 'expenses' : 'incomes'
      if (type.startsWith('create') || records.has(record.id)) records.set(record.id, { table, version: record.version })
      await sleep(560)
      return record
    }
    const card = loans(page)
    const checkLoans = async (phone, lent, euros = null, returned = 1) => {
      const widget = loans(phone)
      await widget.getByRole('heading', { name: 'Займы' }).waitFor()
      const open = 3 + Number(lent > 1200) + Number(Boolean(euros))
      await button(widget, 'Все займы · ' + (open + returned)).waitFor()
      const owed = euros ? euros.toLocaleString('ru-RU') + ' €, 3 000 ₽' : '3 000 ₽'
      const expected = plain('вам должны ' + lent.toLocaleString('ru-RU') + ' € · вы должны ' + owed)
      const summary = widget.locator('.loan-summary')
      await widget.getByText(expected, { exact: true }).waitFor()
      await sleep(440)
      assert.equal(plain(await summary.innerText()), expected)
      assert.ok(await summary.evaluate((node) => {
        return getComputedStyle(node).whiteSpace === 'nowrap' && node.scrollWidth <= node.clientWidth + 1
      }), 'Все суммы демо видны в одной строке')
      assert.equal(await widget.locator('.loan-total').count(), 0)
      assert.equal(await widget.getByText(/Возвращённые/).count(), 0)
      await checkLoanRows(phone, Math.min(3, open))
      assert.equal(await phone.locator('.money-card').getByText(/Займы/).count(), 0)
    }
    const money = (phone) => phone.locator('.money-card .money-total').innerText()
    await goTab(peer, 'Аналитика')
    await checkLoans(peer, 1200)
    const demo = loans(peer)
    const labels = await demo.locator('.loan-row b').allTextContents()
    assert.deepEqual(labels, ['Женя', 'Саша', 'Залог за квартиру'])
    assert.equal(await button(demo, 'Вернули').count(), 2)
    assert.equal(await button(demo, 'Вернул').count(), 1)
    await shot(peer, '01-демо', demo)
    const walletTotal = await money(peer)
    const baseline = await reports(other)
    await checkSpending(peer, baseline)
    const old = await allLoans(peer, 4, 1)
    assert.deepEqual(await old.locator('.loan-row b').allTextContents(), [...labels, 'Гитара'])
    const paid = old.locator('.loan-row').filter({ hasText: 'Гитара' })
    assert.match(plain(await paid.locator('small').textContent()), /^дал · .+ · вернули .+$/)
    assert.equal(plain(await paid.locator('strong').innerText()), '100 €')
    await button(paid, 'Не вернули').waitFor()
    await shot(peer, '02-все-займы')
    await button(old, 'Закрыть').tap()

    const boxes = await input(page, 'EUR', '200', false)
    const lower = entry(page)
    await button(lower, 'Добавить заметку').tap()
    const note = dialog(page, 'Заметка')
    await note.getByRole('textbox').fill('Тест')
    await button(note, 'Готово').tap()
    await note.waitFor({ state: 'detached' })
    const primary = lower.locator('.entry-save .primary')
    assert.equal(plain(await primary.innerText()), 'Сохранить 200 €')
    assert.deepEqual(await geometry(page), boxes, 'Добавлена заметка')
    await shot(page, '03-расход')
    const lent = await save(primary, 'createExpense')
    assert.equal(lent.note, 'Тест')
    assert.equal(lent.categoryId, loanCategory)
    assert.equal(lent.returnedOn, null)
    // Больше всех выданных в евро. Второй займ не погашает первый.
    await input(page, 'EUR', '2000', true)
    await shot(page, '04-доход')
    const taken = await save(primary, 'createIncome')
    assert.equal(taken.categoryId, loanCategory)
    assert.equal(taken.returnedOn, null)
    assert.equal(taken.note, null)
    await goTab(page, 'Аналитика')
    const both = async (...args) => {
      await foreground(peer)
      for (const phone of [page, peer]) {
        await checkLoans(phone, ...args)
        assert.equal(await money(phone), walletTotal)
        await checkSpending(phone, baseline)
      }
      assert.deepEqual(await reports(other), baseline)
    }
    await both(1400, 2000)
    const row = (root, record) => root.locator('.loan-row[data-id="' + record.id + '"]')
    await row(card, taken).getByText('Займ', { exact: true }).waitFor()
    await row(card, taken).getByText(/^взял · /).waitFor()
    await row(card, lent).getByText(/^дал · /).waitFor()
    const preview = () => card.locator('.loan-row b').allTextContents()
    assert.deepEqual(await preview(), ['Займ', 'Тест', labels[0]], 'На карточке три последних займа')
    await shot(page, '05-обе-стороны', card)
    const anchor = () => row(card, taken).evaluate((node) => {
      const origin = node.closest('.loans-card').getBoundingClientRect()
      return [node, node.querySelector('strong'), node.querySelector('button')].map((item) => {
        const { x, y, width, height } = item.getBoundingClientRect()
        return [x - origin.x, y - origin.y, width, height]
      })
    })
    const above = await anchor()
    await row(card, lent).evaluate((node) => {
      const slot = node.parentElement
      const start = performance.now()
      window.loanSizes = []
      const sample = () => {
        window.loanSizes.push(slot.getBoundingClientRect().height)
        if (slot.isConnected && performance.now() - start < 8000) requestAnimationFrame(sample)
      }
      sample()
    })
    const marked = await save(button(row(card, lent), 'Вернули'), 'updateExpense')
    assert.equal(marked.id, lent.id)
    assert.equal(marked.returnedOn, today)
    assert.equal(marked.occurredAt, lent.occurredAt)
    assert.equal(marked.amountMinor, lent.amountMinor)
    await row(card, lent).waitFor({ state: 'detached' })
    assert.deepEqual(await anchor(), above, 'Соседняя строка сверху и её кнопка остались на месте')
    const heights = await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches ? null : window.loanSizes)
    if (heights) assert.ok(heights.some((h) => h > 0 && h < heights[0]), 'Строка уходит по кадрам ' + heights)
    assert.deepEqual(await preview(), ['Займ', ...labels.slice(0, 2)], 'Четвёртая строка заняла освободившееся место')
    await checkLoans(page, 1200, 2000, 2)
    await shot(page, '06-отменить', card)
    const undone = await save(button(page.locator('.analytics .toast-undo'), 'Отменить'), 'updateExpense')
    assert.equal(undone.id, lent.id)
    assert.equal(undone.returnedOn, null)
    await checkLoans(page, 1400, 2000)
    assert.deepEqual(await anchor(), above)
    const all = await allLoans(page, 6, 1)
    assert.deepEqual(await all.locator('.loan-row b').allTextContents(), ['Займ', 'Тест', ...labels, 'Гитара'])
    const inList = await save(button(row(all, lent), 'Вернули'), 'updateExpense')
    assert.equal(inList.returnedOn, today)
    await button(row(all, lent), 'Не вернули').waitFor()
    await checkLoanRows(page, 3, 6)
    await shot(page, '06-отменить-в-списке')
    const undoInList = await save(button(all, 'Отменить'), 'updateExpense')
    assert.equal(undoInList.returnedOn, null)
    await button(row(all, lent), 'Вернули').waitFor()
    await button(all, 'Закрыть').tap()
    await all.waitFor({ state: 'detached' })
    const gaveBack = await save(button(row(card, taken), 'Вернул'), 'updateIncome')
    assert.equal(gaveBack.id, taken.id)
    assert.equal(gaveBack.returnedOn, today)
    await both(1400, null, 2)
    const afterMark = await snapshot(other)
    assert.equal(afterMark.expenses.length, before.expenses.length + 1)
    assert.equal(afterMark.incomes.length, before.incomes.length + 1)
    const sheet = await allLoans(page, 6, 2)
    assert.match(plain(await row(sheet, taken).locator('small').textContent()), /^взял · .+ · вернули .+$/)
    await sheet.getByText('Гитара', { exact: true }).waitFor()
    assert.equal(await page.locator('[aria-modal=true]').count(), 1)
    await shot(page, '07-вернул')
    const opened = await save(button(row(sheet, taken), 'Не вернули'), 'updateIncome')
    assert.equal(opened.id, taken.id)
    assert.equal(opened.returnedOn, null)
    await button(row(sheet, taken), 'Вернул').waitFor()
    assert.equal(await button(sheet, 'Не вернули').count(), 1)
    await checkLoanRows(page, 3, 6)
    await button(sheet, 'Закрыть').tap()
    await sheet.waitFor({ state: 'detached' })
    await both(1400, 2000)

    await goTab(page, 'История')
    await page.getByRole('radio', { name: 'Расходы', exact: true }).tap()
    const history = page.locator('.history-expense[data-id="' + lent.id + '"]')
    await history.getByText('Займ · Тест', { exact: true }).waitFor()
    await checkHistoryPositions(page)
    await filter(page, 'Займ')
    await history.waitFor()
    assert.equal(await page.locator('.history-day .history-date b, .history-total-line .history-total').count(), 0)
    await shot(page, '08-история')
    await filter(page, 'Все категории')
    const toggle = lower.locator('.extras-row').getByRole('switch', { name: 'Вернули' })
    const edit = async () => {
      await history.locator('.history-row').tap()
      await page.locator('.app-shell[data-tab="entry"]').waitFor()
      await sleep(650)
      return geometry(page)
    }
    const saveEdit = async () => {
      const result = await save(primary, 'updateExpense')
      assert.equal(result.id, lent.id)
      assert.equal(result.occurredAt, lent.occurredAt)
      await page.locator('.app-shell[data-tab="history"]').waitFor()
      await sleep(600)
      return result
    }
    const editBox = await edit()
    const chipBox = await returnChipGeometry(page)
    assert.equal(await toggle.getAttribute('aria-checked'), 'false')
    assert.equal(await toggle.locator('time').count(), 0)
    await shot(page, '09-без-отметки')
    await toggle.tap()
    assert.equal(await toggle.getAttribute('aria-checked'), 'true')
    const date = toggle.locator('time[datetime="' + today + '"]')
    await date.waitFor()
    assert.ok(await date.evaluate((node) => node.scrollWidth <= node.clientWidth + 1), 'Дата целиком внутри чипа')
    assert.deepEqual(await geometry(page), editBox, 'Отметка с датой не двигает клавиши и кнопку')
    assert.deepEqual(await returnChipGeometry(page), chipBox, 'Чипы не сдвинулись при появлении даты')
    await shot(page, '09-отметка')
    assert.equal((await saveEdit()).returnedOn, today)
    await history.getByText(/вернули /).waitFor()
    await shot(page, '10-дата', history)
    await foreground(peer)
    await checkLoans(peer, 1200, 2000, 2)
    await edit()
    assert.equal(await toggle.getAttribute('aria-checked'), 'true')
    await toggle.tap()
    assert.equal(await toggle.getAttribute('aria-checked'), 'false')
    assert.deepEqual(await geometry(page), editBox, 'Снятие отметки не двигает клавиши и кнопку')
    assert.deepEqual(await returnChipGeometry(page), chipBox, 'Чипы на месте после снятия отметки')
    await toggle.tap()
    await lower.locator('.main-categories > button:not(.selected)').first().tap()
    assert.equal(await toggle.count(), 0)
    assert.deepEqual(await geometry(page), editBox, 'Смена категории не двигает кнопку')
    const ordinary = await saveEdit()
    assert.notEqual(ordinary.categoryId, loanCategory)
    assert.ok(!('returnedOn' in ordinary))
    assert.equal((await reports(other)).spending.totalMinor, baseline.spending.totalMinor + lent.amountMinor)
    await history.locator('.history-row strong:not(.debt-muted)').waitFor()
    const regularBox = await edit()
    await chooseDebt(page, lower)
    assert.equal(await toggle.getAttribute('aria-checked'), 'false')
    assert.deepEqual(await geometry(page), regularBox, 'Правка — выбран займ')
    assert.equal((await saveEdit()).returnedOn, null)
    await goTab(page, 'Аналитика')
    await both(1400, 2000)

    const settings = button(page, 'Настроить экран')
    const changeLayout = async (target, field) => {
      const saved = page.waitForResponse((response) => response.request().method() === 'PATCH'
        && new URL(response.url()).pathname === '/api/me/settings'
        && response.request().postDataJSON().settings?.analyticsBlocks?.[field]?.includes('loans'))
      await target.tap()
      await page.locator('.screen-edit-done').tap()
      assert.equal((await saved).status(), 200)
      await sleep(500)
    }
    await settings.tap()
    const block = page.locator('.edit-card-list .drag-row').filter({ hasText: 'Займы' })
    const icon = await block.locator('.block-icon svg path').getAttribute('d')
    assert.ok(icon)
    await shot(page, '11-значок', block)
    await changeLayout(button(page, 'Размер «Займы»: большая, сделать маленькой'), 'small')
    const small = page.locator('.loans-card.small')
    await small.getByText('вам должны 1 400 €', { exact: true }).waitFor()
    await small.getByText('вы должны 2 000 €', { exact: true }).waitFor()
    await small.getByText('вы должны 3 000 ₽', { exact: true }).waitFor()
    assert.equal(await small.locator('button').count(), 0)
    await shot(page, '11-маленькая', small)
    await settings.tap()
    await changeLayout(button(page, 'Убрать «Займы»'), 'hidden')
    assert.equal(await card.count(), 0)
    await settings.tap()
    const slot = button(page, 'Вернуть «Займы»')
    assert.equal(await slot.evaluate((node) => getComputedStyle(node).borderTopStyle), 'dashed')
    assert.equal(await slot.locator('.block-icon svg path').getAttribute('d'), icon)
    await shot(page, '12-пунктир', slot)
    await changeLayout(slot.locator('.edit-sign'), 'shown')
    await small.waitFor()
    assert.equal(await peer.locator('.loans-card.small').count(), 0)
    await goTab(page, 'История')
    await page.locator('button.history-inbox').tap()
    const review = page.locator('.card-review-page')
    const reviewSave = review.locator('.review-save')
    await reviewSave.waitFor()
    await sleep(500)
    const reviewBox = await saveGeometry(reviewSave)
    await review.locator('.main-categories button').first().tap()
    assert.deepEqual(await saveGeometry(reviewSave), reviewBox, 'Разбор — обычная категория')
    await chooseDebt(page, review, true)
    assert.deepEqual(await saveGeometry(reviewSave), reviewBox, 'Разбор — выбран займ')
    assert.equal(await page.locator('[aria-modal=true]').count(), 1, 'Осталась только страница разбора')
    await shot(page, '14-разбор')

    await goTab(peer, 'Расход')
    const direct = entry(peer)
    const first = direct.locator('.main-categories button').first()
    assert.equal(await first.getAttribute('aria-pressed'), 'false')
    assert.equal(await first.evaluate((node) => getComputedStyle(node).borderStyle), 'dashed')
    await shot(peer, '15-плитка')
    const original = await geometry(peer)
    await button(direct, 'Займ').tap()
    assert.equal(await first.getAttribute('aria-pressed'), 'true')
    assert.equal(await first.evaluate((node) => getComputedStyle(node).borderStyle), 'solid')
    assert.deepEqual(await geometry(peer), original, 'Плитка на экране — выбран «Займ»')
    assert.equal(await direct.locator('.debt-chip, .debt-hint').count(), 0)
    await shot(peer, '16-займ')
    assert.deepEqual(errors, [])
    console.log('✓', theme, viewport, 'Координаты клавиш и кнопки совпадают, оба участника видят изменения')
  } finally {
    await Promise.all(phones.map((phone) => phone.close()))
    // Только собственные записи сценария и только версии, подтверждённые при сохранении.
    for (const [id, { table, version }] of [...records].reverse()) {
      await api(port, 'DELETE', home + '/' + table + '/' + id, { version }, member)
    }
  }
}
try {
  for (const theme of ['light', 'dark']) await scenario(theme)
} finally {
  for (const original of saved) {
    await patch(original.who, original.personal, home)
    await patch(original.who, { analyticsBlocks: null })
    await patch(original.who, original.account)
  }
}
