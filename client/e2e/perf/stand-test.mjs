// Стенд без настоящих процессов и сети: разбор аргументов stand.mjs, порт, «свой ли сервер» по подставленному выводу
// ps, остановка по записям, замок посева, публикация набора «Целей и кошельков» с отказом на каждом шаге и отказ link
// без HTTP при устаревшей записи. Системные вызовы — records.system и globalThis.fetch — подставляются; PERF_WORK —
// временный. Настоящие здесь только прокси стенда на 127.0.0.1 и сценарий gw-places в дочернем node без браузеров:
// он должен отказать на проверке стенда, до первого браузера.
//   node --test client/e2e/perf/stand-test.mjs
// Имя не *.test.mjs: vitest клиента собирает такие файлы и в e2e/.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, beforeEach, test } from 'node:test'

const WORK = fs.mkdtempSync(join(tmpdir(), 'stand-test-'))
process.env.PERF_WORK = WORK
const records = await import('./records.mjs')
const common = await import('./common.mjs')
const { parseStandArgs, normalizePort } = await import('./stand-args.mjs')
const { runDemo } = await import('./gw.mjs')
const { gwStand } = await import('../gw-stand.mjs')

const { system, GW_SET_FILES } = records
const realSystem = { ...system }
const realFetch = globalThis.fetch
const SERVER = join(records.HERE, 'server.mjs')
const serverCommand = (port, run) => `${process.execPath} --import tsx ${SERVER} --port=${port} --stand-run=${run}`

function reset() {
  for (const name of fs.readdirSync(WORK)) fs.rmSync(join(WORK, name), { recursive: true, force: true })
}
beforeEach(reset)
afterEach(() => {
  Object.assign(system, realSystem)
  globalThis.fetch = realFetch
})
after(() => fs.rmSync(WORK, { recursive: true, force: true }))

// Процессы для system: pid → { command, started } (нет записи — процесса нет); сигналы — в signals, реакция — onSignal.
function processes(table, { onSignal = () => {} } = {}) {
  const signals = []
  Object.assign(system, {
    ps: (pid) => table[pid]?.command ?? null,
    started: (pid) => table[pid]?.started ?? null,
    alive: (pid) => Boolean(table[pid]),
    kill: (pid, signal) => { signals.push([pid, signal]); onSignal(pid, signal) },
    sleep: async () => {},
  })
  return signals
}
const write = (name, value) => fs.writeFileSync(join(WORK, name), typeof value === 'string' ? value : JSON.stringify(value))
const exists = (name) => fs.existsSync(join(WORK, name))
// Записи стенда так, как их оставляет up.
function standRecords(port, { pid, run, kind = 'perf', origin = `http://localhost:${port}`, workspaceId } = {}) {
  write(`server-${port}.pid`, { pid, run })
  write(`stand-${port}.json`, { kind, origin, pid, run, rev: 'abc1234', startedAt: new Date().toISOString(), ...(workspaceId ? { workspaceId } : {}) })
}

/* --- Аргументы и порт --- */

test('stand.mjs: команды оркестратора и замеров разбираются как раньше', () => {
  assert.deepEqual(parseStandArgs(['seed', '--gw']), { command: 'seed', rev: undefined, flags: { gw: true }, port: 4411 })
  assert.deepEqual(parseStandArgs(['up', '.', '--gw', '--port=4603', '--lan']), { command: 'up', rev: '.', flags: { gw: true, port: '4603', lan: true }, port: 4603 })
  assert.deepEqual(parseStandArgs(['demo', '--port=4603', '--lan']).port, 4603)
  assert.deepEqual(parseStandArgs(['link', '--port=4603', '--lan', '--as=Женя']).flags, { port: '4603', lan: true, as: 'Женя' })
  assert.deepEqual(parseStandArgs(['down', '--port=4603']).port, 4603)
  assert.deepEqual(parseStandArgs(['up', 'main', '--port=4450', '--reuse', '--lan=192.168.1.10']).flags, { port: '4450', reuse: true, lan: '192.168.1.10' })
  assert.deepEqual(parseStandArgs(['up', 'HEAD~2']).port, 4411)
  assert.deepEqual(parseStandArgs(['seed', '--count=300']).flags, { count: 300 })
  assert.deepEqual(parseStandArgs(['link']).port, 4411)
})

