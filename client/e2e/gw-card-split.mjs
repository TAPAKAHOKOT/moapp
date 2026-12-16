// WebKit, 430×932. После demo: node client/e2e/gw-card-split.mjs --port=4613 --shots=<папка>
import { countsInTotals } from '../../server/src/shared/debts.ts'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { goTab, guard, pinLocalState, sleep } from './common.mjs'
import { gwStand, openGwStand } from './gw-stand.mjs'
import { api, parseArgs } from './perf/common.mjs'
import { GW_WORKSPACE, TZ, dateKey, gwMonths } from './perf/gw-plan.mjs'

guard(240_000, 'gw-card-split')
const { flags } = parseArgs(process.argv.slice(2))
const port = Number(flags.port ?? 4613)
const shots = typeof flags.shots === 'string' ? flags.shots : null
if (shots) mkdirSync(shots, { recursive: true })
const stand = await gwStand(port)
const [member, other] = stand.set.profile.members
const home = `/api/workspaces/${stand.workspaceId}`
const settings = async (who) => (await api(port, 'GET', '/api/session', undefined, who)).settings ?? {}
const patch = (settings) => api(port, 'PATCH', '/api/me/settings', { settings }, member)
const patchMember = (settings) => api(port, 'PATCH', home + '/me/settings', { settings }, member)
const bootstrap = () => api(port, 'GET', home + '/bootstrap?tz=' + encodeURIComponent(TZ), undefined, member)
const original = await bootstrap()
const { analyticsBlocks = null, analyticsPeriod = null, entryBlocks = null, theme = null, textSize = null } = await settings(member)
const { analyticsCurrency = null } = original.settings ?? {}
const otherLayout = (await settings(other)).analyticsBlocks
const name = 'Обязательные и остальные'
const plain = (value) => value.replace(/\s+/g, ' ').trim()
const text = async (locator) => plain(await locator.textContent())
const amount = (value) => plain(value.toLocaleString('ru-RU', {
  minimumFractionDigits: Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 2,
}))
const now = new Date()
const current = gwMonths(now).at(-1)
const caption = `За ${now.toLocaleString('ru-RU', { month: 'long' })}, по ${current.elapsed + 1}-е`
// Посев может быть старше сегодняшнего дня. Берём траты со стенда по сегодня включительно.
const today = dateKey(now)
const obligatory = new Set(original.categories.filter((item) => item.obligatory && !item.archivedAt).map((item) => item.id))
let spentMinor = 0
for (const item of original.expenses) {
  if (!countsInTotals(item) || item.deletedAt || item.voidedAt || obligatory.has(item.categoryId)) continue
  const day = dateKey(new Date(item.occurredAt))
  if (!day.startsWith(current.key) || day > today) continue
  spentMinor += item.amountMinor
}
const spent = spentMinor / 100

const plan = original.goal.plans.filter((item) => item.fromMonth <= current.key).at(-1)
assert.equal(plan?.amountMinor, 40_000_00, 'Нужна цель stand.mjs demo')
const restore = { tz: TZ, amountMinor: plan.amountMinor, months: original.goal.months
  .filter((item) => item.month >= current.key).map(({ month, amountMinor }) => ({ month, amountMinor })) }

