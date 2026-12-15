// WebKit, снимки 430×932, проверка краёв шторки 390×844. После up . --gw, с demo или без него.
// node client/e2e/gw-goal.mjs --port=4603 --shots=<папка>
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { goTab, guard, patchSettings, pinLocalState, sleep } from './common.mjs'
import { gwStand, openGwStand } from './gw-stand.mjs'
import { api, parseArgs } from './perf/common.mjs'
import { gwMonths, SALARY, SIDE_JOB } from './perf/gw-plan.mjs'

guard(240_000, 'gw-goal')
const { flags } = parseArgs(process.argv.slice(2))
const port = Number(flags.port ?? 4603)
const stand = await gwStand(port)
const shots = flags.shots
if (shots) mkdirSync(shots, { recursive: true })
const errors = []
const plain = (text) => text.replace(/\s+/g, ' ').trim()
const text = async (locator) => plain(await locator.textContent())
const card = (page) => page.locator('.analytics-cards .balance-card')
const row = (page) => card(page).getByRole('button', { name: /^Цель/ })
const sheet = (page) => page.getByRole('dialog', { name: 'Цель месяца' })
const input = (page) => sheet(page).getByRole('textbox', { name: 'Откладывать каждый месяц' })
const save = (page) => sheet(page).getByRole('button', { name: 'Сохранить' })
const settings = (page) => page.getByRole('button', { name: /^Цель месяца/ })
const post = (as, path, body) => api(port, 'POST', path, body, stand.set.member(as))

// В «Доме» после demo уже есть история цели и её нельзя стереть. У каждой темы своё
// пространство на двоих. Сначала записан только этот месяц, прошлые добавим после 2.2-none.
async function example() {
  const id = randomUUID()
  const name = `Дом ${id.slice(0, 5)}`
  const space = `/api/workspaces/${id}`
  await post('Саша', '/api/workspaces', { id, name, currency: 'RSD' })
  const invitation = await post('Саша', `${space}/invitations`, {})
  const token = new URL(invitation.url).hash.replace('#/join/', '')
  await post('Женя', '/api/access/invitations/accept', { token })
  const record = (kind, categoryId, amount, occurredAt) => post('Саша', `${space}/${kind}`, {
    id: randomUUID(), currency: 'RSD', categoryId, amountMinor: amount * 100, occurredAt,
  })
  const now = new Date()
  await record('incomes', 'salary', SALARY.amount, now.toISOString())
  await record('expenses', 'products', 128_700, now.toISOString())
  return {
    name, month: now.toLocaleString('ru-RU', { month: 'long' }),
    async history() {
      for (const { key, spent, income } of gwMonths(now).filter((month) => month.finished).slice(-6)) {
        const day = (n) => new Date(`${key}-${String(n).padStart(2, '0')}T10:00:00`).toISOString()
        await record('incomes', 'salary', SALARY.amount, day(SALARY.day))
        if (income > SALARY.amount) await record('incomes', 'side-job', SIDE_JOB.amount, day(SIDE_JOB.day))
        await record('expenses', 'products', spent, day(10))
      }
    },
  }
}

async function open(as, theme, name) {
  const phone = await openGwStand({ stand, as, theme, engine: 'webkit', setup: async (context) => {
    await pinLocalState(context)
    context.on('page', (page) => page.on('pageerror', (error) => errors.push(`${as}: ${error.message}`)))
  } })
  try {
    const { page } = phone
    assert.deepEqual(page.viewportSize(), { width: 430, height: 932 })
    await patchSettings(page, { analyticsBlocks: null, analyticsPeriod: 'month' })
    await page.reload()
    const switcher = page.locator('.workspace-name-button')
    if (await text(switcher) !== name) {
      await switcher.click()
      await page.locator('.workspace-option').filter({ hasText: name }).click()
    }
    await switcher.filter({ hasText: name }).waitFor()
    await goTab(page, 'Аналитика')
    await row(page).filter({ hasText: 'Поставить' }).waitFor()
    return phone
  } catch (error) {
    await phone.close()
    throw error
  }
}