test('stand.mjs: флаг делится по первому «=»; неизвестный, повторённый, пустой и лишнее значение — ошибка', () => {
  const refuses = (argv, pattern) => assert.throws(() => parseStandArgs(argv), pattern, argv.join(' '))
  refuses(['down', '--port=4411=oops'], /порт — целое число/)
  refuses(['link', '--port=4600', '--az=Женя'], /нет флага --az/)
  refuses(['seed', '--gw='], /--gw пишется без значения/)
  refuses(['seed', '--gw=yes'], /--gw пишется без значения/)
  refuses(['up', '.', '--port=4411', '--reuse=1'], /--reuse пишется без значения/)
  refuses(['link', '--as='], /пустое значение/)
  refuses(['link', '--as'], /после --as нужно значение/)
  refuses(['up', '.', '--lan='], /пустое значение/)
  refuses(['down', '--port'], /после --port нужно значение/)
  refuses(['down', '--port=4411', '--port=4412'], /--port указан дважды/)
  refuses(['link', '--gw', '--gw'], /--gw указан дважды/)
  refuses(['link', '--port=4600', 'Женя'], /лишний аргумент «Женя»/)
  refuses(['link', '-p'], /не флаг/)
  refuses(['seed', '--gw', '--count=5'], /--count — для посева замеров/)
  refuses(['seed', '--count=0'], /--count — число трат/)
  refuses(['down', '--as=Женя'], /нет флага --as/)
  refuses(['up'], /укажите ревизию/)
  refuses(['stop'], /нет команды «stop»/)
  refuses([], /не названа команда/)
  // «--as=Саша=Женя» — имя целиком «Саша=Женя»: такого участника нет, ошибку даёт выбор участника, а не молчаливая
  // Саша.
  assert.equal(parseStandArgs(['link', '--as=Саша=Женя']).flags.as, 'Саша=Женя')
  assert.throws(() => records.pickGwMember({ members: [{ key: 'sasha', name: 'Саша' }, { key: 'zhenya', name: 'Женя' }] }, 'Саша=Женя'), /нет участника «Саша=Женя»/)
})

test('stand.mjs: up --gw — только порты этапов 4600–4699; порты посева стенду не отдаются', () => {
  assert.throws(() => parseStandArgs(['up', '.', '--gw']), /укажите порт этапа/)
  assert.throws(() => parseStandArgs(['up', '.', '--gw', '--port=4411']), /только на портах этапов 4600–4699/)
  assert.throws(() => parseStandArgs(['up', '.', '--gw', '--port=4700']), /только на портах этапов/)
  assert.equal(parseStandArgs(['up', '.', '--gw', '--port=4699']).port, 4699)
  assert.throws(() => parseStandArgs(['up', '.', '--port=4599']), /порт временного сервера посева/)
  assert.throws(() => parseStandArgs(['up', '.', '--port=4499']), /порт временного сервера посева/)
})

test('порт: строка из цифр — то же число; остальное — ошибка', () => {
  assert.equal(normalizePort('4600'), 4600)
  assert.equal(normalizePort(4600), 4600)
  for (const bad of ['4600x', '46.5', ' 4600', '', '-4600', 4600.5, 80, 70000, true, null, undefined, Number.NaN]) {
    assert.throws(() => normalizePort(bad), /порт — целое число от 1024 до 65535/, String(bad))
  }
})

test('parseArgs сценариев замеров не изменился', () => {
  assert.deepEqual(common.parseArgs(['webkit', '--throttle=4', '--x=a=b', '--trace']), { positional: ['webkit'], flags: { throttle: '4', x: 'a', trace: true } })
})

/* --- Свой процесс --- */

test('свой сервер — server.mjs с ровно этим запуском и портом в командной строке', () => {
  const run = 'run-own-1'
  const cases = [
    [serverCommand(4600, run), true],
    ['sleep 30', false],
    ['vim client/e2e/perf/server.mjs', false],
    [`tail -f /wt/00/client/e2e/perf/server.mjs --port=4600 --stand-run=${run}x`, false],
    [serverCommand(4600, 'run-of-another-perf-work'), false],
    [serverCommand(4601, run), false],
    [`${process.execPath} --import tsx ${SERVER} --port=4600`, false],
    [`node other.mjs --port=4600 --stand-run=${run}`, false],
    [null, false],
  ]
  for (const [command, own] of cases) {
    processes({ 123: { command } })
    assert.equal(records.isStandServer(123, 4600, run), own, String(command))
  }
  processes({ 123: { command: serverCommand(4600, run) } })
  assert.equal(records.isStandServer(123, '4600', run), true)
  assert.equal(records.isStandServer(123, 4600, undefined), false)
  assert.equal(records.isStandServer(Number.NaN, 4600, run), false)
})

test('down: свой сервер вышел по SIGTERM — записи убраны', async () => {
  const run = 'run-down-1'
  standRecords(4650, { pid: 123, run })
  const table = { 123: { command: serverCommand(4650, run) } }
  const signals = processes(table, { onSignal: (pid) => { delete table[pid] } })
  assert.equal(await records.stopServer(4650), 'stopped')
  assert.deepEqual(signals, [[123, 'SIGTERM']])
  assert.ok(!exists('server-4650.pid') && !exists('stand-4650.json'))
})

