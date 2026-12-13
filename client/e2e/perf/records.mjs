// Что стенды держат в PERF_WORK и какой процесс — их: записи стендов, проверка своего сервера и его остановка, замок
// посева и набор посева «Целей и кошельков» по поколениям. Ни браузеров, ни HTTP: системные вызовы собраны в `system`,
// и тесты (stand-test.mjs) подставляют их, не трогая настоящие процессы.
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promises as dns } from 'node:dns'
import * as nodeFs from 'node:fs'
import { networkInterfaces } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GW_MEMBERS } from './gw-plan.mjs'
import { normalizePort } from './stand-args.mjs'

const { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } = nodeFs

export const HERE = dirname(fileURLToPath(import.meta.url))
export const REPO = resolve(HERE, '../../..')
// База, снимки кода и сборки лежат в корне репозитория, вне client/: иначе vitest находит тесты в снимках кода.
// PERF_WORK — общий каталог, когда стенд запускают из отдельного git worktree.
export const WORK = process.env.PERF_WORK ? resolve(process.env.PERF_WORK) : resolve(REPO, '.perf-work')
mkdirSync(WORK, { recursive: true })

const run = (command, args) => {
  try { return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null } catch { return null }
}
// Системные вызовы — здесь, чтобы тесты подставляли их: командная строка и время запуска процесса, жив ли он, сигнал,
// адреса сетевых интерфейсов Mac и адреса, в которые резолвится имя.
export const system = {
  ps: (pid) => run('ps', ['-ww', '-p', String(pid), '-o', 'command=']),
  started: (pid) => run('ps', ['-p', String(pid), '-o', 'lstart=']),
  alive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
  },
  kill: (pid, signal) => process.kill(pid, signal),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  interfaces: () => networkInterfaces(),
  lookup: (host) => dns.lookup(host, { all: true }),
}

// Файл появляется сразу целиком и только если его не было: содержимое пишется рядом, затем жёсткая ссылка — link не
// заменяет существующий файл. Ответ — false, если файл уже есть.
function createExclusive(path, text) {
  const temp = `${path}.${randomUUID()}.tmp`
  writeFileSync(temp, text)
  try {
    linkSync(temp, path)
    return true
  } catch (error) {
    if (error.code === 'EEXIST') return false
    throw error
  } finally {
    rmSync(temp, { force: true })
  }
}
function writeAtomic(path, text) {
  const temp = `${path}.${randomUUID()}.tmp`
  writeFileSync(temp, text)
  renameSync(temp, path)
}
// Запись — объект из JSON; null — файла нет. pid-файл прежнего вида (одно число) — { pid } без запуска; файл, который
// не разобрать, — запись без pid и без запуска.
function readRecord(path) {
  let text
  try { text = readFileSync(path, 'utf8') } catch { return null }
  try {
    const value = JSON.parse(text)
    if (typeof value === 'number') return { pid: value }
    if (value && typeof value === 'object') return value
  } catch { /* ниже */ }
  return { pid: Number.NaN }
}

/* --- Сервер стенда и его записи --- */

// Сервер стенда в списке процессов: `node --import tsx …/client/e2e/perf/server.mjs --port=<порт> --stand-run=<id>`
// (stand.mjs). id — свой у каждого запуска; он же — в записях порта и в ответе сервера на GET /__stand.
export const SERVER_SCRIPT = 'client/e2e/perf/server.mjs'
export const STAND_PATH = '/__stand'

/** Свой ли это сервер: процесс жив, и в его командной строке — server.mjs, ровно этот запуск и ровно этот порт. */
export function isStandServer(pid, port, run) {
  if (!Number.isInteger(pid) || pid <= 0 || typeof run !== 'string' || !run) return false
  const command = system.ps(pid)
  if (!command || !command.includes(SERVER_SCRIPT)) return false
  const words = command.split(/\s+/)
  return words.includes(`--stand-run=${run}`) && words.includes(`--port=${normalizePort(port)}`)
}

// Записи порта: server-<порт>.pid — { pid, run } процесса, который держит порт (пишется при запуске), stand-<порт>.json
// — что это за стенд (пишется, когда он поднялся): perf или gw, адрес, ревизия, у gw — «Дом» посева.
const serverPath = (port) => resolve(WORK, `server-${port}.pid`)
const standPath = (port) => resolve(WORK, `stand-${port}.json`)

/**
 * Порт занят этим запуском up. Файл создаётся, только если его нет: второй up на тот же порт отказывает, не тронув
 * первый.
 */
