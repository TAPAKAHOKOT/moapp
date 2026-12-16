// WebKit, 430×932, после demo. node client/e2e/gw-tempo.mjs --port=4607 --shots=/tmp/gw-07
import { countsInTotals } from '../../server/src/shared/debts.ts'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { goTab, guard, pinLocalState, sleep } from './common.mjs'
import { gwStand, openGwStand } from './gw-stand.mjs'
import { api, parseArgs } from './perf/common.mjs'
import { dateKey, GW_WORKSPACE, gwMonths, OBLIGATORY, SALARY, TZ } from './perf/gw-plan.mjs'

guard(180_000, 'gw-tempo')
const { flags } = parseArgs(process.argv.slice(2))
const port = Number(flags.port ?? 4607)
const stand = await gwStand(port)
const shots = flags.shots
if (shots) mkdirSync(shots, { recursive: true })
const home = `/api/workspaces/${stand.workspaceId}`
const request = (as, method, path, body) => api(port, method, path, body, stand.set.member(as))
const account = (as, settings) => request(as, 'PATCH', '/api/me/settings', { settings })
const currency = (as, analyticsCurrency) => request(as, 'PATCH', home + '/me/settings', { settings: { analyticsCurrency } })
const bootstrap = (as) => request(as, 'GET', home + '/bootstrap?tz=' + encodeURIComponent(TZ))
const plain = (value) => value.replace(/\s+/g, ' ').trim()
const amount = (value) => plain(value.toLocaleString('ru-RU', { maximumFractionDigits: 0 }))
const compact = (value) => plain(value.toLocaleString('ru-RU', { notation: 'compact', maximumFractionDigits: 1 }))
const card = (page) => page.locator('.analytics-cards .chart-card').filter({ has: page.getByRole('heading', { name: 'Темп', exact: true }) })
const errors = []

const data = await bootstrap('Саша')
const marked = data.categories.filter((item) => item.obligatory && !item.archivedAt)
assert.deepEqual(marked.map((item) => item.name).sort(), OBLIGATORY.map((item) => item.name).sort(), 'Нужны отметки stand.mjs demo')
const ids = marked.map((item) => item.id)

// На стенде даты настоящие. У трёх обязательных категорий суммы постоянны, зарплата пришла или ожидается.
const now = new Date()
const today = dateKey(now)
const { key, days, elapsed } = gwMonths(now).at(-1)
const span = elapsed < 7 ? 28 : elapsed
const start = dateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - span))
const rent = OBLIGATORY.find((item) => item.name === 'Аренда')
const rentId = marked.find((item) => item.name === rent.name).id
let total = 0, other = 0, rentPaid = 0
for (const item of data.expenses) {
  if (!countsInTotals(item) || item.deletedAt || item.voidedAt) continue
  const day = dateKey(new Date(item.occurredAt))
  if (day.startsWith(key) && day <= today) total += item.amountMinor / 100
  if (day >= start && day < today) {
    if (!ids.includes(item.categoryId)) other += item.amountMinor / 100
    if (item.categoryId === rentId) rentPaid += item.amountMinor / 100
  }
}
const obligatory = OBLIGATORY.reduce((sum, item) => sum + item.amount, 0)
const weekly = Math.round(other * 7 / span / 50) * 50
const forecast = obligatory + other * days / span
const saved = SALARY.amount - forecast
const sign = saved < 0 ? '−' : ''
// Если снять отметку с аренды, она попадёт в траты по вчера. В конце месяца и так может остаться плюс.
const savedWithoutRent = SALARY.amount - (obligatory - rent.amount + (other + rentPaid) * days / span)
const old = total / (elapsed + 1) * days
const prefix = elapsed + 1 < days ? '≈ ' : ''

