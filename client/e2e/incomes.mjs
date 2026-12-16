// Этапы 01 и 02 «Доходы» в WebKit на стенде «Целей и кошельков», 430×932 (openGwStand), в design также 375×667 и 360×640, Саша и Женя.
//   PERF_WORK=… node client/e2e/incomes.mjs design --port=4602 --shots=<папка>   этап 02, сразу после demo
//   PERF_WORK=… node client/e2e/incomes.mjs first --port=4601 [--shots=<папка>]   стенд без доходов: сразу после `up … --gw`
//   PERF_WORK=… node client/e2e/incomes.mjs main --port=4601 [--shots=<папка>]    после `demo`
// first — до первого дохода и сразу после него:
//   точки входа (переключатель «Расход · Доход», переключатель «Расходы · Доходы · Все» с пустым списком, вкладка «Доходы» в «Категориях»), «Итога»
//   нет ни у Саши, ни у Жени; Саша записывает первый доход — «Итог» встаёт сам у Саши сразу, у Жени — когда она
//   возвращается в приложение (visibilitychange, без перезагрузки), а в раскладку Жени ничего не пишется; Женя убирает
//   его «−» — после перезагрузки он не возвращается, у Саши стоит; без сети Саша записывает доход, сеть вернулась —
//   сервер отвечает «принято» на саму операцию, «Итог» Саши считает сервер вместе с ним, Женя видит доход, вернувшись
//   в приложение, а у самого Саши он со следующей загрузкой — в «Истории» и в снимке на телефоне версией сервера, как
//   расход в `main`. Снимки: «Итог» месяца без доходов.
// main — на данных demo:
//   доход на «Расходе» (зелёная сумма с «+», после сохранения карточка остаётся в «Доходе»), удаление на его карточке и
//   «Вернуть»; «История» → «Все»: смахнуть и удалить — строка сворачивается, «Вернуть» возвращает; где стоит сам
//   тост «Доход удалён · Вернуть» (в «Истории» — прямо над капсулой вкладок, на «Расходе» — у верхнего края); правка из
//   «Истории» и возврат туда с подсвеченной строкой; «Итог» месяца в плюс и в минус («в минус» цветом --pending, без
//   красного); «Настройки» → «Категории» → «Доходы».
//   Снимки в светлой и тёмной теме: «Доход» на «Расходе», «Вернуть» после удаления, «История» с переключателем, «Итог»,
//   «Категории».
// Каждый сценарий пишет на стенд свои записи, поэтому повтор — с нового `up` (main — ещё и после `demo`).
// Код выхода 1, если хоть одна проверка не прошла; необработанная ошибка страницы (pageerror) — тоже непройденная проверка,
// и с самой первой загрузки: слушатель встаёт до неё.
import { mkdirSync } from 'node:fs'
import { countsInTotals } from '../../server/src/shared/debts.ts'
import { openGwStand } from './gw-stand.mjs'
import { ALL_BLOCKS, guard, patchSettings, pinLocalState, sleep, touchDrag } from './common.mjs'
import { api, parseArgs, readGwMember, readGwProfile } from './perf/common.mjs'

guard(10 * 60_000, 'incomes.mjs')
const { positional, flags } = parseArgs(process.argv.slice(2))
const scenario = positional[0]
if (!['first', 'main', 'design'].includes(scenario)) {
  console.error('incomes.mjs first|main|design --port=N [--shots=<папка>]')
  process.exit(2)
}
const port = Number(flags.port ?? (scenario === 'design' ? 4602 : 4601))
const shots = typeof flags.shots === 'string' ? `${flags.shots.replace(/\/$/, '')}/` : null
if (shots) mkdirSync(shots, { recursive: true })
const { workspaceId } = readGwProfile()
const SASHA = readGwMember('Саша')
const ZHENYA = readGwMember('Женя')
const inWorkspace = (path) => `/api/workspaces/${workspaceId}${path}`

const failures = []
function check(name, ok, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures.push(name)
  return ok
}
async function until(what, probe, ms = 15_000) {
  const end = Date.now() + ms
  let last
  while (Date.now() < end) {
    last = await probe().catch((error) => `ошибка: ${error.message}`)
    if (last && !(typeof last === 'string' && last.startsWith('ошибка'))) return last
    await sleep(250)
  }
  throw new Error(`не дождался: ${what}${last ? ` (${String(last)})` : ''}`)
}

const ENTRY = 0, HISTORY = 1, ANALYTICS = 2, SETTINGS = 3
const slot = (page, index) => page.locator('.page-slot').nth(index)
async function tab(page, label) {
  await page.locator(`.bottom-nav button:has-text("${label}")`).click()
  await sleep(700)
}
async function open(as, theme = 'light') {
  const operations = []
  const answers = []
  const sent = (request) => { try { return request.postDataJSON()?.operations ?? [] } catch { return [] /* не JSON — не наш запрос */ } }
  // Слушатели встают на страницу до первой загрузки: ошибка и отправка очереди при самом открытии тоже видны.
  const listen = (page) => {
    page.on('pageerror', (error) => check(`страница ${as} без необработанных ошибок`, false, error.message))
    // Что телефон отправил на сервер: id записи, сделанной через экран, берётся отсюда.
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/sync')) operations.push(...sent(request))
    })
    // Ответы сервера на отправку — с кодом и словом о каждой операции.
    page.on('response', async (response) => {
      if (response.request().method() !== 'POST' || !response.url().endsWith('/sync')) return
      const body = await response.json().catch(() => null)
      answers.push({ status: response.status(), ids: sent(response.request()).map((operation) => operation.operationId), results: body?.results ?? [] })
    })
  }
  const stand = await openGwStand({ port, as, theme, setup: async (context) => { await pinLocalState(context); context.on('page', listen) } })
  await sleep(600)
  return { ...stand, operations, answers }
}
// Доход, каким его держит телефон: снимок пространства в IndexedDB — его приложение покажет и после перезапуска.
async function phoneIncome(page, id) {
  return page.evaluate(async ({ workspaceId, id }) => {
    const userId = localStorage.getItem('moapp:v2:known-user')
    const db = await new Promise((resolve, reject) => { const request = indexedDB.open('moapp-offline'); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error) })
    try {
      const cached = await new Promise((resolve, reject) => { const request = db.transaction('workspace-cache').objectStore('workspace-cache').get([userId, workspaceId]); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error) })
      return cached?.data?.incomes?.find((item) => item.id === id) ?? null
    } finally { db.close() }
  }, { workspaceId, id })
}
// Телефон убрали и достали: приложение уходит в фон и возвращается на передний план без перезагрузки страницы.
async function setVisibility(page, state) {
  await page.evaluate((state) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => state === 'hidden' })
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
    // На переднем плане отвечает сама страница: она видна.
    if (state === 'visible') { delete document.visibilityState; delete document.hidden }
  }, state)
}
async function shot(page, name) {
  if (!shots) return
  await sleep(450)
  await page.screenshot({ path: `${shots}${name}.png`, scale: scenario === 'design' ? 'css' : 'device' })
  console.log(`  снимок ${name}.png`)
}

const serverIncome = (id, member = SASHA) => api(port, 'GET', inWorkspace(`/incomes/${encodeURIComponent(id)}`), undefined, member)
const accountSettings = async (member) => (await api(port, 'GET', '/api/session', undefined, member)).settings ?? {}