export function claimPort(port, run) {
  if (!createExclusive(serverPath(port), JSON.stringify({ pid: null, run }))) {
    throw new Error(`на ${port} за это время поднят или поднимается другой стенд (${serverPath(port)}): down --port=${port} или другой порт`)
  }
}
export const recordPid = (port, pid, run) => writeAtomic(serverPath(port), JSON.stringify({ pid, run }))
export const writeStand = (port, stand) => writeAtomic(standPath(port), JSON.stringify(stand, null, 2))
/** Убрать записи порта, если они всё ещё этого запуска (или этих): свежие записи соседнего up не трогаются. */
export function dropRecords(port, runs) {
  const own = runs instanceof Set ? runs : new Set([runs])
  for (const path of [serverPath(port), standPath(port)]) {
    if (own.has(readRecord(path)?.run)) rmSync(path, { force: true })
  }
}
export const removeStand = (port) => rmSync(standPath(normalizePort(port)), { force: true })

const upHint = (port, kind) => `up <rev>${kind === 'gw' ? ' --gw' : ''} --port=${port}`
const oldStand = (port, pid) => `стенд на ${port} поднят прежней версией stand.mjs: его сервер не опознать наверняка, поэтому к нему не обращаемся и сигналов не шлём. Проверьте \`ps -p ${pid} -o command=\`; если это сервер стенда — \`kill ${pid}\`, затем down --port=${port} и up заново`

/**
 * Стенд на порту — только если обе записи есть, согласны между собой и их процесс — свой сервер (isStandServer). Иначе
 * — ошибка с тем, что не так и что делать; запросов к порту при этом не было. kind — подсказка для текста, если записей
 * нет.
 */
export function liveStand(port, { kind } = {}) {
  port = normalizePort(port)
  const server = readRecord(serverPath(port))
  const stand = readRecord(standPath(port))
  const up = upHint(port, stand?.kind ?? kind)
  if (!server && !stand) throw new Error(`на ${port} нет стенда из ${WORK}: поднимите его (${up})`)
  if ((server && !server.run) || (stand && !stand.run)) {
    const pid = server?.pid ?? stand?.pid
    if (!system.alive(pid)) throw new Error(`запись стенда на ${port} устарела — его сервер не работает: поднимите стенд заново (${up})`)
    throw new Error(oldStand(port, pid))
  }
  if (!server || !stand || !Number.isInteger(server.pid)) {
    throw new Error(`стенд на ${port} поднят не до конца (нет ${stand ? 'pid сервера' : basename(standPath(port))}): down --port=${port}, затем ${up}`)
  }
  if (server.pid !== stand.pid || server.run !== stand.run || !isStandServer(stand.pid, port, stand.run)) {
    const why = system.alive(stand.pid) ? `pid ${stand.pid} — уже не сервер этого запуска` : `сервер (pid ${stand.pid}) не работает`
    throw new Error(`запись стенда на ${port} устарела: ${why}; к порту не обращаемся — поднимите стенд заново (${up})`)
  }
  return stand
}
/** То же без ошибки: запись живого своего стенда или null. */
export function readStand(port) {
  try { return liveStand(port) } catch { return null }
}

/**
 * Остановить сервер стенда на порту по его записям. Сигнал уходит, только если процесс — свой сервер (тот же запуск и
 * порт); перед SIGKILL это проверяется заново. Записи убираются, когда сервер вышел; не вышел — ошибка, записи
 * остаются. Запись прежнего вида (без запуска) — без сигналов: ошибка с тем, как остановить вручную. Ответ: 'stopped',
 * 'stale' (процесса записи нет — запись убрана) или 'none'.
 */
export async function stopServer(port, { termWait = 5000, killWait = 2000 } = {}) {
  port = normalizePort(port)
  const records = [readRecord(serverPath(port)), readRecord(standPath(port))].filter(Boolean)
  if (!records.length) return 'none'
  const runs = new Set(records.map((record) => record.run))
  if (records.some((record) => !record.run)) {
    const running = records.find((record) => system.alive(record.pid) && system.ps(record.pid)?.includes(SERVER_SCRIPT))
    if (running) throw new Error(oldStand(port, running.pid))
    dropRecords(port, runs)
    return 'stale'
  }
  const live = records.filter((record, index) => records.findIndex((other) => other.run === record.run) === index && isStandServer(record.pid, port, record.run))
  for (const { pid, run } of live) {
    const own = () => isStandServer(pid, port, run)
    const send = (signal) => {
      if (!own()) return
      try { system.kill(pid, signal) } catch (error) { if (error.code !== 'ESRCH') throw error }
    }
    send('SIGTERM')
    for (let waited = 0; waited < termWait && own(); waited += 100) await system.sleep(100)
    send('SIGKILL')
    for (let waited = 0; waited < killWait && own(); waited += 100) await system.sleep(100)
    if (own()) throw new Error(`сервер стенда на ${port} (pid ${pid}) не остановился ни по SIGTERM, ни по SIGKILL: записи оставлены, проверьте ps -p ${pid}`)
  }
  dropRecords(port, runs)
  return live.length ? 'stopped' : 'stale'
}

