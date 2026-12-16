// «Деньги» (этап 08) на стенде «Целей и кошельков», WebKit 430×932. Идёт и на чистом стенде, и после demo.
//   node client/e2e/perf/stand.mjs up . --gw --port=4608 && node client/e2e/gw-places.mjs --port=4608
//  1. Новое пространство без трат и мест (новый человек на чистом телефоне): аналитику уже можно настроить, карточка
//     ждёт пунктиром, «＋» ставит пустую карточку 4.4.
//  2. Саша и Женя открыли приложение и дальше его не перезагружают; раскладка аналитики у обоих сначала сбрасывается —
//     про карточку никто не решал. Мест в «Доме» нет (чистый стенд) — карточка у обоих ждёт пунктиром, и Саша ставит её
//     «＋»; места есть (после demo) — она уже стоит у обоих сама, первой. Есть доходы (после demo или `incomes.mjs`) —
//     сам стоит и «Итог» этапа 01, а карточка — сразу за ним. Саша добавляет место — Женя видит его, вернув
//     приложение на передний план (visibilitychange); на чистом стенде у неё с этим местом карточка встаёт сама.
//  3. У Жени открыта шторка этого места, Саша переименовывает его и меняет сумму. Женя возвращается в приложение: в
//     нетронутых полях уже новое, «Сохранить» ничего старого не отправляет. Потом Женя вписывает свою сумму, Саша тем
//     временем — свою; «Сохранить» Жени записывает его сумму сразу: последний сохранивший побеждает.
//  4. Женя делает маленькой «Динамику», а про карточку у Жени не решено: раскладка уходит в аккаунт с «Деньгами»
//     среди ждущих, и сервер её принимает. Саша делает свою карточку маленькой; когда это сохранено, оба возвращаются в
//     приложение: у Саши карточка маленькая, у Жени — большая. Раскладка у каждого своя. Потом Саша возвращает карточке
//     большой вид.
//  5. Саша удаляет место с подтверждением — у Жени оно пропадает. Если других мест в «Доме» нет (чистый стенд), у Жени
//     карточка снова ждёт пунктиром — её никто не ставил, — а у Саши стоит пустая 4.4: её поставили «＋».
// Места и пространство заводятся свои, с меткой этого прогона; место в конце удаляется, места demo не трогаются.
// Стенд проверяется до первого браузера, гостевого тоже (gwStand): свой живой сервер этого запуска, «Цели и кошельки»,
// нынешний посев. Дальше — одна проверенная запись: адрес страницы, прокси, вход и запросы.
import { countsInTotals } from '../../server/src/shared/debts.ts'
import assert from 'node:assert/strict'
import { chromium, devices, webkit } from 'playwright'
import { guard, patchSettings, pinLocalState } from './common.mjs'
import { GW_VIEWPORT, gwStand, openGwStand } from './gw-stand.mjs'
import { api, standProxy } from './perf/common.mjs'

const port = Number(process.argv.find((arg) => arg.startsWith('--port='))?.slice(7) ?? 4608)
const engine = process.argv.includes('chromium') ? 'chromium' : 'webkit'
guard(240_000, 'gw-places')
const stand = await gwStand(port)

const plain = (text) => (text ?? '').replace(/[\u00a0\u202f]/g, ' ').replace(/\s+/g, ' ').trim()
const tag = Date.now().toString(36).slice(-4)
const name = `Конверт ${tag}`
const renamed = `Конверт ${tag} общий`

// Возврат приложения на передний план, как после переключения на другое приложение: страница прячется и показывается.
// Приложение на это перечитывает пространство — без перезагрузки страницы.
async function backToForeground(page) {
  await page.evaluate(() => {
    const show = (state) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => state === 'hidden' })
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
    }
    show('hidden')
    show('visible')
  })
}

// Аналитика как у того, кто экран не настраивал и про «Деньги» не решал: карточка стоит сама, если в «Доме» есть места.
async function openAnalytics(as, places) {
  const opened = await openGwStand({ stand, as, engine, setup: pinLocalState })
  await patchSettings(opened.page, { analyticsBlocks: null })
  await opened.page.reload()
  await opened.page.waitForSelector('.app-shell .bottom-nav')
  await opened.page.locator('.bottom-nav button:has-text("Аналитика")').click()
  await opened.page.waitForSelector('.analytics-cards')
  if (places) await standsFirst(opened.page)
  else assert.equal(await opened.page.locator('.money-card').count(), 0, 'кошельков нет и карточку не ставили — аналитика как раньше')
  return opened
}