async function open(as, theme) {
  const phone = await openGwStand({ stand, as, theme, engine: 'webkit', setup: async (context) => {
    await pinLocalState(context)
    context.on('page', (page) => page.on('pageerror', (error) => errors.push(`${as} · ${theme} · ${error.message}`)))
  } })
  try {
    const { page } = phone
    assert.deepEqual(page.viewportSize(), { width: 430, height: 932 })
    const switcher = page.locator('.workspace-name-button')
    if (plain(await switcher.textContent()) !== GW_WORKSPACE.name) {
      await switcher.tap()
      await page.locator('.workspace-option').filter({ hasText: /^Дом\s*(Владелец|Участник)/ }).tap()
      await switcher.filter({ hasText: GW_WORKSPACE.name }).waitFor()
    }
    await goTab(page, 'Аналитика')
    await page.getByText('Текущий месяц', { exact: true }).waitFor()
    await card(page).waitFor()
    return phone
  } catch (error) {
    await phone.close()
    throw error
  }
}

async function checkCard(page, theme, small) {
  const pace = card(page)
  const lines = (await pace.locator('p').allTextContents()).map(plain)
  if (small) {
    assert.deepEqual(lines, ['к концу месяца', `≈ ${compact(forecast)}`, `отложится ≈ ${sign}${compact(Math.abs(saved))}`])
  } else {
    assert.deepEqual(lines, ['Если тратить как сейчас, к концу месяца', `≈ ${amount(forecast)} RSD`,
      `обязательные ${amount(obligatory)} + остальные по ${amount(weekly)} в неделю`])
    const row = pace.locator('.balance-row')
    assert.equal(plain(await row.locator('span').textContent()), 'Отложится · цель 40 000')
    const original = page.viewportSize()
    await page.setViewportSize({ ...original, width: 320 })
    assert.ok(await row.evaluate((node) => {
      const goal = node.querySelector('small')
      const box = goal.getBoundingClientRect()
      return box.top >= node.querySelector('b').getBoundingClientRect().bottom
        && box.right <= node.getBoundingClientRect().right && goal.scrollWidth <= goal.clientWidth
    }), 'На узком экране цель целиком под «Отложится»')
    await page.setViewportSize(original)
    assert.equal(plain(await row.locator('b').textContent()), `≈ ${sign}${amount(Math.abs(saved))} RSD`)
  }
  await sleep(500)
  const box = await pace.boundingBox()
  const nav = await page.locator('.bottom-nav').boundingBox()
  assert.ok(box && nav && box.x >= 0 && box.x + box.width <= 430 && box.y > 0 && box.y + box.height <= nav.y,
    `«Темп» целиком над вкладками · ${JSON.stringify({ box, nav })}`)
  assert.equal(box.width, small ? 194 : 398)
  assert.ok(await pace.evaluate((node) => [node, ...node.querySelectorAll('p, span, b')].every((el) => el.scrollWidth <= el.clientWidth + 1)),
    'Весь текст карточки помещается')
  await shot(page, theme, small)
  if (saved < 0) await checkMinus(page, theme, small)
}

async function shot(page, theme, small, suffix = '') {
  if (shots) {
    const path = join(shots, `${theme}-3.4${suffix}${small ? '-small' : ''}.png`)
    await page.screenshot({ path, scale: 'css' })
    console.log(path)
  }
}

async function clearMarks(page) {
  await page.locator('.analytics-cards .balance-goal').tap()
  const goal = page.getByRole('dialog', { name: 'Цель месяца', exact: true })
  await goal.getByRole('button', { name: /^Обязательные траты/ }).tap()
  const sheet = page.getByRole('dialog', { name: 'Обязательные траты', exact: true })
  for (const { name } of marked) {
    const item = sheet.getByRole('checkbox', { name: new RegExp('^' + name) })
    assert.ok(await item.isChecked(), name)
    await item.tap()
  }
  assert.equal(await sheet.getByRole('checkbox', { checked: true }).count(), 0)
  const [answer] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'PUT' && new URL(r.url()).pathname === home + '/goal'),
    sheet.getByRole('button', { name: 'Сохранить' }).tap(),
  ])
  assert.equal(answer.status(), 200)
  await sheet.waitFor({ state: 'hidden' })
  await card(page).getByText(prefix + compact(old), { exact: true }).waitFor()
  assert.doesNotMatch(await card(page).innerText(), /отложится/i)
}