test('down: сервер не вышел ни по SIGTERM, ни по SIGKILL — ошибка, записи остаются', async () => {
  const run = 'run-down-2'
  standRecords(4650, { pid: 123, run })
  const signals = processes({ 123: { command: serverCommand(4650, run) } })
  await assert.rejects(records.stopServer(4650), /не остановился ни по SIGTERM, ни по SIGKILL: записи оставлены/)
  assert.deepEqual(signals, [[123, 'SIGTERM'], [123, 'SIGKILL']])
  assert.ok(exists('server-4650.pid') && exists('stand-4650.json'))
})

test('down: pid из записи — чужой процесс; сигнала нет, запись убрана как устаревшая', async () => {
  for (const command of ['sleep 30', 'vim client/e2e/perf/server.mjs', `tail -f /wt/00/${records.SERVER_SCRIPT}`, serverCommand(4650, 'run-of-another-perf-work')]) {
    reset()
    standRecords(4650, { pid: 123, run: 'run-down-3' })
    const signals = processes({ 123: { command } })
    assert.equal(await records.stopServer(4650), 'stale', command)
    assert.deepEqual(signals, [], command)
    assert.ok(!exists('server-4650.pid') && !exists('stand-4650.json'))
  }
})

test('down: проверка повторяется перед SIGKILL — pid, отданный другому процессу, сигнала не получает', async () => {
  const run = 'run-down-4'
  standRecords(4650, { pid: 123, run })
  const table = { 123: { command: serverCommand(4650, run) } }
  const signals = processes(table, { onSignal: () => { table[123] = { command: 'sleep 100' } } })
  assert.equal(await records.stopServer(4650), 'stopped')
  assert.deepEqual(signals, [[123, 'SIGTERM']])
})

test('down: запись прежнего вида без запуска — без сигналов; живой сервер — как остановить вручную', async () => {
  write('server-4650.pid', '123')
  write('stand-4650.json', { kind: 'gw', origin: 'http://localhost:4650', pid: 123, rev: 'abc', workspaceId: 'w' })
  const signals = processes({ 123: { command: `${process.execPath} --import tsx ${SERVER} --port=4650` } })
  await assert.rejects(records.stopServer(4650), /прежней версией stand\.mjs.*ps -p 123 -o command=.*kill 123/s)
  assert.deepEqual(signals, [])
  assert.ok(exists('server-4650.pid') && exists('stand-4650.json'))
  // Процесса уже нет — запись просто устарела.
  processes({})
  assert.equal(await records.stopServer(4650), 'stale')
  assert.ok(!exists('server-4650.pid') && !exists('stand-4650.json'))
  assert.equal(await records.stopServer(4650), 'none')
})

/* --- Замок посева --- */

test('второй одновременный посев отказывает; замок мёртвого хозяина забирается', () => {
  const lock = join(WORK, 'seed-gw.lock')
  processes({ [process.pid]: { command: 'node stand.mjs seed --gw', started: 'Sun Dec 13 10:00:00 2026' } })
  const release = records.takeLock('seed-gw', 'run-a')
  assert.throws(() => records.takeLock('seed-gw', 'run-b'), /уже идёт seed --gw/)
  release()
  // Другой процесс-посев жив (то же время запуска) — отказ, его замок цел.
  const owner = { pid: 4242, started: 'Sun Dec 13 09:00:00 2026', run: 'run-x' }
  fs.writeFileSync(lock, JSON.stringify(owner))
  processes({ [process.pid]: { started: 'Sun Dec 13 10:00:00 2026' }, 4242: { command: 'node stand.mjs seed --gw', started: owner.started } })
  assert.throws(() => records.takeLock('seed-gw', 'run-c'), /уже идёт seed --gw из этого PERF_WORK \(pid 4242/)
  assert.deepEqual(JSON.parse(fs.readFileSync(lock, 'utf8')), owner)
  // pid хозяина теперь у другого процесса (время запуска другое) — хозяин мёртв, замок забирается.
  processes({ [process.pid]: { started: 'Sun Dec 13 10:00:00 2026' }, 4242: { command: 'sleep 30', started: 'Sun Dec 13 11:00:00 2026' } })
  const releaseD = records.takeLock('seed-gw', 'run-d')
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).run, 'run-d')
  releaseD()
  assert.ok(!fs.existsSync(lock))
  // Процесса хозяина нет вовсе — тоже забирается; снятие замка снимает только свой.
  fs.writeFileSync(lock, JSON.stringify(owner))
  processes({ [process.pid]: { started: 'Sun Dec 13 10:00:00 2026' } })
  const releaseE = records.takeLock('seed-gw', 'run-e')
  fs.writeFileSync(lock, JSON.stringify({ ...owner, run: 'run-f' }))
  releaseE()
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).run, 'run-f')
  // Замки посевов замеров и «Целей и кошельков» — разные.
  assert.doesNotThrow(() => records.takeLock('seed', 'run-g')())
})

/* --- Набор посева «Целей и кошельков» --- */