// Карточка стоит на экране первой, а если в «Доме» есть доходы и сам встал «Итог» этапа 01, — сразу за ним.
let withBalance = false
const onTop = (state = '') => withBalance
  ? `.analytics-cards > .balance-card:first-child + .money-card${state}`
  : `.analytics-cards > .money-card${state}:first-child`
async function standsFirst(page) {
  await page.waitForSelector(onTop())
}

// Живые места «Дома» на сервере (вход Саши из посева); снимок пространства удалённых не отдаёт.
const homePlaces = async () => ((await api(port, 'GET', `/api/workspaces/${stand.workspaceId}/bootstrap`)).places ?? [])
  .filter((place) => !place.archivedAt).map((place) => place.name)
// Займ на «Доходе» включает только карточку «Займы».
const home = await api(port, 'GET', `/api/workspaces/${stand.workspaceId}/bootstrap`)
const withLoans = [...home.expenses, ...home.incomes].some((row) => !row.deletedAt && !row.voidedAt && !countsInTotals(row))

// Ставим карточку, как человек: значок «Настроить экран», пунктирная «Деньги», «Готово».
async function addMoneyCard(page) {
  await page.locator('.screen-edit-open[aria-label="Настроить экран"]').click()
  const slot = page.getByRole('button', { name: 'Вернуть «Деньги»' })
  assert.equal(plain(await slot.textContent()), 'Деньгигде сколько лежит')
  await slot.click()
  await page.locator('.screen-edit-done').click()
  await page.waitForSelector('.analytics-cards .money-card')
}

const row = (page, placeName = name) => page.locator('.money-place', { has: page.locator('span', { hasText: new RegExp(`^${placeName}$`) }) })
const rowText = async (page, placeName = name) => plain(await row(page, placeName).textContent())
const waitForRow = (page, placeName, pattern) => page.waitForFunction(({ placeName, source }) => [...document.querySelectorAll('.money-place')]
  .some((node) => node.querySelector('span')?.textContent === placeName && new RegExp(source).test(node.textContent.replace(/\s+/g, ' ').trim())), { placeName, source: pattern.source })

// Место на сервере глазами участника: имя и суммы этого места.
const serverPlace = (page, placeId) => page.evaluate(async (placeId) => {
  const session = await (await fetch('/api/session', { credentials: 'include' })).json()
  const headers = { 'X-Moapp-Expected-User-Id': session.user.id, 'X-Moapp-Expected-Session-Id': session.currentSessionId }
  for (const workspace of session.workspaces) {
    const data = await (await fetch(`/api/workspaces/${workspace.id}/bootstrap`, { credentials: 'include', headers })).json()
    const place = (data.places ?? []).find((item) => item.id === placeId)
    if (place) return { name: place.name, amounts: data.placeAmounts.filter((item) => item.placeId === placeId).map((item) => [item.day, item.amountMinor]) }
  }
  return null
}, placeId)

// 1. Пустое пространство: новый человек, траты ещё не записаны.
{
  const route = await standProxy(stand)
  const browser = await (engine === 'chromium' ? chromium : webkit).launch({ proxy: route.proxy })
  try {
    const context = await browser.newContext({ ...devices['iPhone 16 Plus'], viewport: GW_VIEWPORT, serviceWorkers: 'block' })
    context.setDefaultTimeout(15000)
    const page = await context.newPage()
    await page.goto(stand.origin)
    await page.getByRole('button', { name: 'Создать пространство' }).click()
    const sheet = page.getByRole('dialog', { name: 'Создать пространство' })
    await sheet.getByLabel('Как вас называть').fill(`Гость ${tag}`)
    await sheet.getByLabel('Название пространства').fill(`Без трат ${tag}`)
    await sheet.getByRole('button', { name: 'Создать пространство' }).click()
    await page.waitForSelector('.app-shell .bottom-nav')
    await page.locator('.bottom-nav button:has-text("Аналитика")').click()
    await page.waitForSelector('.analytics')
    await addMoneyCard(page)
    const card = page.locator('.analytics-cards .money-card')
    assert.equal(plain(await card.locator('h2 + p').textContent()), 'Где сколько лежит: карты, наличные, крипта, брокер')
    assert.equal(plain(await card.locator('.money-empty').textContent()), 'Добавьте кошельки и обновляйте суммы, когда захотите. Траты их не трогают.')
    assert.equal(await card.getByRole('button', { name: 'Добавить первый кошелёк' }).isEnabled(), true)
    console.log('пустое пространство: карточка 4.4 на месте')
  } finally {
    await browser.close()
    await route.close()
  }
}