async function scenario(mode) {
  const errors = []
  await patch({ analyticsBlocks: null, entryBlocks: null, analyticsPeriod: 'month', theme: null, textSize: null })
  await patch({ analyticsBlocks: {
    shown: ['balance', 'incomes'], hidden: ['trend', 'pace', 'categories', 'top', 'tags', 'weekdays', 'calendar', 'money'],
  } })
  const { page, close } = await openGwStand({ stand, theme: mode, engine: 'webkit', setup: async (context) => {
    await pinLocalState(context)
    context.on('page', (page) => page.on('pageerror', (error) => errors.push(error.message)))
  } })
  const card = page.locator('.analytics-cards .split-card')
  const edit = page.getByRole('button', { name: 'Настроить экран' })
  const done = page.locator('.screen-edit-done')
  const shot = async (id, item = card) => {
    await item.evaluate((node) => node.scrollIntoView({ block: 'center', inline: 'nearest' }))
    await sleep(500)
    const box = await item.boundingBox()
    const nav = await page.locator('.bottom-nav').boundingBox()
    assert.ok(box && box.x >= 0 && box.x + box.width <= 430 && box.y >= 0 && box.y + box.height <= nav.y + 1,
      `${id}: карточка целиком над вкладками, ${JSON.stringify({ box, nav })}`)
    assert.ok(await item.evaluate((node) => node.scrollWidth <= node.clientWidth + 1), 'нет горизонтальной прокрутки')
    if (shots) await page.screenshot({ path: join(shots, `${mode}-${id}.png`), scale: 'css' })
    console.log(`✓ ${mode} ${id}`)
  }
  const saveLayout = async (change, matches) => {
    const saved = page.waitForResponse((res) => {
      if (new URL(res.url()).pathname !== '/api/me/settings' || res.request().method() !== 'PATCH') return false
      const layout = res.request().postDataJSON()?.settings?.analyticsBlocks
      return layout && matches(layout)
    })
    await change()
    await done.tap()
    assert.equal((await saved).status(), 200, 'личная раскладка сохранена')
    await card.waitFor()
  }
  const resize = async (small) => {
    await edit.tap()
    const action = small ? 'большая, сделать маленькой' : 'маленькая, сделать большой'
    await saveLayout(async () => {
      for (const title of ['Итог', name]) {
        await page.getByRole('button', { name: `Размер «${title}»: ${action}` }).tap()
      }
    }, (layout) => ['balance', 'split'].every((id) => Boolean(layout.small?.includes(id)) === small))
  }
  let removing = false
  try {
    assert.deepEqual(page.viewportSize(), { width: 430, height: 932 })
    const switcher = page.locator('.workspace-name-button')
    if (await text(switcher) !== GW_WORKSPACE.name) {
      await switcher.tap()
      await page.locator('.workspace-option').filter({ hasText: /^Дом\s*(Владелец|Участник)/ }).tap()
    }
    const week = page.locator('.entry-view').getByRole('button', { name: 'Неделя до цели', exact: true })
    await week.waitFor()
    const title = await text(week.locator('b'))
    await week.tap()
    const weekSheet = page.getByRole('dialog', { name: 'Неделя до цели' })
    const chart = await text(weekSheet.getByRole('group', { name: 'Остальные траты по неделям' }))
    await weekSheet.getByRole('button', { name: 'Закрыть' }).tap()
    await weekSheet.waitFor({ state: 'hidden' })
    await goTab(page, 'Аналитика')
    assert.equal(await card.count(), 0, 'сама не встаёт')
    await edit.tap()
    const slot = page.getByRole('button', { name: `Вернуть «${name}»` })
    assert.equal(await text(slot), name + 'сколько ушло на остальное и сколько можно дальше')
    assert.equal(await slot.evaluate((node) => getComputedStyle(node).borderTopStyle), 'dashed')
    await shot('6.1', slot)
    await saveLayout(() => slot.locator('.edit-sign').tap(), (layout) => layout.shown.includes('split'))
    await card.getByText(caption, { exact: true }).waitFor()
    const rows = card.locator('.balance-row')
    assert.equal(await rows.count(), 2)
    const obligatoryRow = 'Обязательные68 700'
    const otherRow = 'Остальные · можно 101 300 за месяц' + amount(spent)
    assert.equal(await text(rows.first()), obligatoryRow)
    assert.equal(await text(rows.last()), otherRow)
    const bars = card.getByRole('group', { name: 'Остальные траты по неделям' })
    assert.equal(await text(bars), chart, 'В шторке недели и карточке одинаковые траты и остатки')
    assert.equal(await text(card), name + caption + obligatoryRow + otherRow + chart, 'Под суммами нет пояснения')
    const columns = bars.locator(':scope > div')
    assert.equal(await columns.count(), Math.ceil(current.days / 7))
    assert.ok((await text(bars)).includes('· эта'))
    assert.equal(await bars.locator('.week-available').count() > 0, spent <= 101_300)
    // Остаток текущей недели и короткий конец месяца считаются по числу дней.
    const nextWeek = Math.floor(current.elapsed / 7) + 1
    const fullWeeks = Math.floor(current.days / 7)
    if (spent <= 101_300 && nextWeek < fullWeeks) {
      const weekly = /^по (.+) в неделю$/.exec(title)
      assert.ok(weekly, `Ожидалась сумма на неделю на «Расходе», получено «${title}»`)
      for (let i = nextWeek; i < fullWeeks; i++) {
        const label = await text(columns.nth(i).locator('.week-label'))
        assert.equal(label, `можно ${weekly[1]}`, 'Полная будущая неделя совпадает с «Расходом»')
      }
    }
    await shot('6.3')
    const gap = await card.evaluate((node) => node.querySelector('.week-bars').getBoundingClientRect().top
      - node.querySelector('.balance-rows').getBoundingClientRect().bottom)
    assert.ok(gap >= 0 && gap <= 5, `Столбики сразу под строками, отступ ${gap} px`)
    await page.getByRole('button', { name: 'Предыдущий месяц' }).tap()
    assert.equal(await text(rows.first()), obligatoryRow)
    assert.ok((await text(rows.last())).includes('можно было 136 300155 300'))
    assert.doesNotMatch(await text(card), /дальше|· эта|в неделю/)
    assert.equal(await bars.locator('.week-available').count(), 0)
    await page.getByRole('button', { name: 'Следующий месяц' }).tap()
    await resize(true)
    assert.equal(await text(card), name + 'остальные' + amount(spent) + 'можно 101 300 за месяц')
    await shot('6.5')
    await resize(false)

    // Настоящее удаление через «Итог». Возвращаем общую сумму и свои суммы будущих месяцев даже при сбое проверки.
    await page.locator('.balance-card .balance-goal').tap()
    const sheet = page.getByRole('dialog', { name: 'Цель месяца' })
    await sheet.getByRole('button', { name: 'Убрать цель' }).tap()
    const confirm = page.getByRole('alertdialog', { name: 'Убрать цель?' })
    removing = true
    const deleted = page.waitForResponse((res) => res.request().method() === 'DELETE' && new URL(res.url()).pathname === home + '/goal')
    await confirm.getByRole('button', { name: 'Убрать', exact: true }).tap()
    assert.equal((await deleted).status(), 200)
    await card.getByText('Цели ещё нет').waitFor()
    assert.ok((await text(card)).includes('Поставьте цель — покажем, сколько можно тратить на остальное.'))
    await shot('6.6')
    const setGoal = card.getByRole('button', { name: 'Поставить цель' })
    assert.ok((await setGoal.boundingBox()).height >= 44)
    await setGoal.tap()
    await sheet.getByRole('textbox', { name: 'Откладывать каждый месяц' }).waitFor()
    assert.equal(await page.locator('.sheet-backdrop').count(), 1)
    await sheet.getByRole('button', { name: 'Закрыть' }).tap()
    assert.deepEqual(errors, [], 'ошибки страницы')
  } finally {
    try { await close() } finally {
      if (removing) {
        const restored = await api(port, 'PUT', home + '/goal', restore, member)
        assert.equal(restored.plans.filter((item) => item.fromMonth <= current.key).at(-1)?.amountMinor, plan.amountMinor)
        assert.deepEqual(restored.months, original.goal.months, 'свои суммы месяцев восстановлены')
      }
    }
  }
}

try {
  await patchMember({ analyticsCurrency: GW_WORKSPACE.currency })
  for (const mode of ['light', 'dark']) await scenario(mode)
  assert.deepEqual((await settings(other)).analyticsBlocks, otherLayout, 'раскладка второго участника осталась прежней')
} finally {
  await patch({ analyticsBlocks: null, entryBlocks: null, analyticsPeriod, theme, textSize })
  await patch({ analyticsBlocks, entryBlocks })
  await patchMember({ analyticsCurrency })
  assert.deepEqual((await settings(member)).analyticsBlocks ?? null, analyticsBlocks, 'исходная раскладка восстановлена')
}
