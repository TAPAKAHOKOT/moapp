// Этап 06 после stand.mjs demo. WebKit, 430×932 и низкие экраны, два участника, две темы.
// node client/e2e/gw-week-line.mjs --port=4606 --shots=/tmp/gw-06
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { goTab, guard, pinLocalState, sleep } from './common.mjs'
import { gwStand, openGwStand } from './gw-stand.mjs'
import { api, parseArgs } from './perf/common.mjs'
import { GW_WORKSPACE, TZ } from './perf/gw-plan.mjs'

guard(240_000, 'gw-week-line')
const { flags } = parseArgs(process.argv.slice(2))
const port = Number(flags.port ?? 4606)
const stand = await gwStand(port)
const shots = flags.shots
if (shots) mkdirSync(shots, { recursive: true })
const home = `/api/workspaces/${stand.workspaceId}`
const request = (as, method, path, body) => api(port, method, path, body, stand.set.member(as))
const settings = (as, patch) => request(as, 'PATCH', '/api/me/settings', { settings: patch })
const plain = (text) => text.replace(/\s+/g, ' ').trim()
const entry = (page) => page.locator('.entry-view')
const line = (page) => entry(page).getByRole('button', { name: 'Неделя до цели', exact: true })
const label = async (page) => plain(await line(page).innerText())
const errors = []

async function shot(page, theme, name) {
  if (!shots) return
  await sleep(600)
  const path = join(shots, `${theme}-${name}.png`)
  await page.screenshot({ path, scale: 'css' })
  console.log(path)
}

async function open(as, theme) {
  await settings(as, { entryBlocks: null, analyticsPeriod: 'month', analyticsBlocks: null, textSize: null })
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
    await line(page).waitFor()
    return phone
  } catch (error) {
    await phone.close()
    throw error
  }
}

async function geometry(page, { key, minKey }) {
  const box = await entry(page).evaluate((root) => {
    const save = root.querySelector('.entry-lower-live .entry-save .primary')
    const rows = [...root.querySelectorAll('.entry-card:not(.aside) .amount-row, .entry-week, .entry-today, .entry-usual, .extras-row, .keypad, .categories, .entry-save')]
      .filter((node) => !node.closest('.entry-lower-preview'))
      .map((node) => {
        const { top, bottom } = node.getBoundingClientRect()
        const area = node.closest('.entry-rows')?.getBoundingClientRect()
        const clip = (y) => area ? Math.min(area.bottom, Math.max(area.top, y)) : y
        return { name: node.classList[0], top: clip(top), bottom: clip(bottom) }
      })
    return {
      width: innerWidth, height: innerHeight, rows,
      heights: [...root.querySelectorAll('.keypad:not([inert]) button')].map((key) => key.getBoundingClientRect().height),
      weekHeight: root.querySelector('.entry-week').getBoundingClientRect().height,
      hintTop: root.querySelector('.week-text small').getBoundingClientRect().top,
      titleBottom: root.querySelector('.week-text b').getBoundingClientRect().bottom,
      scroll: [root, root.closest('.page-slot')].some((node) => node.scrollHeight > node.clientHeight || node.scrollTop !== 0),
      save: save.textContent, bottom: save.getBoundingClientRect().bottom, end: root.getBoundingClientRect().bottom,
      nav: document.querySelector('.bottom-nav').getBoundingClientRect().top,
    }
  })
  const details = JSON.stringify(box)
  assert.equal(box.heights.length, 12)
  if (key) assert.ok(box.heights.every((value) => Math.abs(value - key) < .5), `Клавиши по ${key} pt · ${details}`)
  else assert.ok(box.heights.every((value) => value >= minKey), `Клавиши от ${minKey} pt · ${details}`)
  assert.ok(box.hintTop >= box.titleBottom, `Подсказка ниже заголовка · ${details}`)
  assert.ok(box.weekHeight >= 44 && box.rows[1].name === 'entry-week', `Положение строки · ${details}`)
  for (const [index, row] of box.rows.entries()) {
    if (index) assert.ok(box.rows[index - 1].bottom <= row.top, `Наложение рядов · ${details}`)
  }
  assert.equal(box.scroll, false, `Экран без прокрутки · ${details}`)
  assert.equal(box.save, 'Введите сумму')
  assert.ok(box.bottom <= box.end && box.bottom < box.nav, `Сохранение целиком выше капсулы · ${details}`)
}

