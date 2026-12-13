// Общее для стенда замеров: пути, профиль телефона, запросы к стенду, инструменты страницы и запуск браузера. Записи
// стендов, проверка своего сервера и набор посева — в records.mjs, аргументы stand.mjs и порт — в stand-args.mjs.
import { chromium, webkit } from 'playwright'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { HERE, STAND_PATH, WORK, gwSet, liveStand, readGwMember, readStand, staleGwMessage } from './records.mjs'
import { normalizePort } from './stand-args.mjs'

export {
  HERE, REPO, SERVER_SCRIPT, STAND_PATH, WORK, gwProfilePath, gwSeedDb, gwSet, gwStoragePath, isStandServer, liveStand,
  readGwMember, readGwProfile, readStand, removeStand, staleGwMessage, staleGwStand, writeStand,
} from './records.mjs'
export { DEFAULT_PORT, normalizePort } from './stand-args.mjs'

export const RESULTS = resolve(HERE, '.results')
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

mkdirSync(RESULTS, { recursive: true })

// iPhone 13 в Safari с панелью: 390×664 CSS px, DPR 3, касания.
export const PHONE = {
  viewport: { width: 390, height: 664 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true,
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1',
}

export const storagePath = (kind) => resolve(WORK, `storage-${kind}.json`)
export const profilePath = resolve(WORK, 'profile.json')
export const readProfile = () => JSON.parse(readFileSync(profilePath, 'utf8'))

/* --- Запросы только своему серверу --- */

// Серверы, которые запустил этот процесс (посев): порт → { child, run, origin }. Пока процесс-сервер жив, порт на обоих
// loopback держит он (server.mjs), поэтому запросы к localhost попадают к нему; вышел — запросы к порту прекращаются.
const ownServers = new Map()
export function ownServer(port, entry) {
  port = normalizePort(port)
  if (entry) ownServers.set(port, entry)
  else ownServers.delete(port)
}

/**
 * Отвечает ли по адресу base (и по localhost — так ходят request и fetch сценариев) именно этот запуск сервера: GET
 * /__stand отдаёт его id. Иначе — ошибка: на порту чужой сервер, и запросы с сессиями ему не уходят.
 */
export async function confirmRun(port, run, origin) {
  port = normalizePort(port)
  for (const base of new Set([`http://localhost:${port}`, origin ?? `http://localhost:${port}`])) {
    let answer = null
    try { answer = await (await fetch(`${base}${STAND_PATH}`, { signal: AbortSignal.timeout(5000) })).json() } catch { answer = null }
    if (answer?.run !== run) {
      throw new Error(`по ${base} отвечает ${answer?.run ? `другой запуск стенда (${answer.run})` : 'не сервер стенда'}, а ждали запуск ${run}: на порту ${port} чужой сервер — к нему не обращаемся`)
    }
  }
}

// Подтверждённые по HTTP запуски: порт → id. Повторно по HTTP не проверяем, но живость процесса из записи — при каждом
// запросе (liveStand): вышел сервер — запрос не уходит.
const confirmed = new Map()

/**
 * Куда уходят запросы к порту — только к своему серверу: к запущенному этим процессом (пока он жив) или к стенду из
 * записей порта, чей процесс — свой сервер и чей запуск подтвердил GET /__stand. Устаревшая запись — ошибка до любого
 * HTTP. Ответ — запись стенда (или свой сервер): run, origin, у стенда — kind и остальное.
 */
export async function reach(port) {
  port = normalizePort(port)
  const own = ownServers.get(port)
  if (own) {
    if (own.child.exitCode !== null || own.child.signalCode !== null) {
      throw new Error(`сервер на ${port} вышел (${own.child.signalCode ?? `код ${own.child.exitCode}`}): запросы к порту прекращены, см. ${resolve(WORK, `server-${port}.log`)}`)
    }
    return own
  }
  const stand = liveStand(port)
  if (confirmed.get(port) !== stand.run) {
    await confirmRun(port, stand.run, stand.origin)
    confirmed.set(port, stand.run)
  }
  return stand
}

// Сервер принимает изменения только со своего адреса (APP_ORIGIN): у стенда для телефона это адрес Mac в сети. Он
// записан у стенда; иначе — --lan текущей команды или localhost.
export const standOrigin = (port) => ownServers.get(normalizePort(port))?.origin ?? readStand(port)?.origin ?? process.env.APP_ORIGIN ?? `http://localhost:${port}`

export function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (const arg of argv) {
    if (!arg.startsWith('--')) { positional.push(arg); continue }
    const [key, value] = arg.slice(2).split('=')
    flags[key] = value ?? true
  }
  return { positional, flags }
}

