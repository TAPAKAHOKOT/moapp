// Стенд замеров: любая ревизия приложения на своём порту, с одним и тем же годом расходов.
//   node client/e2e/perf/stand.mjs seed                 — один раз: база с данными и вход WebKit/Chromium
//   node client/e2e/perf/stand.mjs up <rev|.> [--port=N] [--reuse] — собрать ревизию (или «.» — рабочую копию) и поднять
//     сервер; --reuse берёт готовую сборку той же ревизии, не трогая каталог, который раздаёт стенд соседа
//   node client/e2e/perf/stand.mjs down [--port=N]      — остановить
//   node client/e2e/perf/stand.mjs link [--port=N]      — ссылка входа для другого браузера (regress.mjs)
//   … up/link --lan[=IP]                                — стенд для телефона в той же сети: слушает все адреса,
//     ссылка входа ведёт на адрес Mac в сети
// Все стенды получают копию одной базы, поэтому снимки и замеры разных ревизий сравнимы попиксельно.
// «Цели и кошельки» (docs/goals-wallets) — свой набор от сегодняшней даты, своя база и свои входы (gw.mjs):
//   node client/e2e/perf/stand.mjs seed --gw            — «Дом» на двоих (Саша и Женя), траты за 13 месяцев
//   node client/e2e/perf/stand.mjs up <rev|.> --gw --port=46NN [--lan] — ревизия на этой базе; порт этапа — 4600 + NN
//   node client/e2e/perf/stand.mjs demo --port=46NN     — дописать данные этапов (части из demo/) через API ревизии
//   node client/e2e/perf/stand.mjs link --port=46NN [--as=Женя] — ссылка входа Саши или Жени
// up запоминает базу и адрес стенда (stand-<порт>.json), поэтому link и demo флаги --gw и --lan не повторяют.
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { basename, resolve } from 'node:path'
import { chromium, webkit } from 'playwright'
import {
  DEFAULT_PORT, HERE, PHONE, REPO, WORK, api, gwProfilePath, gwSeedDb, gwStoragePath, parseArgs, profilePath, readGwMember,
  readProfile, readStand, removeStand, sleep, storagePath, writeStand,
} from './common.mjs'
import { GW_MEMBERS, checkGw, plural, runDemo, seedGw } from './gw.mjs'

const { positional: [command, revArg], flags } = parseArgs(process.argv.slice(2))
const port = Number(flags.port ?? DEFAULT_PORT)
// --lan (для up и link): стенд слушает все адреса, а его адрес — адрес Mac в локальной сети, чтобы открыть его с телефона.
// Без https сервис-воркера на телефоне не будет — для проверки плавности он не нужен.
if (flags.lan) {
  // Адрес можно задать (--lan=192.168.1.10); иначе — Wi-Fi Mac (en0), затем любой внешний IPv4.
  const ipv4 = (list = []) => list.find((item) => item.family === 'IPv4' && !item.internal)?.address
  const lanIp = typeof flags.lan === 'string' ? flags.lan : ipv4(networkInterfaces().en0) ?? ipv4(Object.values(networkInterfaces()).flat())
  if (!lanIp) throw new Error('не нашёлся адрес в локальной сети')
  process.env.STAND_HOST = '0.0.0.0'
  process.env.APP_ORIGIN = `http://${lanIp}:${port}`
}
const seedDb = resolve(WORK, 'seed.sqlite')
// Временный сервер посева «Целей и кошельков» — не на 4499, где сеют замеры: два посева не мешают друг другу.
const GW_SEED_PORT = 4599

function startServer({ src, dist, db, port: serverPort }) {
  const log = openSync(resolve(WORK, `server-${serverPort}.log`), 'w')
  const child = spawn(process.execPath, ['--import', 'tsx', resolve(HERE, 'server.mjs')], {
    cwd: REPO, detached: true, stdio: ['ignore', log, log],
    env: { ...process.env, STAND_SRC: src, ...(dist ? { STAND_DIST: dist } : {}), DATABASE_PATH: db, PORT: String(serverPort) },
  })
  child.unref()
  writeFileSync(resolve(WORK, `server-${serverPort}.pid`), String(child.pid))
  return child.pid
}