// Дата демо меняется. Подставляем длинную подсказку miss для ввода в EUR
// прямо в кнопку, чтобы проверить перенос без изменения цели и записей.
async function wrappedHint(page) {
  const original = page.viewportSize()
  try {
    for (const [width, height] of [[375, 667], [320, 568], [568, 320]]) {
      await page.setViewportSize({ width, height })
      const boxes = await line(page).evaluate(async (week) => {
        const root = document.documentElement
        const hint = week.querySelector('.week-text small')
        const text = hint.textContent
        const size = root.dataset.textSize
        const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        const measure = async () => {
          await frame()
          const area = week.closest('.entry-rows').getBoundingClientRect()
          const row = week.getBoundingClientRect()
          const label = hint.getBoundingClientRect()
          return { top: row.top - area.top, bottom: area.bottom - row.bottom, hint: area.bottom - label.bottom,
            key: week.closest('.entry-view').querySelector('.keypad button').getBoundingClientRect().height }
        }
        try {
          root.dataset.textSize = 'large'
          const large = await measure()
          hint.textContent = 'чтобы не уйти в минус — по 18 750 RSD в неделю'
          const miss = await measure()
          delete root.dataset.textSize
          return [large, miss, await measure()]
        } finally {
          hint.textContent = text
          if (size) root.dataset.textSize = size
          else delete root.dataset.textSize
          await frame()
        }
      })
      for (const box of boxes) {
        assert.ok(box.top >= 0 && box.bottom >= 0 && box.hint >= 0 && box.key >= 44,
          `Вся неделя видна без прокрутки · ${width}×${height} · ${JSON.stringify(box)}`)
      }
    }
  } finally {
    await page.setViewportSize(original)
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  }
}

async function compactLayouts(sasha, zhenya) {
  const sizes = [
    { width: 430, height: 739, minKey: 44 },
    { width: 414, height: 736, minKey: 44 },
    { width: 375, height: 667, minKey: 44 },
    { width: 320, height: 568, minKey: 44 },
    { width: 568, height: 320, minKey: 44 },
    { width: 667, height: 375, minKey: 44 },
    { ...sasha.viewportSize(), key: 52 },
  ]
  const shown = ['week', 'today', 'usual', 'tags', 'keypad', 'tiles', 'note']
  await settings('Женя', { entryBlocks: { shown, hidden: [] } })
  await zhenya.reload()
  // У Саши теги рядом с заметкой. У Жени ждём загрузки отдельного ряда над клавиатурой.
  await entry(sasha).locator('.extras-row:has(.extra-note) .tag-strip').waitFor()
  await entry(zhenya).locator('.entry-rows:first-child .extras-row .tag-strip').waitFor()
  for (const page of [sasha, zhenya]) {
    await line(page).waitFor()
    await entry(page).locator('.entry-today').waitFor()
    await entry(page).locator('.entry-usual').waitFor()
    for (const { width, height, ...keys } of sizes) {
      await page.setViewportSize({ width, height })
      await page.waitForFunction(([w, h]) => innerWidth === w && innerHeight === h, [width, height])
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      if (width < height) await geometry(page, keys)
      const positions = () => entry(page).evaluate((root) => {
        const buttons = root.querySelectorAll('.keypad button, .entry-lower-live .entry-save .primary')
        return [...buttons].map((button) => {
          const { x, y, width, height } = button.getBoundingClientRect()
          return { x, y, width, height }
        })
      })
      const start = await positions()
      assert.equal(start.length, 13)
      assert.ok(start.every((box) => box.height >= 44), JSON.stringify(start))
      if (height === 568) {
        const scrolled = await entry(page).locator('.entry-lower-live .entry-rows').evaluateAll((rows) => {
          for (const row of rows) row.scrollTop = row.scrollHeight
          return rows.some((row) => row.scrollTop > 0)
        })
        assert.ok(scrolled, 'На самом низком экране прокручиваются дополнительные строки')
        assert.deepEqual(await positions(), start)
      }
      await entry(page).getByRole('radio', { name: 'Доход' }).tap()
      assert.deepEqual(await positions(), start, `Доход · ${width}×${height}`)
      await entry(page).getByRole('radio', { name: 'Расход' }).tap()
      assert.deepEqual(await positions(), start, `Расход · ${width}×${height}`)
    }
  }
}

