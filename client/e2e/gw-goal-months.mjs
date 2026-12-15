// Этап 04 после stand.mjs demo. WebKit, 430×932, две темы.
// node client/e2e/gw-goal-months.mjs --port=4604 --shots=/tmp/gw-04
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { goTab, guard, patchSettings, pinLocalState, sleep, touchDrag } from './common.mjs'
import { gwStand, openGwStand } from './gw-stand.mjs'
import { api, parseArgs } from './perf/common.mjs'
import { GW_WORKSPACE, monthKey, TZ } from './perf/gw-plan.mjs'

guard(240_000, 'gw-goal-months')
const { flags } = parseArgs(process.argv.slice(2))
const port = Number(flags.port ?? 4604)
const stand = await gwStand(port)
const shots = flags.shots
if (shots) mkdirSync(shots, { recursive: true })
const home = `/api/workspaces/${stand.workspaceId}`
const now = new Date()
const date = (offset) => new Date(now.getFullYear(), now.getMonth() + offset, 1)
const change = (offset, amountMinor) => ({ month: monthKey(date(offset)), amountMinor })
const put = (changes) => api(port, 'PUT', home + '/goal', { ...changes, tz: TZ }, stand.set.member('Саша'))
const errors = []
const plain = (value) => value.replace(/\s+/g, ' ').trim()
const row = (page) => page.locator('.analytics-cards .balance-card').getByRole('button', { name: /^Цель/ })
const sheet = (page) => page.getByRole('dialog', { name: 'Цель месяца', exact: true })
const sheetHeight = (dialog) => dialog.evaluate((form) => form.getBoundingClientRect().height)
const grid = (page) => sheet(page).getByRole('group', { name: 'По месяцам' })
const shared = (page) => grid(page).getByRole('button', { name: /^Каждый месяц/ })
const month = (page, offset) => grid(page).getByRole('button').nth(offset + 1)
const input = (page) => sheet(page).getByRole('textbox')
const save = (page) => sheet(page).getByRole('button', { name: 'Сохранить' })
const reset = (page) => sheet(page).getByRole('button', { name: /^Как в остальные месяцы/ })
const close = (page) => sheet(page).getByRole('button', { name: 'Закрыть' })
const exit = (page) => page.getByRole('alertdialog', { name: 'Выйти без сохранения?' })

async function open(as, theme) {
  const phone = await openGwStand({ stand, as, theme, engine: 'webkit', setup: async (context) => {
    await pinLocalState(context)
    context.on('page', (page) => page.on('pageerror', (error) => errors.push(`${as} · ${theme} · ${error.message}`)))
  } })
  try {
    const { page } = phone
    assert.deepEqual(page.viewportSize(), { width: 430, height: 932 })
    await patchSettings(page, { analyticsBlocks: null, analyticsPeriod: 'month' })
    await page.reload()
    const switcher = page.locator('.workspace-name-button')
    if (plain(await switcher.textContent()) !== GW_WORKSPACE.name) {
      await switcher.click()
      await page.locator('.workspace-option').filter({ hasText: /^Дом\s*(Владелец|Участник)/ }).click()
      await switcher.filter({ hasText: GW_WORKSPACE.name }).waitFor()
    }
    await goTab(page, 'Аналитика')
    await row(page).filter({ hasText: /40\s000\sRSD/ }).waitFor()
    return phone
  } catch (error) {
    await phone.close()
    throw error
  }
}