/* --- Замок посева --- */

const lockOwnerAlive = (owner) => Number.isInteger(owner.pid) && typeof owner.started === 'string' && system.started(owner.pid) === owner.started

/**
 * Один посев на PERF_WORK: замок `<name>.lock` создаётся сразу целиком и только если его нет; в нём pid, время запуска
 * процесса и запуск посева. Замок мёртвого хозяина (процесса нет или pid уже у процесса с другим временем запуска)
 * забирается; живого — ошибка. Ответ — снятие замка, которое снимает только свой.
 */
export function takeLock(name, run) {
  const path = resolve(WORK, `${name}.lock`)
  const started = system.started(process.pid)
  if (!started) throw new Error('ps не назвал время запуска этого процесса — замок посева взять нечем')
  const mine = JSON.stringify({ pid: process.pid, started, run })
  const busy = (owner) => new Error(`уже идёт ${name === 'seed-gw' ? 'seed --gw' : 'seed'} из этого PERF_WORK (pid ${owner.pid}, замок ${path}): дождитесь его`)
  for (let attempt = 0; attempt < 3; attempt++) {
    if (createExclusive(path, mine)) return () => { if (readRecord(path)?.run === run) rmSync(path, { force: true }) }
    const owner = readRecord(path)
    if (!owner) continue
    if (lockOwnerAlive(owner)) throw busy(owner)
    // Хозяин мёртв. Его замок уносится переименованием — целиком и одним шагом; если унесли не его (замок за это время
    // взял другой посев), он возвращается на место, а этот посев отказывает.
    const aside = `${path}.${run}.dead`
    try { renameSync(path, aside) } catch (error) { if (error.code === 'ENOENT') continue; throw error }
    const moved = readRecord(aside)
    if (moved?.run !== owner.run || moved?.pid !== owner.pid || moved?.started !== owner.started) {
      try { linkSync(aside, path) } catch { /* замок уже взят снова */ }
      rmSync(aside, { force: true })
      throw busy(moved ?? owner)
    }
    rmSync(aside, { force: true })
  }
  throw new Error(`замок ${path} берут одновременно — повторите посев`)
}

/* --- Набор посева «Целей и кошельков» --- */

// База, профиль API и входы участников — один набор. Набор — поколение seed-gw.gen/<запуск>/; на нынешнее указывает
// ссылка seed-gw.current, а публичные пути (seed-gw.sqlite, gw-profile.json, storage-gw-*.json) — постоянные ссылки
// через неё. Пересев готовит новое поколение целиком и переключает seed-gw.current одним rename: публичные пути
// показывают либо весь прежний набор, либо весь новый — и после ошибки, и после kill -9 посередине.
export const gwSeedDb = resolve(WORK, 'seed-gw.sqlite')
export const gwProfilePath = resolve(WORK, 'gw-profile.json')
export const gwStoragePath = (member, kind) => resolve(WORK, `storage-gw-${member}-${kind}.json`)
export const gwCurrent = resolve(WORK, 'seed-gw.current')
export const gwGenerations = resolve(WORK, 'seed-gw.gen')
export const GW_SET_FILES = [
  gwSeedDb, `${gwSeedDb}-wal`, `${gwSeedDb}-shm`, gwProfilePath,
  ...GW_MEMBERS.flatMap((member) => ['webkit', 'chromium'].map((kind) => gwStoragePath(member.key, kind))),
].map((path) => basename(path))
const GW_REQUIRED = GW_SET_FILES.filter((name) => !/-(wal|shm)$/.test(name))

/** Каталог нынешнего набора, разрешённый один раз: поколение за gw-profile.json (у набора прежнего вида — сам WORK). */
export function gwSetDir() {
  try { return dirname(realpathSync(gwProfilePath)) } catch { return null }
}

/**
 * Нынешний набор целиком: профиль, база и входы — из одного поколения, даже если посередине чтения пересеют. Так его
 * берут up --gw, link, demo и openGwStand.
 */
export function gwSet() {
  const dir = gwSetDir()
  if (!dir) throw new Error('нет посева «Целей и кошельков»: сначала `node client/e2e/perf/stand.mjs seed --gw`')
  const profile = JSON.parse(readFileSync(resolve(dir, basename(gwProfilePath)), 'utf8'))
  return {
    dir, profile,
    db: resolve(dir, basename(gwSeedDb)),
    storage: (member, kind) => resolve(dir, basename(gwStoragePath(member, kind))),
    member: (as) => pickGwMember(profile, as),
  }
}

/**
 * Участник «Дома» по имени или ключу (`--as=Женя`, `--as=zhenya`). Саша — только когда участник не задан вовсе; `--as`
 * без имени (true) или с пустым — ошибка, а не молчаливый Саша.
 */
