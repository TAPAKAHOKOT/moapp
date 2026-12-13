// Стенд замеров: любая ревизия приложения на своём порту, с одним и тем же годом расходов.
//   node client/e2e/perf/stand.mjs seed                 — один раз: база с данными и вход WebKit/Chromium
//   node client/e2e/perf/stand.mjs up <rev|.> [--port=N] [--reuse] — собрать ревизию (или «.» — рабочую копию) и поднять
//     сервер; --reuse берёт готовую сборку той же ревизии, не трогая каталог, который раздаёт стенд соседа
//   node client/e2e/perf/stand.mjs down [--port=N]      — остановить
//   node client/e2e/perf/stand.mjs link [--port=N]      — ссылка входа для другого браузера (regress.mjs)
//   … up --lan[=IP]                                     — стенд для телефона в той же сети: ещё и на адресе Mac в сети,
//     ссылка входа ведёт туда
// Все стенды получают копию одной базы, поэтому снимки и замеры разных ревизий сравнимы попиксельно.
// «Цели и кошельки» (docs/goals-wallets) — свой набор от сегодняшней даты, своя база и свои входы (gw.mjs):
//   node client/e2e/perf/stand.mjs seed --gw            — «Дом» на двоих (Саша и Женя), траты за 13 месяцев
//   node client/e2e/perf/stand.mjs up <rev|.> --gw --port=46NN [--lan] — ревизия на этой базе; порт этапа — 4600 + NN,
//     только 4600–4699: 44xx — стенды замеров
//   node client/e2e/perf/stand.mjs demo --port=46NN     — дописать данные этапов (части из demo/) через API ревизии
//   node client/e2e/perf/stand.mjs link --port=46NN [--as=Женя] — ссылка входа Саши или Жени
// up запоминает, что за стенд на порту (stand-<порт>.json, records.mjs), поэтому link и demo флаги --gw и --lan не
// повторяют. Запросы с сессиями уходят только своему серверу: тому, чей запуск — в записях порта (common.mjs, reach).
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { networkInterfaces } from 'node:os'
import { basename, resolve } from 'node:path'
import { chromium, webkit } from 'playwright'
import { HERE, PHONE, REPO, WORK, api, confirmRun, deviceLink, ownServer, profilePath, readProfile, request, sleep, storagePath } from './common.mjs'
import { checkGw, plural, runDemo, seedGw } from './gw.mjs'
import {
  claimPort, cleanupGwSet, dropRecords, gwCurrentDir, gwGenerations, gwProfilePath, gwSeedDb, gwSet, gwSetDir, gwStoragePath,
  publishGwSet, readStand, recordPid, stopServer, takeLock, writeStand,
} from './records.mjs'
import { USAGE, parseStandArgs } from './stand-args.mjs'

// Аргументы — строго (stand-args.mjs): неизвестный или повторённый флаг, лишнее «=», пустое значение, порт вне
// диапазона — ошибка до того, как что-то остановлено, собрано или скопировано.
let args
try {
  args = parseStandArgs(process.argv.slice(2))
} catch (error) {
  console.error(`${error.message}\n${USAGE}`)
  process.exit(1)
}
const { command, rev: revArg, flags, port } = args
const seedDb = resolve(WORK, 'seed.sqlite')
const PERF_SEED_PORT = 4499
// Временный сервер посева «Целей и кошельков» — не на 4499, где сеют замеры: два посева не мешают друг другу.
const GW_SEED_PORT = 4599
// up --lan: стенд ещё и на адресе Mac в локальной сети, и это его адрес (APP_ORIGIN) — чтобы открыть его с телефона.
// Без https сервис-воркера на телефоне не будет — для проверки плавности он не нужен.
if (command === 'up' && flags.lan) {
  // Адрес можно задать (--lan=192.168.1.10); иначе — Wi-Fi Mac (en0), затем любой внешний IPv4.
  const ipv4 = (list = []) => list.find((item) => item.family === 'IPv4' && !item.internal)?.address
  const lanIp = typeof flags.lan === 'string' ? flags.lan : ipv4(networkInterfaces().en0) ?? ipv4(Object.values(networkInterfaces()).flat())
  if (!lanIp) throw new Error('не нашёлся адрес в локальной сети')
  process.env.STAND_HOST = lanIp
  process.env.APP_ORIGIN = `http://${lanIp}:${port}`
}

