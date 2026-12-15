// Этап 05 после stand.mjs demo. WebKit, 430×932, два участника, две темы.
// node client/e2e/gw-obligatory.mjs --port=4605 --shots=/tmp/gw-05
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { goTab, guard, patchSettings, pinLocalState, sleep } from './common.mjs'
import { gwStand, openGwStand } from './gw-stand.mjs'
import { api, parseArgs } from './perf/common.mjs'
import { GW_WORKSPACE, monthKey, OBLIGATORY, TZ } from './perf/gw-plan.mjs'

guard(240_000, 'gw-obligatory')
const { flags } = parseArgs(process.argv.slice(2))
const port = Number(flags.port ?? 4605)
const stand = await gwStand(port)
const shots = flags.shots
if (shots) mkdirSync(shots, { recursive: true })
const home = `/api/workspaces/${stand.workspaceId}`
const put = (changes) => api(port, 'PUT', home + '/goal', { ...changes, tz: TZ }, stand.set.member('Саша'))
const now = new Date()
const next = monthKey(new Date(now.getFullYear(), now.getMonth() + 1, 1))
const names = OBLIGATORY.map((item) => item.name)
const errors = []
const plain = (text) => text.replace(/\s+/g, ' ').trim()
const goalRow = (page) => page.locator('.analytics-cards .balance-card').getByRole('button', { name: /^Цель/ })
const goal = (page) => page.getByRole('dialog', { name: 'Цель месяца', exact: true })
const nextTile = (page) => goal(page).getByRole('group', { name: 'По месяцам' }).getByRole('button').nth(2)
const height = (page) => page.getByRole('dialog').evaluate((node) => node.getBoundingClientRect().height)
const row = (page) => goal(page).getByRole('button', { name: /^Обязательные траты/ })
const sheet = (page) => page.getByRole('dialog', { name: 'Обязательные траты', exact: true })
const option = (page, name) => sheet(page).getByRole('checkbox', { name: new RegExp('^' + name) })
const save = (page) => sheet(page).getByRole('button', { name: 'Сохранить' })
const back = (page) => sheet(page).getByRole('button', { name: 'К цели', exact: true })
const summary = (page) => sheet(page).getByText('≈ 68 700 в месяц. На остальное за весь месяц ≈ 101 300.', { exact: true })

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
      await switcher.tap()
      await page.locator('.workspace-option').filter({ hasText: /^Дом\s*(Владелец|Участник)/ }).tap()
      await switcher.filter({ hasText: GW_WORKSPACE.name }).waitFor()
    }
    await goTab(page, 'Аналитика')
    await goalRow(page).filter({ hasText: /40\s000\sRSD/ }).waitFor()
    return phone
  } catch (error) {
    await phone.close()
    throw error
  }
}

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

async function checkSelection(page) {
  await row(page).getByText('≈ 68 700', { exact: true }).waitFor()
  await nextTile(page).getByText('60 000', { exact: true }).waitFor()
  await row(page).tap()
  await back(page).waitFor()
  assert.equal(await sheet(page).getByRole('checkbox', { checked: true }).count(), 3)
  for (const name of names) assert.ok(await option(page, name).isChecked(), name)
  await summary(page).waitFor()
}

const data = await api(port, 'GET', `${home}/bootstrap?tz=${encodeURIComponent(TZ)}`)
const active = data.categories.filter((item) => !item.archivedAt)
const original = active.filter((item) => item.obligatory)
assert.deepEqual(original.map((item) => item.name).sort(), [...names].sort(), 'Нужны отметки stand.mjs demo этапа 05')
assert.equal(data.goal.months.find((item) => item.month === next)?.amountMinor, 60_000_00, 'Нужна своя сумма этапа 04')
const restore = { obligatoryCategoryIds: original.map((item) => item.id), months: [{ month: next, amountMinor: 60_000_00 }] }

for (const theme of ['light', 'dark']) {
  let sasha, zhenya
  try {
    await put({ obligatoryCategoryIds: [], months: [{ month: next, amountMinor: null }] })
    sasha = await open('Саша', theme)
    zhenya = await open('Женя', theme)
    const page = sasha.page, second = zhenya.page
    await goalRow(second).tap()
    await row(second).getByText('не отмечены').waitFor()
    await goal(second).getByRole('button', { name: 'Закрыть' }).tap()
    await goal(second).waitFor({ state: 'hidden' })

    await goalRow(page).tap()
    await row(page).getByText('не отмечены').waitFor()
    const before = await height(page)
    const writes = []
    page.on('request', (request) => {
      if (request.method() === 'PUT' && new URL(request.url()).pathname === home + '/goal') writes.push(request.postDataJSON())
    })
    await row(page).tap()
    await back(page).waitFor()
    assert.equal(await page.getByRole('dialog').count(), 1)
    assert.equal(await sheet(page).getByRole('button', { name: 'Готово' }).count(), 0)
    assert.ok(await save(page).isDisabled())
    assert.ok(Math.abs(await height(page) - before) <= 2, 'Высота сохраняется при переходе к категориям')
    const options = sheet(page).getByRole('checkbox')
    assert.equal(await options.count(), active.length)
    assert.equal(await sheet(page).getByRole('checkbox', { checked: true }).count(), 0)
    assert.ok(await options.evaluateAll((rows) => rows.every((node) => node.offsetHeight >= 44)))
    for (const { name, amount } of OBLIGATORY) {
      const item = option(page, name)
      assert.equal(plain(await item.getByText(/≈/).textContent()), plain(`≈ ${amount.toLocaleString('ru-RU')}`))
      await item.tap()
      assert.ok(await item.isChecked(), name)
    }
    await summary(page).waitFor()
    await back(page).tap()
    await row(page).getByText('≈ 68 700', { exact: true }).waitFor()
    assert.ok(Math.abs(await height(page) - before) <= 2, 'После «К цели» высота шторки та же')
    await goal(page).getByRole('button', { name: 'Закрыть' }).tap()
    await page.getByRole('alertdialog', { name: 'Выйти без сохранения?' }).getByRole('button', { name: 'Отмена' }).tap()
    await nextTile(page).tap()
    await goal(page).getByRole('textbox').fill('60000')
    await goal(page).getByRole('textbox').blur()
    await checkSelection(page)
    assert.equal(writes.length, 0, 'При переходах черновик не отправляется')
    const box = await save(page).boundingBox()
    assert.ok(box && box.y > 0 && box.height >= 44 && box.y + box.height <= 932, '«Сохранить» видно целиком')
    await save(page).tap()
    await sheet(page).waitFor({ state: 'hidden' })
    assert.equal(writes.length, 1)
    assert.deepEqual(writes[0].months, restore.months)
    assert.deepEqual(writes[0].obligatoryCategoryIds.sort(), [...restore.obligatoryCategoryIds].sort())

    await goalRow(page).tap()
    await row(page).getByText('≈ 68 700', { exact: true }).waitFor()
    await goal(page).getByText(/^Пока отложили в /).waitFor()
    await shot(page, theme, 'b1')
    await checkSelection(page)
    assert.ok(await save(page).isDisabled())
    await shot(page, theme, '3.3')

    // Оба приложения остались открыты. Женя получает выбор Саши через новый bootstrap.
    await foreground(second)
    await goalRow(second).tap()
    await checkSelection(second)
    console.log(`✓ ${theme} · три отметки и сумма месяца за одно сохранение, список и Б1 у обоих участников`)
  } finally {
    await zhenya?.close()
    await sasha?.close()
    await put(restore)
  }
}
assert.deepEqual(errors, [], 'Необработанные ошибки WebKit')