const MEMBERS = [{ key: 'sasha', name: 'Саша', userId: 'u1', sessionId: 's1', cookie: 'moapp_session=a' }, { key: 'zhenya', name: 'Женя', userId: 'u2', sessionId: 's2', cookie: 'moapp_session=b' }]
const profileOf = (label) => JSON.stringify({ workspaceId: `ws-${label}`, workspace: 'Дом', seededOn: '2026-12-13', members: MEMBERS })
const contentOf = (name, label) => (name === 'gw-profile.json' ? profileOf(label) : `${label}:${name}`)
function fillSet(dir, label, { journal = true } = {}) {
  fs.mkdirSync(dir, { recursive: true })
  for (const name of GW_SET_FILES) if (journal || !/-(wal|shm)$/.test(name)) fs.writeFileSync(join(dir, name), contentOf(name, label))
  return dir
}
const generation = (label, options) => fillSet(join(WORK, 'seed-gw.gen', label), label, options)
// Что показывают публичные пути: метка набора у каждого существующего файла.
function shownLabels() {
  return GW_SET_FILES.filter(exists).map((name) => {
    const text = fs.readFileSync(join(WORK, name), 'utf8')
    return name === 'gw-profile.json' ? JSON.parse(text).workspaceId.slice(3) : text.split(':')[0]
  })
}
const wholeSet = (label, journal = true) => assert.deepEqual(shownLabels(), Array((journal ? 8 : 6)).fill(label))
// fs, который отказывает (EACCES) на n-м изменяющем вызове. Отказ на шаге n оставляет то же, что kill -9 перед шагом n:
// у публикации нет отката — каждое промежуточное состояние и так показывает прежний набор.
const MUTATING = new Set(['mkdirSync', 'copyFileSync', 'renameSync', 'symlinkSync', 'rmSync', 'writeFileSync', 'linkSync', 'unlinkSync'])
function failingFs(failAt) {
  let calls = 0
  return new Proxy(fs, {
    get(target, name) {
      if (!MUTATING.has(name)) return target[name]
      return (...args) => {
        if (++calls === failAt) throw Object.assign(new Error(`EACCES: ${name} (шаг ${calls})`), { code: 'EACCES' })
        return target[name](...args)
      }
    },
  })
}

const STARTS = {
  // набор опубликован этим кодом: публичные пути — ссылки через seed-gw.current
  published: () => records.publishGwSet(generation('old')),
  // набор прежнего вида: публичные пути — обычные файлы (круг 1), без seed-gw.current
  legacy: () => { for (const name of GW_SET_FILES) write(name, contentOf(name, 'old')) },
  // опубликован, а потом прежняя версия скрипта положила поверх обычные файлы
  overwritten: () => {
    records.publishGwSet(generation('older'))
    for (const name of GW_SET_FILES) { fs.rmSync(join(WORK, name)); write(name, contentOf(name, 'old')) }
  },
}

for (const [start, prepare] of Object.entries(STARTS)) {
  test(`публикация (${start}): отказ на любом шаге оставляет весь прежний набор, без отказа — весь новый`, () => {
    let steps = 0
    for (let failAt = 1; ; failAt++) {
      reset()
      prepare()
      wholeSet('old')
      const dir = generation('new', { journal: false })
      let error = null
      try { records.publishGwSet(dir, failingFs(failAt)) } catch (caught) { error = caught }
      if (!error) {
        wholeSet('new', false)
        assert.equal(records.gwSet().profile.workspaceId, 'ws-new')
        steps = failAt - 1
        break
      }
      assert.match(error.message, /EACCES/)
      wholeSet('old')
      assert.equal(records.gwSet().profile.workspaceId, 'ws-old')
    }
    assert.ok(steps >= 3, `шагов публикации: ${steps}`)
  })
}

test('публикация: неполный набор не трогает прежний', () => {
  STARTS.published()
  const dir = generation('new')
  fs.rmSync(join(dir, 'storage-gw-zhenya-chromium.json'))
  let calls = 0
  const counting = new Proxy(fs, { get: (target, name) => (MUTATING.has(name) ? (...args) => { calls++; return target[name](...args) } : target[name]) })
  assert.throws(() => records.publishGwSet(dir, counting), /не весь набор \(нет storage-gw-zhenya-chromium\.json\)/)
  assert.equal(calls, 0)
  wholeSet('old')
})

test('набор читается из одного поколения; уборка оставляет нынешнее и прежнее', () => {
  const first = records.publishGwSet(generation('a'))
  assert.equal(first, null)
  const previousA = records.publishGwSet(generation('b'))
  const set = records.gwSet()
  assert.equal(set.profile.workspaceId, 'ws-b')
  assert.equal(fs.readFileSync(set.storage('zhenya', 'webkit'), 'utf8'), 'b:storage-gw-zhenya-webkit.json')
  assert.equal(fs.readFileSync(set.db, 'utf8'), 'b:seed-gw.sqlite')
  assert.equal(set.member('Женя').key, 'zhenya')
  // Пересев после того, как набор взят: взятый набор читается целиком из своего поколения.
  const previousB = records.publishGwSet(generation('c'))
  assert.equal(fs.readFileSync(set.db, 'utf8'), 'b:seed-gw.sqlite')
  assert.equal(records.gwSet().profile.workspaceId, 'ws-c')
  fs.writeFileSync(join(WORK, 'seed-gw.current.zzz.tmp'), '')
  records.cleanupGwSet(previousB)
  assert.deepEqual(fs.readdirSync(join(WORK, 'seed-gw.gen')).sort(), ['b', 'c'])
  assert.ok(!exists('seed-gw.current.zzz.tmp'))
  assert.match(previousA, /a$/)
})

