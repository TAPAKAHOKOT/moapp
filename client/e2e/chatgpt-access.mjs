// node client/e2e/chatgpt-access.mjs --port=4686 --shots=/tmp/moapp-access
// Стенд уже поднят с --gw. Для каждого оформления — своё подключение и свои записи.
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { guard, pinLocalState, sleep } from './common.mjs'
import { gwStand, openGwStand } from './gw-stand.mjs'

guard(180_000, 'chatgpt-access')
const { values } = parseArgs({ options: {
  port: { type: 'string', default: '4686' },
  'consent-url': { type: 'boolean' },
  shots: { type: 'string', default: 'test-results/chatgpt-access' },
} })
const stand = await gwStand(Number(values.port))
const { origin, workspaceId } = stand
const viewport = { width: 390, height: 844 }
const resource = `${origin}/mcp`

// Только OAuth и MCP, без куки приложения. Для --lan оставляем в resource тот же адрес, что использует браузер.
async function post(path, body, token, expectedStatus) {
  const form = body instanceof URLSearchParams
  const response = await fetch(`http://localhost:${stand.port}${path}`, {
    method: 'POST', redirect: 'error',
    headers: {
      'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
      ...(token && { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' }),
    },
    body: form ? body : JSON.stringify(body),
  })
  if (expectedStatus) assert.equal(response.status, expectedStatus, path)
  else assert.ok(response.ok, `${path} → ${response.status}`)
  return response.json()
}

async function authorization() {
  const redirect = 'https://callback.invalid/moapp-test'
  const { client_id } = await post('/oauth/register', { client_name: 'ChatGPT', redirect_uris: [redirect] })
  const verifier = randomBytes(32).toString('base64url')
  const state = randomUUID()
  const fields = new URLSearchParams({
    client_id, response_type: 'code', redirect_uri: redirect, resource, state, scope: 'history:read', continue: '1',
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  })
  return { client_id, redirect, verifier, state, url: `${origin}/oauth/authorize?${fields}` }
}

// Только показать страницу на телефоне. Без обмена кода, браузера и записей.
if (values['consent-url']) {
  console.log((await authorization()).url)
  process.exit(0)
}
mkdirSync(values.shots, { recursive: true })

// Сравниваем с открытым приложением в той же теме, без второго набора значений в сценарии.
const appearance = (page) => page.evaluate(() => {
  const root = getComputedStyle(document.documentElement)
  const radius = (kind) => root.getPropertyValue(`--radius-${kind}`).trim()
  return [root.fontFamily, root.color, root.backgroundColor, radius('card'), radius('control'), radius('pill')]
})

async function connect(page, theme, shot) {
  const appAppearance = await appearance(page)
  const { client_id, redirect, verifier, state, url: consentUrl } = await authorization()
  await page.goto(consentUrl)
  await page.getByRole('heading', { name: 'Подключить ChatGPT', exact: true }).waitFor()
  await page.getByText('callback.invalid', { exact: true }).waitFor()
  await page.getByText('Это не ChatGPT — разрешайте, только если подключаете сами', { exact: true }).waitFor()
  assert.deepEqual(await appearance(page), appAppearance)
  assert.equal(await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches), theme === 'dark')
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width)
  const spaces = page.getByRole('group', { name: 'Пространства' }).getByRole('checkbox')
  const hint = page.getByText('Выберите хотя бы одно пространство', { exact: true })
  const count = await spaces.count()
  assert.ok(count > 0)
  for (let i = 0; i < count; i++) assert.ok(await spaces.nth(i).isChecked())
  const read = page.getByRole('radio', { name: 'Только смотреть', exact: true })
  const write = page.getByRole('radio', { name: 'Смотреть и менять', exact: true })
  const mark = (access) => page.locator(`input[value="${access}"] + .select-option svg`)
  const approve = page.getByRole('button', { name: 'Разрешить' })
  const deny = page.getByRole('button', { name: 'Отказать' })
  const buttons = () => Promise.all([approve.boundingBox(), deny.boundingBox()])
  assert.ok(await read.isChecked())
  assert.ok(!await write.isChecked())
  assert.ok(await mark('read').isVisible() && !await mark('write').isVisible())
  assert.ok(await approve.isEnabled() && await hint.isHidden())
  const initial = await buttons()
  for (const box of initial) assert.ok(box && box.y + box.height <= viewport.height && box.height >= 44)
  assert.ok(initial[1].y >= initial[0].y + initial[0].height)
  await shot('read')
  await write.check()
  assert.ok(!await read.isChecked() && await write.isChecked())
  assert.ok(!await mark('read').isVisible() && await mark('write').isVisible())
  assert.deepEqual(await buttons(), initial)
  await shot('write')
  await read.check()
  assert.deepEqual(await buttons(), initial)
  await write.check()

  for (let i = 0; i < count; i++) {
    const space = spaces.nth(i)
    await space.uncheck()
    assert.ok(!await space.isChecked())
    assert.equal(await approve.isEnabled(), i + 1 < count)
    assert.deepEqual(await buttons(), initial)
  }
  assert.ok(await deny.isEnabled() && await hint.isVisible())
  await shot('no-spaces')
  await page.locator(`input[name="workspace_id"][value="${workspaceId}"]`).check()
  assert.ok(await mark(workspaceId).isVisible())
  assert.ok(await approve.isEnabled() && await hint.isHidden())
  assert.deepEqual(await buttons(), initial)

  // Браузер сам отправляет форму и следует за 302. При блокировке CSP запроса к callback не будет.
  // В WebKit переход по редиректу может миновать route, поэтому ждём сам запрос навигации.
  const callback = 'https://callback.invalid/**'
  await page.route(callback, (route) => route.fulfill({ status: 204 }), { times: 1 })
  const [navigation] = await Promise.all([
    page.waitForRequest(callback),
    approve.click(),
  ])
  assert.ok(navigation.isNavigationRequest())
  assert.equal(navigation.method(), 'GET')
  const submitted = navigation.redirectedFrom()
  assert.equal(submitted?.method(), 'POST')
  assert.equal(submitted.url(), `${origin}/oauth/authorize`)
  assert.equal((await submitted.response()).status(), 302)
  const url = new URL(navigation.url())
  assert.equal(url.origin + url.pathname, redirect)
  assert.equal(url.searchParams.get('state'), state)
  const code = url.searchParams.get('code')
  assert.ok(code)
  const tokens = await post('/oauth/token', new URLSearchParams({
    grant_type: 'authorization_code', client_id, code, code_verifier: verifier, redirect_uri: redirect, resource,
  }))
  assert.equal(tokens.scope, 'moapp:read moapp:write')
  let sequence = 0
  async function call(name, fields = {}) {
    const args = name === 'list_workspaces' ? {} : { workspaceId, ...fields }
    const { result } = await post('/mcp', { jsonrpc: '2.0', id: ++sequence, method: 'tools/call', params: { name, arguments: args } }, tokens.access_token)
    assert.ok(result && !result.isError, `${name} — ${result?.content?.[0]?.text ?? 'нет ответа'}`)
    return result.structuredContent
  }
  return {
    call,
    revoke: () => post('/oauth/revoke', new URLSearchParams({ client_id, token: tokens.access_token })),
    async checkRevoked() {
      const denied = await post('/mcp', { jsonrpc: '2.0', id: ++sequence, method: 'tools/list', params: {} }, tokens.access_token, 401)
      assert.equal(denied.error, 'invalid_token')
      const refresh = await post('/oauth/token', new URLSearchParams({
        grant_type: 'refresh_token', client_id, refresh_token: tokens.refresh_token, resource,
      }), undefined, 400)
      assert.equal(refresh.error, 'invalid_grant')
    },
  }
}

