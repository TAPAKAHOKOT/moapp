// WebKit, 430×932. После demo: node client/e2e/gw-card-incomes.mjs --port=4611 --shots=<папка>
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { guard, pinLocalState, sleep } from './common.mjs'
import { gwStand, openGwStand } from './gw-stand.mjs'
import { api, parseArgs } from './perf/common.mjs'
import { gwMonths, SALARY } from './perf/gw-plan.mjs'

guard(3 * 60_000, 'gw-card-incomes.mjs')
const { flags } = parseArgs(process.argv.slice(2))
const port = Number(flags.port ?? 4611)
const shots = typeof flags.shots === 'string' ? flags.shots : null
if (shots) mkdirSync(shots, { recursive: true })
const stand = await gwStand(port)
const [member, other] = stand.set.profile.members
const settings = async (who) => (await api(port, 'GET', '/api/session', undefined, who)).settings ?? {}
const patch = (settings) => api(port, 'PATCH', '/api/me/settings', { settings }, member)
const plain = (value) => value.replace(/\s/g, ' ')
const text = async (locator) => plain(await locator.textContent())
const months = gwMonths()
const current = months.at(-1)
// Как demo, берём только прошедшие дни. С 1-го по 5-е зарплата этого месяца ещё не записана.
const paid = current.elapsed >= SALARY.day
const caption = new Intl.DateTimeFormat('ru-RU', { month: 'long' }).format(new Date(current.year, current.month - 1, 1))

async function analytics(page) {
  await page.locator('.bottom-nav').getByRole('button', { name: 'Аналитика' }).tap()
  await page.locator('.analytics-cards').waitFor()
  await sleep(650)
}

