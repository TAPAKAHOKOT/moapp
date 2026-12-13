// Общее для стенда замеров: пути, профиль телефона, инструменты страницы и запуск браузера.
import { chromium, webkit } from 'playwright'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

export const HERE = dirname(fileURLToPath(import.meta.url))
export const REPO = resolve(HERE, '../../..')
// База, снимки кода и сборки лежат в корне репозитория, вне client/: иначе vitest находит тесты в снимках кода.
// PERF_WORK — общий каталог, когда стенд запускают из отдельного git worktree.
export const WORK = process.env.PERF_WORK ? resolve(process.env.PERF_WORK) : resolve(REPO, '.perf-work')
export const RESULTS = resolve(HERE, '.results')
export const DEFAULT_PORT = 4411
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

for (const dir of [WORK, RESULTS]) mkdirSync(dir, { recursive: true })

// iPhone 13 в Safari с панелью: 390×664 CSS px, DPR 3, касания.
export const PHONE = {
  viewport: { width: 390, height: 664 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true,
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1',
}

export const storagePath = (kind) => resolve(WORK, `storage-${kind}.json`)
export const profilePath = resolve(WORK, 'profile.json')
export const readProfile = () => JSON.parse(readFileSync(profilePath, 'utf8'))

// Стенд «Целей и кошельков» (seed --gw, up --gw): своя база, свой профиль API и свой вход у каждого участника в каждом
// движке. База и входы замеров рядом остаются как были.
export const gwSeedDb = resolve(WORK, 'seed-gw.sqlite')
export const gwProfilePath = resolve(WORK, 'gw-profile.json')
export const gwStoragePath = (member, kind) => resolve(WORK, `storage-gw-${member}-${kind}.json`)
export function readGwProfile() {
  if (!existsSync(gwProfilePath)) throw new Error('нет посева «Целей и кошельков»: сначала `node client/e2e/perf/stand.mjs seed --gw`')
  return JSON.parse(readFileSync(gwProfilePath, 'utf8'))
}
/**
 * Участник «Дома» по имени или ключу (`--as=Женя`, `--as=zhenya`). Саша — только когда участник не задан вовсе; `--as`
 * без имени (true) или с пустым — ошибка, а не молчаливый Саша.
 */
export function readGwMember(as) {
  const { members } = readGwProfile()
  if (as === undefined || as === null) return members[0]
  const name = typeof as === 'string' ? as.trim().toLowerCase() : ''
  if (!name) throw new Error(`участник не назван: --as=Саша или --as=Женя (без --as — ${members[0].name})`)
  const found = members.find((member) => [member.key, member.name.toLowerCase()].includes(name))
  if (!found) throw new Error(`в «Доме» нет участника «${as}»: ${members.map((member) => member.name).join(' или ')}`)
  return found
}

// Сервер стенда в списке процессов: `node --import tsx …/client/e2e/perf/server.mjs --port=<порт>` (stand.mjs). По этой
// строке скрипты узнают свой сервер: pid из файла упавшего стенда система могла отдать другому процессу. У стенда,
// поднятого прежней версией скрипта, метки порта нет — тогда хватает самого server.mjs.
export const SERVER_SCRIPT = 'client/e2e/perf/server.mjs'
export function isStandServer(pid, port) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  let command = ''
  try { command = execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'command='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return false }
  if (!command.includes(SERVER_SCRIPT)) return false
  const marked = command.match(/ --port=(\d+)(?:\s|$)/)
  return !marked || Number(marked[1]) === port
}

// Что поднято на порту: `up` пишет рядом с server-<порт>.pid, чья это база (perf — замеры, gw — «Цели и кошельки»),
// каков адрес стенда и (у gw) из какого посева «Дом», чтобы link, demo и сценарии брали нужный профиль и Origin без
// повторения флагов. Запись не в счёт, если pid в ней не тот, что в server-<порт>.pid (стенд перезапустили версией
// скрипта без записи), или процесса с этим pid нет либо это уже не сервер стенда (стенд упал).
const standPath = (port) => resolve(WORK, `stand-${port}.json`)
export function readStand(port) {
  try {
    const stand = JSON.parse(readFileSync(standPath(port), 'utf8'))
    if (stand.pid !== Number(readFileSync(resolve(WORK, `server-${port}.pid`), 'utf8'))) return null
    return isStandServer(stand.pid, port) ? stand : null
  } catch { return null }
}
export const writeStand = (port, stand) => writeFileSync(standPath(port), JSON.stringify(stand, null, 2))
/**
 * Стенд «Целей и кошельков», поднятый до последнего seed --gw: его база — копия прежнего посева, и сессии нынешнего
 * профиля в ней не значат ничего. Узнаётся по «Дому» в записи стенда, без запросов к нему; у записи без «Дома» (стенд
 * прежней версии скрипта) — false.
 */
export function staleGwStand(stand) {
  return Boolean(stand?.kind === 'gw' && stand.workspaceId && existsSync(gwProfilePath) && stand.workspaceId !== readGwProfile().workspaceId)
}
export const staleGwMessage = (port) => `стенд на ${port} поднят до последнего seed --gw, его входы устарели: поднимите его заново (up <rev> --gw --port=${port})`
export const removeStand = (port) => rmSync(standPath(port), { force: true })
// Сервер принимает изменения только со своего адреса (APP_ORIGIN): у стенда для телефона это адрес Mac в сети. Он
// записан у стенда; у стенда без записи — как раньше: --lan текущей команды или localhost.
export const standOrigin = (port) => readStand(port)?.origin ?? process.env.APP_ORIGIN ?? `http://localhost:${port}`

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

// Запрос к стенду так, как его шлёт приложение: Origin стенда, кука профиля и ожидаемые участник и сессия. Ошибки не
// бросаются: в ответе статус, разобранное тело и выданная кука.
export async function request(port, method, path, { body, profile, origin = standOrigin(port) } = {}) {
  const headers = { origin }
  if (profile) Object.assign(headers, { cookie: profile.cookie, 'x-moapp-expected-user-id': profile.userId, 'x-moapp-expected-session-id': profile.sessionId })
  if (body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(`http://localhost:${port}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await response.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { json = null }
  return { status: response.status, ok: response.ok, json, text, cookie: response.headers.get('set-cookie') }
}

// Профиль по умолчанию — по базе стенда: на «Целях и кошельках» Саша (так sw-install.mjs идёт и там), иначе — замеры.
const defaultProfile = (port) => readStand(port)?.kind === 'gw' ? readGwMember() : readProfile()

export async function api(port, method, path, body, profile = defaultProfile(port), origin = standOrigin(port)) {
  const response = await request(port, method, path, { body, profile, origin })
  if (!response.ok) throw new Error(`${method} ${path} → ${response.status} ${response.text}`)
  return response.json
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