async function foreground(page) {
  const fresh = page.waitForResponse((r) => r.ok() && new URL(r.url()).pathname === home + '/bootstrap')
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

async function checkSecondPhone(page) {
  await foreground(page)
  const pace = card(page)
  await pace.getByText(/^Прошлый месяц целиком/).waitFor()
  assert.equal(plain(await pace.locator('.pace-value').textContent()), `${prefix}${amount(old)} RSD`)
  assert.doesNotMatch(await pace.innerText(), /обязательные|Отложится/)
}

async function checkMinus(page, theme, small) {
  const loss = Math.abs(saved < 0 ? saved : savedWithoutRent)
  const value = card(page).getByText(small ? `≈ −${compact(loss)}` : `≈ −${amount(loss)} RSD`, { exact: true })
  await value.waitFor()
  const { actual, danger } = await value.evaluate((node) => {
    const probe = document.createElement('span')
    probe.style.color = 'var(--danger)'
    document.body.append(probe)
    const danger = getComputedStyle(probe).color
    probe.remove()
    return { actual: getComputedStyle(node).color, danger }
  })
  assert.equal(actual, danger, 'Отрицательная сумма «Отложится» выделена красным (--danger)')
  await shot(page, theme, small, '-minus')
}

function tempoLayout(small) {
  const first = small ? ['money', 'pace', 'balance', 'trend'] : ['pace', 'trend', 'balance', 'money']
  return {
    shown: [...first, 'categories', 'tags', 'weekdays'], hidden: [], waiting: ['balance', 'money'],
    ...(small ? { small: ['money', 'pace'] } : {}),
  }
}

const original = new Map()
try {
  for (const as of ['Саша', 'Женя']) {
    const { analyticsBlocks = null, analyticsPeriod = null, textSize = null, theme = null, accent = null } =
      (await request(as, 'GET', '/api/session')).settings ?? {}
    const { analyticsCurrency = null } = (await bootstrap(as)).settings ?? {}
    original.set(as, { analyticsCurrency, analyticsBlocks, analyticsPeriod, textSize, theme, accent })
    await currency(as, null)
    await account(as, { analyticsBlocks: null, analyticsPeriod: 'month', theme: null, accent: null, textSize: null })
    await account(as, { analyticsBlocks: tempoLayout(as === 'Женя') })
  }
  for (const theme of ['light', 'dark']) {
    let sasha, zhenya
    try {
      sasha = await open('Саша', theme)
      zhenya = await open('Женя', theme)
      await checkCard(sasha.page, theme, false)
      await checkCard(zhenya.page, theme, true)
      await clearMarks(zhenya.page)
      await checkSecondPhone(sasha.page)
      if (saved >= 0 && savedWithoutRent < 0) {
        await request('Саша', 'PUT', home + '/goal', { obligatoryCategoryIds: ids.filter((id) => id !== rentId), tz: TZ })
        await foreground(sasha.page)
        await foreground(zhenya.page)
        await checkMinus(sasha.page, theme, false)
        await checkMinus(zhenya.page, theme, true)
      } else if (saved >= 0) {
        console.log(`${theme} · на этих данных «Отложится» без минуса даже со снятой отметкой аренды`)
      }
      console.log(`✓ ${theme} · оба размера, «Отложится» и прежний расчёт после снятия отметок у обоих участников`)
    } finally {
      await zhenya?.close()
      await sasha?.close()
      await request('Саша', 'PUT', home + '/goal', { obligatoryCategoryIds: ids, tz: TZ })
    }
  }
} finally {
  for (const [as, { analyticsCurrency, ...settings }] of original) {
    await currency(as, analyticsCurrency)
    await account(as, { analyticsBlocks: null })
    await account(as, settings)
  }
}
assert.deepEqual(errors, [], 'Необработанные ошибки WebKit')