// Места «Дома» до прогона: на чистом стенде их нет, после demo — места примера.
const before = await homePlaces()
console.log(before.length ? `в «Доме» уже есть кошельки (${before.join(', ')}): карточка должна стоять сама` : 'в «Доме» кошельков нет: карточка ждёт пунктиром')
withBalance = home.incomes.some((income) => !income.deletedAt && countsInTotals(income))
console.log(withBalance ? 'в «Доме» есть доходы: «Итог» стоит сам, карточка — сразу за ним' : 'в «Доме» доходов нет: «Итог» не стоит, карточка — первой')
const sasha = await openAnalytics('Саша', before.length > 0)
const zhenya = await openAnalytics('Женя', before.length > 0)
try {
  const { page } = sasha
  // Мест нет — Саша ставит карточку «＋»; Женя про неё не решает.
  if (!before.length) await addMoneyCard(page)
  const card = page.locator('.analytics-cards .money-card')
  assert.equal(plain(await card.locator('h2').textContent()), 'Деньги')

  // 2. Новый кошелёк: название, валюта из той же шторки, что на «Расходе», и сколько там сейчас.
  await card.locator('.money-add').click()
  const sheet = page.getByRole('dialog', { name: 'Новый кошелёк' })
  await sheet.getByLabel('Название').fill(name)
  const types = sheet.getByRole('group', { name: 'Тип кошелька' })
  assert.equal(await types.getByRole('button', { name: 'Валюта' }).getAttribute('aria-pressed'), 'true')
  await sheet.getByLabel('Валюта', { exact: true }).click()
  await page.getByRole('dialog', { name: 'Валюта' }).locator('.currency-list button', { hasText: 'EUR' }).first().click()
  assert.match(plain(await sheet.getByLabel('Валюта', { exact: true }).textContent()), /^EUR · /)
  await sheet.getByLabel('Сколько сейчас').fill('250')
  assert.match(plain(await sheet.locator('.place-hint').textContent()), /^≈ [\d ]+ RSD$/)
  const created = page.waitForResponse((response) => response.request().method() === 'POST' && /\/places$/.test(new URL(response.url()).pathname))
  await sheet.getByRole('button', { name: 'Добавить' }).click()
  const { place } = await (await created).json()
  const placeId = place.id
  assert.equal(place.kind, 'sum')
  await sheet.waitFor({ state: 'detached' })
  await row(page).waitFor()
  assert.match(await rowText(page), new RegExp(`^${name}[\\d ]+250 € · сегодня$`))
  console.log('добавлено:', await rowText(page))

  await backToForeground(zhenya.page)
  await waitForRow(zhenya.page, name, /250 € · сегодня$/)
  await standsFirst(zhenya.page)
  console.log(`Женя видит без перезагрузки${before.length ? '' : ', карточка у неё встала сама'}:`, await rowText(zhenya.page))

  // 3. У Жени открыта шторка места; Саша меняет и название, и сумму.
  await row(zhenya.page).click()
  const zhenyaSheet = zhenya.page.locator('.place-sheet')
  assert.equal(plain(await zhenyaSheet.getByLabel('Сколько сейчас').inputValue()), '250')

  await row(page).click()
  const sashaSheet = page.getByRole('dialog', { name })
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Сколько сейчас')
  await sashaSheet.getByLabel('Сколько сейчас').fill('300')
  await sashaSheet.getByLabel('Название').fill(renamed)
  await sashaSheet.getByRole('button', { name: 'Сохранить' }).click()
  await sashaSheet.waitFor({ state: 'detached' })
  await waitForRow(page, renamed, /300 € · сегодня$/)
  console.log('Саша переименовал и обновил:', await rowText(page, renamed))

  // Женя вернулся в приложение: нетронутые поля шторки уже со свежим, простое «Сохранить» старого не отправляет.
  await backToForeground(zhenya.page)
  await zhenya.page.waitForFunction((title) => document.querySelector('.place-sheet h2')?.textContent === title, renamed)
  assert.equal(plain(await zhenyaSheet.getByLabel('Сколько сейчас').inputValue()), '300')
  assert.equal(await zhenyaSheet.getByLabel('Название').inputValue(), renamed)
  await zhenyaSheet.getByRole('button', { name: 'Сохранить' }).click()
  await zhenyaSheet.waitFor({ state: 'detached' })
  const afterNothing = await serverPlace(page, placeId)
  assert.equal(afterNothing.name, renamed, 'имя Саши не вернулось к старому')
  assert.deepEqual(afterNothing.amounts.map(([, amount]) => amount), [30_000], 'сумма Саши осталась, старая не записана')
  console.log('у Жени шторка подтянула новое и ничего не затёрла:', JSON.stringify(afterNothing))

  // Женя вписывает свою сумму, а Саша тем временем — свою. Сумма — последний сохранивший побеждает: «Сохранить» Жени
  // записывает её сразу, без вопросов.
  await row(zhenya.page, renamed).click()
  await zhenyaSheet.getByLabel('Сколько сейчас').fill('320')
  await row(page, renamed).click()
  await page.getByRole('dialog', { name: renamed }).getByLabel('Сколько сейчас').fill('310')
  await page.getByRole('dialog', { name: renamed }).getByRole('button', { name: 'Сохранить' }).click()
  await page.getByRole('dialog', { name: renamed }).waitFor({ state: 'detached' })
  assert.deepEqual((await serverPlace(page, placeId)).amounts.map(([, amount]) => amount), [31_000])
  await backToForeground(zhenya.page)
  await waitForRow(zhenya.page, renamed, /310 € · сегодня$/)
  assert.equal(plain(await zhenyaSheet.getByLabel('Сколько сейчас').inputValue()), '320', 'введённое Женей не пропало')
  await zhenyaSheet.getByRole('button', { name: 'Сохранить' }).click()
  await zhenyaSheet.waitFor({ state: 'detached' })
  assert.deepEqual((await serverPlace(page, placeId)).amounts.map(([, amount]) => amount), [32_000], 'осталась сумма последнего сохранившего')
  await waitForRow(zhenya.page, renamed, /320 € · сегодня$/)
  await backToForeground(page)
  await waitForRow(page, renamed, /320 € · сегодня$/)
  console.log('последней осталась сумма Жени, Саша видит:', await rowText(page, renamed))

  // 4. Раскладка у каждого своя. Про карточку у Жени не решено: раскладка уходит в аккаунт с «Деньгами» среди ждущих,
  // и сервер её принимает. Настройка уходит с задержкой — ждём ответ сервера.
  const settingsSaved = (member, pattern) => member.waitForResponse((response) => response.request().method() === 'PATCH'
    && new URL(response.url()).pathname === '/api/me/settings' && pattern.test(response.request().postData() ?? ''))
  const waiting = settingsSaved(zhenya.page, /"small":\["trend"\]/)
  await zhenya.page.locator('.screen-edit-open[aria-label="Настроить экран"]').click()
  await zhenya.page.getByRole('button', { name: 'Размер «Динамика»: большая, сделать маленькой' }).click()
  await zhenya.page.locator('.screen-edit-done').click()
  const waitingAnswer = await waiting
  const sent = JSON.parse(waitingAnswer.request().postData()).settings.analyticsBlocks
  assert.equal(waitingAnswer.status(), 200, 'сервер принял раскладку с ждущими')
  // С доходами про «Итог» тоже никто не решал: он стоит первым и тоже среди ждущих.
  const lead = [...(withBalance ? ['balance'] : []), 'money', ...(withLoans ? ['loans'] : [])]
  assert.deepEqual([sent.shown.slice(0, lead.length), sent.waiting], [lead, lead], 'карточка стоит сама: первой (с «Итогом» — за ним) и среди ждущих')
  assert.deepEqual((await waitingAnswer.json()).settings.analyticsBlocks, sent, 'сервер хранит раскладку, как её прислали')
  console.log('раскладка Жени с ждущими «Деньгами» принята сервером:', JSON.stringify(sent))

  // Маленькая карточка Саши не трогает большую у Жени.
  const small = settingsSaved(page, /"small":\["money"\]/)
  await page.locator('.screen-edit-open[aria-label="Настроить экран"]').click()
  await page.getByRole('button', { name: 'Размер «Деньги»: большая, сделать маленькой' }).click()
  await page.locator('.screen-edit-done').click()
  assert.equal((await small).status(), 200)
  // Оба возвращаются в приложение и перечитывают свой аккаунт и пространство.
  const rereadAll = async () => {
    for (const member of [page, zhenya.page]) {
      const reread = member.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/bootstrap') && response.ok())
      await backToForeground(member)
      await reread
    }
  }
  await rereadAll()
  await page.waitForSelector('.analytics-cards .money-card.small')
  await zhenya.page.waitForSelector(onTop(':not(.small)'))
  assert.equal(await page.locator('.analytics-cards .money-card:not(.small)').count(), 0, 'у Саши карточка маленькая')
  assert.equal(await zhenya.page.locator('.analytics-cards .money-card.small').count(), 0, 'у Жени карточка большая')
  console.log('у Саши маленькая карточка, у Жени — большая')
  // Саша возвращает карточке большой вид: место удаляют из его шторки.
  await page.getByRole('button', { name: 'Показать кошельки' }).tap()
  await row(page, renamed).waitFor()
  await page.waitForSelector('.money-card:not(.small):not([data-resizing])')
  await page.getByRole('button', { name: 'Свернуть кошельки' }).tap()
  await page.waitForSelector('.analytics-cards .money-card.small:not([data-resizing])')
  const big = settingsSaved(page, /"analyticsBlocks"/)
  await page.locator('.screen-edit-open[aria-label="Настроить экран"]').click()
  await page.getByRole('button', { name: 'Размер «Деньги»: маленькая, сделать большой' }).click()
  await page.locator('.screen-edit-done').click()
  assert.equal((await big).status(), 200)
  await row(page, renamed).waitFor()

  // 5. Удаление — только через подтверждение.
  await row(page, renamed).click()
  await page.getByRole('dialog', { name: renamed }).getByRole('button', { name: 'Удалить кошелёк' }).click()
  const confirm = page.getByRole('alertdialog', { name: `Удалить «${renamed}»?` })
  assert.equal(plain(await confirm.locator('p').textContent()), 'Кошелёк пропадёт у всех участников, его суммы — и из прошлых месяцев в «Деньгах по месяцам». Записанные траты это не тронет.')
  await confirm.getByRole('button', { name: 'Удалить' }).click()
  await row(page, renamed).waitFor({ state: 'detached' })
  await page.waitForFunction(() => !document.querySelector('[role="dialog"], [role="alertdialog"]'))
  await backToForeground(zhenya.page)
  await row(zhenya.page, renamed).waitFor({ state: 'detached' })
  console.log('удалено, у Жени пропало без перезагрузки')
  // Других мест нет — у Жени карточка снова ждёт пунктиром, у Саши стоит пустая: её поставили «＋».
  if (!(await homePlaces()).length) {
    await zhenya.page.locator('.analytics-cards .money-card').waitFor({ state: 'detached' })
    await page.locator(onTop()).getByRole('button', { name: 'Добавить первый кошелёк' }).waitFor()
    console.log('кошельков не осталось: у Жени карточка снова ждёт, у Саши стоит пустая')
  } else {
    await standsFirst(zhenya.page)
    console.log('кошельки demo остались: у Жени карточка стоит сама')
  }
  console.log('gw-places: ok')
} finally {
  await patchSettings(sasha.page, { analyticsBlocks: null }).catch(() => {})
  await patchSettings(zhenya.page, { analyticsBlocks: null }).catch(() => {})
  await sasha.close()
  await zhenya.close()
}