// «Расход» → «Доход» → сумма → категория; save — нажать «Сохранить». Возвращает операцию очереди, если сохраняли.
async function typeIncome(stand, { amount, category, save = true }) {
  const { page } = stand
  await tab(page, 'Расход')
  const entry = slot(page, ENTRY)
  const live = entry.locator('.entry-card:not(.aside)')
  await live.getByRole('radio', { name: 'Доход' }).click()
  for (const key of String(amount)) await entry.getByRole('button', { name: key, exact: true }).first().click()
  await entry.locator('.categories').getByRole('button', { name: category }).first().click()
  await sleep(250)
  if (!save) return null
  const before = stand.operations.length
  await entry.getByRole('button', { name: /^Сохранить/ }).first().click()
  return { before }
}
async function savedOperation(stand, before, amount) {
  return until('отправка нового дохода', async () => stand.operations.slice(before).find((operation) => operation.type === 'createIncome' && operation.payload.amountMinor === amount * 100))
}
async function liveKind(page) {
  return slot(page, ENTRY).locator('.entry-card:not(.aside) [role="radio"][aria-checked="true"]').getAttribute('data-kind').catch(() => null)
}

// Сколько точек по высоте над переключателем и датой отдаёт касанию каждый из них (через elementFromPoint).
async function touchBands(page) {
  return slot(page, ENTRY).evaluate((root) => {
    const live = root.querySelector('.entry-card:not(.aside)')
    const result = {}
    const header = document.querySelector('.workspace-name-button').getBoundingClientRect()
    const date = live.querySelector('.date-chip').getBoundingClientRect()
    for (const button of live.querySelectorAll('.kind-switch button')) {
      const box = button.getBoundingClientRect()
      const x = box.left + box.width / 2
      const switchHits = [], dateHits = []
      // Над надписью переключателя и под датой касание выходит за рамки самих кнопок.
      for (let y = Math.round(header.bottom); y < date.bottom + 24; y++) {
        const hit = document.elementFromPoint(x, y)
        if (hit?.closest('.kind-switch button') === button) switchHits.push(y)
        else if (hit?.closest('.date-chip') && live.contains(hit)) dateHits.push(y)
      }
      result[button.textContent.trim()] = {
        width: Math.round(box.width), switchTop: switchHits[0], switchHeight: switchHits.length,
        dateTop: dateHits[0], dateHeight: dateHits.length,
      }
    }
    return result
  })
}

async function swipeToSaved(page) {
  const box = await slot(page, ENTRY).locator('.entry-card:not(.aside)').boundingBox()
  const y = Math.round(box.y + box.height / 2)
  await touchDrag(page, null, { x: box.x + 70, y }, { x: box.x + box.width - 50, y }, { steps: 12, stepDelay: 16 })
}

async function checkEntryLayout(page) {
  const entry = slot(page, ENTRY)
  const live = entry.locator('.entry-card:not(.aside)')
  const layout = (selector = '.entry-card:not(.aside)') => entry.evaluate((root, selector) => {
    const card = root.querySelector(selector)
    const date = card.querySelector('.date-chip span').getBoundingClientRect()
    const amount = card.querySelector('.amount-value').getBoundingClientRect()
    // Лента сдвигает карточки по горизонтали, у длинных сумм меньше шрифт.
    return {
      dateX: date.left - card.getBoundingClientRect().left, dateY: date.top,
      amountY: amount.top + amount.height / 2, currencyY: card.querySelector('.amount-row button').getBoundingClientRect().top,
      keypadY: root.querySelector('.keypad:not([inert])').getBoundingClientRect().top,
    }
  }, selector)

  for (const [width, height, minSwitch] of [[430, 932, 44], [375, 667, 24], [360, 640, 24]]) {
    await page.setViewportSize({ width, height })
    for (const kind of ['Расход', 'Доход']) {
      const label = `${kind}, ${width}×${height}`
      await live.getByRole('radio', { name: kind }).click()
      const bands = await touchBands(page)
      const neighboursFree = await live.evaluate((card) => {
        const space = document.querySelector('.workspace-name-button')
        const currency = card.querySelector('.amount-row button')
        const above = space.getBoundingClientRect()
        const below = currency.getBoundingClientRect()
        return space.contains(document.elementFromPoint(above.left + above.width / 2, above.bottom - 1))
          && currency.contains(document.elementFromPoint(below.left + below.width / 2, below.top + 1))
      })
      check(`${label} — зоны переключателя и даты не задевают пространство и валюту`,
        neighboursFree && Object.keys(bands).length === 2 && Object.values(bands).every((band) =>
          band.width >= 44 && band.switchHeight >= minSwitch && band.dateHeight >= 44 && band.switchTop + band.switchHeight <= band.dateTop),
        JSON.stringify({ bands, neighboursFree }))

      const blank = await layout()
      const neighbour = await layout('.entry-card.aside.older')
      await swipeToSaved(page)
      await live.locator('.topline-edit').waitFor()
      await entry.locator('.entry-lower-preview').waitFor({ state: 'detached' })
      const saved = await layout()
      await entry.getByRole('button', { name: kind === 'Доход' ? 'Новый доход' : 'Новый расход', exact: true }).click()
      await live.locator('.kind-switch').waitFor()
      await entry.locator('.entry-lower-preview').waitFor({ state: 'detached' })
      const again = await layout()
      check(`${label} — дата, сумма и клавиатура не прыгают при свайпе и по «Новый»`,
        [neighbour, saved, again].every((position) => Object.keys(blank).every((key) => Math.abs(position[key] - blank[key]) < 0.5)),
        JSON.stringify({ blank, neighbour, saved, again }))
    }
  }
}

async function analyticsCards(page) {
  return slot(page, ANALYTICS).evaluate((root) => [...root.querySelectorAll('.analytics-cards > *')].map((card) => card.classList.contains('balance-card') ? 'balance' : card.querySelector('h2')?.textContent ?? card.className))
}
async function balanceText(page) {
  return slot(page, ANALYTICS).locator('.balance-card').first().innerText().then((text) => text.replace(/\s+/g, ' ').trim()).catch(() => null)
}
// «Аналитика» → «Месяц» на back месяцев назад от текущего (0 — текущий), откуда бы ни начинали.
async function showMonth(page, back) {
  await tab(page, 'Аналитика')
  const analytics = slot(page, ANALYTICS)
  await analytics.getByRole('button', { name: 'Месяц', exact: true }).click()
  await sleep(300)
  const next = analytics.getByRole('button', { name: 'Следующий месяц' })
  while (await next.isEnabled()) { await next.click(); await sleep(150) }
  for (let step = 0; step < back; step++) { await analytics.getByRole('button', { name: 'Предыдущий месяц' }).click(); await sleep(250) }
  await sleep(900)
}

// Строка «Истории» по id: её середина на экране и видна ли она над капсулой вкладок.
async function historyRow(page, id) {
  const row = slot(page, HISTORY).locator(`.history-day > .history-expense[data-id="${id}"]`)
  if (!await row.count()) return null
  await row.scrollIntoViewIfNeeded()
  await sleep(300)
  const box = await row.boundingBox()
  const capsule = await page.locator('.bottom-nav').boundingBox()
  return { y: Math.round(box.y + box.height / 2), clear: box.y + box.height <= capsule.y, height: Math.round(box.height) }
}
async function checkUsual(page, count) {
  const entry = slot(page, ENTRY)
  await entry.locator('.entry-lower-preview').waitFor({ state: 'detached' })
  const chips = await entry.getByRole('button', { name: /^Как обычно:/ }).allTextContents()
  check('в «Доходе» до двух чипов с последними суммами', chips.length === count && chips.length <= 2
    && chips.every((text) => text.includes('+')), chips.join(' · '))
}