// Сервер стенда на порту. run — id запуска: он в командной строке (--stand-run; по нему records.mjs узнаёт свой сервер)
// и в ответе сервера на GET /__stand. Готов — когда сервер сам сообщил, что занял все свои адреса, и по localhost и по
// адресу стенда отвечает именно этот запуск; иначе он останавливается, и посев или up падают с его логом. tied — сервер
// посева: живёт, пока жив этот процесс, и останавливается по своему дескриптору; иначе (up) — дальше сам по себе, с
// pid и запуском в server-<порт>.pid.
async function startServer({ src, dist, db, port: serverPort, run, origin, gw = false, tied = false }) {
  const logPath = resolve(WORK, `server-${serverPort}.log`)
  const log = openSync(logPath, 'w')
  const child = spawn(process.execPath, ['--import', 'tsx', resolve(HERE, 'server.mjs'), `--port=${serverPort}`, `--stand-run=${run}`], {
    cwd: REPO, detached: true, stdio: ['ignore', log, log, 'ipc'],
    env: {
      ...process.env, STAND_SRC: src, ...(dist ? { STAND_DIST: dist } : {}), DATABASE_PATH: db, PORT: String(serverPort), APP_ORIGIN: origin,
      STAND_TIED: tied ? '1' : '',
      // «Цели и кошельки»: сценарии на стенде с --lan входят каждый раз по свежей ссылке (кука localhost на адрес Mac в
      // сети не идёт), а просмотр и приём ссылок у сервера — до 20 в минуту с адреса. Стенд замеров — как раньше.
      ...(gw ? { ACCESS_PREVIEW_RATE_LIMIT_PER_MINUTE: process.env.ACCESS_PREVIEW_RATE_LIMIT_PER_MINUTE ?? '1000' } : {}),
    },
  })
  closeSync(log)
  if (!tied) recordPid(serverPort, child.pid, run)
  ownServer(serverPort, { child, run, origin })
  const exited = new Promise((done) => child.once('exit', () => done(true)))
  // Таймер ожидания не держит процесс: вышел сервер — посев или up завершаются сразу, а не через 5 с.
  const within = (ms) => Promise.race([exited, new Promise((done) => setTimeout(done, ms, false).unref())])
  let stopping = false
  // Остановить своего ребёнка — по дескриптору: пока он не вышел, его pid ничей другой. expectAlive: сервер, который
  // вышел сам, — ошибка (после его выхода запрос или переход браузера мог уйти чужому, на освободившийся порт).
  const stop = async ({ expectAlive = true } = {}) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      ownServer(serverPort, null)
      if (expectAlive && !stopping) throw new Error(`сервер на ${serverPort} вышел раньше времени (${child.signalCode ?? `код ${child.exitCode}`}), см. ${logPath}`)
      return
    }
    stopping = true
    child.kill('SIGTERM')
    if (!await within(5000)) {
      child.kill('SIGKILL')
      if (!await within(2000)) throw new Error(`сервер на ${serverPort} (pid ${child.pid}) не остановился`)
    }
    ownServer(serverPort, null)
  }
  // Из лога — строка ошибки (EADDRINUSE и т. п.), иначе последние строки.
  const tail = () => {
    const lines = readFileSync(logPath, 'utf8').trim().split('\n')
    return lines.find((line) => /^\w*Error\b/.test(line)) ?? lines.slice(-3).join('\n    ')
  }
  try {
    await new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`сервер на ${serverPort} не поднялся за минуту, см. ${logPath}`)), 60_000)
      child.once('exit', (code, signal) => {
        clearTimeout(timer)
        fail(new Error(`сервер на ${serverPort} не поднялся (${signal ?? `код ${code}`}), см. ${logPath}:\n    ${tail()}`))
      })
      child.on('message', (message) => {
        if (message?.listening !== serverPort || message.run !== run) return
        clearTimeout(timer)
        done()
      })
    })
    await confirmRun(serverPort, run, origin)
  } catch (error) {
    await stop({ expectAlive: false }).catch(() => {})
    if (!tied) dropRecords(serverPort, run)
    throw error
  }
  return {
    pid: child.pid, stop,
    // up: сервер остаётся работать, когда этот процесс выйдет.
    release() {
      if (child.connected) child.disconnect()
      child.unref()
    },
  }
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