// Оба приложения остаются открытыми. При возврате ждём загрузки общего пространства.
async function foreground(page) {
  const fresh = page.waitForResponse((response) => response.ok() && new URL(response.url()).pathname === home + '/bootstrap')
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

async function shot(page, theme, name) {
  if (!shots) return
  await sleep(600)
  const path = join(shots, `${theme}-${name}.png`)
  await page.screenshot({ path, scale: 'css' })
  console.log(path)
}

async function showGrid(page, amount) {
  await row(page).filter({ hasText: amount }).tap()
  await grid(page).waitFor()
  await sheet(page).getByText(/^Пока отложили в /).waitFor()
  const recorded = await page.locator('.analytics-cards .balance-card .balance-row.net b').evaluateAll((nodes) =>
    nodes[0]?.firstChild?.textContent ?? '—')
  assert.equal(plain(await sheet(page).locator('strong').innerText()), plain(recorded).replace('−', '-'), 'Остаток совпадает с «Итогом»')
  await sheet(page).getByText('Обязательные траты').waitFor()
  assert.ok(await save(page).isDisabled())
  assert.ok(plain(await shared(page).innerText()).includes(amount))
  assert.equal(await input(page).count(), 0)
  const tabs = await sheet(page).locator('.analytics-period button').evaluateAll((buttons) => buttons.map((button) => button.offsetHeight))
  assert.deepEqual(tabs, [44, 44], 'Обе вкладки цели доступны по всей высоте полосы')
  const sizes = await grid(page).getByRole('button').evaluateAll((tiles) =>
    tiles.map((tile) => [tile.offsetTop, tile.offsetWidth, tile.offsetHeight]))
  assert.equal(sizes.length, 14)
  assert.ok(sizes.every(([, width, height]) => width >= 44 && height >= 44))
  const rows = sizes.map(([top]) => top)
  assert.deepEqual([...new Set(rows)].map((top) => rows.filter((y) => y === top).length), [2, 3, 3, 3, 3])
  return sheetHeight(sheet(page))
}

async function sameHeight(page, height, dialog = sheet(page)) {
  const actual = await sheetHeight(dialog)
  assert.ok(Math.abs(actual - height) <= 2, `Высота шторки изменилась с ${height} до ${actual}`)
}

// Меряем относительно шторки, чтобы выезд при открытии не влиял на координаты.
async function gridLayout(page) {
  return grid(page).evaluate((area) => {
    const form = area.closest('form')
    const origin = form.getBoundingClientRect().top
    const top = (node) => node.getBoundingClientRect().top - origin
    return {
      tiles: [...area.querySelectorAll('button')].map((tile) => ({ top: top(tile), height: tile.offsetHeight })),
      save: top(form.querySelector('.primary')),
      scroll: area.scrollTop,
      overflow: area.scrollHeight - area.clientHeight,
    }
  })
}

async function sameLayout(page, before, state) {
  const after = await gridLayout(page)
  assert.equal(after.tiles.length, before.tiles.length)
  for (const [index, tile] of after.tiles.entries()) {
    assert.ok(Math.abs(tile.height - before.tiles[index].height) <= 2, `${state} · высота плитки ${index}`)
    assert.ok(Math.abs(tile.top - before.tiles[index].top) <= 2, `${state} · положение плитки ${index}`)
  }
  assert.ok(Math.abs(after.save - before.save) <= 2, `${state} · положение «Сохранить»`)
  assert.ok(after.overflow <= 2 && Math.abs(after.scroll - before.scroll) <= 2, `${state} · сетка помещается без прокрутки`)
}

async function selectMonth(page, offset, expected) {
  const tile = month(page, offset)
  await tile.tap()
  const selected = date(offset)
  const name = selected.toLocaleString('ru-RU', { month: 'long' })
  const label = `Только на ${name} ${selected.getFullYear()}`
  await sheet(page).getByRole('textbox', { name: label }).waitFor()
  assert.equal(plain(await input(page).inputValue()), expected)
  assert.equal(await tile.getAttribute('aria-pressed'), 'true')
  assert.equal(await page.getByRole('dialog').count(), 1)
  assert.ok(await tile.evaluate((button) => {
    const area = button.closest('[role="group"]').getBoundingClientRect()
    const box = button.getBoundingClientRect()
    return box.top >= area.top - 1 && box.bottom <= area.bottom + 1
  }), 'Выбранный месяц виден целиком')
}

async function checkHistory(page, height) {
  const top = (await save(page).boundingBox()).y
  await sheet(page).getByRole('button', { name: 'Прошлые месяцы' }).tap()
  const table = sheet(page).getByRole('table')
  await table.waitFor()
  assert.equal(await table.getByRole('button').count(), 0)
  assert.equal(await input(page).count(), 0)
  assert.ok(Math.abs((await save(page).boundingBox()).y - top) < 1, '«Сохранить» остаётся на месте')
  const rows = await table.getByRole('row').allInnerTexts()
  assert.equal(rows.length, 13)
  assert.match(plain(rows[1]), /21 000 40 000$/)
  assert.match(plain(rows[2]), /44 000 ✓ 40 000$/)
  assert.match(plain(rows[3]), /−8 000 40 000$/)
  await sameHeight(page, height)
  await sheet(page).getByRole('button', { name: 'Цели', exact: true }).tap()
  await sameHeight(page, height)
}

async function saveDraft(page, expected) {
  const writes = []
  const observe = (request) => {
    if (request.method() === 'PUT' && new URL(request.url()).pathname === home + '/goal') writes.push(request.postDataJSON())
  }
  page.on('request', observe)
  try {
    await save(page).tap()
    await sheet(page).waitFor({ state: 'hidden' })
    assert.equal(writes.length, 1)
    const { tz, ...changes } = writes[0]
    assert.ok(tz)
    assert.deepEqual(changes, expected)
  } finally {
    page.off('request', observe)
  }
}

async function checkOwn(page, offset, expected) {
  const tile = month(page, offset)
  await tile.getByText(expected, { exact: true }).waitFor()
  assert.match(await tile.getAttribute('aria-label'), /своя цель/)
}

const { goal } = await api(port, 'GET', `${home}/bootstrap?tz=${encodeURIComponent(TZ)}`)
const active = goal.months.filter((item) => item.month >= monthKey(now))
const own = (offset) => active.find((item) => item.month === monthKey(date(offset)))?.amountMinor
assert.ok(goal.plans.at(-1)?.amountMinor === 40_000_00 && active.length === 2 && own(1) === 60_000_00 && own(4) === 20_000_00,
  'Запустите на стенде с данными stand.mjs demo этапа 04 без других своих сумм')

for (const theme of ['light', 'dark']) {
  let sasha, zhenya
  try {
    await put({ months: [change(1, null)] })
    sasha = await open('Саша', theme)
    zhenya = await open('Женя', theme)
    const page = sasha.page, second = zhenya.page
    await showGrid(page, '40 000')
    await selectMonth(page, 1, '40 000')
    assert.equal(await reset(page).count(), 0)
    assert.ok(await save(page).isDisabled())
    await input(page).fill('60000')
    await saveDraft(page, { months: [change(1, 60_000_00)] })

    const height = await showGrid(page, '40 000')
    await checkOwn(page, 1, '60 000')
    await checkOwn(page, 4, '20 000')
    assert.doesNotMatch(await month(page, 2).innerText(), /40\s000/)
    assert.ok((await month(page, 12).innerText()).includes(String(date(12).getFullYear())))
    const initial = await gridLayout(page)
    assert.ok(initial.overflow <= 2 && initial.scroll === 0, 'Б1 · сетка помещается без прокрутки')
    await shot(page, theme, 'b1')

    await selectMonth(page, 1, '60 000')
    await input(page).fill('55000')
    await checkOwn(page, 1, '55 000')
    await sheet(page).getByText(/В среднем оставалось 35\s100, больше всего — 55\s000 в /).waitFor()
    assert.equal(plain(await reset(page).innerText()), 'Как в остальные месяцы — 40 000')
    await sameHeight(page, height)
    await sameLayout(page, initial, 'Б2')
    await shot(page, theme, 'b2')
    await selectMonth(page, 12, '40 000')
    await sameLayout(page, initial, 'Последний месяц без своей суммы')
    await input(page).fill('0')
    await sheet(page).getByRole('alert').filter({ hasText: '· нужна целая сумма больше нуля' }).waitFor()
    await sameLayout(page, initial, 'Ошибка при вводе')
    await input(page).fill('25000')
    await sameLayout(page, initial, 'Последний месяц со своей суммой')
    await checkHistory(page, height)
    assert.equal(plain(await input(page).inputValue()), '25 000')
    await checkOwn(page, 1, '55 000')

    // Смахивание и крестик задают один вопрос. Отмена возвращает черновик.
    const handle = await sheet(page).getByRole('heading', { name: 'Цель месяца' }).boundingBox()
    const from = { x: handle.x + 10, y: handle.y + 10 }
    await touchDrag(page, null, from, { x: from.x, y: from.y + 360 })
    await sameHeight(page, height, exit(page))
    await exit(page).getByRole('button', { name: 'Отмена' }).tap()
    await sameHeight(page, height)
    await checkOwn(page, 12, '25 000')
    await close(page).tap()
    await exit(page).getByRole('button', { name: 'Выйти' }).tap()
    await exit(page).waitFor({ state: 'hidden' })

    await showGrid(page, '40 000')
    await shared(page).tap()
    await input(page).fill('45000')
    await sheet(page).getByText('Вышло бы в 2 из 6', { exact: true }).waitFor()
    for (const offset of [0, 2, 3]) await month(page, offset).getByText('45 000', { exact: true }).waitFor()
    await checkOwn(page, 1, '60 000')
    await checkOwn(page, 4, '20 000')
    await sameHeight(page, height)
    await sameLayout(page, initial, 'Б3')
    await shot(page, theme, 'b3')
    await input(page).fill('40000')
    assert.ok(await save(page).isDisabled())
    await sameHeight(page, height)
    await input(page).fill('45000')
    await checkHistory(page, height)
    assert.equal(plain(await input(page).inputValue()), '45 000')
    await saveDraft(page, { amountMinor: 45_000_00 })

    // Женя видит правки Саши. Сброс и две новые суммы отправляются вместе.
    await foreground(second)
    await showGrid(second, '45 000')
    await checkOwn(second, 1, '60 000')
    await checkOwn(second, 4, '20 000')
    await selectMonth(second, 1, '60 000')
    assert.equal(plain(await reset(second).innerText()), 'Как в остальные месяцы — 45 000')
    await reset(second).tap()
    assert.equal(plain(await input(second).inputValue()), '45 000')
    await selectMonth(second, 2, '45 000')
    await input(second).fill('50000')
    await selectMonth(second, 12, '45 000')
    await input(second).fill('25000')
    await saveDraft(second, { months: [change(1, null), change(2, 50_000_00), change(12, 25_000_00)] })
    await foreground(page)
    await showGrid(page, '45 000')
    await checkOwn(page, 2, '50 000')
    await checkOwn(page, 4, '20 000')
    await checkOwn(page, 12, '25 000')
    await selectMonth(page, 1, '45 000')
    assert.equal(await reset(page).count(), 0)

    // После удаления снова доступна первая постановка, история остаётся.
    await sheet(page).getByRole('button', { name: 'Убрать цель' }).tap()
    const remove = page.getByRole('alertdialog', { name: 'Убрать цель?' })
    await sameHeight(page, height, remove)
    await remove.getByRole('button', { name: 'Убрать', exact: true }).tap()
    await row(page).filter({ hasText: 'Поставить' }).tap()
    await input(page).waitFor()
    assert.equal(await grid(page).count(), 0)
    assert.equal(await sheet(page).getByRole('button', { name: 'Прошлые месяцы' }).count(), 0)
    assert.ok(await save(page).isDisabled())
    await input(page).fill('40000')
    await sheet(page).getByText('Вышло бы в 4 из 6', { exact: true }).waitFor()
    await shot(page, theme, 'b4')
    const firstHeight = await sheetHeight(sheet(page))
    await close(page).tap()
    await sameHeight(page, firstHeight, exit(page))
    await exit(page).getByRole('button', { name: 'Отмена' }).tap()
    await sameHeight(page, firstHeight)
    await saveDraft(page, { amountMinor: 40_000_00 })
    console.log(`✓ ${theme} · Б1–Б4, история, выход, общая сумма и несколько правок, оба участника`)
  } finally {
    await zhenya?.close()
    await sasha?.close()
    await put({ amountMinor: 40_000_00, months: [change(1, 60_000_00), change(2, null), change(4, 20_000_00), change(12, null)] })
  }
}
assert.deepEqual(errors, [], 'Необработанные ошибки WebKit')