async function shot(page, theme, name) {
  if (!shots) return
  await sleep(600)
  await page.screenshot({ path: join(shots, `${theme}-${name}.png`), scale: 'css' })
}

async function checkEdges(dialog) {
  await dialog.waitFor()
  // Во время выезда useDialog сдвигает шторку вниз через translateY.
  await dialog.page().waitForFunction(() => innerWidth === 390 && innerHeight === 844 &&
    document.querySelector('.goal-backdrop > [aria-modal="true"]')?.style.transform === '')
  const edges = await dialog.evaluate((form) => {
    const { left, right, bottom } = form.getBoundingClientRect()
    const style = getComputedStyle(form)
    return { left, right, bottom, corners: [style.borderBottomLeftRadius, style.borderBottomRightRadius] }
  })
  assert.deepEqual(edges, { left: 0, right: 390, bottom: 844, corners: ['0px', '0px'] }, 'Шторка доходит до краёв экрана, нижние углы прямые')
}

// Оба телефона остаются в приложении. Возврат на передний план запрашивает новый bootstrap.
async function foreground(page) {
  await page.evaluate(() => {
    for (const state of ['hidden', 'visible']) {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => state === 'hidden' })
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
    }
    delete document.visibilityState
    delete document.hidden
  })
}

async function marks(page, expected) {
  const chart = card(page).getByRole('group', { name: 'По месяцам' })
  const buttons = chart.getByRole('button')
  await buttons.nth(5).waitFor()
  assert.deepEqual((await buttons.allTextContents()).map((item) => item.includes('✓')), expected)
}

async function previous(page) {
  await page.getByRole('button', { name: 'Предыдущий месяц' }).click()
  await card(page).getByText(/до цели не хватило 19\s000/).waitFor()
  assert.match(await text(card(page)), /21 000 RSD/)
  assert.match(await text(row(page)), /вышла в 4 из 6 месяцев.*40 000 RSD/)
  await marks(page, [true, true, true, false, true, false])
}