async function checkSheet(sheet) {
  // Ждём окончания выезда, прежде чем измерять нижнюю границу.
  await until('шторка у нижнего края', () => sheet.evaluate((node) => Math.abs(node.getBoundingClientRect().bottom - innerHeight) < 1))
  const box = await sheet.evaluate((node) => {
    const rect = node.getBoundingClientRect()
    const shell = document.querySelector('.app-shell').getBoundingClientRect()
    const style = getComputedStyle(node)
    return {
      viewport: innerWidth, left: rect.left - shell.left, right: shell.right - rect.right, bottom: innerHeight - rect.bottom,
      corners: [style.borderTopLeftRadius, style.borderTopRightRadius, style.borderBottomRightRadius, style.borderBottomLeftRadius].map(parseFloat),
    }
  })
  check('шторка занимает ширину приложения до нижнего края, скруглена только сверху',
    [box.left, box.right, box.bottom].every((gap) => Math.abs(gap) < 1) && box.corners.every((radius, i) => i < 2 ? radius > 0 : radius === 0), JSON.stringify(box))
}

async function showIncomesInHistory(page) {
  await tab(page, 'История')
  const history = slot(page, HISTORY)
  const incomes = history.getByRole('radio', { name: 'Доходы' })
  await incomes.waitFor()
  const kinds = await history.getByRole('radio').allTextContents()
  check('в «Истории» есть «Расходы · Доходы · Все»', kinds.join('|') === 'Расходы|Доходы|Все', kinds.join(' · '))
  if (!await incomes.isChecked()) await incomes.click()
  await sleep(500)
  return incomes
}