/* --- Запросы только своему серверу --- */

function spyFetch(answer = () => { throw new Error('сети в тесте нет') }) {
  const calls = []
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method ?? 'GET', headers: options.headers ?? {} })
    return answer(String(url), options)
  }
  return calls
}
const json = (value) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })

test('устаревшая запись: link, request и demo отказывают до любого HTTP', async () => {
  records.publishGwSet(generation('now'))
  const calls = spyFetch()
  const run = 'run-stale-1'
  standRecords(4660, { pid: 321, run, kind: 'gw', workspaceId: 'ws-now' })
  // сервер записи не работает
  processes({})
  await assert.rejects(common.deviceLink(4660, {}), /запись стенда на 4660 устарела: сервер \(pid 321\) не работает/)
  await assert.rejects(common.deviceLink('4660', { as: 'Женя' }), /устарела/)
  await assert.rejects(common.request(4660, 'GET', '/api/session'), /устарела/)
  await assert.rejects(runDemo(4660), /устарела/)
  // pid записи у другого процесса
  processes({ 321: { command: 'sleep 30' } })
  await assert.rejects(common.deviceLink(4660, { as: 'Женя' }), /pid 321 — уже не сервер этого запуска/)
  await assert.rejects(common.api(4660, 'POST', '/api/me/device-links', {}), /устарела/)
  // запись прежнего вида без запуска
  write('server-4660.pid', '321')
  processes({ 321: { command: `${process.execPath} --import tsx ${SERVER} --port=4660` } })
  await assert.rejects(common.deviceLink(4660, {}), /прежней версией stand\.mjs/)
  // записей нет вовсе
  reset()
  await assert.rejects(common.deviceLink(4660, {}), /на 4660 нет стенда/)
  assert.deepEqual(calls, [])
})

test('стенд поднят до последнего seed --gw: link и demo (и без частей) отказывают без HTTP', async () => {
  records.publishGwSet(generation('now'))
  const calls = spyFetch()
  const run = 'run-stale-2'
  standRecords(4661, { pid: 322, run, kind: 'gw', workspaceId: 'ws-before' })
  processes({ 322: { command: serverCommand(4661, run) } })
  await assert.rejects(common.deviceLink(4661, { as: 'Женя' }), /поднят до последнего seed --gw/)
  await assert.rejects(runDemo(4661), /поднят до последнего seed --gw/)
  assert.deepEqual(calls, [])
})

test('живой свой стенд: сначала GET /__stand этого запуска, потом запрос; порт строкой — тот же стенд', async () => {
  records.publishGwSet(generation('now'))
  const run = 'run-live-1'
  standRecords(4662, { pid: 323, run, kind: 'gw', workspaceId: 'ws-now' })
  processes({ 323: { command: serverCommand(4662, run) } })
  const calls = spyFetch((url) => (url.endsWith('/__stand') ? json({ run }) : json({ url: 'http://localhost:4662/#/device/token' })))
  assert.deepEqual(common.readStand('4662'), common.readStand(4662))
  const { url } = await common.deviceLink('4662', { as: 'Женя' })
  assert.equal(url, 'http://localhost:4662/#/device/token')
  assert.deepEqual(calls.map((call) => `${call.method} ${call.url}`), ['GET http://localhost:4662/__stand', 'POST http://localhost:4662/api/me/device-links'])
  assert.equal(calls[1].headers.cookie, 'moapp_session=b')
  assert.equal(calls[1].headers.origin, 'http://localhost:4662')
})

test('на порту отвечает другой запуск или не стенд — запрос с сессией не уходит', async () => {
  records.publishGwSet(generation('now'))
  for (const [port, answer] of [[4663, () => json({ run: 'someone-else' })], [4664, () => new Response('<!doctype html>')]]) {
    const run = `run-foreign-${port}`
    standRecords(port, { pid: 324, run, kind: 'gw', workspaceId: 'ws-now' })
    processes({ 324: { command: serverCommand(port, run) } })
    const calls = spyFetch(answer)
    await assert.rejects(common.deviceLink(port, {}), /чужой сервер — к нему не обращаемся/)
    assert.deepEqual(calls.map((call) => call.url), [`http://localhost:${port}/__stand`])
  }
})