for (const theme of ['light', 'dark']) {
  const space = await example()
  const sasha = await open('Саша', theme, space.name)
  const page = sasha.page
  let zhenya
  try {
    await row(page).tap()
    await input(page).fill('4')
    const height = await sheet(page).evaluate((form) => form.offsetHeight)
    await input(page).fill('4,5')
    await sheet(page).getByText('Укажите целую сумму больше нуля.').waitFor()
    assert.ok(await save(page).isDisabled())
    assert.equal(await sheet(page).evaluate((form) => form.offsetHeight), height, 'Ошибка не меняет высоту шторки')
    await input(page).fill('40000')
    await sheet(page).getByText('Проверить пока не на чем').waitFor()
    await sheet(page).getByText(`Доходы есть только за ${space.month}.`, { exact: true }).waitFor()
    assert.ok(await save(page).isEnabled())
    await shot(page, theme, '2.2-none')
    const original = page.viewportSize()
    await page.setViewportSize({ width: 390, height: 844 })
    await checkEdges(sheet(page))
    await sheet(page).getByRole('button', { name: 'Закрыть' }).click()
    const exit = page.getByRole('alertdialog', { name: 'Выйти без сохранения?' })
    await checkEdges(exit)
    await exit.getByRole('button', { name: 'Выйти' }).tap()
    await page.setViewportSize(original)
    await sheet(page).waitFor({ state: 'hidden' })
    await space.history()
    await foreground(page)
    await marks(page, [false, false, false, false, false, false])
    zhenya = await open('Женя', theme, space.name)
    const second = zhenya.page

    await page.getByRole('button', { name: 'Предыдущий месяц' }).click()
    await card(page).getByText('9% дохода').waitFor()
    await marks(page, [false, false, false, false, false, false])
    assert.match(await text(row(page)), /сколько откладывать в месяц.*Поставить/)
    await shot(page, theme, '2.1')
    await row(page).tap()
    await sheet(page).getByRole('heading', { name: 'Прошлые месяцы', exact: true }).waitFor()
    await sheet(page).getByText('Впишите сумму, чтобы проверить.', { exact: true }).waitFor()
    const checkHeight = await sheet(page).evaluate((form) => form.offsetHeight)
    for (const [value, count] of [['21000', 5], ['60000', 0], ['40000', 4]]) {
      await input(page).fill(value)
      await sheet(page).getByText(`Вышло бы в ${count} из 6`, { exact: true }).waitFor()
      assert.equal(await sheet(page).evaluate((form) => form.offsetHeight), checkHeight, 'Сумма не меняет высоту шторки')
    }
    await shot(page, theme, '2.2')
    await save(page).tap()
    await sheet(page).waitFor({ state: 'hidden' })
    await row(page).filter({ hasText: 'вышла в 4 из 6 месяцев' }).waitFor()
    await marks(page, [true, true, true, false, true, false])
    await shot(page, theme, '2.4')

    await foreground(second)
    await row(second).filter({ hasText: /40\s000\sRSD/ }).waitFor()
    await marks(second, [true, true, false, true, false, false])
    await page.getByRole('button', { name: 'Следующий месяц' }).click()
    await card(page).getByText('Пока осталось').waitFor()
    assert.match(await text(card(page).locator('.balance-row.net')), /Пока осталось.*81 300 RSD.*месяц ещё идёт/)
    assert.match(await text(row(page)), /(дальше по [\d ]+ в неделю|в \S+ не выйдет|до конца \S+ можно [\d ]+).*40 000 RSD/)
    await marks(page, [true, true, false, true, false, false])
    await shot(page, theme, '2.5')
    await previous(page)
    await goTab(page, 'Настройки')
    await settings(page).filter({ hasText: /40\s000\sRSD/ }).waitFor()
    await shot(page, theme, '2.6')
    await settings(page).tap()
    await sheet(page).getByRole('button', { name: /^Каждый месяц/ }).tap()
    assert.equal(plain(await input(page).inputValue()), '40 000')
    await input(page).fill('30000')
    await save(page).tap()
    await settings(page).filter({ hasText: /30\s000\sRSD/ }).waitFor()
    await foreground(second)
    await row(second).filter({ hasText: /30\s000\sRSD/ }).waitFor()
    await previous(second)

    // Убирает второй участник. Отмена ничего не меняет, подтверждение сохраняет прошлые ✓.
    await goTab(second, 'Настройки')
    await settings(second).tap()
    await second.setViewportSize({ width: 390, height: 844 })
    await checkEdges(sheet(second))
    const remove = sheet(second).getByRole('button', { name: 'Убрать цель' })
    const confirm = second.getByRole('alertdialog', { name: 'Убрать цель?' })
    await remove.tap()
    await checkEdges(confirm)
    await confirm.getByRole('button', { name: 'Отмена' }).click()
    await remove.tap()
    await confirm.getByRole('button', { name: 'Убрать', exact: true }).click()
    await settings(second).filter({ hasText: 'нет' }).waitFor()
    await foreground(page)
    await settings(page).filter({ hasText: 'нет' }).waitFor()
    await goTab(page, 'Аналитика')
    const next = page.getByRole('button', { name: 'Следующий месяц' })
    if (await next.isEnabled()) await next.click()
    await row(page).filter({ hasText: 'Поставить' }).waitFor()
    await marks(page, [true, true, false, true, false, false])
    console.log(`✓ ${theme}: 2.1, 2.2, 2.2-none, 2.4, 2.5, 2.6, оба участника, смена суммы и отмена цели`)
  } finally {
    await zhenya?.close()
    await sasha.close()
  }
}
assert.deepEqual(errors, [], 'Необработанные ошибки WebKit')
