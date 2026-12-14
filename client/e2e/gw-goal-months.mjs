// Этап 04 после stand.mjs demo. WebKit, 430×932, две темы.
// node client/e2e/gw-goal-months.mjs --port=4604 --shots=/tmp/gw-04
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { goTab, guard, patchSettings, pinLocalState, sleep } from './common.mjs'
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
const next = date(1)
const nextName = next.toLocaleString('ru-RU', { month: 'long' })
const put = (suffix, amountMinor) => api(port, 'PUT', home + '/goal' + suffix, { amountMinor, tz: TZ }, stand.set.member('Саша'))
const errors = []
const plain = (value) => value.replace(/\s+/g, ' ').trim()
const row = (page) => page.locator('.analytics-cards .balance-card').getByRole('button', { name: /^Цель/ })
const sheet = (page) => page.getByRole('dialog', { name: 'Цель месяца', exact: true })
const sheetHeight = (page) => sheet(page).evaluate((form) => form.getBoundingClientRect().height)
const editor = (page) => page.getByRole('dialog', { name: /^Цель на / })
const list = (page) => sheet(page).getByRole('group', { name: 'По месяцам' })
const month = (page, offset) => list(page).getByRole('button').nth(offset)
const input = (page) => sheet(page).getByRole('textbox', { name: 'Откладывать каждый месяц' })
const save = (dialog) => dialog.getByRole('button', { name: 'Сохранить' }).tap()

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

async function showList(page, amount) {
  await row(page).filter({ hasText: amount }).tap()
  await list(page).waitFor()
  assert.equal(await list(page).getByRole('button').count(), 13)
  assert.equal(plain(await input(page).inputValue()), amount)
}

async function closeSheet(page) {
  await sheet(page).getByRole('button', { name: 'Закрыть' }).tap()
  await sheet(page).waitFor({ state: 'hidden' })
}

async function checkAmount(page, offset, expected, own) {
  const amount = month(page, offset).getByText(expected, { exact: true })
  await amount.waitFor()
  const weight = await amount.evaluate((node) => Number(getComputedStyle(node).fontWeight))
  assert.equal(weight >= 700, own, `Месяц +${offset} · ${expected}, жирным только своя сумма`)
}

async function shot(page, theme, name) {
  if (!shots) return
  await sleep(600)
  const path = join(shots, `${theme}-${name}.png`)
  await page.screenshot({ path, scale: 'css' })
  console.log(path)
}

async function checkList(page) {
  const box = await list(page).evaluate((node) => ({
    up: node.scrollTop, down: node.scrollHeight - node.scrollTop - node.clientHeight,
    firstVisible: [...node.children].findIndex((row) => row.offsetTop + row.offsetHeight > node.scrollTop + 1),
    heights: [...node.children].map((row) => row.offsetHeight),
    past: [...node.children].slice(0, -13).map((row) => row.innerText),
  }))
  assert.ok(box.up > 0 && box.down > 0, 'Список листается в обе стороны')
  assert.equal(box.firstVisible, box.past.length - 2, 'При открытии сверху видны два прошлых месяца')
  assert.equal(box.heights.length, 25)
  assert.ok(box.heights.every((height) => height >= 44))
  assert.match(plain(box.past.at(-2)), /40 000.*44 000 ✓/)
  assert.match(plain(box.past.at(-1)), /40 000.*21 000$/)
  assert.match(await month(page, 0).innerText(), /пока/)
}

const { goal } = await api(port, 'GET', `${home}/bootstrap?tz=${encodeURIComponent(TZ)}`)
const own = (offset) => goal.months?.find((item) => item.month === monthKey(date(offset)))?.amountMinor
assert.ok(goal?.plans.at(-1)?.amountMinor === 40_000_00 && !own(0) && own(1) === 60_000_00 && own(4) === 20_000_00,
  'Запустите на стенде с данными stand.mjs demo этапа 04')

for (const theme of ['light', 'dark']) {
  let sasha, zhenya
  try {
    // У следующего месяца в demo уже своя сумма. Начинаем с общей на обоих телефонах.
    await put('/months/' + monthKey(next), null)
    sasha = await open('Саша', theme)
    zhenya = await open('Женя', theme)
    const page = sasha.page, second = zhenya.page
    await showList(page, '40 000')
    await checkList(page)
    await checkAmount(page, 1, '40 000', false)
    await month(page, 1).tap()
    await editor(page).getByText(`Только на ${nextName} ${next.getFullYear()}.`, { exact: true }).waitFor()
    assert.equal(await editor(page).getByRole('button', { name: /Как в остальные/ }).count(), 0)
    await editor(page).getByRole('textbox').fill('60000')
    await save(editor(page))
    await checkAmount(page, 1, '60 000', true)
    await checkAmount(page, 4, '20 000', true)
    assert.equal(plain(await input(page).inputValue()), '40 000')
    // WebKit может прокрутить список при locator.tap() на неактивной странице.
    await closeSheet(page)
    await showList(page, '40 000')
    await checkList(page)
    await shot(page, theme, '2.2-edit')
    await month(page, 1).tap()
    assert.equal(plain(await editor(page).getByRole('textbox').inputValue()), '60 000')
    await editor(page).getByText(/В среднем оставалось 35\s100, больше всего — 55\s000 в /).waitFor()
    await editor(page).getByRole('button', { name: 'Как в остальные месяцы — 40 000' }).waitFor()
    await shot(page, theme, '2.3')
    await editor(page).getByRole('button', { name: 'Закрыть' }).tap()

    await foreground(second)
    await showList(second, '40 000')
    await checkAmount(second, 1, '60 000', true)
    await closeSheet(second)

    const height = await sheetHeight(page)
    await input(page).fill('45000')
    await sheet(page).getByRole('heading', { name: 'Прошлые месяцы' }).waitFor()
    await sheet(page).getByText('Вышло бы в 2 из 6', { exact: true }).waitFor()
    assert.ok(Math.abs(await sheetHeight(page) - height) <= 2, 'При показе проверки высота шторки сохраняется')
    await input(page).fill('40000')
    await list(page).waitFor()
    assert.ok(Math.abs(await sheetHeight(page) - height) <= 2, 'При возврате списка высота шторки сохраняется')
    await input(page).fill('45000')
    await save(sheet(page))
    await showList(page, '45 000')
    await checkList(page)
    for (const offset of [0, 2, 3]) await checkAmount(page, offset, '45 000', false)
    await checkAmount(page, 1, '60 000', true)
    await checkAmount(page, 4, '20 000', true)
    await closeSheet(page)

    // Сбрасывает второй участник. На первом телефоне видна новая общая сумма вместо своей.
    await foreground(second)
    await showList(second, '45 000')
    await checkAmount(second, 1, '60 000', true)
    await month(second, 1).tap()
    await editor(second).getByRole('button', { name: 'Как в остальные месяцы — 45 000' }).tap()
    await checkAmount(second, 1, '45 000', false)
    await closeSheet(second)
    await foreground(page)
    await showList(page, '45 000')
    await checkAmount(page, 1, '45 000', false)
    await checkAmount(page, 4, '20 000', true)
    console.log(`✓ ${theme} · 2.2 и 2.3, своя сумма, правка общей и сброс, оба участника`)
  } finally {
    await zhenya?.close()
    await sasha?.close()
    await put('', 40_000_00)
    await put('/months/' + monthKey(next), 60_000_00)
  }
}
assert.deepEqual(errors, [], 'Необработанные ошибки WebKit')