export function pickGwMember(profile, as) {
  const { members } = profile
  if (as === undefined || as === null) return members[0]
  const name = typeof as === 'string' ? as.trim().toLowerCase() : ''
  if (!name) throw new Error(`участник не назван: --as=Саша или --as=Женя (без --as — ${members[0].name})`)
  const found = members.find((member) => [member.key, member.name.toLowerCase()].includes(name))
  if (!found) throw new Error(`в «Доме» нет участника «${as}»: ${members.map((member) => member.name).join(' или ')}`)
  return found
}
export const readGwProfile = () => gwSet().profile
export const readGwMember = (as) => gwSet().member(as)

/**
 * Стенд «Целей и кошельков», поднятый до последнего seed --gw: его база — копия прежнего посева, и сессии нынешнего
 * профиля в ней не значат ничего. Узнаётся по «Дому» в записи стенда, без запросов к нему.
 */
export const staleGwStand = (stand) => Boolean(stand?.kind === 'gw' && stand.workspaceId !== readGwProfile().workspaceId)
export const staleGwMessage = (port) => `стенд на ${port} поднят до последнего seed --gw, его входы устарели: поднимите его заново (up <rev> --gw --port=${port})`

const currentDir = (fs) => { try { return fs.realpathSync(gwCurrent) } catch { return null } }
/** Поколение, на которое сейчас указывает seed-gw.current (или null). */
export const gwCurrentDir = () => currentDir(nodeFs)

function switchCurrent(fs, dir, tag) {
  const temp = `${gwCurrent}.${tag}.tmp`
  fs.rmSync(temp, { force: true })
  fs.symlinkSync(relative(WORK, dir), temp)
  fs.renameSync(temp, gwCurrent)
}
const throughCurrent = (name) => join(basename(gwCurrent), name)
function linked(fs, name) {
  const path = resolve(WORK, name)
  return fs.lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true && fs.readlinkSync(path) === throughCurrent(name)
}

/**
 * Опубликовать готовое поколение dir. Сначала — весь ли в нём набор. Публичные пути, которые ещё не ссылки через
 * seed-gw.current (набор прежнего вида), становятся ими так, что каждый показывает то же, что и раньше: показанное ими
 * копируется в своё поколение, seed-gw.current указывает на него, и лишь затем пути заменяются ссылками. Последний шаг
 * — переключение seed-gw.current на dir; до него на месте весь прежний набор. Ответ — прежнее поколение: его не удаляют
 * сразу, им ещё может читать up соседа. fs подставляют тесты.
 */
export function publishGwSet(dir, fs = nodeFs) {
  const missing = GW_REQUIRED.filter((name) => !fs.existsSync(resolve(dir, name)))
  if (missing.length) throw new Error(`в ${dir} не весь набор (нет ${missing.join(', ')}): прежний набор оставлен`)
  const tag = basename(dir)
  const unlinked = GW_SET_FILES.filter((name) => !linked(fs, name))
  if (unlinked.length) {
    const shown = GW_SET_FILES.filter((name) => fs.existsSync(resolve(WORK, name)))
    if (shown.length) {
      const kept = resolve(gwGenerations, `kept-${tag}`)
      fs.mkdirSync(`${kept}.tmp`, { recursive: true })
      for (const name of shown) fs.copyFileSync(resolve(WORK, name), resolve(`${kept}.tmp`, name))
      fs.renameSync(`${kept}.tmp`, kept)
      switchCurrent(fs, kept, `kept-${tag}`)
    }
    for (const name of unlinked) {
      const temp = resolve(WORK, `${name}.${tag}.tmp`)
      fs.rmSync(temp, { force: true })
      fs.symlinkSync(throughCurrent(name), temp)
      fs.renameSync(temp, resolve(WORK, name))
    }
  }
  const previous = currentDir(fs)
  switchCurrent(fs, dir, tag)
  return previous
}

/** Под замком посева: убрать поколения, кроме нынешнего и прежнего, и временные файлы прерванных публикаций. */
export function cleanupGwSet(previous) {
  const keep = new Set([gwCurrentDir(), previous].filter(Boolean).map((dir) => basename(dir)))
  for (const name of existsSync(gwGenerations) ? readdirSync(gwGenerations) : []) {
    if (!keep.has(name)) rmSync(resolve(gwGenerations, name), { recursive: true, force: true })
  }
  const prefixes = [basename(gwCurrent), ...GW_SET_FILES].map((name) => `${name}.`)
  for (const name of readdirSync(WORK)) {
    if (name.endsWith('.tmp') && prefixes.some((prefix) => name.startsWith(prefix))) rmSync(resolve(WORK, name), { force: true })
  }
}