// Ждём ответа на личную настройку, чтобы проверить её и после новой загрузки.
async function toggle(page, name, add, theme) {
  await page.locator('.screen-edit-open').tap()
  await page.locator('.entry-arrange').waitFor()
  if (theme) {
    await page.getByRole('button', { name: 'Переставить «Неделя до цели»' }).waitFor()
    await shot(page, theme, '3.5')
  }
  const action = page.getByRole('button', { name: `${add ? 'Вернуть' : 'Убрать'} «${name}»` })
  if (add && name === 'Неделя до цели') assert.match(await action.innerText(), /по сколько тратить до конца месяца/)
  if (add) await action.evaluate((node) => node.scrollIntoView({ block: 'center', inline: 'nearest' }))
  const [answer] = await Promise.all([
    page.waitForResponse((response) => response.request().method() === 'PATCH' && new URL(response.url()).pathname === '/api/me/settings'
      && Boolean(response.request().postDataJSON()?.settings?.entryBlocks)),
    action.tap(),
  ])
  assert.equal(answer.status(), 200)
  await page.locator('.screen-edit-done').tap()
  await page.locator('.entry-arrange').waitFor({ state: 'hidden' })
  return (await answer.json()).settings.entryBlocks
}

async function checkPersonal(first, second) {
  const week = 'Неделя до цели'
  const removed = await toggle(first, week, false)
  assert.ok(removed.hidden.includes('week'))
  await first.reload()
  await entry(first).getByRole('radio', { name: 'Расход' }).waitFor()
  assert.equal(await line(first).count(), 0)
  await second.reload()
  await line(second).waitFor()
  await toggle(second, week, false)
  assert.equal(await line(second).count(), 0)
  await toggle(first, week, true)
  await line(first).waitFor()
  assert.equal(await line(second).count(), 0)
  await toggle(second, week, true)
  assert.equal(await label(second), await label(first))
}

// demo зависит от даты. Сверяем число по четырём строкам и дням месяца, включая последние шесть дней.
async function calculation(page, theme) {
  const text = await label(page)
  await line(page).tap()
  const sheet = page.getByRole('dialog', { name: 'Неделя до цели' })
  await sheet.getByRole('heading', { name: 'Остальные траты по неделям' }).waitFor()
  const rows = sheet.locator('.balance-row:not(.net)')
  assert.equal(await rows.count(), 4)
  assert.match(await rows.first().innerText(), /^(Пришло|Ждём)/)
  const [income, obligatory, goal, spent] = (await rows.locator('b').allTextContents()).map((value) => Number(value.replace(/\D/g, '')))
  assert.deepEqual([income, obligatory, goal], [210000, 68700, 40000], 'Нужны данные stand.mjs demo')
  const now = new Date()
  const last = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate()
  const days = last - now.getDate() + 1
  const rest = income - obligatory - goal - spent
  const amount = rest < 0 ? rest + goal : rest
  const limit = Math.round((days >= 7 && amount > 0 ? amount * 7 / days : Math.abs(amount)) / 50) * 50
  const value = plain(limit.toLocaleString('ru-RU'))
  if (rest < 0) assert.match(text, /Цель .* не выйдет/)
  else if (days < 7) assert.match(text, /До конца .* можно/)
  else {
    assert.match(text, /Дальше\s*по .* в неделю/)
    assert.ok(plain(await sheet.innerText()).includes(`÷ ${days} × 7 = ${value} в неделю`))
  }
  const shown = text.match(/\d[\d ]*/)?.[0]
  assert.equal(Number(shown?.replaceAll(' ', '')), limit, `В строке ожидали ${value} · ${text}`)
  const weeks = sheet.locator('.week-bars > div')
  assert.equal(await weeks.count(), Math.ceil(last / 7))
  assert.match(await weeks.nth(Math.floor((now.getDate() - 1) / 7)).innerText(), /· эта/)
  if (theme) await shot(page, theme, '3.2')
  await sheet.getByRole('button', { name: 'Закрыть' }).tap()
  await sheet.waitFor({ state: 'hidden' })
  return rest
}

async function balance(page, theme) {
  const text = await label(page)
  await goTab(page, 'Аналитика')
  const row = page.locator('.analytics-cards .balance-goal')
  const hint = plain(await row.locator('.goal-caption').innerText())
  if (text.includes('не выйдет')) assert.match(hint, /^в .* не выйдет$/)
  else assert.ok(text.toLowerCase().replace(/\s/g, '').startsWith(hint.replace(/\s/g, '')), `${text} · ${hint}`)
  await shot(page, theme, '2.5')
  await row.tap()
  const sheet = page.getByRole('dialog', { name: 'Цель месяца', exact: true })
  const height = () => sheet.evaluate((node) => node.getBoundingClientRect().height)
  const grid = sheet.getByRole('group', { name: 'По месяцам' })
  await grid.waitFor()
  const initial = await height()
  await grid.getByRole('button', { name: /^Каждый месяц/ }).tap()
  await sheet.getByRole('textbox', { name: 'Откладывать каждый месяц' }).fill('45000')
  await sheet.getByRole('heading', { name: 'Прошлые месяцы' }).waitFor()
  assert.ok(Math.abs(await height() - initial) <= 2, 'При вводе шторка цели не прыгает')
  await sheet.getByRole('button', { name: 'Закрыть' }).tap()
  const exit = page.getByRole('alertdialog', { name: 'Выйти без сохранения?' })
  await exit.getByRole('button', { name: 'Выйти', exact: true }).tap()
  await exit.waitFor({ state: 'hidden' })
  await goTab(page, 'Расход')
  assert.equal(await label(page), text, 'После выхода без сохранения строка недели не меняется')
}