test('стенд с --lan: запуск подтверждается и по localhost, и по адресу стенда', async () => {
  records.publishGwSet(generation('now'))
  const run = 'run-lan-1'
  const origin = 'http://192.0.2.10:4665'
  standRecords(4665, { pid: 325, run, kind: 'gw', origin, workspaceId: 'ws-now' })
  processes({ 325: { command: serverCommand(4665, run) } })
  const calls = spyFetch((url) => (url.endsWith('/__stand') ? json({ run }) : json({ url: `${origin}/#/device/token` })))
  await common.deviceLink(4665, {})
  assert.deepEqual(calls.map((call) => `${call.method} ${call.url}`), [
    'GET http://localhost:4665/__stand', `GET ${origin}/__stand`, 'POST http://localhost:4665/api/me/device-links',
  ])
  assert.equal(calls[2].headers.origin, origin)
})

/* --- Стенд с --lan по имени Mac --- */

// Имя Mac в сети резолвится во все его адреса, loopback тоже; имя здесь выдуманное, адреса — из документации (RFC 5737).
const NAME = 'stand-mac.local'
const MAC_ADDRESSES = [
  { address: '::1', family: 6 }, { address: 'fe80::1', family: 6 }, { address: '127.0.0.1', family: 4 },
  { address: '192.0.2.10', family: 4 }, { address: 'fe80::49:7e87:90fd:5efd', family: 6 },
]
function resolves(table) {
  const asked = []
  system.lookup = async (host) => {
    asked.push(host)
    if (!table[host]) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' })
    return table[host]
  }
  return asked
}

test('up --lan=<имя>.local: стенд слушает только IPv4 имени в сети, адрес — с именем', async () => {
  const asked = resolves({ [NAME]: MAC_ADDRESSES, 'Stand-Mac.local': MAC_ADDRESSES, 'two-nets.local': [...MAC_ADDRESSES, { address: '198.51.100.7', family: 4 }, { address: '192.0.2.10', family: 4 }] })
  // Loopback имени (::1, 127.0.0.1) стенд уже слушает: второй раз его не занять (EADDRINUSE). Link-local IPv6 — тоже мимо.
  assert.deepEqual(await common.lanStand(NAME, 4608), { hosts: ['192.0.2.10'], origin: `http://${NAME}:4608` })
  // Имя от scutil бывает с заглавными, а браузер шлёт Origin строчными — и сервер сверяет с ним: адрес — строчными.
  assert.deepEqual(await common.lanStand('Stand-Mac.local', 4608), { hosts: ['192.0.2.10'], origin: 'http://stand-mac.local:4608' })
  assert.deepEqual(await common.lanStand('two-nets.local', '4608'), { hosts: ['192.0.2.10', '198.51.100.7'], origin: 'http://two-nets.local:4608' })
  // IP и --lan без значения — как раньше, без резолвера.
  assert.deepEqual(await common.lanStand('192.0.2.20', 4608), { hosts: ['192.0.2.20'], origin: 'http://192.0.2.20:4608' })
  system.interfaces = () => ({ lo0: [{ family: 'IPv4', address: '127.0.0.1', internal: true }], en0: [{ family: 'IPv6', address: 'fe80::2', internal: false }, { family: 'IPv4', address: '192.0.2.30', internal: false }] })
  assert.deepEqual(await common.lanStand(true, 4608), { hosts: ['192.0.2.30'], origin: 'http://192.0.2.30:4608' })
  assert.deepEqual(asked, [NAME, 'Stand-Mac.local', 'two-nets.local'])
})

test('up --lan=<имя>.local: имя без адреса в сети или без ответа резолвера — ошибка до запуска сервера', async () => {
  resolves({ 'only-loopback.local': MAC_ADDRESSES.filter((item) => item.address === '::1' || item.address.startsWith('127.') || item.address.startsWith('fe80')) })
  await assert.rejects(common.lanStand('only-loopback.local', 4608), /only-loopback\.local не ведёт ни на один адрес IPv4 в сети, кроме loopback/)
  await assert.rejects(common.lanStand('nowhere.local', 4608), /ENOTFOUND nowhere\.local/)
})

test('стенд с --lan по имени: запуск подтверждается по localhost и по IPv4 имени, ссылка и запросы — с именем', async () => {
  records.publishGwSet(generation('now'))
  resolves({ [NAME]: MAC_ADDRESSES })
  const run = 'run-lan-name-1'
  const origin = `http://${NAME}:4666`
  standRecords(4666, { pid: 326, run, kind: 'gw', origin, workspaceId: 'ws-now' })
  processes({ 326: { command: serverCommand(4666, run) } })
  const calls = spyFetch((url) => (url.endsWith('/__stand') ? json({ run }) : json({ url: `${origin}/#/device/token` })))
  const { url } = await common.deviceLink(4666, {})
  assert.equal(url, `${origin}/#/device/token`)
  assert.deepEqual(calls.map((call) => `${call.method} ${call.url}`), [
    'GET http://localhost:4666/__stand', 'GET http://192.0.2.10:4666/__stand', 'POST http://localhost:4666/api/me/device-links',
  ])
  assert.equal(calls[2].headers.origin, origin)
})

