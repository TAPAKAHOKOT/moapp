// Аргументы stand.mjs и порт стенда. Разбор строгий: опечатка во флаге или лишнее «=» иначе молча дали бы не тот порт,
// не того участника или не тот посев. Сценарии замеров (measure.mjs и др.) разбирают свои аргументы прежним parseArgs.

export const DEFAULT_PORT = 4411
// Порты стендов «Целей и кошельков»: 4600 + номер этапа. Замеры живут на 44xx, временные серверы посева — на 4499 и
// 4599.
export const GW_PORTS = { from: 4600, to: 4699 }
export const SEED_PORTS = [4499, 4599]

/** Порт — целое число от 1024 до 65535; строка из цифр ('4600' из env или argv) — то же число. Иначе — ошибка. */
export function normalizePort(value) {
  const port = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : Number.NaN
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`порт — целое число от 1024 до 65535, а не «${value}»`)
  return port
}

// Флаги команд: bare — только без значения (--gw), value — только со значением (--port=4600), maybe — и так и так
// (--lan, --lan=192.168.1.10, --lan=<имя Mac>.local).
const FLAGS = {
  seed: { gw: 'bare', count: 'value' },
  up: { port: 'value', gw: 'bare', reuse: 'bare', lan: 'maybe' },
  down: { port: 'value' },
  link: { port: 'value', as: 'value', gw: 'bare', lan: 'maybe' },
  demo: { port: 'value', gw: 'bare', lan: 'maybe' },
}

export const USAGE = 'команды: seed [--gw] | up <rev|.> [--port=N | --gw --port=46NN] [--reuse] [--lan[=IP|=имя.local]] | down [--port=N] | link [--port=N] [--lan[=IP]] [--as=Женя] | demo [--port=N]'

/**
 * argv stand.mjs (без node и имени скрипта) → { command, rev, flags, port }. Флаг делится по первому «=»; неизвестный,
 * повторённый, --gw/--reuse со значением, --port/--as без значения и пустое значение — ошибка. port — уже число: из
 * --port или 4411; у up --gw — обязательно 4600–4699.
 */
export function parseStandArgs(argv) {
  const [command, ...rest] = argv
  const allowed = FLAGS[command]
  if (!allowed) throw new Error(command ? `нет команды «${command}»` : 'не названа команда')
  const flags = {}
  const positional = []
  for (const arg of rest) {
    if (!arg.startsWith('-')) { positional.push(arg); continue }
    const match = /^--([a-z]+)(?:=(.*))?$/s.exec(arg)
    if (!match) throw new Error(`«${arg}» — не флаг: флаги пишутся --имя или --имя=значение`)
    const [, name, value] = match
    const kind = allowed[name]
    if (!kind) throw new Error(`у ${command} нет флага --${name}; есть ${Object.keys(allowed).map((key) => `--${key}`).join(', ')}`)
    if (name in flags) throw new Error(`--${name} указан дважды`)
    if (value === undefined) {
      if (kind === 'value') throw new Error(`после --${name} нужно значение: --${name}=…`)
      flags[name] = true
    } else {
      if (kind === 'bare') throw new Error(`--${name} пишется без значения, а не «${arg}»`)
      if (value === '') throw new Error(`у ${arg} пустое значение`)
      flags[name] = value
    }
  }
  // Значения — только через «=»: `--as Женя` дал бы «Женя» отдельным словом, а --as без имени — ошибку выше.
  const takes = command === 'up' ? 1 : 0
  if (positional.length > takes) throw new Error(`${command}: лишний аргумент «${positional.slice(takes).join(' ')}» — значения флагов пишутся через «=», например --as=Женя`)
  const [rev] = positional
  if (command === 'up' && !rev) throw new Error('укажите ревизию: up <rev|.>')
  if (flags.count !== undefined) {
    if (flags.gw) throw new Error('--count — для посева замеров: у seed --gw свой план трат')
    if (!/^[1-9]\d*$/.test(flags.count)) throw new Error(`--count — число трат, а не «${flags.count}»`)
    flags.count = Number(flags.count)
  }
  let port = flags.port === undefined ? undefined : normalizePort(flags.port)
  if (command === 'up' && flags.gw) {
    if (port === undefined) throw new Error(`up --gw: укажите порт этапа, --port=46NN (4600 + номер этапа); без него up берёт ${DEFAULT_PORT} — порт стенда замеров`)
    if (port < GW_PORTS.from || port > GW_PORTS.to) throw new Error(`up --gw — только на портах этапов ${GW_PORTS.from}–${GW_PORTS.to}, а не ${port}: 44xx — стенды замеров`)
  }
  port ??= DEFAULT_PORT
  if (command === 'up' && SEED_PORTS.includes(port)) throw new Error(`${port} — порт временного сервера посева, стенду нужен другой`)
  return { command, rev, flags, port }
}
