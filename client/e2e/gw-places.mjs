// «Деньги» (этап 08) на стенде «Целей и кошельков», WebKit 430×932. Идёт и на чистом стенде, и после demo.
//   node client/e2e/perf/stand.mjs up . --gw --port=4608 && node client/e2e/gw-places.mjs --port=4608
//  1. Новое пространство без трат (новый человек на чистом телефоне): аналитику уже можно настроить, пунктирная
//     «Деньги» ставит пустую карточку 4.4.
//  2. Саша и Женя открыли приложение и дальше его не перезагружают. Оба ставят карточку из пунктира в «Настройке
//     экрана» (раскладка аналитики сначала сбрасывается к исходной). Саша добавляет место — Женя видит его, вернув
//     приложение на передний план (visibilitychange).
//  3. У Жени открыта шторка этого места, Саша переименовывает его и меняет сумму. Женя возвращается в приложение: в
//     нетронутых полях уже новое, «Сохранить» ничего старого не отправляет. Потом Женя вписывает свою сумму, Саша тем
//     временем — свою; шторка Жени сначала говорит, что сумму уже обновили, и записывает свою по второму нажатию.
//  4. Саша удаляет место с подтверждением — у Жени оно пропадает. Саша делает свою карточку маленькой; когда это
//     сохранено в её аккаунте, оба возвращаются в приложение: у Саши карточка маленькая, у Жени — большая (мест в ней
//     может и не быть: на чистом стенде место прогона было единственным). Раскладка у каждого своя.
// Места и пространство заводятся свои, с меткой этого прогона; место в конце удаляется, места demo не трогаются.
import assert from 'node:assert/strict'
import { chromium, devices, webkit } from 'playwright'
import { guard, patchSettings, pinLocalState } from './common.mjs'
import { GW_VIEWPORT, openGwStand } from './gw-stand.mjs'
import { readStand } from './perf/common.mjs'

const port = Number(process.argv.find((arg) => arg.startsWith('--port='))?.slice(7) ?? 4608)
const engine = process.argv.includes('chromium') ? 'chromium' : 'webkit'
guard(240_000, 'gw-places')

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

async function openAnalytics(as) {
  const stand = await openGwStand({ port, as, engine, setup: pinLocalState })
  // Аналитика как у того, кто экран не настраивал: «Денег» на ней нет.
  await patchSettings(stand.page, { analyticsBlocks: null })
  await stand.page.reload()
  await stand.page.waitForSelector('.app-shell .bottom-nav')
  await stand.page.locator('.bottom-nav button:has-text("Аналитика")').click()
  await stand.page.waitForSelector('.analytics-cards, .analytics .analytics-empty')
  assert.equal(await stand.page.locator('.money-card').count(), 0, 'без настройки карточки «Деньги» на экране нет')
  return stand
}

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
  const browser = engine === 'chromium' ? await chromium.launch() : await webkit.launch()
  try {
    const context = await browser.newContext({ ...devices['iPhone 16 Plus'], viewport: GW_VIEWPORT, serviceWorkers: 'block' })
    context.setDefaultTimeout(15000)
    const page = await context.newPage()
    await page.goto(readStand(port).origin)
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
    assert.equal(plain(await card.locator('.money-empty').textContent()), 'Добавьте места и обновляйте суммы, когда захотите. Траты их не трогают.')
    assert.equal(await card.getByRole('button', { name: 'Добавить первое место' }).isEnabled(), true)
    console.log('пустое пространство: карточка 4.4 на месте')
  } finally {
    await browser.close()
  }
}