for (const theme of ['light', 'dark']) {
  const { page, close } = await openGwStand({ stand, theme, engine: 'webkit', setup: pinLocalState })
  const cleanup = []
  try {
    await page.setViewportSize(viewport)
    const shot = async (label) => {
      await sleep(450)
      const path = join(values.shots, `${theme}-${label}.png`)
      await page.screenshot({ path, scale: 'css' })
      console.log(path)
    }
    const { call, revoke, checkRevoked } = await connect(page, theme, shot)
    cleanup.push(revoke)
    const { workspaces } = await call('list_workspaces')
    assert.deepEqual(workspaces.map((item) => item.id), [workspaceId])
    const { currency, name: workspaceName } = workspaces[0]
    const { tz, date } = await page.evaluate(() => {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
      const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date())
      const { year, month, day } = Object.fromEntries(parts.map(({ type, value }) => [type, value]))
      return { tz, date: [year, month, day].join('-') }
    })
    const marker = `MCP ${randomUUID().slice(0, 6)}`
    const expenseCategory = (await call('list_categories')).categories[0]
    const incomeSource = (await call('list_income_sources')).sources[0]
    const expense = await call('create_expense', { id: randomUUID(), amount: '13', currency, date, tz, categoryId: expenseCategory.id, note: `${marker} расход` })
    cleanup.push(() => call('delete_expense', { id: expense.id, version: expense.version }))
    const income = await call('create_income', { id: randomUUID(), amount: '37', currency, date, tz, categoryId: incomeSource.id, note: `${marker} доход` })
    cleanup.push(() => call('delete_income', { id: income.id, version: income.version }))
    const { place } = await call('create_wallet', { id: randomUUID(), name: marker, currency, amount: '0', tz })
    cleanup.push(() => call('delete_wallet', { id: place.id }))
    await call('set_wallet_amount', { id: place.id, amount: '73', currency, day: date, tz })

    await Promise.all([
      page.waitForResponse((reply) => new URL(reply.url()).pathname === `/api/workspaces/${workspaceId}/bootstrap` && reply.ok()),
      page.goto(origin),
    ])
    await page.locator('.bottom-nav button:has-text("История")').click()
    const history = page.locator('.page-slot').nth(1)
    await history.getByRole('radio', { name: 'Все', exact: true }).click()
    await sleep(500)
    const reset = history.locator('.history-reset')
    if (await reset.isVisible()) await reset.click()
    const search = history.getByRole('button', { name: 'Поиск', exact: true })
    if (await search.isVisible()) {
      await search.click()
      await history.getByLabel('Поиск по истории').fill(marker)
      await history.getByLabel('Поиск по истории').blur()
      await sleep(450)
    }
    for (const [record, amount, isIncome] of [[expense, '13', false], [income, '37', true]]) {
      const row = history.locator(`.history-day > .history-expense[data-id="${record.id}"] .history-row`)
      await row.waitFor()
      assert.equal(await row.locator('small').innerText(), record.note)
      assert.ok((await row.locator('strong').innerText()).includes(amount))
      assert.equal(await row.locator('strong.income').count(), Number(isIncome))
    }
    await shot('history')
    await page.locator('.bottom-nav button:has-text("Аналитика")').click()
    const card = page.locator('.analytics-cards .money-card')
    await card.waitFor()
    const expand = card.getByRole('button', { name: 'Показать кошельки' })
    if (await expand.isVisible()) await expand.click()
    const wallet = card.locator('.money-place', { has: page.getByText(marker, { exact: true }) })
    await wallet.scrollIntoViewIfNeeded()
    assert.equal((await wallet.locator('b').innerText()).trim(), '73')
    await shot('money')

    // Сначала убираем свои записи, пока есть доступ. Аварийный отзыв оставляем в finally.
    while (cleanup.length > 1) {
      await cleanup.at(-1)()
      cleanup.pop()
    }
    await page.locator('.bottom-nav button:has-text("Настройки")').click()
    const settings = page.locator('.settings-page')
    const opener = settings.getByRole('button', { name: /^Подключения/ })
    await opener.click()
    const sheet = settings.getByRole('dialog', { name: 'Подключения', exact: true })
    await sheet.waitFor()
    // При подтверждении список остаётся в DOM, но на время скрыт от поиска по роли.
    const connections = settings.locator('.list-sheet .management-row')
    const summary = `${workspaceName} · смотреть и менять`
    const ours = connections.filter({ hasText: 'ChatGPT · callback.invalid' })
      .filter({ has: page.getByText(summary, { exact: true }) })
    await ours.waitFor()
    const count = await connections.count()
    assert.equal(await ours.locator('small').innerText(), summary)
    await ours.scrollIntoViewIfNeeded()
    await shot('connections')
    await ours.getByRole('button', { name: 'Отключить', exact: true }).click()
    const dialog = page.getByRole('alertdialog', { name: 'Отключить приложение?' })
    await dialog.waitFor()
    assert.match(await dialog.innerText(), /callback\.invalid/)
    await shot('disconnect')
    await dialog.getByRole('button', { name: 'Отключить', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
    await ours.waitFor({ state: 'detached' })
    if (count === 1) {
      await settings.locator('.list-sheet').waitFor({ state: 'detached' })
      await opener.waitFor({ state: 'detached' })
    } else {
      await sheet.waitFor()
      assert.equal(await connections.count(), count - 1)
      await sheet.getByRole('button', { name: 'Закрыть' }).click()
      assert.equal(await opener.locator('.settings-row-value').innerText(), String(count - 1))
    }
    await checkRevoked()
    cleanup.pop()
  } finally {
    const errors = []
    for (const action of cleanup.reverse()) {
      try { await action() } catch (error) { errors.push(error) }
    }
    await close()
    if (errors.length) throw new AggregateError(errors, 'Не удалось убрать тестовые записи или отозвать доступ')
  }
}