test('стенд с --lan по имени: чужой сервер на IPv4 имени — стенд не свой, запросов к нему нет', async () => {
  resolves({ [NAME]: MAC_ADDRESSES })
  const calls = spyFetch((url) => json({ run: url.startsWith('http://localhost') ? 'run-mine' : 'run-other' }))
  await assert.rejects(common.confirmRun(4667, 'run-mine', `http://${NAME}:4667`), /по http:\/\/192\.0\.2\.10:4667 отвечает другой запуск стенда \(run-other\)/)
  assert.deepEqual(calls.map((call) => call.url), ['http://localhost:4667/__stand', 'http://192.0.2.10:4667/__stand'])
})

// Запрос через прокси стенда, как его шлёт браузер: адрес целиком в строке запроса.
const viaProxy = (proxy, url) => new Promise((done, fail) => {
  const { hostname, port } = new URL(proxy.server)
  const asking = httpRequest({ host: hostname, port, path: url, headers: { host: new URL(url).host } }, (answer) => {
    let body = ''
    answer.on('data', (chunk) => { body += chunk })
    answer.on('end', () => done({ status: answer.statusCode, body }))
  })
  asking.on('error', fail)
  asking.end()
})

test('прокси стенда для браузера: только у стенда с именем, только проверенного и только на адрес стенда', async () => {
  const asked = resolves({ [NAME]: MAC_ADDRESSES })
  for (const stand of [{ origin: 'http://localhost:4608', lan: [] }, { origin: 'http://192.0.2.10:4608', lan: ['192.0.2.10'] }]) {
    const none = await common.standProxy(stand)
    assert.equal(none.proxy, undefined, stand.origin)
    await none.close()
  }
  // Запись без адресов, по которым ответил запуск, — не проверенный стенд: прокси к нему нет.
  await assert.rejects(common.standProxy({ origin: `http://${NAME}:4608` }), /стенд http:\/\/stand-mac\.local:4608 не проверен/)
  const { proxy, close, address } = await common.standProxy({ origin: `http://${NAME}:4608`, lan: ['192.0.2.10'] })
  try {
    assert.equal(new URL(proxy.server).hostname, '127.0.0.1')
    assert.equal(address, '192.0.2.10')
    // Чужой адрес прокси не пускает дальше — отвечает сам, никуда не ходя.
    assert.deepEqual(await viaProxy(proxy, 'http://elsewhere.local:4608/api/session'), { status: 403, body: `прокси стенда ходит только на http://${NAME}:4608` })
  } finally {
    await close()
  }
  assert.deepEqual(asked, [])
})

// Ревью круга 5, замечание 11: имя Mac могло с проверки начать вести на другой адрес (смена сети, чужая машина с тем же
// именем). Прокси шлёт туда, где ответил проверенный запуск, и имя заново не резолвит.
test('прокси стенда идёт на адрес, прошедший проверку запуска: имя заново не резолвится', async () => {
  records.publishGwSet(generation('now'))
  resolves({ [NAME]: MAC_ADDRESSES })
  const run = 'run-proxy-1'
  standRecords(4668, { pid: 327, run, kind: 'gw', origin: `http://${NAME}:4668`, workspaceId: 'ws-now' })
  processes({ 327: { command: serverCommand(4668, run) } })
  const calls = spyFetch((url) => json({ run: url.includes('/__stand') ? run : null }))
  const stand = await common.reach(4668)
  assert.deepEqual(stand.lan, ['192.0.2.10'])
  assert.deepEqual(calls.map((call) => call.url), ['http://localhost:4668/__stand', 'http://192.0.2.10:4668/__stand'])
  // Имя теперь ведёт на другой адрес: прокси о нём не спрашивает.
  const asked = resolves({ [NAME]: [{ address: '198.51.100.7', family: 4 }] })
  const route = await common.standProxy(stand)
  await route.close()
  assert.equal(route.address, '192.0.2.10')
  // Повторная проверка того же запуска по HTTP не идёт и адресов не меняет.
  assert.deepEqual((await common.reach(4668)).lan, ['192.0.2.10'])
  assert.equal(calls.length, 2)
  assert.deepEqual(asked, [])

  // Запрос через прокси приходит на проверенный адрес — здесь сервер на 127.0.0.1 — с именем в Host, а резолвер молчит.
  resolves({})
  const seen = []
  const server = createServer((incoming, outgoing) => {
    seen.push(`${incoming.method} ${incoming.headers.host} ${incoming.url}`)
    outgoing.end(JSON.stringify({ run: 'run-forward' }))
  })
  await new Promise((done) => server.listen({ host: '127.0.0.1', port: 0 }, done))
  const port = server.address().port
  const local = await common.standProxy({ origin: `http://${NAME}:${port}`, lan: ['127.0.0.1'] })
  try {
    assert.deepEqual(await viaProxy(local.proxy, `http://${NAME}:${port}/__stand?probe=1`), { status: 200, body: JSON.stringify({ run: 'run-forward' }) })
    assert.deepEqual(seen, [`GET ${NAME}:${port} /__stand?probe=1`])
  } finally {
    await local.close()
    await new Promise((done) => server.close(done))
  }
})

