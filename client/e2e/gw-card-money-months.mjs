// WebKit, 430×932. После demo: node client/e2e/gw-card-money-months.mjs --port=4614 --shots=<папка>
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { guard, pinClock, pinLocalState, sleep } from './common.mjs'
import { gwStand, openGwStand } from './gw-stand.mjs'
import { api, parseArgs } from './perf/common.mjs'
import { dateKey, gwMonths, TZ } from './perf/gw-plan.mjs'

guard(3 * 60_000, 'gw-card-money-months.mjs')
const { flags } = parseArgs(process.argv.slice(2))
const port = Number(flags.port ?? 4614)
const shots = typeof flags.shots === 'string' ? flags.shots : null
if (shots) mkdirSync(shots, { recursive: true })
const stand = await gwStand(port)
const [member, other] = stand.set.profile.members
const settings = async (who) => (await api(port, 'GET', '/api/session', undefined, who)).settings ?? {}
const patch = (settings) => api(port, 'PATCH', '/api/me/settings', { settings }, member)
const plain = (value) => value.replace(/\s/g, ' ').trim()
const text = async (locator) => plain(await locator.textContent())
const value = (label) => Number(label.replace(/[^\d,]/g, '').replace(',', '.'))
const title = 'Деньги по месяцам'
const id = 'money-months'
const today = new Date()
const bootstrap = `/api/workspaces/${stand.workspaceId}/bootstrap?tz=${encodeURIComponent(TZ)}`
const demo = await api(port, 'GET', bootstrap, undefined, member)
const rates = demo.rates.pending ? (await api(port, 'GET', bootstrap + '&afterRates=1', undefined, member)).rates : demo.rates
const rateDay = ['BTC', 'USDT', 'RSD'].map((code) => rates.quoteDates?.[code] ?? rates.date).sort()[0]
const year = rateDay.slice(0, 4) === dateKey(today).slice(0, 4) ? undefined : 'numeric'
const dateLabel = plain(new Date(rateDay).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year, timeZone: 'UTC' })).replace(' г.', '')
const quote = 'по курсу на ' + (rateDay < dateKey(today) ? dateLabel : 'сегодня')
const first = demo.placeAmounts.map(({ day }) => day).sort()[0]
assert.ok(first, 'Нужен стенд после demo')
const firstDay = new Date(`${first}T12:00:00`)
const firstMonth = ['январе', 'феврале', 'марте', 'апреле', 'мае', 'июне', 'июле', 'августе', 'сентябре', 'октябре', 'ноябре', 'декабре'][firstDay.getMonth()]
const ends = gwMonths(today).slice(0, -1).map(({ key, days }) => `${key}-${days}`)
for (const day of ends) {
  const table = rates.daily[day]
  assert.ok(table?.EUR && table.RUB, `курсы валют демо на ${day}`)
}
const { EUR, RUB, BTC, USDT } = rates.daily[dateKey(today)]
const current = 182_300 + 44_960 * RUB + 800 * EUR + .12 * BTC + 1_500 * USDT + Math.round(328_700 * RUB * 100) / 100

async function analytics(page) {
  await page.locator('.bottom-nav').getByRole('button', { name: 'Аналитика' }).tap()
  await page.locator('.analytics-cards').waitFor()
  await sleep(650)
}