const sasha = await openAnalytics('Саша')
const zhenya = await openAnalytics('Женя')
try {
  const { page } = sasha
  await addMoneyCard(page)
  await addMoneyCard(zhenya.page)
  const card = page.locator('.analytics-cards .money-card')
  assert.equal(plain(await card.locator('h2').textContent()), 'Деньги')

  // 2. Новое место: название, валюта из той же шторки, что на «Расходе», и сколько там сейчас.
  await card.locator('.money-add').click()
  const sheet = page.getByRole('dialog', { name: 'Новое место' })
  await sheet.getByLabel('Название').fill(name)
  await sheet.getByRole('button', { name: 'Валюта' }).click()
  await page.getByRole('dialog', { name: 'Валюта' }).locator('.currency-list button', { hasText: 'EUR' }).first().click()
  assert.match(plain(await sheet.getByRole('button', { name: 'Валюта' }).textContent()), /^EUR · /)
  await sheet.getByLabel('Сколько сейчас').fill('250')
  assert.match(plain(await sheet.locator('.place-hint').textContent()), /^≈ [\d ]+ RSD по курсу на сегодня\.$/)
  const created = page.waitForResponse((response) => response.request().method() === 'POST' && /\/places$/.test(new URL(response.url()).pathname))
  await sheet.getByRole('button', { name: 'Добавить' }).click()
  const placeId = (await (await created).json()).place.id
  await sheet.waitFor({ state: 'detached' })
  await row(page).waitFor()
  assert.match(await rowText(page), new RegExp(`^${name}[\\d ]+250 € · сегодня$`))
  console.log('добавлено:', await rowText(page))

  await backToForeground(zhenya.page)
  await waitForRow(zhenya.page, name, /250 € · сегодня$/)
  console.log('Женя видит без перезагрузки:', await rowText(zhenya.page))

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

  // Женя вписывает свою сумму, а Саша тем временем — свою.
  await row(zhenya.page, renamed).click()
  await zhenyaSheet.getByLabel('Сколько сейчас').fill('320')
  await row(page, renamed).click()
  await page.getByRole('dialog', { name: renamed }).getByLabel('Сколько сейчас').fill('310')
  await page.getByRole('dialog', { name: renamed }).getByRole('button', { name: 'Сохранить' }).click()
  await page.getByRole('dialog', { name: renamed }).waitFor({ state: 'detached' })
  await backToForeground(zhenya.page)
  await waitForRow(zhenya.page, renamed, /310 € · сегодня$/)
  assert.equal(plain(await zhenyaSheet.getByLabel('Сколько сейчас').inputValue()), '320', 'введённое Женей не пропало')
  await zhenyaSheet.getByRole('button', { name: 'Сохранить' }).click()
  const warning = zhenyaSheet.getByRole('alert')
  await warning.waitFor()
  assert.equal(plain(await warning.textContent()), 'Сумму уже обновили на другом устройстве: 310 €. «Сохранить» ещё раз запишет вашу.')
  assert.deepEqual((await serverPlace(page, placeId)).amounts.map(([, amount]) => amount), [31_000], 'первое нажатие ничего не отправило')
  await zhenyaSheet.getByRole('button', { name: 'Сохранить' }).click()
  await zhenyaSheet.waitFor({ state: 'detached' })
  await waitForRow(zhenya.page, renamed, /320 € · сегодня$/)
  await backToForeground(page)
  await waitForRow(page, renamed, /320 € · сегодня$/)
  console.log('свою сумму Женя записал вторым нажатием, Саша видит:', await rowText(page, renamed))

  // 4. Удаление — только через подтверждение.
  await row(page, renamed).click()
  await page.getByRole('dialog', { name: renamed }).getByRole('button', { name: 'Удалить место' }).click()
  const confirm = page.getByRole('alertdialog', { name: `Удалить «${renamed}»?` })
  assert.equal(plain(await confirm.locator('p').textContent()), 'Место пропадёт у всех участников, его суммы — и из прошлых месяцев в «Деньгах по месяцам». Записанные траты это не тронет.')
  await confirm.getByRole('button', { name: 'Удалить' }).click()
  await row(page, renamed).waitFor({ state: 'detached' })
  await page.waitForFunction(() => !document.querySelector('[role="dialog"], [role="alertdialog"]'))
  await backToForeground(zhenya.page)
  await row(zhenya.page, renamed).waitFor({ state: 'detached' })
  console.log('удалено, у Жени пропало без перезагрузки')

  // Раскладка у каждого своя: маленькая карточка Саши не трогает большую у Жени. Настройка уходит в аккаунт с
  // задержкой — сначала ждём, что сервер её принял.
  const small = page.waitForResponse((response) => response.request().method() === 'PATCH' && new URL(response.url()).pathname === '/api/me/settings'
    && response.ok() && /"small":\["money"\]/.test(response.request().postData() ?? ''))
  await page.locator('.screen-edit-open[aria-label="Настроить экран"]').click()
  await page.getByRole('button', { name: 'Размер «Деньги»: большая, сделать маленькой' }).click()
  await page.locator('.screen-edit-done').click()
  await small
  // Оба возвращаются в приложение и перечитывают свой аккаунт и пространство.
  for (const member of [page, zhenya.page]) {
    const reread = member.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/bootstrap') && response.ok())
    await backToForeground(member)
    await reread
  }
  await page.waitForSelector('.analytics-cards .money-card.small')
  await zhenya.page.waitForSelector('.analytics-cards .money-card:not(.small)')
  assert.equal(await page.locator('.analytics-cards .money-card:not(.small)').count(), 0, 'у Саши карточка маленькая')
  assert.equal(await zhenya.page.locator('.analytics-cards .money-card.small').count(), 0, 'у Жени карточка большая')
  assert.equal(await zhenya.page.locator('.analytics-cards .money-card h2').textContent(), 'Деньги')
  console.log(`у Саши маленькая карточка, у Жени — большая (мест в ней: ${await zhenya.page.locator('.analytics-cards .money-card .money-place').count()})`)
  console.log('gw-places: ok')
} finally {
  await patchSettings(sasha.page, { analyticsBlocks: null }).catch(() => {})
  await patchSettings(zhenya.page, { analyticsBlocks: null }).catch(() => {})
  await sasha.close()
  await zhenya.close()
}