// Смахнуть строку влево и нажать «Удалить»; кадры сворачивания — высота её копии (history-ghost) по rAF.
async function swipeDelete(page, id) {
  const row = await historyRow(page, id)
  if (!row) throw new Error(`нет строки ${id} в «Истории»`)
  await touchDrag(page, null, { x: 330, y: row.y }, { x: 190, y: row.y }, { steps: 8, stepDelay: 16 })
  await sleep(450)
  const button = slot(page, HISTORY).locator(`.history-expense[data-id="${id}"] .history-swipe-delete`)
  await page.evaluate(() => {
    const record = window.__fold = { heights: [], t0: performance.now() }
    const tick = () => {
      const ghost = document.querySelectorAll('.page-slot')[1].querySelector('.history-ghost')
      record.heights.push(ghost ? Math.round(ghost.getBoundingClientRect().height) : null)
      if (performance.now() - record.t0 < 900) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  await button.click()
  await sleep(1000)
  return { row, heights: await page.evaluate(() => window.__fold.heights) }
}

async function undoToast(page) {
  const toast = page.locator('.toast-undo')
  await toast.waitFor({ state: 'visible', timeout: 5000 })
  return { toast, text: (await toast.innerText()).replace(/\s+/g, ' ').trim() }
}
// Где стоит сам тост и не закрыт ли он (середину касание отдаёт ему). Обычно он прямо над капсулой вкладок; на
// «Расходе» — у верхнего края, в строке шапки, чтобы не закрыть клавиатуру и «Сохранить» (floating.css). Мерится
// одним вызовом в странице: тост живёт несколько секунд.
async function toastPlace(toast) {
  await sleep(400)
  return toast.evaluate((node) => {
    const rect = node.getBoundingClientRect()
    const capsule = document.querySelector('.bottom-nav').getBoundingClientRect()
    const keypad = document.querySelectorAll('.page-slot')[0]?.querySelector('.keypad:not([inert])')?.getBoundingClientRect()
    const onTop = node.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
    const bottom = Math.round(rect.bottom)
    const gap = Math.round(capsule.top) - bottom
    return {
      overCapsule: rect.top >= 0 && gap >= 0 && gap <= 24 && onTop,
      atTop: rect.top >= 0 && bottom <= 100 && Boolean(keypad) && bottom < keypad.top && onTop,
      detail: `тост ${Math.round(rect.top)}–${bottom}, капсула с ${Math.round(capsule.top)}${keypad ? `, клавиатура с ${Math.round(keypad.top)}` : ''}${onTop ? '' : ', тост закрыт'}`,
    }
  })
}

async function cssColor(page, selector) {
  return page.evaluate((selector) => { const node = document.querySelector(selector); return node ? getComputedStyle(node).color : null }, selector)
}
async function varColor(page, name) {
  return page.evaluate((name) => {
    const probe = document.createElement('span')
    probe.style.color = `var(${name})`
    document.querySelector('.app-shell').append(probe)
    const color = getComputedStyle(probe).color
    probe.remove()
    return color
  }, name)
}

async function first() {
  const sasha = await open('Саша')
  const zhenya = await open('Женя')
  try {
    const before = await api(port, 'GET', inWorkspace('/incomes?limit=1'), undefined, SASHA)
    if (before.incomes.length) throw new Error('на стенде уже есть доходы: сценарий first идёт на свежем `up … --gw`, до `demo`')

    // Точки входа до первого дохода.
    const kinds = await slot(sasha.page, ENTRY).locator('.entry-card:not(.aside) [role="radiogroup"][aria-label="Что записываем"] [role="radio"]').allInnerTexts()
    check('переключатель «Расход · Доход» над суммой до первого дохода', kinds.join('|').toLowerCase() === 'расход|доход' && await liveKind(sasha.page) === 'expense', kinds.join(' · '))
    const bands = await touchBands(sasha.page)
    check('дата над суммой отдаёт касанию все 44 pt, как без переключателя', Object.values(bands).every((band) => band.dateHeight >= 44), JSON.stringify(bands))
    check('зона касания «Расход · Доход» не меньше 44 pt', Object.values(bands).every((band) => band.width >= 44 && band.switchHeight >= 44), JSON.stringify(bands))
    const incomes = await showIncomesInHistory(sasha.page)
    const history = slot(sasha.page, HISTORY)
    check('в «Истории» до первого дохода доступен пустой список доходов', await incomes.isChecked() && (await history.innerText()).includes('Доходов пока нет'))
    await history.getByRole('button', { name: 'Записать доход' }).click()
    await slot(sasha.page, ENTRY).locator('.entry-card:not(.aside) [data-kind="income"][aria-checked="true"]').waitFor()
    await tab(sasha.page, 'История')
    await history.getByRole('radio', { name: 'Все' }).click()
    check('до первого дохода во «Всех» только сумма расходов', (await history.locator('.history-total').innerText()).startsWith('−'))
    await history.getByRole('radio', { name: 'Расходы' }).click()
    await sleep(400)
    check('переключатель возвращает расходы', !await incomes.isChecked() && await history.locator('.history-expense').count() > 0)
    await tab(sasha.page, 'Настройки')
    await slot(sasha.page, SETTINGS).getByRole('button', { name: /^Категории/ }).click()
    const sheet = sasha.page.getByRole('dialog', { name: 'Категории' })
    await sheet.waitFor()
    await sleep(500)
    await sheet.getByRole('radio', { name: 'Доходы' }).click()
    check('«Настройки» → «Категории»: вкладка «Доходы» до первого дохода', await sheet.getByRole('button', { name: 'Зарплата' }).count() === 1 && await sheet.getByRole('button', { name: 'Новая категория', exact: true }).count() === 1 && await sheet.locator('.drag-handle').count() === 0)
    await sheet.getByRole('button', { name: 'Закрыть' }).first().click()
    await sleep(500)
    for (const [name, stand] of [['Саши', sasha], ['Жени', zhenya]]) {
      await tab(stand.page, 'Аналитика')
      check(`«Итога» нет у ${name}, пока нет доходов`, !(await analyticsCards(stand.page)).includes('balance'))
    }
    // Женя убирает телефон с открытой «Аналитикой» и достаёт его после первого дохода Саши.
    await setVisibility(zhenya.page, 'hidden')

    // Первый доход Саши — с экрана, как на телефоне: 210 000 «Зарплата».
    await typeIncome(sasha, { amount: 210000, category: 'Зарплата', save: false })
    const amountText = await slot(sasha.page, ENTRY).locator('.entry-card:not(.aside) .amount-value').innerText()
    const green = await cssColor(sasha.page, '.page-slot .entry-card:not(.aside) .amount-value.income')
    check('сумма дохода зелёная и со знаком «+»', amountText.replace(/\s/g, '').startsWith('+210') && green === await varColor(sasha.page, '--income'), `${amountText.replace(/\s+/g, ' ')} · ${green}`)
    const sent = sasha.operations.length
    await slot(sasha.page, ENTRY).getByRole('button', { name: /^Сохранить/ }).first().click()
    const operation = await savedOperation(sasha, sent, 210000)
    await sleep(500)
    await checkUsual(sasha.page, 1)
    const said = await slot(sasha.page, ENTRY).locator('p.sr-only[role="status"]').innerText()
    check('сохранение без ожидания: экранный диктор слышит «Доход добавлен», карточка остаётся в «Доходе»', said.trim() === 'Доход добавлен' && await liveKind(sasha.page) === 'income', `«${said.trim()}», ${await liveKind(sasha.page)}`)
    await until('доход на сервере', () => serverIncome(operation.payload.id))

    await tab(sasha.page, 'Аналитика')
    const sashaCards = await analyticsCards(sasha.page)
    check('«Итог» встал сам у Саши, первым', sashaCards[0] === 'balance', sashaCards.join(', '))
    check('«Итог» Саши: пришло 210 000 · Зарплата', (await balanceText(sasha.page))?.includes('Пришло · Зарплата +210 000'), await balanceText(sasha.page))

    // Женя достала телефон: «Итог» встаёт без перезагрузки.
    const zhenyaBefore = (await accountSettings(ZHENYA)).analyticsBlocks ?? null
    check('пока Женя не вернулась в приложение, «Итога» у неё нет', !(await analyticsCards(zhenya.page)).includes('balance'))
    await setVisibility(zhenya.page, 'visible')
    const zhenyaCards = await until('«Итог» у Жени после возвращения в приложение', async () => { const cards = await analyticsCards(zhenya.page); return cards[0] === 'balance' ? cards : null }).catch(async () => analyticsCards(zhenya.page))
    check('«Итог» встал сам у Жени, когда она вернулась в приложение, первым', zhenyaCards[0] === 'balance', zhenyaCards.join(', '))
    await sleep(800)
    const zhenyaAfter = (await accountSettings(ZHENYA)).analyticsBlocks ?? null
    check('раскладка Жени не изменилась от того, что «Итог» встал', JSON.stringify(zhenyaAfter) === JSON.stringify(zhenyaBefore), JSON.stringify(zhenyaAfter))

    // Женя убирает «Итог» — насовсем.
    await zhenya.page.getByRole('button', { name: 'Настроить экран' }).click()
    await sleep(600)
    await slot(zhenya.page, ANALYTICS).getByRole('button', { name: 'Убрать «Итог»' }).click()
    await sleep(400)
    await zhenya.page.locator('.screen-edit-done').click()
    const stored = await until('раскладка Жени с убранным «Итогом» на сервере', async () => {
      const blocks = (await accountSettings(ZHENYA)).analyticsBlocks
      return blocks?.hidden?.includes('balance') ? blocks : null
    })
    check('убранный «Итог» записан в убранные', stored.hidden.includes('balance') && !stored.shown.includes('balance'), JSON.stringify(stored))
    await zhenya.page.reload()
    await zhenya.page.waitForSelector('.app-shell .bottom-nav')
    await sleep(600)
    await tab(zhenya.page, 'Аналитика')
    check('после перезагрузки убранный «Итог» у Жени не вернулся', !(await analyticsCards(zhenya.page)).includes('balance'))
    await sasha.page.reload()
    await sasha.page.waitForSelector('.app-shell .bottom-nav')
    await sleep(600)
    await tab(sasha.page, 'Аналитика')
    check('у Саши «Итог» стоит: раскладка у каждого своя', (await analyticsCards(sasha.page))[0] === 'balance')

    // Месяц, в котором доходов нет, а траты есть: «Пришло — пока ничего», «Осталось» нет.
    await showMonth(sasha.page, 1)
    const quiet = await balanceText(sasha.page)
    check('«Итог» месяца без доходов: пришло «пока ничего», ушло — траты, «Осталось» нет', Boolean(quiet?.includes('Пришло пока ничего') && quiet.includes('Ушло −') && !quiet.includes('Осталось')), quiet)
    await shot(sasha.page, 'itog-empty-light')

    // Без сети: доход ложится в очередь и сразу виден в «Истории» Саши. Сеть вернулась — очередь уходит так же, как у
    // расходов в `main`: сервер принял именно эту операцию, «Итог» считает сервер, Женя держит «Доходы» открытыми и
    // убрала телефон; достала — доход у неё, без перезагрузки. У самого Саши снимок, взятый до отправки, может на время
    // убрать запись из списка; со следующей загрузкой она у него — версией сервера.
    await showIncomesInHistory(zhenya.page)
    await setVisibility(zhenya.page, 'hidden')
    await sasha.context.setOffline(true)
    await sleep(500)
    const offlineSent = sasha.operations.length
    await typeIncome(sasha, { amount: 1500, category: 'Подработка' })
    await sleep(800)
    await showIncomesInHistory(sasha.page)
    const pendingRow = await slot(sasha.page, HISTORY).locator('.history-expense', { hasText: '1 500' }).count()
    check('без сети доход сразу в «Истории» Саши', pendingRow > 0)
    await sasha.context.setOffline(false)
    const offlineOperation = await until('отправка дохода после возвращения сети', async () => sasha.operations.slice(offlineSent).find((item) => item.type === 'createIncome' && item.payload.amountMinor === 150000), 30_000)
    await until('доход без сети дошёл до сервера', () => serverIncome(offlineOperation.payload.id), 30_000)
    // Засчитывается только ответ на саму операцию: успешный /sync со словом «принято» о ней.
    const accepted = await until('ответ сервера на очередь Саши', async () => sasha.answers.find((item) => item.ids.includes(offlineOperation.operationId) && item.status === 200))
    const verdict = accepted.results.find((item) => item.operationId === offlineOperation.operationId)
    check('сервер принял операцию дохода, записанного без сети: /sync 200, «applied»', verdict?.status === 'applied' || verdict?.status === 'unchanged', verdict?.status ?? 'нет слова об операции')
    const onServer = await serverIncome(offlineOperation.payload.id)
    // Что у Саши до следующей загрузки, только для отчёта: как в `main`, снимок, взятый до отправки, мог убрать запись.
    const authorBefore = await phoneIncome(sasha.page, offlineOperation.payload.id)
    console.log(`  у Саши до следующей загрузки: в «Истории» ${await historyRow(sasha.page, offlineOperation.payload.id) ? 'есть' : 'нет'}, в снимке на телефоне ${authorBefore ? `есть${authorBefore.pending ? ', «ждёт отправки»' : ''}` : 'нет'} (как в main, не проверяется)`)
    // Очередь опустела — «Итог» Саши с сервера, и в нём доход, записанный без сети.
    await showMonth(sasha.page, 0)
    const month = await until('«Итог» Саши с доходом без сети', async () => { const text = await balanceText(sasha.page); return text?.includes('Пришло +211 500') ? text : null }).catch(() => null)
    check('у Саши «Итог» месяца считает и доход, записанный без сети: пришло 211 500', Boolean(month), month ?? await balanceText(sasha.page))
    const unseen = !await historyRow(zhenya.page, offlineOperation.payload.id)
    await setVisibility(zhenya.page, 'visible')
    const seen = await until('доход у Жени после возвращения в приложение', async () => await historyRow(zhenya.page, offlineOperation.payload.id)).catch(() => null)
    check('Женя видит доход, записанный без сети, когда возвращается в приложение, без перезагрузки', unseen && Boolean(seen), unseen ? '' : 'был у Жени ещё до возвращения')
    // Следующая загрузка у Саши: доход в снимке на телефоне — версией сервера, без пометки «ждёт отправки», и в «Истории».
    await sasha.page.reload()
    await sasha.page.waitForSelector('.app-shell .bottom-nav')
    const confirmed = await until('версия сервера на телефоне Саши после загрузки', async () => {
      const stored = await phoneIncome(sasha.page, offlineOperation.payload.id)
      return stored && !stored.pending && stored.version === onServer.version ? stored : null
    }).catch(() => null)
    check('после следующей загрузки на телефоне Саши — версия сервера, без пометки «ждёт отправки»', Boolean(confirmed), JSON.stringify(await phoneIncome(sasha.page, offlineOperation.payload.id)))
    await showIncomesInHistory(sasha.page)
    const row = await until('доход без сети в «Истории» Саши после загрузки', () => historyRow(sasha.page, offlineOperation.payload.id)).catch(() => null)
    check('после следующей загрузки доход, записанный без сети, в «Истории» Саши', Boolean(row))
  } finally {
    await sasha.close()
    await zhenya.close()
  }
  if (shots) {
    const dark = await open('Саша', 'dark')
    try {
      await showMonth(dark.page, 1)
      await shot(dark.page, 'itog-empty-dark')
    } finally { await dark.close() }
  }
}

// Доход, записанный сценарием main: снимок «Вернуть» удаляет и возвращает его.
let e2eIncome = null

async function main() {
  const sasha = await open('Саша')
  try {
    const demo = await api(port, 'GET', inWorkspace('/incomes?limit=50'), undefined, SASHA)
    if (demo.incomes.length < 12) throw new Error('на стенде нет доходов demo: сценарий main идёт после `demo`')

    // Доход на «Расходе».
    const typed = await typeIncome(sasha, { amount: 12500, category: 'Подработка' })
    const operation = await savedOperation(sasha, typed.before, 12500)
    await sleep(500)
    await checkUsual(sasha.page, 2)
    check('после сохранения дохода карточка остаётся в «Доходе», диктор слышит «Доход добавлен»', await liveKind(sasha.page) === 'income' && (await slot(sasha.page, ENTRY).locator('p.sr-only[role="status"]').innerText()).trim() === 'Доход добавлен')
    const stored = await until('доход на сервере', () => serverIncome(operation.payload.id))
    check('доход дошёл до сервера с категорией «Подработка»', stored.amountMinor === 1250000 && stored.categoryId === operation.payload.categoryId && stored.deletedAt === null)

    // Удалить его на его карточке: «Доход» → свайп к прошлому → «Удалить доход» → «Вернуть».
    await swipeToSaved(sasha.page)
    await sleep(700)
    const card = await slot(sasha.page, ENTRY).locator('.entry-card:not(.aside)').innerText()
    // innerText отдаёт подпись так, как она видна: заглавными.
    check('свайп открывает сохранённый доход', card.toLowerCase().includes('сохранённый доход') && card.replace(/\s/g, '').includes('+12500'), card.replace(/\s+/g, ' ').slice(0, 80))
    await slot(sasha.page, ENTRY).getByRole('button', { name: 'Удалить доход' }).click()
    const entryToast = await undoToast(sasha.page)
    check('удаление на карточке: «Доход удалён · Вернуть»', entryToast.text.startsWith('Доход удалён') && entryToast.text.endsWith('Вернуть'), entryToast.text)
    const entryPlace = await toastPlace(entryToast.toast)
    check('тост на «Расходе» у верхнего края, над клавиатурой и ничем не закрыт', entryPlace.atTop, entryPlace.detail)
    await until('удаление на сервере', async () => (await serverIncome(operation.payload.id)).deletedAt ? true : null).catch(() => null)
    await entryToast.toast.getByRole('button', { name: 'Вернуть' }).click()
    const back = await until('возврат на сервере', async () => { const income = await serverIncome(operation.payload.id); return income.deletedAt === null && income.version > stored.version ? income : null })
    check('«Вернуть» возвращает доход и на сервере', back.deletedAt === null, `версия ${stored.version} → ${back.version}`)

    // «История» → «Доходы» → «Все»: смахнуть, удалить, «Вернуть».
    const incomes = await showIncomesInHistory(sasha.page)
    check('выбраны «Доходы», доход в списке', await incomes.isChecked() && Boolean(await historyRow(sasha.page, operation.payload.id)))
    const amount = await slot(sasha.page, HISTORY).locator(`.history-expense[data-id="${operation.payload.id}"] strong`).first()
    check('сумма дохода в «Истории» зелёная, с «+»', (await amount.innerText()).trim().startsWith('+') && await amount.evaluate((node) => getComputedStyle(node).color) === await varColor(sasha.page, '--income'), (await amount.innerText()).trim())
    const all = slot(sasha.page, HISTORY).getByRole('radio', { name: 'Все' })
    await all.click()
    await sleep(500)
    check('во «Всех» тот же доход со знаком «+»', await all.isChecked() && (await amount.innerText()).startsWith('+'))
    const removed = await swipeDelete(sasha.page, operation.payload.id)
    check('строка была видна над капсулой вкладок', removed.row.clear)
    const heights = removed.heights.filter((height) => height !== null)
    const folds = heights.length >= 3 && heights[0] >= removed.row.height - 2 && heights.at(-1) <= 2 && heights.every((height, index) => index === 0 || height <= heights[index - 1] + 1)
    check('строка сворачивается: копия строки сжимается до нуля по кадрам', folds, heights.join(' '))
    check('удалённой строки в списке нет', !await historyRow(sasha.page, operation.payload.id))
    const historyToast = await undoToast(sasha.page)
    check('«Доход удалён · Вернуть» после смахивания', historyToast.text.startsWith('Доход удалён') && historyToast.text.endsWith('Вернуть'), historyToast.text)
    const historyPlace = await toastPlace(historyToast.toast)
    check('тост в «Истории» прямо над капсулой вкладок и ничем не закрыт', historyPlace.overCapsule, historyPlace.detail)
    await historyToast.toast.getByRole('button', { name: 'Вернуть' }).click()
    await sleep(800)
    check('«Вернуть» возвращает строку', Boolean(await historyRow(sasha.page, operation.payload.id)))
    const returned = await until('возврат после смахивания на сервере', async () => { const income = await serverIncome(operation.payload.id); return income.deletedAt === null && income.version > back.version ? income : null })

    // Поправить: касание строки открывает доход на «Расходе», после сохранения — снова «История», строка подсвечена.
    // Здесь всё нажимается щелчком по узлу. Строка — как в row-swipe.mjs: синтетические касания клика не порождают.
    // Клавиши — потому что после настоящего щелчка клавиша ещё 0,13 с возвращается из нажатия: Playwright ждёт, пока
    // она встанет, а на повторных попытках прокручивает её в поле зрения и со сдвигом вбок. Лента вкладок съезжает к
    // «Истории», приложение принимает это за свайп, и правка перестаёт быть правкой «из Истории». На телефоне такой
    // прокрутки нет.
    const press = (name) => slot(sasha.page, ENTRY).getByRole('button', { name, exact: true }).first().evaluate((node) => node.click())
    await slot(sasha.page, HISTORY).locator(`.history-expense[data-id="${operation.payload.id}"] .history-row`).evaluate((node) => node.click())
    await sleep(900)
    const editCard = await slot(sasha.page, ENTRY).locator('.entry-card:not(.aside)').innerText()
    check('касание строки открывает сохранённый доход на «Расходе»', editCard.toLowerCase().includes('сохранённый доход'), editCard.replace(/\s+/g, ' ').slice(0, 60))
    for (let index = 0; index < 4; index++) await press('Удалить цифру')
    for (const key of '3000') await press(key)
    await slot(sasha.page, ENTRY).getByRole('button', { name: /^Сохранить 13/ }).first().evaluate((node) => node.click())
    const lit = await until('возврат в «Историю» с подсвеченной строкой', () => slot(sasha.page, HISTORY).evaluate((root, id) => {
      const row = root.querySelector(`.history-day > .history-expense[data-id="${id}"]`)
      return row && 'lit' in row.dataset && row.closest('.page-slot')?.getAttribute('aria-hidden') !== 'true' ? row.innerText.replace(/\s+/g, ' ') : null
    }, operation.payload.id), 5000).catch(() => null)
    check('после правки — «Все» с подсвеченной строкой дохода', await all.isChecked() && Boolean(lit), lit ?? 'строка не подсвечена')
    const edited = await until('правка на сервере', async () => { const income = await serverIncome(operation.payload.id); return income.amountMinor === 1300000 ? income : null })
    check('правка дохода дошла до сервера', edited.version > returned.version && edited.deletedAt === null, `версия ${returned.version} → ${edited.version}`)
    e2eIncome = operation.payload.id

    // «Итог»: октябрь (44 000 осталось) и сентябрь (в минус на 8 000).
    await showMonth(sasha.page, 2)
    const october = await balanceText(sasha.page)
    check('«Итог» октября: пришло 210 000 · Зарплата, осталось 44 000', Boolean(october?.includes('Пришло · Зарплата +210 000') && october.includes('Осталось 44 000')), october)
    await showMonth(sasha.page, 3)
    const september = await balanceText(sasha.page)
    const minusColor = await cssColor(sasha.page, '.page-slot .balance-card small.balance-minus')
    const reds = await slot(sasha.page, ANALYTICS).locator('.balance-card').evaluate((card, danger) => [...card.querySelectorAll('*')].filter((node) => getComputedStyle(node).color === danger).length, await varColor(sasha.page, '--danger'))
    check('«Итог» сентября: «Осталось −8 000 RSD в минус»', Boolean(september?.includes('Осталось −8 000 RSD в минус')), september)
    check('«в минус» цветом --pending, красного нет, «перерасход» не пишется', minusColor === await varColor(sasha.page, '--pending') && reds === 0 && !september.toLowerCase().includes('перерасход'), `${minusColor}, красных ${reds}`)

    // «Категории» → «Доходы».
    await tab(sasha.page, 'Настройки')
    await slot(sasha.page, SETTINGS).getByRole('button', { name: /^Категории/ }).click()
    const sheet = sasha.page.getByRole('dialog', { name: 'Категории' })
    await sheet.waitFor()
    await sleep(500)
    await sheet.getByRole('radio', { name: 'Доходы' }).click()
    const names = await sheet.locator('.category-name').allTextContents()
    check('«Категории» → «Доходы»: пять стартовых категорий дохода', names.join('|') === 'Зарплата|Подработка|Кэшбэк и проценты|Подарки|Другое', names.join(', '))
  } finally { await sasha.close() }

  if (shots) for (const theme of ['light', 'dark']) await mainShots(theme)
}

// Снимки main в одной теме: свой контекст Саши; запись, удалённая для снимка «Вернуть», возвращается.
async function mainShots(theme) {
  const stand = await open('Саша', theme)
  const { page } = stand
  try {
    await typeIncome(stand, { amount: 210000, category: 'Зарплата', save: false })
    await shot(page, `entry-income-${theme}`)
    // Черновик не сохраняем: карточка возвращается к «Расходу» пустой.
    for (let index = 0; index < 6; index++) await slot(page, ENTRY).getByRole('button', { name: 'Удалить цифру' }).first().click()
    await slot(page, ENTRY).locator('.entry-card:not(.aside)').getByRole('radio', { name: 'Расход' }).click()
    await showIncomesInHistory(page)
    await page.evaluate(() => document.querySelectorAll('.page-slot')[1].closest('.app-shell')?.scrollTo?.(0, 0))
    await shot(page, `history-incomes-${theme}`)
    const target = e2eIncome && await serverIncome(e2eIncome)
    if (target) {
      await swipeDelete(page, target.id)
      const toast = await undoToast(page)
      await shot(page, `undo-toast-${theme}`)
      await toast.toast.getByRole('button', { name: 'Вернуть' }).click()
      await until('возврат после снимка', async () => (await serverIncome(target.id)).deletedAt === null ? true : null)
    }
    await showMonth(page, 2)
    await shot(page, `itog-month-${theme}`)
    await showMonth(page, 3)
    await shot(page, `itog-minus-${theme}`)
    await tab(page, 'Настройки')
    await slot(page, SETTINGS).getByRole('button', { name: /^Категории/ }).click()
    const sheet = page.getByRole('dialog', { name: 'Категории' })
    await sheet.waitFor()
    await sleep(500)
    await sheet.getByRole('radio', { name: 'Доходы' }).click()
    await shot(page, `categories-incomes-${theme}`)
  } finally { await stand.close() }
}

async function checkKeypadLayouts(page) {
  const entry = slot(page, ENTRY)
  const live = entry.locator('.entry-card:not(.aside)')
  const measure = () => entry.evaluate((root) => {
    const keypad = root.querySelector('.keypad:not([inert])')
    const { width, height, top } = keypad.getBoundingClientRect()
    const key = keypad.querySelector('button').getBoundingClientRect()
    const amount = root.querySelector('.entry-card:not(.aside) .amount-value').getBoundingClientRect()
    return { top, width, height, keyWidth: key.width, keyHeight: key.height, amountY: amount.top + amount.height / 2 }
  })
  const withTags = { shown: ['today', 'usual', 'tags', 'keypad', 'tiles', 'note'], hidden: ['week'] }
  const heights = []
  for (const [name, entryBlocks] of [
    ['«Сегодня» и «Как обычно»', { ...ALL_BLOCKS.entryBlocks, hidden: ['week'] }],
    ['«Сегодня», «Как обычно» и теги над клавиатурой', withTags],
    ['обычная раскладка', { shown: ['keypad', 'tiles', 'note', 'tags'], hidden: ['week'] }],
  ]) {
    await patchSettings(page, { entryBlocks })
    await page.reload()
    await live.getByRole('radio', { name: 'Расход' }).waitFor()
    // После загрузки из памяти телефона ждём именно ту раскладку, которая пришла с сервера.
    await until(name, () => entry.evaluate((root, { extra, tagsAbove }) => {
      const pad = root.querySelector('.keypad')
      const tags = root.querySelector('.extras-row .tag-strip')
      return pad && tags && !root.querySelector('.entry-week')
        && !!root.querySelector('.entry-today') === extra && !!root.querySelector('.entry-usual') === extra
        && (tags.getBoundingClientRect().top < pad.getBoundingClientRect().top) === tagsAbove
    }, { extra: entryBlocks.shown.includes('today'), tagsAbove: entryBlocks === withTags }))
    if (entryBlocks.shown.includes('usual')) {
      const chip = await entry.locator('.usual-chip').first().evaluate((button) => {
        const rect = button.getBoundingClientRect()
        const row = button.closest('.entry-usual')
        const css = getComputedStyle(row)
        const content = row.offsetHeight - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom)
        const x = rect.left + rect.width / 2
        const strip = row.getBoundingClientRect()
        let hits = 0
        for (let y = strip.top + .5; y < strip.bottom; y++) {
          if (button.contains(document.elementFromPoint(x, y))) hits++
        }
        return { height: rect.height, content, hits }
      })
      check('«Как обычно» — 44 pt для касания, в ряду только капсула 32 pt',
        chip.height === 32 && chip.content === 32 && chip.hits >= 44, JSON.stringify(chip))
    }
    const expense = await measure()
    heights.push(expense.height)
    await live.getByRole('radio', { name: 'Доход' }).click()
    await checkUsual(page, 2)
    const income = await measure()
    await live.getByRole('radio', { name: 'Расход' }).click()
    const back = await measure()
    check(`430×932, ${name} — сумма, клавиатура и клавиши не сдвигаются при смене вида и обратно`,
      [income, back].every((box) => Object.keys(expense).every((key) => Math.abs(box[key] - expense[key]) < 0.5)),
      JSON.stringify({ expense, income, back }))
    // Сервер сохраняет неупомянутые блоки. Без сброса в обычной раскладке остались бы «Сегодня» и «Как обычно».
    await patchSettings(page, { entryBlocks: null })
  }
  const [rows, rowsWithTags, standard] = heights
  check('в «Расходе» каждый дополнительный ряд забирает часть высоты клавиатуры',
    rowsWithTags < rows && rows < standard, JSON.stringify({ rows, rowsWithTags, standard }))
}

// Этап 02. Снимаем демо до ввода прошлых зарплат. Временные настройки возвращаем после прогона.
async function design(theme) {
  const { analyticsPeriod = null, analyticsBlocks = null, entryBlocks = null } = await accountSettings(SASHA)
  const demo = await api(port, 'GET', inWorkspace('/bootstrap'), undefined, SASHA)
  const withLoans = demo.incomes.some((item) => item.categoryId === 'builtin:debt')
  const stand = await open(undefined, theme)
  const { page, context } = stand
  const entry = slot(page, ENTRY)
  const live = entry.locator('.entry-card:not(.aside)')
  const salary = entry.getByRole('button', { name: /^Как обычно: \+210\s000, Зарплата/ })
  const save = entry.getByRole('button', { name: /^Сохранить 210\s000 RSD/ })
  const pickDate = async () => {
    await live.locator('.date-chip').click()
    await page.getByRole('button', { name: 'Другая дата' }).click()
    const calendar = page.getByRole('dialog', { name: 'Когда' })
    await calendar.getByRole('button', { name: 'Предыдущий месяц' }).click()
    await calendar.locator('.calendar-grid button:not(.other)').filter({ hasText: /^5$/ }).click()
    await calendar.getByRole('button', { name: 'Готово' }).click()
  }
  try {
    await checkKeypadLayouts(page)
    await live.getByRole('radio', { name: 'Доход' }).click()
    await pickDate()
    await salary.click()
    const green = await varColor(page, '--income')
    await until('зелёный фон кнопки сохранения', () => save.evaluate((node, color) => getComputedStyle(node).backgroundColor === color, green))
    check('чип и сохранение зелёные, «Сегодня» нет', await salary.locator('b').evaluate((node) => getComputedStyle(node).color) === green
      && !await entry.locator('.entry-today').count())
    const box = await save.boundingBox()
    check('сохранение над вкладками', box.y + box.height <= (await page.locator('.bottom-nav').boundingBox()).y)
    const bands = await touchBands(page)
    check('переключатель и дата на карточке доступны на 44 pt', Object.values(bands).every((band) => band.switchHeight >= 44 && band.dateHeight >= 44), JSON.stringify(bands))
    const draftDate = await live.locator('.date-chip').innerText()
    await shot(page, `${theme}-1.1`)
    const incomes = await showIncomesInHistory(page)
    const history = slot(page, HISTORY)
    const expenses = history.getByRole('radio', { name: 'Расходы' })
    const period = history.getByRole('button', { name: 'Период истории' })
    const category = history.getByRole('button', { name: 'Категория истории' })
    const switches = await history.getByRole('radio').evaluateAll((buttons) => buttons.map((button) => {
      const { x, y, width, height, bottom } = button.getBoundingClientRect()
      const hits = [y + 1, y + 43].every((py) => button.contains(document.elementFromPoint(x + width / 2, py)))
      return { width, height, bottom, hits }
    }))
    const dateBox = await period.boundingBox()
    check('переключатель над датами и категориями, без чипа «Доходы», зоны касания от 44 pt',
      await incomes.isChecked() && switches.length === 3 && switches.every((item) => item.width >= 44 && item.height >= 44 && item.hits && item.bottom <= dateBox.y)
      && await category.isVisible() && !await history.locator('.filter-chip', { hasText: 'Доходы' }).count(), JSON.stringify(switches))
    const total = history.locator('.history-total')
    check('итог доходов и итоги дней с плюсом без нулевых копеек', await total.evaluate((node) => getComputedStyle(node).color) === green
      && [await total.innerText(), ...await history.locator('.history-date b').allInnerTexts()].every((text) => text.startsWith('+') && !text.includes(',00')))
    await shot(page, `${theme}-1.2`)
    await category.click()
    const options = page.getByRole('dialog', { name: 'Категории' })
    await options.waitFor()
    const names = await options.getByRole('option').allTextContents()
    const expectedNames = ['Все категории', 'Зарплата', 'Подработка', ...(withLoans ? ['Займ'] : [])]
    check('в фильтре сначала категории доходов, затем «Займ»', names.join('|') === expectedNames.join('|'), names.join(', '))
    await shot(page, `${theme}-1.2-categories`)
    await options.getByRole('button', { name: 'Закрыть' }).click()
    await period.click()
    await page.getByRole('button', { name: 'Этот месяц', exact: true }).click()
    await expenses.click()
    check('при переходе к расходам даты сохраняются', await expenses.isChecked() && (await period.innerText()).includes('Этот месяц'))
    await period.click()
    await page.getByRole('button', { name: 'Все даты', exact: true }).click()
    await shot(page, `${theme}-1.2-expenses`)
    await history.getByRole('radio', { name: 'Все' }).click()
    await sleep(500)
    const combined = (await total.innerText()).replace(/\s/g, '')
    const days = await history.locator('.history-day').evaluateAll((nodes) => nodes.map((day) => ({
      sum: day.querySelector('.history-date b')?.textContent.replace(/\s/g, '') ?? '',
      income: !!day.querySelector('.history-row strong.income'),
      expense: !!day.querySelector('.history-row strong:not(.income):not(.debt-muted)'),
    })))
    // Обычные записи в динарах. Займы в других валютах не добавляют «≈», даже после возврата.
    const rsd = (rows) => rows.filter((row) => countsInTotals(row) && row.currency === 'RSD' && !row.voidedAt)
      .reduce((sum, row) => sum + row.amountMinor, 0) / 100
    const earned = rsd(demo.incomes)
    const spent = rsd(demo.expenses)
    check('во «Всех» обе суммы без займов и общее число записей',
      combined === `+${earned}·−${spent}RSD` && /запис/.test(await history.locator('.history-total-line').innerText()), combined)
    // Последний показанный день может быть отрисован не целиком.
    check('итоги дней соответствуют видам записей, нулевые части опущены',
      days.some((day) => day.income) && days.some((day) => day.expense)
      && days.slice(0, -1).every((day) => day.sum.includes('+') === day.income && day.sum.includes('−') === day.expense))
    const incomeAmount = history.locator('.history-row strong.income').first()
    check('во «Всех» доход зелёный с плюсом, расход без знака',
      (await incomeAmount.innerText()).startsWith('+') && await incomeAmount.evaluate((node) => getComputedStyle(node).color) === green
      && /^\d/.test(await history.locator('.history-row strong:not(.income):not(.debt-muted)').first().innerText()))
    await shot(page, `${theme}-1.2-all`)
    await category.click()
    await options.waitFor()
    const mixedNames = await options.locator('[role="option"], h3').allTextContents()
    const divider = mixedNames.indexOf('Доходы')
    check('в общем фильтре после расходов идут доходы, «Займ» стоит один раз в конце', divider > 1
      && !mixedNames.slice(0, divider).includes('Займ')
      && mixedNames.slice(divider + 1).join('|') === expectedNames.slice(1).join('|'), mixedNames.join(', '))
    await options.getByRole('button', { name: 'Закрыть' }).click()
    await incomes.click()
    check('общий период сброшен и у доходов', (await period.innerText()).includes('Даты'))
    await showMonth(page, 1)
    check('два источника за прошлый месяц', await slot(page, ANALYTICS).locator('.balance-sources > div').count() === 2)
    await shot(page, `${theme}-1.3`)
    await showMonth(page, 0)
    const current = await balanceText(page)
    check('итог по сегодня', /по \d+-е/.test(current) && (!current.includes('Зарплата') || current.includes('Пока осталось') && current.includes('месяц ещё идёт')))
    await shot(page, `${theme}-2.5`)
    const balance = slot(page, ANALYTICS).locator('.balance-card')
    const chart = balance.getByRole('group', { name: 'По месяцам' })
    const previous = chart.getByRole('button').nth(-2)
    const numbers = chart.getByRole('status')
    const height = (await balance.boundingBox()).height
    await previous.tap()
    await numbers.waitFor()
    const values = (await numbers.innerText()).replace(/\s/g, '')
    check('за прошлый месяц показаны три суммы и подсвечен столбик', await previous.getAttribute('aria-pressed') === 'true'
      && ['Пришло245000RSD', 'Ушло224000RSD', 'Осталось21000RSD'].every((text) => values.includes(text)), values)
    const gaps = await previous.evaluate((button) => {
      const box = button.getBoundingClientRect()
      const content = [...button.querySelectorAll('.balance-bars, small, .goal-mark')].map((node) => node.getBoundingClientRect())
      return [content[0].top - box.top, box.bottom - Math.max(...content.map((rect) => rect.bottom)),
        Math.min(...content.map((rect) => rect.left)) - box.left, box.right - Math.max(...content.map((rect) => rect.right))]
    })
    check('подсветка оставляет около 8 pt вокруг столбиков и подписи',
      gaps.every((gap) => gap >= 7 && gap <= 13), gaps.map((n) => n.toFixed(1)).join(' · '))
    check('плашка не меняет высоту карточки', (await balance.boundingBox()).height === height)
    await shot(page, `${theme}-2.5-month`)
    await previous.tap()
    await numbers.waitFor({ state: 'detached' })
    check('повторное касание снимает подсветку', await previous.getAttribute('aria-pressed') === 'false')
    await previous.tap()
    await numbers.waitFor()
    await balance.getByRole('heading', { name: 'Итог' }).tap()
    await numbers.waitFor({ state: 'detached' })
    check('касание мимо убирает цифры', (await balance.boundingBox()).height === height)
    await page.getByRole('button', { name: 'Настроить экран' }).click()
    await page.getByRole('button', { name: /^Размер «Итог»: большая/ }).click()
    await page.locator('.screen-edit-done').click()
    await slot(page, ANALYTICS).locator('.balance-card.small').waitFor()
    await shot(page, `${theme}-6.5`)
    await tab(page, 'Настройки')
    await slot(page, SETTINGS).getByRole('button', { name: /^Категории/ }).click()
    const sheet = page.getByRole('dialog', { name: 'Категории' })
    const add = sheet.getByRole('button', { name: 'Новая категория', exact: true })
    const categoryPosition = () => sheet.evaluate((node) => {
      const tab = node.querySelector('[role="radiogroup"]').getBoundingClientRect()
      return { height: node.getBoundingClientRect().height, x: tab.x, y: tab.y }
    })
    await checkSheet(sheet)
    const spendingPosition = await categoryPosition()
    check('категории открываются на вкладке расходов', await sheet.getByRole('radio', { name: 'Расходы' }).isChecked())
    await shot(page, `${theme}-1.4`)
    await sheet.getByRole('radio', { name: 'Доходы' }).click()
    await checkSheet(sheet)
    const incomePosition = await categoryPosition()
    check('смена вкладки «Категорий» не меняет высоту шторки и положение переключателя',
      Object.keys(spendingPosition).every((key) => Math.abs(spendingPosition[key] - incomePosition[key]) < 1),
      JSON.stringify({ spendingPosition, incomePosition }))
    check('на вкладке доходов свои категории', await sheet.getByRole('button', { name: 'Зарплата' }).isVisible()
      && !await sheet.getByRole('button', { name: 'Продукты' }).count())
    check('одна кнопка, нет ручек перестановки', await add.count() === 1 && !await sheet.locator('.drag-handle').count())
    await shot(page, `${theme}-1.4-incomes`)
    await add.click()
    const editor = sheet.getByRole('group', { name: 'Новая категория' })
    await checkSheet(sheet)
    check('редактор остаётся в списке', await page.getByRole('dialog').count() === 1)
    check('новая категория дохода без второго переключателя', !await editor.getByRole('radio').count()
      && await editor.getByRole('button', { name: 'Значок 💼' }).isVisible())
    await sheet.getByRole('button', { name: 'Закрыть' }).click()
    await sheet.getByRole('button', { name: 'Закрыть' }).click()

    // Отключаем сеть до сохранения. Записи остаются только в этом одноразовом контексте.
    await context.setOffline(true)
    await tab(page, 'Расход')
    check('черновик с датой и суммой сохранился при уходе', await liveKind(page) === 'income' && await save.isEnabled() && await live.locator('.date-chip').innerText() === draftDate)
    const dates = new Set()
    for (let i = 0; i < 12; i++) {
      dates.add(await live.locator('.date-chip').innerText())
      await salary.click()
      await save.click()
      await entry.locator('.entry-lower-preview').waitFor({ state: 'detached' })
    }
    check('12 разных дат без повторного выбора режима', dates.size === 12 && await liveKind(page) === 'income')
    await tab(page, 'История')
    await tab(page, 'Расход')
    check('после смены вкладки снова расход', await liveKind(page) === 'expense')
    await checkEntryLayout(page)
    // В широкой колонке шторка тоже начинается у краёв приложения и доходит до низа.
    await page.setViewportSize({ width: 1024, height: 850 })
    await live.locator('.date-chip').click()
    await checkSheet(page.getByRole('dialog', { name: 'Когда' }))
  } finally {
    await stand.close()
    await api(port, 'PATCH', '/api/me/settings', { settings: { analyticsPeriod, analyticsBlocks, entryBlocks } }, SASHA)
  }
}

try {
  if (scenario === 'design') for (const theme of ['light', 'dark']) await design(theme)
  else if (scenario === 'first') await first()
  else await main()
} catch (error) {
  console.error(`✗ сценарий ${scenario} оборвался: ${error.message}`)
  failures.push(error.message)
}
console.log(failures.length ? `\nне прошло: ${failures.length}` : '\nвсё прошло')
process.exit(failures.length ? 1 : 0)