async function scenario(theme) {
  const errors = []
  await patch({ analyticsBlocks: null, analyticsPeriod: 'month', theme: null })
  await patch({ analyticsBlocks: {
    shown: ['balance', 'trend', 'categories', 'tags', 'weekdays', 'calendar'], hidden: ['pace', 'top', 'money', 'incomes'],
  } })
  const { page, context, close } = await openGwStand({ stand, theme, engine: 'webkit', setup: async (context) => {
    await pinLocalState(context)
    context.on('page', (page) => page.on('pageerror', (error) => errors.push(error.message)))
  } })
  const card = page.locator('.analytics-cards .money-months-card')
  const chart = card.getByRole('img', { name: 'Деньги по месяцам в валюте RSD' })
  const edit = page.getByRole('button', { name: 'Настроить экран' })
  const done = page.locator('.screen-edit-done')
  const saved = (key) => page.waitForResponse((response) => response.url().endsWith('/api/me/settings')
    && response.request().method() === 'PATCH'
    && response.request().postDataJSON()?.settings?.analyticsBlocks?.[key]?.includes(id))
  const shot = async (figure, item = card) => {
    await item.evaluate((node) => node.scrollIntoView({ block: 'center', inline: 'nearest' }))
    await sleep(500)
    const box = await item.boundingBox()
    const nav = await page.locator('.bottom-nav').boundingBox()
    assert.ok(box && box.x >= 0 && box.x + box.width <= 430 && box.y >= 0 && box.y + box.height <= nav.y + 1,
      `${figure}: карточка целиком над вкладками, ${JSON.stringify({ box, nav })}`)
    if (shots) await page.screenshot({ path: join(shots, `${theme}-${figure}.png`), scale: 'css' })
    console.log(`✓ ${theme} ${figure}`)
  }
  try {
    assert.deepEqual(page.viewportSize(), { width: 430, height: 932 })
    await analytics(page)
    assert.equal(await card.count(), 0, 'даже с кошельками карточка сама не встаёт')
    await edit.tap()
    const slot = page.getByRole('button', { name: `Вернуть «${title}»` })
    assert.equal(await text(slot), `${title}как растёт всё вместе`)
    assert.equal(await slot.evaluate((node) => getComputedStyle(node).borderTopStyle), 'dashed')
    await shot('6.1', slot)
    const added = saved('shown')
    await slot.locator('.edit-sign').tap()
    await done.tap()
    assert.equal((await added).status(), 200)
    await chart.waitFor()
    assert.match(await text(card.locator('.money-total')), /^▲ [\d ]+ за год$/)

    // На 6.4 перед графиком — маленькие «Деньги» и «Темп», затем большие «Доходы».
    const pair = ['balance', 'trend', 'money', 'pace']
    const hidden = ['categories', 'top', 'tags', 'weekdays', 'calendar']
    await patch({ analyticsBlocks: { shown: [...pair, 'incomes', id], small: pair, hidden } })
    await page.reload()
    await analytics(page)
    await card.getByText('Все кошельки вместе, на конец месяца и сейчас').waitFor()
    await card.getByText(quote, { exact: true }).waitFor()
    await chart.waitFor()
    const rows = card.locator('tbody tr')
    assert.equal(await rows.count(), 13, '12 концов месяцев и сейчас')
    assert.equal(await text(rows.last().locator('th')), 'Сейчас')
    const amounts = (await rows.locator('td').allTextContents()).map(value)
    assert.ok(amounts.every((amount) => amount > 0))
    assert.ok(Math.abs(amounts.at(-1) - current) < .01, 'сейчас — сумма всех шести кошельков демо')
    assert.match(await text(card.locator('.money-total')), /^▲ [\d ]+ за год$/)
    await shot('6.4')
    const before = await card.boundingBox()
    const box = await chart.boundingBox()
    assert.equal(box.height, 120)
    const position = { x: box.width - 8, y: box.height / 2 }
    await chart.tap({ position })
    const hint = card.getByRole('status')
    assert.match(await text(hint), /^СейчасВсего.+ RSD$/)
    assert.equal((await card.boundingBox()).height, before.height, 'касание не сдвигает карточку')
    await chart.tap({ position })
    await hint.waitFor({ state: 'hidden' })

    await edit.tap()
    const resize = (name) => page.getByRole('button', { name: `Размер «${name}»: большая, сделать маленькой` }).tap()
    await resize('Доходы')
    const small = saved('small')
    await resize(title)
    await done.tap()
    assert.equal((await small).status(), 200)
    await page.locator('.money-months-card.small').waitFor()
    await chart.waitFor()
    await card.getByText('за год', { exact: true }).waitFor()
    await card.getByText(quote, { exact: true }).waitFor()
    assert.match(await text(card.locator('.money-total')), /^▲ [\d, ]+ (тыс\.|млн)$/)
    await shot('6.5')
    assert.equal((await chart.boundingBox()).height, 28)
    assert.equal(await rows.count(), 13)

    // Возвращаем только часы страницы к первой сумме. Общие кошельки и их история остаются на месте.
    await patch({ analyticsBlocks: { shown: [id], hidden: [...pair, 'incomes', ...hidden] } })
    await pinClock(context, firstDay)
    await page.reload()
    await analytics(page)
    await card.getByText('Линия появится, когда наберётся два месяца.').waitFor()
    await card.getByText(`Кошельки завели в ${firstMonth}`).waitFor()
    assert.equal(await chart.count(), 0)
    await shot('6.6')
    assert.deepEqual(errors, [], 'ошибки страницы')
  } finally {
    await close()
  }
}

const { analyticsBlocks = null, analyticsPeriod = null, theme = null } = await settings(member)
const otherLayout = (await settings(other)).analyticsBlocks
try {
  for (const theme of ['light', 'dark']) await scenario(theme)
  assert.deepEqual((await settings(other)).analyticsBlocks, otherLayout, 'раскладка второго участника осталась прежней')
} finally {
  await patch({ analyticsBlocks: null, analyticsPeriod, theme })
  if (analyticsBlocks) await patch({ analyticsBlocks })
  assert.deepEqual((await settings(member)).analyticsBlocks ?? null, analyticsBlocks, 'исходная раскладка восстановлена')
}