async function offlineExpense(phone, before) {
  const { page, context } = phone
  const previous = await label(page)
  await context.setOffline(true)
  for (const name of '5000') await entry(page).locator('.keypad').getByRole('button', { name, exact: true }).tap()
  await entry(page).locator('.categories').getByRole('button', { name: 'Продукты' }).tap()
  await entry(page).getByRole('button', { name: /^Сохранить 5\s000/ }).tap()
  await page.waitForFunction((before) => {
    const node = document.querySelector('button.entry-week')
    return node && node.innerText.replace(/\s+/g, ' ').trim() !== before
  }, previous, { timeout: 3000 })
  assert.equal(await calculation(page), before - 5000, 'Без сети на остальные траты сразу осталось на 5 000 меньше')
  // Возвращаем связь и убираем только свою тестовую запись после подтверждения сервера.
  const [answer] = await Promise.all([
    page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === home + '/sync'
      && response.request().postDataJSON().operations.some((item) => item.type === 'createExpense' && item.payload.amountMinor === 5000_00), { timeout: 30000 }),
    context.setOffline(false),
  ])
  const sent = answer.request().postDataJSON().operations.find((item) => item.type === 'createExpense' && item.payload.amountMinor === 5000_00)
  const result = (await answer.json()).results.find((item) => item.operationId === sent.operationId)
  assert.equal(result?.status, 'applied')
  assert.equal(result.expense.id, sent.payload.id)
  await request('Саша', 'DELETE', `${home}/expenses/${result.expense.id}`, { version: result.expense.version })
}

const members = ['Саша', 'Женя']
const original = new Map()
for (const as of members) {
  const { entryBlocks = null, analyticsBlocks = null, analyticsPeriod = null, textSize = null, theme = null } =
    (await request(as, 'GET', '/api/session')).settings ?? {}
  original.set(as, { entryBlocks, analyticsBlocks, analyticsPeriod, textSize, theme })
}
const { settings: member = {} } = await request('Саша', 'GET', home + '/bootstrap?tz=' + encodeURIComponent(TZ))
const { categoryOrder = null, analyticsCurrency = null, lastCurrency = null } = member
const patchMember = (settings) => request('Саша', 'PATCH', home + '/me/settings', { settings })
try {
  await patchMember({ categoryOrder: null, analyticsCurrency: null, lastCurrency: null })
  for (const theme of ['light', 'dark']) {
    let sasha, zhenya
    try {
      sasha = await open('Саша', theme)
      zhenya = await open('Женя', theme)
      const page = sasha.page
      assert.equal(await label(page), await label(zhenya.page))
      await geometry(page, { key: 59 })
      await wrappedHint(page)
      const layout = await toggle(page, 'Как обычно', true)
      assert.ok(layout.waiting.includes('week'))
      await geometry(page, { key: 59 })
      await shot(page, theme, '3.1')
      const before = await calculation(page, theme)
      await balance(page, theme)
      await toggle(page, 'Сегодня', true, theme)
      await entry(page).locator('.entry-today').waitFor()
      await entry(page).getByRole('group', { name: 'Как обычно' }).waitFor()
      await geometry(page, { key: 52 })
      await shot(page, theme, '3.1-all')
      await checkPersonal(page, zhenya.page)
      await entry(page).getByRole('radio', { name: 'Доход' }).tap()
      assert.equal(await entry(page).locator('.entry-week').count(), 0)
      await entry(page).getByRole('radio', { name: 'Расход' }).tap()
      await compactLayouts(page, zhenya.page)
      await offlineExpense(sasha, before)
      console.log(`✓ ${theme} · строка недели, шторка, Итог, личная раскладка и трата без сети`)
    } finally {
      await zhenya?.close()
      await sasha?.close()
    }
  }
} finally {
  await patchMember({ categoryOrder, analyticsCurrency, lastCurrency })
  for (const [as, saved] of original) {
    await settings(as, { entryBlocks: null })
    await settings(as, saved)
  }
}
assert.deepEqual(errors, [], 'Необработанные ошибки WebKit')
