// WebKit, 430×932. После demo: node client/e2e/gw-card-year.mjs --port=4612 --shots=<папка>
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { goTab, guard, pinClock, pinLocalState, sleep } from './common.mjs'
import { gwStand, openGwStand } from './gw-stand.mjs'
import { api, parseArgs } from './perf/common.mjs'
import { gwMonths, TZ } from './perf/gw-plan.mjs'

guard(3 * 60_000, 'gw-card-year.mjs')
const { flags } = parseArgs(process.argv.slice(2))
const port = Number(flags.port ?? 4612)
const shots = typeof flags.shots === 'string' ? flags.shots : null
if (shots) mkdirSync(shots, { recursive: true })

const stand = await gwStand(port)
const [member, other] = stand.set.profile.members
const home = `/api/workspaces/${stand.workspaceId}`
const settings = async (who) => (await api(port, 'GET', '/api/session', undefined, who)).settings ?? {}
const patch = (settings) => api(port, 'PATCH', '/api/me/settings', { settings }, member)
const currency = (analyticsCurrency) => api(port, 'PATCH', home + '/me/settings', { settings: { analyticsCurrency } }, member)
const text = async (locator) => (await locator.textContent()).replace(/\s/g, ' ')
const months = gwMonths().filter((month) => month.finished)
const first = months[0], last = months.at(-1)
const saved = [38, 41, 47, 30, 55, 12, 43, 46, 52, -8, 44, 21]
const title = 'Осталось за год'
const shown = ['balance', 'pace', 'incomes']
const hidden = ['trend', 'categories', 'tags', 'weekdays', 'top', 'calendar', 'money']