// Запрос к стенду так, как его шлёт приложение: Origin стенда, кука профиля и ожидаемые участник и сессия. Уходит,
// только если на порту свой сервер (reach). Ошибки сервера не бросаются: в ответе статус, разобранное тело и выданная
// кука.
export async function request(port, method, path, { body, profile, origin } = {}) {
  port = normalizePort(port)
  const target = await reach(port)
  const headers = { origin: origin ?? target.origin ?? `http://localhost:${port}` }
  if (profile) Object.assign(headers, { cookie: profile.cookie, 'x-moapp-expected-user-id': profile.userId, 'x-moapp-expected-session-id': profile.sessionId })
  if (body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(`http://localhost:${port}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await response.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { json = null }
  return { status: response.status, ok: response.ok, json, text, cookie: response.headers.get('set-cookie') }
}

export async function api(port, method, path, body, profile, origin) {
  // Профиль по умолчанию — по базе стенда: на «Целях и кошельках» Саша (так sw-install.mjs идёт и там), иначе — замеры.
  // Стенд сначала проверяется (reach): у устаревшей записи — её ошибка, а не чужой профиль.
  if (profile === undefined) profile = (await reach(port)).kind === 'gw' ? readGwMember() : readProfile()
  const response = await request(port, method, path, { body, profile, origin })
  if (!response.ok) throw new Error(`${method} ${path} → ${response.status} ${response.text}`)
  return response.json
}

/**
 * Ссылка входа на стенд (stand.mjs link): участник — по базе стенда, на «Целях и кошельках» Саша или Женя (as), на
 * замерах — единственный. Всё, что можно проверить без сети, — до запроса: записи порта, вид стенда, посев и участник.
 * Ответ — { url, note }; note — предупреждение для --lan у стенда без него.
 */
export async function deviceLink(port, { as, gw = false, lan = false } = {}) {
  port = normalizePort(port)
  const stand = liveStand(port)
  let profile
  if (stand.kind === 'gw') {
    const set = gwSet()
    if (stand.workspaceId !== set.profile.workspaceId) throw new Error(staleGwMessage(port))
    profile = set.member(as)
  } else {
    if (as !== undefined || gw) throw new Error(`на ${port} стенд замеров, у него один участник: --as и --gw — для стенда up --gw`)
    profile = readProfile()
  }
  const note = lan && new URL(stand.origin).hostname === 'localhost' ? `стенд на ${port} поднят без --lan: ссылка откроется только на этом Mac` : null
  const { url } = await api(port, 'POST', '/api/me/device-links', {}, profile, stand.origin)
  return { url, note }
}

// Ставится до React: хук в духе React DevTools считает, какие компоненты действительно отрисовались в каждом коммите
// (поддерево, у которого не сменился child, не трогалось), и лента кадров requestAnimationFrame.
export const INSTRUMENT = () => {
  const perf = window.__perf = { counting: false, commits: [], frames: [] }
  const PerformedWork = 1
  const componentTags = new Set([0, 1, 11, 14, 15])
  const nameOf = (fiber) => {
    let type = fiber.type
    if (!type) return '?'
    if (typeof type === 'object' && type.type) type = type.type
    if (typeof type === 'object' && type.render) type = type.render
    return type.displayName || type.name || 'anonymous'
  }
  const bump = (counts, fiber) => { const name = nameOf(fiber); counts[name] = (counts[name] ?? 0) + 1 }
  const mountAll = (fiber, counts) => {
    const stack = [fiber]
    while (stack.length) {
      const node = stack.pop()
      if (componentTags.has(node.tag)) bump(counts, node)
      if (node.child) stack.push(node.child)
      if (node.sibling && node !== fiber) stack.push(node.sibling)
    }
  }
  const walk = (next, prev, counts, mounts) => {
    if (!prev) { mountAll(next, mounts); return }
    if (componentTags.has(next.tag) && (next.flags & PerformedWork)) bump(counts, next)
    if (next.child !== prev.child) for (let child = next.child; child; child = child.sibling) walk(child, child.alternate, counts, mounts)
  }
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    renderers: new Map(), supportsFiber: true, isDisabled: false,
    inject(renderer) { const id = this.renderers.size + 1; this.renderers.set(id, renderer); return id },
    checkDCE() {}, onScheduleFiberRoot() {}, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {},
    onCommitFiberRoot(_id, root) {
      const at = performance.now()
      if (!perf.counting) { perf.commits.push({ at }); return }
      const counts = {}, mounts = {}
      for (let child = root.current.child; child; child = child.sibling) walk(child, child.alternate, counts, mounts)
      perf.commits.push({ at, counts, mounts })
    },
  }
  const frame = (now) => { perf.frames.push(now); requestAnimationFrame(frame) }
  requestAnimationFrame(frame)
}

// Сервис-воркер на стенде не нужен: в чистом браузере он забирает страницу и перезагружает её посреди замера.
export async function launch(kind, { throttle = 1 } = {}) {
  const browser = kind === 'webkit' ? await webkit.launch() : await chromium.launch()
  const storage = storagePath(kind)
  const context = await browser.newContext({ ...PHONE, serviceWorkers: 'block', ...(existsSync(storage) ? { storageState: storage } : {}) })
  await context.addInitScript(INSTRUMENT)
  const page = await context.newPage()
  let cdp = null
  if (kind === 'chromium') {
    cdp = await context.newCDPSession(page)
    await cdp.send('Performance.enable', { timeDomain: 'timeTicks' })
    if (throttle > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle })
  }
  return { browser, context, page, cdp }
}

// Экран и период — в аккаунте: перед замером возвращаем раскладку по умолчанию (или все новые блоки) и «Неделю».
export async function resetAccount(page, { allBlocks = false } = {}) {
  await page.evaluate(async (allBlocks) => {
    const session = await (await fetch('/api/session', { credentials: 'include' })).json()
    if (!session?.authenticated) throw new Error('стенд не залогинен: запустите `node client/e2e/perf/stand.mjs seed`')
    const blocks = allBlocks
      ? { entryBlocks: { shown: ['today', 'usual', 'keypad', 'tiles', 'note', 'tags'], hidden: [] }, analyticsBlocks: { shown: ['trend', 'pace', 'categories', 'top', 'tags', 'weekdays', 'calendar'], hidden: [] } }
      : { entryBlocks: null, historyBlocks: null, analyticsBlocks: null }
    await fetch('/api/me/settings', { method: 'PATCH', credentials: 'include', headers: { 'content-type': 'application/json', 'X-Moapp-Expected-User-Id': session.user.id, 'X-Moapp-Expected-Session-Id': session.currentSessionId }, body: JSON.stringify({ settings: { analyticsPeriod: 'week', ...blocks } }) })
  }, allBlocks)
}

export async function openApp(page, port) {
  await page.goto(`http://localhost:${port}/`)
  await page.waitForSelector('.entry-view .keypad', { timeout: 60_000 })
}
