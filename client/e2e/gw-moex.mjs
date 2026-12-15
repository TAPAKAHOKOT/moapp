// На стенде с demo: node client/e2e/gw-moex.mjs --port=4615 --shots=/tmp/15-shots
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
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
const second = data.places.find((item) => item.name === 'Второй брокер')
const euro = data.positions.find((item) => item.placeId === second?.id && item.name === 'Акция D' && !item.archivedAt)
assert.ok(euro && !euro.moex && euro.currency === 'EUR', 'Нужна ручная Акция D в евро из demo')
const days = (snapshot, id) => snapshot.positionDays.filter((item) => item.positionId === id).sort((a, b) => a.day.localeCompare(b.day))
const today = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
const date = (day) => new Date(day).toLocaleDateString('ru-RU', {
  day: 'numeric', month: 'long', timeZone: 'UTC', ...(day.slice(0, 4) !== today.slice(0, 4) ? { year: 'numeric' } : {}),
}).replace(' г.', '')
const errors = []
const plain = (text) => text.replace(/\s+/g, ' ').trim()
const button = (scope, name) => scope.getByRole('button', { name, exact: true })

async function run(theme, as, initial) {
  const { place } = initial
  const manual = initial.positions.find((item) => item.name === euro.name)
  const state = async () => {
    const snapshot = await bootstrap()
    const position = snapshot.positions.find((item) => item.id === manual.id)
    return { currency: position.currency, moex: position.moex, days: days(snapshot, manual.id) }
  }
  const original = await state()
  assert.equal(original.currency, 'EUR')
  assert.equal(original.moex, null)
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
  const sheet = page.getByRole('dialog', { name: place.name, exact: true })
  const tile = page.locator('.money-place', { has: page.getByText(place.name, { exact: true }) })
  const row = sheet.locator('button.position', { hasText: manual.name })
  const editor = sheet.getByRole('group', { name: 'Акция или фонд', exact: true })
  const price = editor.getByLabel('Цена за штуку')
  const query = editor.getByLabel('Поиск на Мосбирже')
  const layout = async () => [(await editor.boundingBox()).height, (await button(sheet, 'Сохранить').boundingBox()).y]
  const shares = editor.getByLabel('Сколько штук')
  const discard = async () => {
    await button(sheet, 'Закрыть').click()
    const question = page.getByRole('alertdialog', { name: 'Выйти без сохранения?' })
    await button(question, 'Выйти').click()
    await question.waitFor({ state: 'hidden' })
  }
  const save = async () => {
    await button(sheet, 'Сохранить').click()
    await sheet.waitFor({ state: 'hidden' })
  }
  const select = async (capture = false) => {
    const before = await layout()
    await button(editor, 'Найти на Мосбирже ›').click()
    assert.equal(await page.getByRole('dialog').count(), 1)
    await query.fill('sberp')
    const match = button(editor, 'Акция D · SBERP')
    await match.waitFor()
    if (capture) {
      assert.deepEqual(await layout(), before)
      await shot('5.5-search')
    }
    await match.click()
    await button(editor, 'Отвязать').waitFor()
    assert.equal(await price.count(), 0)
    const caption = plain(await editor.locator('.moex-price').textContent())
    assert.match(caption, /^43,25 ₽ · с Мосбиржи, /)
    return caption
  }
  try {
    assert.deepEqual(page.viewportSize(), GW_VIEWPORT)
    await page.locator('.bottom-nav button:has-text("Аналитика")').click()
    await tile.click()
    await row.waitFor()
    assert.match(plain(await row.textContent()), /15 шт\. × 4,50 €/)
    await shot('5.4-before')
    await row.click()
    await price.waitFor()
    await sleep(400)
    await shot('5.5-before')
    await select(true)
    assert.deepEqual(await state(), original)
    await discard()
    assert.deepEqual(await state(), original)

    await tile.click()
    await row.click()
    await price.waitFor()
    await shares.fill('16')
    const caption = await select()
    assert.deepEqual(await state(), original)
    await save()
    const linked = await state()
    assert.deepEqual(linked.moex, { secid: 'SBERP', board: 'TQBR', lost: false })
    assert.equal(linked.currency, 'RUB')
    const latest = linked.days.at(-1)
    assert.equal(latest.day, today)
    assert.equal(latest.sharesE6, 16_000_000)
    assert.equal(latest.priceE4, 432_500)
    assert.equal(latest.currency, 'RUB')
    assert.deepEqual(linked.days.filter((item) => item.day < today), original.days)
    assert.equal(caption, `43,25 ₽ · с Мосбиржи, ${date(latest.priceDay)}`)

    await tile.click()
    await row.waitFor()
    assert.match(plain(await row.textContent()), /16 шт\. × 43,25 ₽/)
    assert.doesNotMatch(await row.textContent(), /Мосбирж/)
    await shot('5.4-after')
    await row.click()
    await button(editor, 'Отвязать').waitFor()
    assert.equal(plain(await editor.locator('.moex-price').textContent()), caption)
    await shot('5.5-after')
    await button(editor, 'Отвязать').click()
    assert.equal(plain(await price.inputValue()), '43,25')
    assert.deepEqual(await state(), linked)
    await discard()
    assert.deepEqual(await state(), linked)

    await tile.click()
    await row.click()
    await button(editor, 'Отвязать').click()
    await shares.fill('17')
    await sleep(400)
    const before = await layout()
    await button(editor, 'Найти на Мосбирже ›').click()
    await query.fill('сбой')
    await editor.getByText('Мосбиржа не отвечает. Цену можно вписать руками.', { exact: true }).waitFor()
    assert.deepEqual(await layout(), before)
    await button(editor, 'Назад').click()
    assert.equal(await shares.inputValue(), '17')
    assert.equal(plain(await price.inputValue()), '43,25')
    assert.deepEqual(await state(), linked)
    await save()
    const detached = await state()
    assert.equal(detached.moex, null)
    assert.equal(detached.currency, 'RUB')
    assert.equal(detached.days.at(-1).sharesE6, 17_000_000)
    assert.equal(detached.days.at(-1).priceE4, 432_500)
  } finally {
    await close()
  }
}

// После отвязки валюта остаётся рублёвой. Каждую тему начинаем с копии ручных акций B и D.
for (const [index, theme] of ['light', 'dark'].entries()) {
  const copies = [positions[1], euro].map(({ name, id, currency }) => {
    const { sharesE6, priceE4 } = days(data, id).at(-1)
    return { id: randomUUID(), name, currency, shares: sharesE6 / 1e6, price: priceE4 / 1e4 }
  })
  const initial = await api(port, 'POST', `${home}/places`, {
    name: 'Портфель', kind: 'shares', day: euro.createdDay, positions: copies,
  })
  try {
    await run(theme, stand.set.profile.members[index].key, initial)
  } finally {
    await api(port, 'DELETE', `${home}/places/${initial.place.id}`, {})
  }
}
assert.deepEqual(errors, [])
console.log('WebKit · 5.4 и 5.5 · поиск, EUR → RUB, отмена, общая запись, дата цены, отвязка и сбой ISS проверены')
