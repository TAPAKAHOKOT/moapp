// «Деньги» (этап 08) на стенде «Целей и кошельков», WebKit 430×932: оба участника ставят карточку из пунктира в
// «Настройке экрана» (их раскладка аналитики сначала сбрасывается к исходной), Саша добавляет место, обновляет сумму и
// удаляет место с подтверждением; Женя после перезагрузки видит каждое изменение.
//   node client/e2e/perf/stand.mjs up . --gw --port=4608 && node client/e2e/gw-places.mjs --port=4608
// Место заводится своё, с именем этого прогона, и в конце удаляется: места demo не трогаются.
import assert from 'node:assert/strict'
import { guard, patchSettings, pinLocalState } from './common.mjs'
import { openGwStand } from './gw-stand.mjs'

const port = Number(process.argv.find((arg) => arg.startsWith('--port='))?.slice(7) ?? 4608)
const engine = process.argv.includes('chromium') ? 'chromium' : 'webkit'
guard(150_000, 'gw-places')

const plain = (text) => (text ?? '').replace(/[  ]/g, ' ').replace(/\s+/g, ' ').trim()
const name = `Конверт ${Date.now().toString(36).slice(-4)}`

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

const row = (page) => page.locator('.money-place', { has: page.locator('span', { hasText: name }) })
const rowText = async (page) => plain(await row(page).textContent())

async function reloadAnalytics(page) {
  await page.reload()
  await page.waitForSelector('.app-shell .bottom-nav')
  await page.locator('.bottom-nav button:has-text("Аналитика")').click()
  await page.waitForSelector('.analytics-cards .money-card')
}

const sasha = await openAnalytics('Саша')
const zhenya = await openAnalytics('Женя')
try {
  const { page } = sasha
  await addMoneyCard(page)
  await addMoneyCard(zhenya.page)
  const card = page.locator('.analytics-cards .money-card')
  assert.equal(plain(await card.locator('h2').textContent()), 'Деньги')

  // Новое место: название, валюта из той же шторки, что на «Расходе», и сколько там сейчас.
  await card.locator('.money-add').click()
  const sheet = page.getByRole('dialog', { name: 'Новое место' })
  await sheet.getByLabel('Название').fill(name)
  await sheet.getByRole('button', { name: 'Валюта' }).click()
  await page.getByRole('dialog', { name: 'Валюта' }).locator('.currency-list button', { hasText: 'EUR' }).first().click()
  assert.match(plain(await sheet.getByRole('button', { name: 'Валюта' }).textContent()), /^EUR · /)
  await sheet.getByLabel('Сколько сейчас').fill('250')
  assert.match(plain(await sheet.locator('.place-hint').textContent()), /^≈ [\d ]+ RSD по курсу на сегодня\.$/)
  await sheet.getByRole('button', { name: 'Добавить' }).click()
  await sheet.waitFor({ state: 'detached' })
  await row(page).waitFor()
  assert.match(await rowText(page), new RegExp(`^${name}[\\d ]+250 € · сегодня$`))
  console.log('добавлено:', await rowText(page))

  await reloadAnalytics(zhenya.page)
  assert.match(await rowText(zhenya.page), /250 € · сегодня$/, 'Женя видит новое место после перезагрузки')
  console.log('Женя видит:', await rowText(zhenya.page))

  // Новая сумма: шторка места, поле в фокусе, «Сохранить».
  await row(page).click()
  const placeSheet = page.getByRole('dialog', { name })
  const field = placeSheet.getByLabel('Сколько сейчас')
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Сколько сейчас')
  assert.equal(plain(await field.inputValue()), '250')
  assert.equal(plain(await placeSheet.locator('.place-history-row').first().textContent()).endsWith('250 €'), true)
  await field.fill('300')
  await placeSheet.getByRole('button', { name: 'Сохранить' }).click()
  await placeSheet.waitFor({ state: 'detached' })
  await page.waitForFunction((placeName) => [...document.querySelectorAll('.money-place')].some((node) => node.textContent.includes(placeName) && node.textContent.includes('300')), name)
  assert.match(await rowText(page), /300 € · сегодня$/)
  console.log('обновлено:', await rowText(page))

  await reloadAnalytics(zhenya.page)
  assert.match(await rowText(zhenya.page), /300 € · сегодня$/, 'Женя видит новую сумму после перезагрузки')

  // Удаление — только через подтверждение.
  await row(page).click()
  await page.getByRole('dialog', { name }).getByRole('button', { name: 'Удалить место' }).click()
  const confirm = page.getByRole('alertdialog', { name: `Удалить «${name}»?` })
  assert.equal(plain(await confirm.locator('p').textContent()), 'Место пропадёт у всех участников, его суммы — и из прошлых месяцев в «Деньгах по месяцам». Записанные траты это не тронет.')
  await confirm.getByRole('button', { name: 'Удалить' }).click()
  await row(page).waitFor({ state: 'detached' })
  await page.waitForFunction(() => !document.querySelector('[role="dialog"], [role="alertdialog"]'))
  console.log('удалено')

  await reloadAnalytics(zhenya.page)
  assert.equal(await row(zhenya.page).count(), 0, 'у Жени место пропало после перезагрузки')
  console.log('gw-places: ok')
} finally {
  await sasha.close()
  await zhenya.close()
}