// Порт должен быть свободен до сборки: свой сервер к этому времени уже остановлен, значит, отвечает чужой. Это ранний
// отказ; от чужого сервера, севшего на порт во время сборки, защищает сам запуск (EADDRINUSE и проверка запуска).
async function ensurePortFree(serverPort, why = '') {
  for (let waited = 0; waited < 3000; waited += 100) {
    if (!await portInUse(serverPort)) return
    await sleep(100)
  }
  throw new Error(`на порту ${serverPort} отвечает чужой сервер — не стенд из ${WORK}${why}: остановите его или возьмите другой порт`)
}

const dbFiles = (path) => [path, `${path}-wal`, `${path}-shm`]

// Детерминированный год трат: тот же генератор и тот же якорь (сегодня, полдень) дают одинаковые данные весь день.
async function seedData(serverPort, count = 1500) {
  // Через request: запросы уходят только своему серверу посева и прекращаются, если он вышел.
  const call = async (profile, method, path, body) => {
    const response = await request(serverPort, method, path, { body, profile: profile ?? undefined })
    if (!response.ok) throw new Error(`${method} ${path} → ${response.status} ${response.text}`)
    return response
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
  const run = randomUUID()
  const unlock = takeLock('seed-gw', run)
  // Новый набор — своё поколение seed-gw.gen/<запуск>/ (records.mjs). Публикуется одним переключением, только когда
  // база сверена, все четыре входа сохранены и сервер посева вышел; посев, упавший где угодно, оставляет прежний набор
  // целым.
  const dir = resolve(gwGenerations, run)
  const at = (file) => resolve(dir, basename(file))
  let server
  try {
    await ensurePortFree(GW_SEED_PORT, ' (может быть, сейчас сеют из другого PERF_WORK — дождитесь)')
    const dist = build(snapshot('.'))
    mkdirSync(dir, { recursive: true })
    server = await startServer({ src: REPO, dist, db: at(gwSeedDb), port: GW_SEED_PORT, run, origin: `http://localhost:${GW_SEED_PORT}`, gw: true, tied: true })
    const { expenses, ...profile } = await seedGw(GW_SEED_PORT, today)
    writeFileSync(at(gwProfilePath), JSON.stringify(profile, null, 2))
    const months = await checkGw(GW_SEED_PORT, profile, today)
    for (const member of profile.members) {
      for (const kind of ['webkit', 'chromium']) await login(kind, GW_SEED_PORT, { profile: member, path: at(gwStoragePath(member.key, kind)) })
    }
    // Сервер дожил до конца — значит, все запросы и переходы браузера были к нему; вышел — база закрыта.
    await server.stop()
    const previous = publishGwSet(dir)
    try { cleanupGwSet(previous) } catch (error) { console.error(`старые поколения посева не убраны: ${error.message}`) }
    console.log(`«${profile.workspace}» готов: ${profile.members.map((member) => member.name).join(' и ')}, ${plural(expenses, ['трата', 'траты', 'трат'])} за 13 месяцев, входы WebKit и Chromium сохранены (seed-gw.gen/${run})`)
    console.log(`траты по месяцам — как в «Аналитике»; осталось — после доходов этапа 01:\n  ${months.join('\n  ')}`)
  } finally {
    await server?.stop({ expectAlive: false }).catch((error) => console.error(error.message))
    if (existsSync(dir) && realpathSync(dir) !== gwCurrentDir()) rmSync(dir, { recursive: true, force: true })
    unlock()
  }
} else if (command === 'seed') {
  const run = randomUUID()
  const unlock = takeLock('seed', run)
  let server
  try {
    await ensurePortFree(PERF_SEED_PORT)
    // Экран входа по ссылке нужен клиенту — берём сборку рабочей копии, для входа годится любая версия.
    const dist = build(snapshot('.'))
    for (const file of dbFiles(seedDb)) rmSync(file, { force: true })
    server = await startServer({ src: REPO, dist, db: seedDb, port: PERF_SEED_PORT, run, origin: `http://localhost:${PERF_SEED_PORT}`, tied: true })
    const seeded = await seedData(PERF_SEED_PORT, flags.count ?? 1500)
    writeFileSync(profilePath, JSON.stringify(seeded.profile, null, 2))
    await login('webkit', PERF_SEED_PORT)
    await login('chromium', PERF_SEED_PORT)
    await server.stop()
    console.log(`база готова: ${seeded.count} трат за год и ${seeded.older} старше, вход для WebKit и Chromium сохранён`)
  } finally {
    await server?.stop({ expectAlive: false }).catch((error) => console.error(error.message))
    unlock()
  }
} else if (command === 'up') {
  const gw = Boolean(flags.gw)
  const kind = gw ? 'gw' : 'perf'
  if (gw) gwSet()
  else if (!existsSync(seedDb)) throw new Error('сначала `node client/e2e/perf/stand.mjs seed`')
  // Стенд другого вида на этом порту up не гасит: у замеров и у «Целей и кошельков» разные базы и разные люди.
  const running = readStand(port)
  if (running && running.kind !== kind) {
    throw new Error(`на ${port} поднят стенд ${running.kind === 'gw' ? '«Целей и кошельков»' : 'замеров'}, up${gw ? ' --gw' : ' без --gw'} его не заменяет: down --port=${port} или другой порт`)
  }
  await stopServer(port)
  await ensurePortFree(port)
  const source = snapshot(revArg)
  // --reuse: готовая сборка той же ревизии берётся как есть. Сборка очищает каталог dist-<ревизия>, а его может
  // раздавать стенд соседа на другом порту — пересборка на полминуты оставила бы его без файлов.
  const built = resolve(WORK, `dist-${source.label}`)
  const dist = flags.reuse && source.src !== REPO && existsSync(resolve(built, 'index.html')) ? built : build(source)
  const run = randomUUID()
  claimPort(port, run)
  const origin = process.env.APP_ORIGIN ?? `http://localhost:${port}`
  let server
  try {
    // База — копия посева. У gw профиль («Дом», по нему узнают стенд старше посева) и база — из одного поколения,
    // взятого прямо перед копированием; пересеяли за время копирования — копия берётся заново, уже из нового.
    const db = resolve(WORK, `db-${port}.sqlite`)
    let set
    for (let attempt = 0; attempt < 3; attempt++) {
      set = gw ? gwSet() : { db: seedDb }
      dbFiles(set.db).forEach((file, index) => { if (existsSync(file)) copyFileSync(file, dbFiles(db)[index]); else rmSync(dbFiles(db)[index], { force: true }) })
      if (!gw || gwSetDir() === set.dir) break
    }
    server = await startServer({ src: source.src, dist, db, port, run, origin, gw })
    writeStand(port, { kind, origin, pid: server.pid, run, rev: source.label, startedAt: new Date().toISOString(), ...(gw ? { workspaceId: set.profile.workspaceId } : {}) })
  } catch (error) {
    await server?.stop({ expectAlive: false }).catch(() => {})
    dropRecords(port, run)
    throw error
  }
  server.release()
  console.log(`${source.label} на ${origin}${gw ? ' — «Цели и кошельки»: дальше demo и link [--as=Женя]' : ''}`)
} else if (command === 'down') {
  const stopped = await stopServer(port)
  console.log({ stopped: `стенд на ${port} остановлен`, stale: `на ${port} стенда нет: устаревшая запись удалена`, none: `на ${port} стенда нет` }[stopped])
} else if (command === 'link') {
  const { url, note } = await deviceLink(port, flags)
  if (note) console.error(note)
  console.log(url)
} else if (command === 'demo') {
  if (!await runDemo(port)) process.exitCode = 1
}
