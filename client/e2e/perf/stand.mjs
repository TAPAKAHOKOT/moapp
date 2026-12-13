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
//   node client/e2e/perf/stand.mjs up <rev|.> --gw --port=46NN [--lan] — ревизия на этой базе; порт этапа — 4600 + NN,
//     без --port up --gw не идёт: 4411 по умолчанию — порт стенда замеров
//   node client/e2e/perf/stand.mjs demo --port=46NN     — дописать данные этапов (части из demo/) через API ревизии
//   node client/e2e/perf/stand.mjs link --port=46NN [--as=Женя] — ссылка входа Саши или Жени
// up запоминает базу и адрес стенда (stand-<порт>.json), поэтому link и demo флаги --gw и --lan не повторяют.
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { networkInterfaces } from 'node:os'
import { basename, resolve } from 'node:path'
import { chromium, webkit } from 'playwright'
import {
  DEFAULT_PORT, HERE, PHONE, REPO, WORK, api, gwProfilePath, gwSeedDb, gwStoragePath, isStandServer, parseArgs, profilePath,
  readGwMember, readGwProfile, readProfile, readStand, removeStand, sleep, staleGwMessage, staleGwStand, storagePath, writeStand,
} from './common.mjs'
import { GW_MEMBERS, checkGw, plural, runDemo, seedGw } from './gw.mjs'

const USAGE = 'команды: seed [--gw] | up <rev|.> [--port=N | --gw --port=46NN] [--reuse] [--lan] | down [--port=N] | link [--port=N] [--lan] [--as=Женя] | demo [--port=N]'
const { positional, flags } = parseArgs(process.argv.slice(2))
const [command, revArg] = positional
if (!['seed', 'up', 'down', 'link', 'demo'].includes(command)) {
  console.error(command ? `нет команды «${command}»\n${USAGE}` : USAGE)
  process.exit(1)
}
// Значения флагов — только через «=»: `--as Женя` дал бы «Женя» отдельным словом, а --as без имени — Сашу.
const extra = positional.slice(command === 'up' ? 2 : 1)
if (extra.length) throw new Error(`${command}: лишний аргумент «${extra.join(' ')}» — значения флагов пишутся через «=», например --as=Женя`)
const seedDb = resolve(WORK, 'seed.sqlite')
const PERF_SEED_PORT = 4499
// Временный сервер посева «Целей и кошельков» — не на 4499, где сеют замеры: два посева не мешают друг другу.
const GW_SEED_PORT = 4599
// Порт проверяется до того, как что-то остановлено или скопировано: опечатка вроде --port=46NN иначе дала бы пути с NaN,
// а up --gw без порта остановил бы стенд замеров на 4411 и подменил бы его рабочую базу.
if (command === 'up' && flags.gw && flags.port === undefined) throw new Error('up --gw: укажите порт этапа, --port=46NN (4600 + номер этапа); без него up берёт 4411 — порт стенда замеров')
const port = Number(flags.port ?? DEFAULT_PORT)
if (flags.port === true) throw new Error('после --port нужно число: --port=46NN')
if (!/^\d+$/.test(String(flags.port ?? DEFAULT_PORT)) || port < 1024 || port > 65535) throw new Error(`порт — число от 1024 до 65535, а не «${flags.port}»`)
if (command === 'up' && [PERF_SEED_PORT, GW_SEED_PORT].includes(port)) throw new Error(`${port} — порт временного сервера посева, стенду нужен другой`)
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

// Сервер на порту: метка --port в командной строке — чтобы down и up потом узнали его по `ps` (isStandServer). Ответ —
// pid, когда сервер сам сообщил, что держит порт; чужой сервер, ответивший на том же порту, сюда не проходит: наш процесс
// тогда падает на привязке, и посев или up останавливаются с его логом.
function startServer({ src, dist, db, port: serverPort, gw = false }) {
  const logPath = resolve(WORK, `server-${serverPort}.log`)
  const log = openSync(logPath, 'w')
  const child = spawn(process.execPath, ['--import', 'tsx', resolve(HERE, 'server.mjs'), `--port=${serverPort}`], {
    cwd: REPO, detached: true, stdio: ['ignore', log, log, 'ipc'],
    env: {
      ...process.env, STAND_SRC: src, ...(dist ? { STAND_DIST: dist } : {}), DATABASE_PATH: db, PORT: String(serverPort),
      // «Цели и кошельки»: сценарии на стенде с --lan входят каждый раз по свежей ссылке (кука localhost на адрес Mac в
      // сети не идёт), а просмотр и приём ссылок у сервера — до 20 в минуту с адреса. Стенд замеров — как раньше.
      ...(gw ? { ACCESS_PREVIEW_RATE_LIMIT_PER_MINUTE: process.env.ACCESS_PREVIEW_RATE_LIMIT_PER_MINUTE ?? '1000' } : {}),
    },
  })
  writeFileSync(resolve(WORK, `server-${serverPort}.pid`), String(child.pid))
  return new Promise((done, fail) => {
    // Из лога — строка ошибки (EADDRINUSE и т. п.), иначе последние строки.
    const tail = () => {
      const lines = readFileSync(logPath, 'utf8').trim().split('\n')
      return lines.find((line) => /^\w*Error\b/.test(line)) ?? lines.slice(-3).join('\n    ')
    }
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGTERM') } catch { /* уже вышел */ }
      fail(new Error(`сервер на ${serverPort} не поднялся за минуту, см. ${logPath}`))
    }, 60_000)
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      fail(new Error(`сервер на ${serverPort} не поднялся (${signal ?? `код ${code}`}), см. ${logPath}:\n    ${tail()}`))
    })
    child.on('message', (message) => {
      if (message?.listening !== serverPort) return
      clearTimeout(timer)
      if (child.connected) child.disconnect()
      child.unref()
      done(child.pid)
    })
  })
}