async function waitHealthy(serverPort) {
  for (let attempt = 0; attempt < 60; attempt++) {
    try { if ((await fetch(`http://localhost:${serverPort}/api/health`)).ok) return } catch { /* ещё поднимается */ }
    await sleep(500)
  }
  throw new Error(`сервер на ${serverPort} не ответил, см. ${resolve(WORK, `server-${serverPort}.log`)}`)
}

function stopServer(serverPort) {
  const pidFile = resolve(WORK, `server-${serverPort}.pid`)
  removeStand(serverPort)
  if (!existsSync(pidFile)) return false
  const pid = Number(readFileSync(pidFile, 'utf8'))
  try { process.kill(-pid, 'SIGTERM') } catch { try { process.kill(pid, 'SIGTERM') } catch { /* уже остановлен */ } }
  rmSync(pidFile)
  return true
}

const dbFiles = (path) => [path, `${path}-wal`, `${path}-shm`]

// Детерминированный год трат: тот же генератор и тот же якорь (сегодня, полдень) дают одинаковые данные весь день.
async function seedData(serverPort, count = 1500) {
  const origin = `http://localhost:${serverPort}`
  const call = async (profile, method, path, body) => {
    const headers = { origin }
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (profile) Object.assign(headers, { cookie: profile.cookie, 'x-moapp-expected-user-id': profile.userId, 'x-moapp-expected-session-id': profile.sessionId })
    const response = await fetch(`${origin}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await response.text()
    if (!response.ok) throw new Error(`${method} ${path} → ${response.status} ${text}`)
    return { json: text ? JSON.parse(text) : null, cookie: response.headers.get('set-cookie') }
  }
  let state = 42
  const random = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648 }
  const pick = (list) => list[Math.floor(random() * list.length)]
  const { json: me, cookie } = await call(null, 'POST', '/api/identity', { displayName: 'Ваня' })
  const profile = { userId: me.user.id, sessionId: me.currentSessionId, cookie: cookie.split(';', 1)[0] }
  const workspaceId = randomUUID()
  await call(profile, 'POST', '/api/workspaces', { id: workspaceId, name: 'Дом', currency: 'RSD' })
  const boot = (await call(profile, 'GET', `/api/workspaces/${workspaceId}/bootstrap?tz=Europe%2FBelgrade`)).json
  const categories = boot.categories.map((category) => category.id)
  const tagSpecs = [['вдвоём', '#819978'], ['отпуск', '#7d9db4'], ['подарок', '#d98f70'], ['кофе', '#d2ad62'], ['дети', '#aa8aaf'], ['такси', '#797d72'], ['работа', null], ['здоровье', '#819978'], ['машина', '#7d9db4'], ['друзья', '#d98f70']]
  const tags = []
  for (const [name, color] of tagSpecs) tags.push((await call(profile, 'POST', `/api/workspaces/${workspaceId}/tags`, { id: randomUUID(), name, color })).json.id)
  const notes = ['Maxi', 'Lidl', 'Idea', 'Aroma', 'IKEA', 'Аптека', 'Кафе', 'Yandex Go', 'Wolt', 'Glovo', 'Netflix', 'Бранч', 'Ужин', 'Кино', 'Стрижка', 'Рынок', 'Пекарня', 'Заправка', 'OPENAI *CHATGPT SUBSCR', 'Подарок маме']
  const anchor = new Date()
  anchor.setHours(12, 0, 0, 0)
  const older = Math.round(count * 0.15)
  const operations = []
  for (let index = 0; index < count + older; index++) {
    const daysAgo = index < count ? random() * 360 : 372 + random() * 150
    const roll = random()
    const currency = roll < 0.84 ? 'RSD' : roll < 0.94 ? 'EUR' : roll < 0.98 ? 'USD' : 'RUB'
    const amount = currency === 'RSD' ? 150 + random() * 9000 : currency === 'EUR' ? 3 + random() * 120 : currency === 'USD' ? 5 + random() * 90 : 300 + random() * 4000
    const tagCount = random() < 0.35 ? (random() < 0.7 ? 1 : 2) : 0
    const tagIds = [...new Set(Array.from({ length: tagCount }, () => pick(tags)))]
    operations.push({ operationId: randomUUID(), type: 'createExpense', payload: {
      id: randomUUID(), amountMinor: Math.round(amount * 100), currency, categoryId: pick(categories),
      note: random() < 0.55 ? pick(notes) : null, occurredAt: new Date(anchor.getTime() - daysAgo * 86_400_000).toISOString(), tagIds,
    } })
  }
  for (let offset = 0; offset < operations.length; offset += 200) {
    const { json } = await call(profile, 'POST', `/api/workspaces/${workspaceId}/sync`, { operations: operations.slice(offset, offset + 200) })
    const failed = json.results.filter((result) => result.status !== 'applied')
    if (failed.length) throw new Error(`не записалось: ${JSON.stringify(failed[0])}`)
  }
  return { profile, workspaceId, count, older }
}

// Вход браузера по одноразовой ссылке, как на новом телефоне; кука сохраняется в storageState. Без профиля — вход
// замеров (profile.json → storage-<движок>.json).
async function login(kind, serverPort, { profile = readProfile(), path = storagePath(kind) } = {}) {
  const { url } = await api(serverPort, 'POST', '/api/me/device-links', {}, profile)
  const browser = kind === 'webkit' ? await webkit.launch() : await chromium.launch()
  const context = await browser.newContext({ ...PHONE, serviceWorkers: 'block' })
  const page = await context.newPage()
  await page.goto(url)
  const button = page.getByRole('button', { name: 'Подключить' })
  await button.waitFor({ state: 'visible', timeout: 30_000 })
  await page.waitForFunction(() => { const found = [...document.querySelectorAll('button')].find((node) => node.textContent.trim() === 'Подключить'); return found && !found.disabled }, null, { timeout: 30_000 })
  await button.click()
  await page.waitForSelector('.app-shell', { timeout: 30_000 })
  await context.storageState({ path })
  await browser.close()
}

function snapshot(rev) {
  // Рабочая копия: метка по имени каталога, чтобы сборки из разных worktree не перезаписывали друг друга.
  if (rev === '.' || rev === 'worktree') return { label: `worktree-${basename(REPO)}`, src: REPO, clientRoot: resolve(REPO, 'client') }
  const sha = execFileSync('git', ['rev-parse', '--short', rev], { cwd: REPO, encoding: 'utf8' }).trim()
  const dir = resolve(WORK, `src-${sha}`)
  if (!existsSync(resolve(dir, 'client'))) {
    mkdirSync(dir, { recursive: true })
    execFileSync('sh', ['-c', `git archive ${sha} client server package.json | tar -x -C '${dir}'`], { cwd: REPO })
    symlinkSync(resolve(REPO, 'node_modules'), resolve(dir, 'node_modules'))
  }
  return { label: sha, src: dir, clientRoot: resolve(dir, 'client') }
}

function build({ label, clientRoot }) {
  const out = resolve(WORK, `dist-${label}`)
  execFileSync(process.execPath, [resolve(REPO, 'node_modules/vite/bin/vite.js'), 'build', '--config', resolve(HERE, 'vite.stand.config.mjs')], {
    cwd: REPO, stdio: 'inherit', env: { ...process.env, STAND_CLIENT_ROOT: clientRoot, STAND_OUT: out, STAND_CACHE: resolve(WORK, `.vite-${label}`) },
  })
  return out
}

if (command === 'seed' && flags.gw) {
  // «Цели и кошельки»: база, профиль и входы — свои; база и входы замеров не трогаются. Сеять — из копии, чья схема не
  // новее, чем у любого поднятого стенда: иначе стенд другого потока примет чужую миграцию за свою.
  const today = new Date()
  stopServer(GW_SEED_PORT)
  // Прежние входы к новой базе не подходят: посев, упавший на полпути, не должен оставлять их рядом с ней.
  const logins = GW_MEMBERS.flatMap((member) => ['webkit', 'chromium'].map((kind) => gwStoragePath(member.key, kind)))
  for (const file of [...dbFiles(gwSeedDb), gwProfilePath, ...logins]) rmSync(file, { force: true })
  startServer({ src: REPO, dist: build(snapshot('.')), db: gwSeedDb, port: GW_SEED_PORT })
  try {
    await waitHealthy(GW_SEED_PORT)
    const { expenses, ...profile } = await seedGw(GW_SEED_PORT, today)
    writeFileSync(gwProfilePath, JSON.stringify(profile, null, 2))
    const months = await checkGw(GW_SEED_PORT, profile, today)
    for (const member of profile.members) {
      for (const kind of ['webkit', 'chromium']) await login(kind, GW_SEED_PORT, { profile: member, path: gwStoragePath(member.key, kind) })
    }
    console.log(`«${profile.workspace}» готов: ${profile.members.map((member) => member.name).join(' и ')}, ${plural(expenses, ['трата', 'траты', 'трат'])} за 13 месяцев, входы WebKit и Chromium сохранены`)
    console.log(`траты по месяцам — как в «Аналитике»; осталось — после доходов этапа 01:\n  ${months.join('\n  ')}`)
  } finally {
    stopServer(GW_SEED_PORT)
    await sleep(500)
  }
} else if (command === 'seed') {
  const seedPort = 4499
  stopServer(seedPort)
  for (const file of dbFiles(seedDb)) rmSync(file, { force: true })
  // Экран входа по ссылке нужен клиенту — берём сборку рабочей копии, для входа годится любая версия.
  startServer({ src: REPO, dist: build(snapshot('.')), db: seedDb, port: seedPort })
  try {
    await waitHealthy(seedPort)
    const seeded = await seedData(seedPort, Number(flags.count ?? 1500))
    writeFileSync(profilePath, JSON.stringify(seeded.profile, null, 2))
    await login('webkit', seedPort)
    await login('chromium', seedPort)
    console.log(`база готова: ${seeded.count} трат за год и ${seeded.older} старше, вход для WebKit и Chromium сохранён`)
  } finally {
    stopServer(seedPort)
    await sleep(500)
  }
} else if (command === 'up') {
  const gw = Boolean(flags.gw)
  const from = gw ? gwSeedDb : seedDb
  if (!existsSync(from)) throw new Error(`сначала \`node client/e2e/perf/stand.mjs seed${gw ? ' --gw' : ''}\``)
  if (!revArg) throw new Error('укажите ревизию: up <rev|.>')
  stopServer(port)
  const source = snapshot(revArg)
  // --reuse: готовая сборка той же ревизии берётся как есть. Сборка очищает каталог dist-<ревизия>, а его может
  // раздавать стенд соседа на другом порту — пересборка на полминуты оставила бы его без файлов.
  const built = resolve(WORK, `dist-${source.label}`)
  const dist = flags.reuse && source.src !== REPO && existsSync(resolve(built, 'index.html')) ? built : build(source)
  const db = resolve(WORK, `db-${port}.sqlite`)
  dbFiles(from).forEach((file, index) => { if (existsSync(file)) copyFileSync(file, dbFiles(db)[index]); else rmSync(dbFiles(db)[index], { force: true }) })
  const origin = process.env.APP_ORIGIN ?? `http://localhost:${port}`
  const pid = startServer({ src: source.src, dist, db, port })
  writeStand(port, { kind: gw ? 'gw' : 'perf', origin, pid, rev: source.label, startedAt: new Date().toISOString() })
  await waitHealthy(port)
  console.log(`${source.label} на ${origin}${gw ? ' — «Цели и кошельки»: дальше demo и link [--as=Женя]' : ''}`)
} else if (command === 'down') {
  console.log(stopServer(port) ? `стенд на ${port} остановлен` : `на ${port} стенда нет`)
} else if (command === 'link') {
  // Профиль — по базе стенда: на «Целях и кошельках» Саша или Женя (--as), на замерах — единственный участник. Стенд,
  // поднятый без записи о базе, считается стендом замеров, если не сказано --gw или --as.
  const stand = readStand(port)
  const gw = stand ? stand.kind === 'gw' : Boolean(flags.gw || flags.as)
  if (!gw && flags.as) throw new Error(`на ${port} стенд замеров, у него один участник: --as — для стенда up --gw`)
  if (flags.lan && stand && new URL(stand.origin).hostname === 'localhost') console.error(`стенд на ${port} поднят без --lan: ссылка откроется только на этом Mac`)
  console.log((await api(port, 'POST', '/api/me/device-links', {}, gw ? readGwMember(flags.as) : readProfile())).url)
} else if (command === 'demo') {
  const stand = readStand(port)
  if (stand && stand.kind !== 'gw') throw new Error(`на ${port} стенд замеров: demo дописывает только стенд «Целей и кошельков» (up <rev> --gw)`)
  if (!await runDemo(port)) process.exitCode = 1
} else {
  console.log('команды: seed [--gw] | up <rev|.> [--gw] [--port=N] [--reuse] [--lan] | down [--port=N] | link [--port=N] [--lan] [--as=Женя] | demo [--port=N]')
}