// Ревью круга 5, замечание 12: стенд «Целей и кошельков» проверяется одной функцией до любого браузера.
test('gwStand: стенд замеров, устаревший и поднятый до последнего seed --gw — отказ до любого HTTP; свой — одна проверенная запись', async () => {
  records.publishGwSet(generation('now'))
  const silent = spyFetch()
  standRecords(4669, { pid: 328, run: 'run-perf', kind: 'perf' })
  standRecords(4670, { pid: 329, run: 'run-gone', kind: 'gw', workspaceId: 'ws-now' })
  standRecords(4671, { pid: 330, run: 'run-before', kind: 'gw', workspaceId: 'ws-before' })
  processes({ 328: { command: serverCommand(4669, 'run-perf') }, 330: { command: serverCommand(4671, 'run-before') } })
  await assert.rejects(gwStand(4669), /на 4669 стенд замеров, а не «Целей и кошельков»/)
  await assert.rejects(gwStand(4670), /запись стенда на 4670 устарела: сервер \(pid 329\) не работает/)
  await assert.rejects(gwStand(4671), /поднят до последнего seed --gw/)
  await assert.rejects(gwStand(4699), /на 4699 нет стенда/)
  assert.deepEqual(silent, [])

  resolves({ [NAME]: MAC_ADDRESSES })
  const run = 'run-gw-1'
  standRecords(4672, { pid: 331, run, kind: 'gw', origin: `http://${NAME}:4672`, workspaceId: 'ws-now' })
  processes({ 331: { command: serverCommand(4672, run) } })
  const calls = spyFetch(() => json({ run }))
  const stand = await gwStand('4672')
  assert.deepEqual(
    { port: stand.port, origin: stand.origin, lan: stand.lan, workspaceId: stand.workspaceId, set: stand.set.profile.workspaceId },
    { port: 4672, origin: `http://${NAME}:4672`, lan: ['192.0.2.10'], workspaceId: 'ws-now', set: 'ws-now' },
  )
  assert.deepEqual(calls.map((call) => call.url), ['http://localhost:4672/__stand', 'http://192.0.2.10:4672/__stand'])
})

// Ревью круга 5, замечание 12: сценарий не заводит своё пространство и не запускает ни одного браузера, гостевого тоже,
// на стенде, который не прошёл проверку. Сервер стенда здесь — пустой процесс с той же командной строкой.
test('gw-places.mjs проверяет стенд до первого браузера, гостевого тоже: устаревший, замеров или до последнего посева — выход без браузера', async () => {
  records.publishGwSet(generation('now'))
  const sleeper = (port, run) => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', SERVER, `--port=${port}`, `--stand-run=${run}`], { stdio: 'ignore' })
  const perf = sleeper(4674, 'run-perf-places')
  const before = sleeper(4675, 'run-before-places')
  const noBrowsers = fs.mkdtempSync(join(tmpdir(), 'stand-test-browsers-'))
  try {
    // Процесса с таким pid не бывает (на macOS pid меньше 100 000); браузеров в пустой папке нет — запуск упал бы иначе.
    standRecords(4673, { pid: 4_194_304, run: 'run-gone-places', kind: 'gw', workspaceId: 'ws-now' })
    standRecords(4674, { pid: perf.pid, run: 'run-perf-places', kind: 'perf' })
    standRecords(4675, { pid: before.pid, run: 'run-before-places', kind: 'gw', workspaceId: 'ws-before' })
    for (const [port, refusal] of [
      [4674, /на 4674 стенд замеров, а не «Целей и кошельков»/],
      [4675, /поднят до последнего seed --gw/],
      [4673, /запись стенда на 4673 устарела: сервер \(pid 4194304\) не работает; к порту не обращаемся/],
    ]) {
      const result = spawnSync(process.execPath, [join(records.HERE, '..', 'gw-places.mjs'), `--port=${port}`], {
        env: { ...process.env, PERF_WORK: WORK, PLAYWRIGHT_BROWSERS_PATH: noBrowsers }, encoding: 'utf8', timeout: 60_000,
      })
      assert.equal(result.status, 1, result.stderr)
      assert.match(result.stderr, refusal)
      assert.doesNotMatch(result.stderr, /Executable doesn't exist|browserType\.launch/)
      assert.equal(result.stdout, '')
    }
  } finally {
    perf.kill()
    before.kill()
    fs.rmSync(noBrowsers, { recursive: true, force: true })
  }
})