async function scenario(theme) {
  const errors = []
  // «Доходы» добавим вручную. В демо между маленькими «Деньгами» и «Темпом» сами встанут «Займы».
  const shown = ['balance', 'trend', 'categories', 'weekdays', 'money', 'pace']
  await patch({ analyticsBlocks: null, analyticsPeriod: 'month', theme: null })
  await patch({ analyticsBlocks: { shown, small: shown, hidden: ['tags', 'top', 'calendar'] } })
  const { page, close } = await openGwStand({ stand, theme, engine: 'webkit', setup: async (context) => {
    await pinLocalState(context)
    context.on('page', (page) => page.on('pageerror', (error) => errors.push(error.message)))
  } })
  const card = page.locator('.analytics-cards .incomes-card')
  const edit = page.getByRole('button', { name: 'Настроить экран' })
  const done = page.locator('.screen-edit-done')
  const shot = async (id, item = card) => {
    // Карточка может целиком помещаться в окне, но заходить под плавающие вкладки.
    await item.evaluate((node) => node.scrollIntoView({ block: 'center', inline: 'nearest' }))
    await sleep(450)
    const box = await item.boundingBox()
    const nav = await page.locator('.bottom-nav').boundingBox()
    assert.ok(box && box.x >= 0 && box.x + box.width <= 430 && box.y >= 0 && box.y + box.height <= nav.y + 1,
      `${id}: карточка целиком над вкладками, ${JSON.stringify({ box, nav })}`)
    if (shots) await page.screenshot({ path: join(shots, `${theme}-${id}.png`), scale: 'css' })
    console.log(`✓ ${theme} ${id}`)
  }
  try {
    assert.deepEqual(page.viewportSize(), { width: 430, height: 932 })
    await analytics(page)
    assert.equal(await card.count(), 0, '«Доходы» сами не встают')
    await edit.tap()
    const slot = page.getByRole('button', { name: 'Вернуть «Доходы»' })
    assert.equal(await text(slot), 'Доходыоткуда пришло, полгода по источникам')
    assert.equal(await slot.evaluate((node) => getComputedStyle(node).borderTopStyle), 'dashed')
    await shot('6.1', slot)
    const reply = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return url.pathname.endsWith('/analytics/balance') && url.searchParams.get('sources') === '6'
    })
    await slot.locator('.edit-sign').tap()
    await done.tap()
    const result = await reply
    assert.equal(result.status(), 200)
    const { complete, sourcesByMonth } = await result.json()
    assert.equal(complete, true)
    assert.deepEqual(sourcesByMonth.map(({ month }) => month), months.slice(-6).map(({ key }) => key))
    await card.getByText(`За ${caption} и полгода по источникам`).waitFor()
    const rows = card.locator('.balance-row')
    assert.equal(await rows.count(), 2)
    assert.match(await text(rows.first()), paid ? /^Зарплата · 5-го\+210 000$/ : /^Зарплата · в .+ не было0$/)
    assert.match(await text(rows.last()), /^Подработка · в .+ не было0$/)
    assert.ok((await text(card)).includes(`В среднем ${paid ? '215 800' : '217 000'} в месяц за полгода`))
    const buttons = card.getByRole('group', { name: 'Доходы по месяцам' }).getByRole('button')
    assert.equal(await buttons.count(), 6)
    const colors = (marks) => marks.evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).backgroundColor))
    const dots = await colors(rows.locator('i'))
    assert.notEqual(dots[0], dots[1])
    assert.deepEqual(await colors(buttons.nth(4).locator('i')), dots, 'в прошлом месяце оба источника')
    assert.deepEqual(await colors(buttons.last().locator('i')), paid ? dots.slice(0, 1) : [])
    await shot('6.4')
    await buttons.nth(4).tap()
    assert.match(await text(card.getByRole('status')), /Зарплата210 000 RSDПодработка35 000 RSD/)
    await buttons.nth(4).tap()
    await card.getByRole('status').waitFor({ state: 'hidden' })

    await edit.tap()
    const saved = page.waitForResponse((response) => response.url().endsWith('/api/me/settings')
      && response.request().method() === 'PATCH'
      && response.request().postDataJSON()?.settings?.analyticsBlocks?.small?.includes('incomes'))
    await page.getByRole('button', { name: 'Размер «Доходы»: большая, сделать маленькой' }).tap()
    await done.tap()
    assert.equal((await saved).status(), 200, 'размер сохранился в личной раскладке')
    await page.locator('.incomes-card.small').waitFor()
    const title = await card.getByRole('heading', { name: 'Доходы' }).evaluate((node) => {
      const css = getComputedStyle(node)
      return [Math.round(100 * parseFloat(css.fontSize) / Number(css.getPropertyValue('--text-scale'))) / 100, css.whiteSpace]
    })
    assert.deepEqual(title, [13, 'normal'])
    const small = await text(card)
    assert.ok(small.startsWith(`Доходыза ${caption}`), small)
    assert.match(small, paid ? /\+210 000Зарплата$/ : /0в .+ не было$/)
    assert.equal(await buttons.count(), 0)
    await shot('6.5')

    // Пустое полугодие до начала демо. Не меняем записи ни одного из участников.
    const first = months[0]
    const before = `${first.year - 1}-${String(first.month).padStart(2, '0')}-01`
    await patch({ analyticsPeriod: 'range', analyticsRange: { from: before, to: before },
      analyticsBlocks: { shown: ['incomes'], hidden: [...shown, 'tags', 'top', 'calendar'] } })
    await page.reload()
    await analytics(page)
    await card.getByText('Доходов ещё нет').waitFor()
    assert.ok((await text(card)).includes('Записать доход'))
    await shot('6.6')
    await card.getByRole('heading', { name: 'Доходы' }).waitFor()
    await card.getByRole('button', { name: 'Записать доход' }).tap()
    await page.locator('.page-slot[aria-hidden="false"] .entry-card:not(.aside) [role="radio"][data-kind="income"][aria-checked="true"]').waitFor()
    console.log('✓ Пустая карточка открыла «Расход» в режиме «Доход»')
    assert.deepEqual(errors, [], 'ошибки страницы')
  } finally {
    await close()
  }
}

const { analyticsBlocks = null, analyticsPeriod = null, analyticsRange = null, theme = null } = await settings(member)
const otherLayout = (await settings(other)).analyticsBlocks
try {
  for (const mode of ['light', 'dark']) await scenario(mode)
  assert.deepEqual((await settings(other)).analyticsBlocks, otherLayout, 'раскладка второго участника осталась прежней')
} finally {
  await patch({ analyticsBlocks: null, analyticsPeriod, analyticsRange, theme })
  if (analyticsBlocks) await patch({ analyticsBlocks })
}