// Отвечает ли кто-то на порту — по IPv4 и IPv6: fetch на localhost может уйти и туда, и туда.
function answers(host, serverPort) {
  return new Promise((done) => {
    const socket = connect({ host, port: serverPort })
    socket.setTimeout(1000, () => { socket.destroy(); done(false) })
    socket.once('connect', () => { socket.destroy(); done(true) })
    socket.once('error', () => done(false))
  })
}
const portInUse = async (serverPort) => await answers('127.0.0.1', serverPort) || await answers('::1', serverPort)

// Порт должен быть свободен до запуска: свой сервер к этому времени уже остановлен, значит, отвечает чужой.
async function ensurePortFree(serverPort, why = '') {
  for (let waited = 0; waited < 3000; waited += 100) {
    if (!await portInUse(serverPort)) return
    await sleep(100)
  }
  throw new Error(`на порту ${serverPort} отвечает чужой сервер — не стенд из ${WORK}${why}: остановите его или возьмите другой порт`)
}

async function waitHealthy(serverPort) {
  for (let attempt = 0; attempt < 60; attempt++) {
    try { if ((await fetch(`http://localhost:${serverPort}/api/health`)).ok) return } catch { /* ещё поднимается */ }
    await sleep(500)
  }
  throw new Error(`сервер на ${serverPort} не ответил, см. ${resolve(WORK, `server-${serverPort}.log`)}`)
}

const alive = (pid) => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }

// Остановить свой сервер на порту и дождаться, пока он выйдет (база закрыта, порт свободен). Сигнал уходит, только если
// процесс с pid из файла — сервер стенда этого порта; запись упавшего стенда просто удаляется. Ответ: 'stopped', 'stale'
// (запись устарела и удалена) или 'none'.
async function stopServer(serverPort) {
  const pidFile = resolve(WORK, `server-${serverPort}.pid`)
  removeStand(serverPort)
  if (!existsSync(pidFile)) return 'none'
  const pid = Number(readFileSync(pidFile, 'utf8'))
  rmSync(pidFile, { force: true })
  if (!isStandServer(pid, serverPort)) return 'stale'
  const signal = (name) => { try { process.kill(-pid, name) } catch { try { process.kill(pid, name) } catch { /* уже вышел */ } } }
  signal('SIGTERM')
  for (let waited = 0; alive(pid) && waited < 5000; waited += 100) await sleep(100)
  if (alive(pid)) {
    signal('SIGKILL')
    for (let waited = 0; alive(pid) && waited < 2000; waited += 100) await sleep(100)
  }
  return 'stopped'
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
  await stopServer(GW_SEED_PORT)
  await ensurePortFree(GW_SEED_PORT, ' (может быть, сейчас сеют из другого PERF_WORK — дождитесь)')
  const dist = build(snapshot('.'))
  // Новый набор собирается рядом, в seed-gw.next/, и подменяет прежний, только когда база сверена и все четыре входа
  // сохранены: посев, упавший на сборке, сервере, сверке или в браузере, оставляет прежний набор целым.
  const next = resolve(WORK, 'seed-gw.next')
  const staged = (file) => resolve(next, basename(file))
  const files = [...dbFiles(gwSeedDb), gwProfilePath, ...GW_MEMBERS.flatMap((member) => ['webkit', 'chromium'].map((kind) => gwStoragePath(member.key, kind)))]
  rmSync(next, { recursive: true, force: true })
  mkdirSync(next)
  try {
    await startServer({ src: REPO, dist, db: staged(gwSeedDb), port: GW_SEED_PORT, gw: true })
    await waitHealthy(GW_SEED_PORT)
    const { expenses, ...profile } = await seedGw(GW_SEED_PORT, today)
    writeFileSync(staged(gwProfilePath), JSON.stringify(profile, null, 2))
    const months = await checkGw(GW_SEED_PORT, profile, today)
    for (const member of profile.members) {
      for (const kind of ['webkit', 'chromium']) await login(kind, GW_SEED_PORT, { profile: member, path: staged(gwStoragePath(member.key, kind)) })
    }
    await stopServer(GW_SEED_PORT)
    // Сервер вышел, база закрыта. Файла журнала у новой базы может не быть — тогда прежний удаляется, а не остаётся с ней.
    for (const file of files) {
      if (existsSync(staged(file))) renameSync(staged(file), file)
      else rmSync(file, { force: true })
    }
    console.log(`«${profile.workspace}» готов: ${profile.members.map((member) => member.name).join(' и ')}, ${plural(expenses, ['трата', 'траты', 'трат'])} за 13 месяцев, входы WebKit и Chromium сохранены`)
    console.log(`траты по месяцам — как в «Аналитике»; осталось — после доходов этапа 01:\n  ${months.join('\n  ')}`)
  } finally {
    await stopServer(GW_SEED_PORT)
    rmSync(next, { recursive: true, force: true })
  }
} else if (command === 'seed') {
  const seedPort = PERF_SEED_PORT
  await stopServer(seedPort)
  await ensurePortFree(seedPort)
  for (const file of dbFiles(seedDb)) rmSync(file, { force: true })
  // Экран входа по ссылке нужен клиенту — берём сборку рабочей копии, для входа годится любая версия.
  const dist = build(snapshot('.'))
  try {
    await startServer({ src: REPO, dist, db: seedDb, port: seedPort })
    await waitHealthy(seedPort)
    const seeded = await seedData(seedPort, Number(flags.count ?? 1500))
    writeFileSync(profilePath, JSON.stringify(seeded.profile, null, 2))
    await login('webkit', seedPort)
    await login('chromium', seedPort)
    console.log(`база готова: ${seeded.count} трат за год и ${seeded.older} старше, вход для WebKit и Chromium сохранён`)
  } finally {
    await stopServer(seedPort)
  }
} else if (command === 'up') {
  const gw = Boolean(flags.gw)
  const from = gw ? gwSeedDb : seedDb
  if (!existsSync(from)) throw new Error(`сначала \`node client/e2e/perf/stand.mjs seed${gw ? ' --gw' : ''}\``)
  if (!revArg) throw new Error('укажите ревизию: up <rev|.>')
  // «Дом» посева, с которого копируется база: по нему demo, link и сценарии узнают стенд, поднятый до нового seed --gw.
  const workspaceId = gw ? readGwProfile().workspaceId : undefined
  await stopServer(port)
  await ensurePortFree(port)
  const source = snapshot(revArg)
  // --reuse: готовая сборка той же ревизии берётся как есть. Сборка очищает каталог dist-<ревизия>, а его может
  // раздавать стенд соседа на другом порту — пересборка на полминуты оставила бы его без файлов.
  const built = resolve(WORK, `dist-${source.label}`)
  const dist = flags.reuse && source.src !== REPO && existsSync(resolve(built, 'index.html')) ? built : build(source)
  const db = resolve(WORK, `db-${port}.sqlite`)
  dbFiles(from).forEach((file, index) => { if (existsSync(file)) copyFileSync(file, dbFiles(db)[index]); else rmSync(dbFiles(db)[index], { force: true }) })
  const origin = process.env.APP_ORIGIN ?? `http://localhost:${port}`
  let pid
  try {
    pid = await startServer({ src: source.src, dist, db, port, gw })
    await waitHealthy(port)
  } catch (error) {
    await stopServer(port)
    throw error
  }
  writeStand(port, { kind: gw ? 'gw' : 'perf', origin, pid, rev: source.label, startedAt: new Date().toISOString(), ...(gw ? { workspaceId } : {}) })
  console.log(`${source.label} на ${origin}${gw ? ' — «Цели и кошельки»: дальше demo и link [--as=Женя]' : ''}`)
} else if (command === 'down') {
  const stopped = await stopServer(port)
  console.log({ stopped: `стенд на ${port} остановлен`, stale: `на ${port} стенда нет: запись упавшего стенда удалена`, none: `на ${port} стенда нет` }[stopped])
} else if (command === 'link') {
  // Профиль — по базе стенда: на «Целях и кошельках» Саша или Женя (--as), на замерах — единственный участник. Стенд,
  // поднятый без записи о базе, считается стендом замеров, если не сказано --gw или --as.
  const stand = readStand(port)
  const gw = stand ? stand.kind === 'gw' : Boolean(flags.gw || flags.as !== undefined)
  if (!gw && flags.as !== undefined) throw new Error(`на ${port} стенд замеров, у него один участник: --as — для стенда up --gw`)
  const profile = gw ? readGwMember(flags.as) : readProfile()
  if (staleGwStand(stand)) throw new Error(staleGwMessage(port))
  if (flags.lan && stand && new URL(stand.origin).hostname === 'localhost') console.error(`стенд на ${port} поднят без --lan: ссылка откроется только на этом Mac`)
  console.log((await api(port, 'POST', '/api/me/device-links', {}, profile)).url)
} else if (command === 'demo') {
  const stand = readStand(port)
  if (stand && stand.kind !== 'gw') throw new Error(`на ${port} стенд замеров: demo дописывает только стенд «Целей и кошельков» (up <rev> --gw)`)
  if (!await runDemo(port)) process.exitCode = 1
}