async function scenario(theme) {
  await patch({ analyticsBlocks: null, analyticsPeriod: 'month', theme: null, textSize: null, accent: null })
  await patch({ analyticsBlocks: { shown, small: shown, hidden } })
  const errors = []
  const { page, context, close } = await openGwStand({ stand, theme, engine: 'webkit', setup: async (context) => {
    await pinLocalState(context)
    context.on('page', (page) => page.on('pageerror', (error) => errors.push(error.message)))
  } })
  const card = page.locator('.analytics-cards .year-card')
  const buttons = card.getByRole('group', { name: 'Осталось по месяцам' }).getByRole('button')
  const edit = page.getByRole('button', { name: 'Настроить экран' })
  const done = page.locator('.screen-edit-done')
  const shot = async (id, item = card) => {
    await item.evaluate((node) => node.scrollIntoView({ block: 'center', inline: 'nearest' }))
    await sleep(450)
    const box = await item.boundingBox()
    const nav = await page.locator('.bottom-nav').boundingBox()
    assert.ok(box && nav && box.x >= 0 && box.x + box.width <= 430 && box.y >= 0 && box.y + box.height <= nav.y + 1,
      `${id}: карточка целиком над вкладками, ${JSON.stringify({ box, nav })}`)
    assert.ok(await item.evaluate((node) => node.scrollWidth <= node.clientWidth + 1), 'карточка помещается по ширине')
    if (shots) {
      const path = join(shots, `${theme}-${id}.png`)
      await page.screenshot({ path, scale: 'css' })
      // В списке снимков большой вид назван 6.4, в макете это нижняя карточка 6.3.
      if (id === '6.4') copyFileSync(path, join(shots, `${theme}-6.3.png`))
    }
    console.log(`✓ ${theme} ${id}`)
    return box
  }
  try {
    assert.deepEqual(page.viewportSize(), { width: 430, height: 932 })
    await goTab(page, 'Аналитика')
    await page.locator('.analytics-cards').waitFor()
    assert.equal(await card.count(), 0, 'даже с доходами и целью карточка сама не встаёт')
    await edit.tap()
    const slot = page.getByRole('button', { name: `Вернуть «${title}»` })
    assert.equal(await text(slot), title + 'сколько оставалось каждый месяц и цель')
    assert.equal(await slot.evaluate((node) => getComputedStyle(node).borderTopStyle), 'dashed')
    await shot('6.1', slot)
    const reply = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return url.pathname === home + '/analytics/balance' && url.searchParams.get('from') === first.key + '-01'
        && url.searchParams.get('to') === `${last.key}-${last.days}`
    })
    await slot.locator('.edit-sign').tap()
    await done.tap()
    const result = await reply
    assert.equal(result.status(), 200)
    const series = (await result.json()).months
    assert.deepEqual(series.map((item) => item.month), months.map((item) => item.key))
    assert.deepEqual(series.map((item) => (item.incomeMinor - item.expenseMinor) / 100_000), saved)
    await card.getByText('7 из 12', { exact: true }).waitFor()
    assert.equal(await text(card.locator('h2')), title)
    assert.deepEqual((await card.locator('p').allTextContents()).map((value) => value.replace(/\s/g, ' ')), [
      'Доход минус все траты · 12 месяцев', '421 000 RSD', 'в среднем 35 100 в месяц · цель вышла в 7 из 12',
      'Пунктир — цель месяца. ✓ — отложили не меньше.',
    ])
    const box = await shot('6.4')
    assert.equal(box.width, 398)
    const bars = await buttons.evaluateAll((items) => items.map((item) => {
      const bar = item.querySelector('i'), caption = item.querySelector('small')
      const rect = bar.getBoundingClientRect()
      const zero = bar.parentElement.getBoundingClientRect().bottom
      const line = item.querySelector('.goal-line')
      return {
        checked: item.textContent.includes('✓'), font: getComputedStyle(caption).fontSize,
        down: rect.top >= zero - 0.5, height: rect.height, color: getComputedStyle(bar).backgroundColor,
        grey: getComputedStyle(caption).color, dashed: getComputedStyle(line).borderTopStyle,
        goal: zero - line.getBoundingClientRect().bottom,
      }
    }))
    assert.deepEqual(bars.map((bar) => bar.checked), saved.map((value) => value >= 40))
    assert.ok(bars.every((bar) => bar.font === '10px' && bar.dashed === 'dashed' && Math.abs(bar.goal - 52) < 1))
    assert.deepEqual(bars.map((bar) => bar.down), saved.map((value) => value < 0))
    assert.equal(bars[9].color, bars[9].grey, 'единственный минус — серым вниз')
    assert.ok(bars[9].height > 0 && bars[9].height <= 12)
    assert.notEqual(bars[0].color, bars[1].color)
    await buttons.nth(9).tap()
    assert.match(await text(card.getByRole('status')), /Осталось[−-]8 000 RSDЦель40 000 RSD/)
    assert.equal((await card.boundingBox()).height, box.height, 'плашка не раздвигает карточки')
    await buttons.nth(9).tap()
    await card.getByRole('status').waitFor({ state: 'hidden' })

    await edit.tap()
    const save = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/me/settings'
      && response.request().method() === 'PATCH' && response.request().postDataJSON().settings?.analyticsBlocks?.small?.includes('year'))
    await page.getByRole('button', { name: `Размер «${title}»: большая, сделать маленькой` }).tap()
    await done.tap()
    assert.equal((await save).status(), 200)
    await page.locator('.year-card.small').waitFor()
    assert.equal(await text(card), title + '12 месяцев421 000цель вышла в 7 из 12')
    assert.equal(await buttons.count(), 0)
    assert.equal((await shot('6.5')).width, 194)

    // PUT /goal закрытый месяц уже не принимает. Подставляем только в ответ этому браузеру
    // свою цель для второго столбика (41 000), общие записи на стенде не трогаем.
    await patch({ analyticsBlocks: { shown: ['year'], hidden: [...shown, ...hidden] } })
    const bootstrap = (url) => url.pathname === home + '/bootstrap'
    await page.route(bootstrap, async (route) => {
      const response = await route.fetch()
      const json = await response.json()
      json.goal.months.push({ month: months[1].key, amountMinor: 60_000_00, currency: 'RSD' })
      await route.fulfill({ response, json })
    })
    await page.reload()
    await goTab(page, 'Аналитика')
    await card.getByText('6 из 12', { exact: true }).waitFor()
    const changed = await buttons.evaluateAll((items) => items.map((item) => {
      const line = item.querySelector('.goal-line')
      return { checked: item.textContent.includes('✓'),
        goal: line.parentElement.getBoundingClientRect().bottom - line.getBoundingClientRect().bottom }
    }))
    assert.deepEqual(changed.map((bar) => bar.checked), bars.map((bar, index) => index !== 1 && bar.checked))
    assert.ok(changed.every((bar, index) => Math.abs(bar.goal - (index === 1 ? 78 : bars[index].goal)) < 1))
    await page.unroute(bootstrap)

    // В первом месяце демо доход уже есть, но ни одного месяца с доходом ещё не закончилось.
    // Сдвигаем только часы следующей страницы. Записи обоих участников остаются на месте.
    await pinClock(context, new Date(first.year, first.month - 1, 15, 12))
    await page.reload()
    await goTab(page, 'Аналитика')
    await card.getByText('Доходы — только за этот месяц').waitFor()
    assert.equal(await text(card), title + 'Доходы — только за этот месяцПокажем, когда закончится первый месяц с доходом. Прошлые доходы можно внести на «Расходе».')
    assert.equal(await card.getByRole('button').count(), 0)
    assert.equal((await shot('6.6')).width, 398)
    assert.deepEqual(errors, [], 'ошибки страницы')
  } finally {
    await close()
  }
}

const { analyticsBlocks = null, analyticsPeriod = null, theme = null, textSize = null, accent = null } = await settings(member)
const otherLayout = (await settings(other)).analyticsBlocks
const original = await api(port, 'GET', home + '/bootstrap?tz=' + encodeURIComponent(TZ), undefined, member)
const analyticsCurrency = original.settings?.analyticsCurrency
try {
  if (analyticsCurrency && analyticsCurrency !== 'RSD') await currency('RSD')
  for (const theme of ['light', 'dark']) await scenario(theme)
  assert.deepEqual((await settings(other)).analyticsBlocks, otherLayout, 'раскладка второго участника осталась прежней')
} finally {
  await patch({ analyticsBlocks: null, analyticsPeriod, theme, textSize, accent })
  if (analyticsBlocks) await patch({ analyticsBlocks })
  if (analyticsCurrency && analyticsCurrency !== 'RSD') await currency(analyticsCurrency)
}
