// На стенде с demo: node client/e2e/gw-moex.mjs --port=4615 --shots=/tmp/15-shots
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { guard, pinLocalState, sleep } from './common.mjs'
import { GW_VIEWPORT, gwStand, openGwStand } from './gw-stand.mjs'
import { api, parseArgs } from './perf/common.mjs'

guard(180_000, 'gw-moex')
const { flags } = parseArgs(process.argv.slice(2))
const port = Number(flags.port ?? 4615)
const shots = typeof flags.shots === 'string' ? flags.shots : null
if (shots) mkdirSync(shots, { recursive: true })
const stand = await gwStand(port)
const home = `/api/workspaces/${stand.workspaceId}`
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
const bootstrap = () => api(port, 'GET', `${home}/bootstrap?tz=${encodeURIComponent(tz)}`)
const data = await bootstrap()
const broker = data.places.find((item) => item.name === 'Брокер' && item.kind === 'shares')
assert.ok(broker, 'Нужен демо-«Брокер». Запустите stand.mjs demo')
const positions = data.positions.filter((item) => item.placeId === broker.id && !item.archivedAt)
assert.deepEqual(positions.map((item) => [item.name, item.moex?.secid ?? null]),
  [['Акция A', 'SBER'], ['Акция B', null], ['Фонд C', 'TMOS']])
const manual = positions[1]
const path = `${home}/positions/${manual.id}`
const days = (snapshot) => snapshot.positionDays.filter((item) => item.positionId === manual.id).sort((a, b) => a.day.localeCompare(b.day))
const original = days(data).at(-1)
const today = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
const date = (day) => new Date(day).toLocaleDateString('ru-RU', {
  day: 'numeric', month: 'long', timeZone: 'UTC', ...(day.slice(0, 4) !== today.slice(0, 4) ? { year: 'numeric' } : {}),
}).replace(' г.', '')
const errors = []
const plain = (text) => text.replace(/\s+/g, ' ').trim()
const button = (scope, name) => scope.getByRole('button', { name, exact: true })

async function run(theme, as) {
  const { page, close } = await openGwStand({ stand, theme, as, engine: 'webkit', setup: async (context) => {
    await pinLocalState(context)
    context.on('page', (tab) => tab.on('pageerror', (error) => errors.push(error.message)))
  } })
  const shot = async (name) => {
    if (!shots) return
    await sleep(450)
    const file = join(shots, `${theme}-${name}.png`)
    await page.screenshot({ path: file, scale: 'css' })
    console.log(file)
  }
  const sheet = page.getByRole('dialog', { name: 'Брокер', exact: true })
  const tile = page.locator('.money-place', { has: page.getByText('Брокер', { exact: true }) })
  const row = sheet.locator('button.position', { hasText: 'Акция B' })
  const editor = sheet.getByRole('group', { name: 'Акция или фонд', exact: true })
  const price = editor.getByLabel('Цена за штуку')
  const query = editor.getByLabel('Поиск на Мосбирже')
  const layout = async () => [(await editor.boundingBox()).height, (await button(sheet, 'Сохранить').boundingBox()).y]
  try {
    assert.deepEqual(page.viewportSize(), GW_VIEWPORT)
    await page.locator('.bottom-nav button:has-text("Аналитика")').click()
    await tile.click()
    await row.waitFor()
    await shot('5.4-before')
    await row.click()
    await price.waitFor()
    await sleep(400)
    await shot('5.5-before')
    const before = await layout()
    await button(editor, 'Найти на Мосбирже ›').click()
    assert.equal(await page.getByRole('dialog').count(), 1)
    await query.fill('sber')
    const match = button(editor, 'Акция A · SBER')
    await match.waitFor()
    assert.deepEqual(await layout(), before)
    await shot('5.5-search')
    await match.click()
    await button(editor, 'Отвязать').waitFor()
    const saved = await bootstrap()
    assert.deepEqual(saved.positions.find((item) => item.id === manual.id).moex, { secid: 'SBER', board: 'TQBR', lost: false })
    const latest = days(saved).at(-1)
    assert.equal(latest.sharesE6, original.sharesE6)
    assert.equal(latest.priceE4, 18_403_500)
    assert.deepEqual(days(saved).filter((item) => item.day < today), days(data).filter((item) => item.day < today))
    const caption = `1 840,35 ₽ · с Мосбиржи, ${date(latest.priceDay)}`
    assert.equal(plain(await editor.locator('.moex-price').textContent()), caption)
    assert.equal(await price.count(), 0)
    await shot('5.5-after')
    await button(editor, 'Свернуть акцию').click()
    assert.match(plain(await row.textContent()), /40 шт\. × 1 840,35 ₽/)
    assert.doesNotMatch(await row.textContent(), /Мосбирж/)
    await shot('5.4-after')
    await button(sheet, 'Сохранить').click()
    await sheet.waitFor({ state: 'hidden' })
    await tile.click()
    await row.click()
    await button(editor, 'Отвязать').click()
    await price.waitFor()
    assert.equal(plain(await price.inputValue()), '1 840,35')
    assert.equal((await bootstrap()).positions.find((item) => item.id === manual.id).moex, null)

    await editor.getByLabel('Сколько штук').fill('41')
    await button(editor, 'Найти на Мосбирже ›').click()
    await query.fill('aapl')
    await button(editor, 'Акция D · AAPL').click()
    await editor.getByText('Эта бумага торгуется в USD, а место — в ₽', { exact: true }).waitFor()
    const refused = await layout()
    await query.fill('сбой')
    await editor.getByText('Мосбиржа не отвечает. Цену можно вписать руками.', { exact: true }).waitFor()
    assert.deepEqual(await layout(), refused)
    await button(editor, 'Назад').click()
    assert.equal(await editor.getByLabel('Сколько штук').inputValue(), '41')
    assert.equal(plain(await price.inputValue()), '1 840,35')
    assert.equal((await bootstrap()).positions.find((item) => item.id === manual.id).moex, null)
  } finally {
    await close()
    // Демо после проверки снова содержит две привязки и одну ручную цену.
    await api(port, 'DELETE', `${path}/moex`, {})
    await api(port, 'PUT', `${path}/days/${today}`, { shares: original.sharesE6 / 1e6, price: original.priceE4 / 1e4 })
  }
}

await run('light', stand.set.profile.members[0].key)
await run('dark', stand.set.profile.members[1].key)
assert.deepEqual(errors, [])
console.log('WebKit · 5.4 и 5.5 · поиск, привязка, дата торгов, отвязка, валюта и сбой ISS проверены')
