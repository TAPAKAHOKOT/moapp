// Сервер стенда: настоящее Fastify-приложение из снимка кода, отдельная SQLite, клиентская сборка из того же снимка,
// без планировщиков и исходящих запросов, с синтетическими курсами по дням. Запускается из stand.mjs:
//   STAND_SRC=<каталог со server/src> STAND_DIST=<сборка клиента> DATABASE_PATH=<файл> PORT=<порт> \
//     node --import tsx server.mjs --port=<порт> --stand-run=<id>
// --port и --stand-run — метки в списке процессов: по ним stand.mjs узнаёт свой сервер (records.mjs, isStandServer).
// Тот же id сервер отдаёт на GET /__stand: так скрипты проверяют, что на порту отвечает именно этот запуск.
import { createServer } from 'node:http'
import { moexFixture } from './moex-iss.mjs'

const run = process.argv.find((arg) => arg.startsWith('--stand-run='))?.slice('--stand-run='.length)
const src = process.env.STAND_SRC
const port = Number(process.env.PORT ?? 4411)
if (!src || !process.env.DATABASE_PATH || !run) throw new Error('нужны STAND_SRC, DATABASE_PATH и --stand-run=<id>: сервер запускает stand.mjs')

process.env.SESSION_SECRET ??= 'moapp-perf-stand-session-secret-000000000000'
process.env.INTEGRATION_ENCRYPTION_KEY ??= 'moapp-perf-stand-integration-key-00000000000'
process.env.APP_ORIGIN ??= `http://localhost:${port}`
process.env.DEVICE_LINK_TTL_MINUTES ??= '10080'
process.env.DEVICE_LINK_RATE_LIMIT_PER_HOUR ??= '1000'
// Курсы — только синтетические, ниже. Иначе первый запрос «Аналитики», у которого конец периода позже последнего
// курса в базе (а курсы записаны по дню UTC, и ночью «сегодня» телефона их обгоняет), тянет настоящие курсы из
// Frankfurter и перезаписывает ими синтетические: итоги «Истории» и графики у свежего стенда меняются посреди прогона,
// а у стенда, который уже сходил в сеть, — нет. Порт 9 на своей машине закрыт: запрос сразу падает, и сервер берёт
// курсы из базы, как без сети.
process.env.FRANKFURTER_URL = 'http://127.0.0.1:9/v2'
process.env.MOEX_ISS_URL = 'http://127.0.0.1:9/iss'

// На стенде и список Frankfurter, и цена монеты в динарах на каждый день — свои.
const coins = [
  ['BTC', 'Bitcoin', (back) => 5_169_660 - Math.min(back, 30) * 12_500 + Math.sin(back * 1.4) * 44_000],
  ['ETH', 'Ethereum', (_, wave) => 288_000 + wave * 17_000],
  ['USDT', 'Tether', (_, wave) => 108.5053 + wave * 1.2],
  ['USDC', 'USD Coin', (_, wave) => 108.48 + wave * 1.3],
  ['SOL', 'Solana', (_, wave) => 15_800 + wave * 2_000],
  ['ADA', 'Cardano', (_, wave) => 60 + wave * 7],
  ['XRP', 'Ripple', (_, wave) => 210 + wave * 12],
  ['DOT', 'Polkadot', (_, wave) => 450 + wave * 35],
]
const standFetch = globalThis.fetch
globalThis.fetch = async (url, options) => {
  if (String(url).startsWith(`${process.env.MOEX_ISS_URL}/`)) return moexFixture(url)
  if (String(url) === `${process.env.FRANKFURTER_URL}/currencies`) {
    return Response.json(coins.map(([iso_code, name]) => ({ iso_code, name, type: 'crypto' })))
  }
  return standFetch(url, options)
}

const { buildApp } = await import(`${src}/server/src/app.ts`)
const { configFromEnv } = await import(`${src}/server/src/config.ts`)
const app = await buildApp(configFromEnv(), { logger: false, scheduler: false, ...(process.env.STAND_DIST ? { staticRoot: process.env.STAND_DIST } : {}) })

// Курсы к евро за ~14 месяцев с плавным колебанием: пересчёт по курсу дня виден, а внешний сервис не нужен.
const insert = app.db.prepare(`INSERT INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at)
  VALUES (?,?,?,?,?) ON CONFLICT(rate_date,base_currency,quote_currency) DO NOTHING`)
app.db.transaction(() => {
  const now = new Date()
  for (let back = 0; back <= 430; back++) {
    const date = new Date(now.getTime() - back * 86_400_000).toISOString().slice(0, 10)
    const wave = Math.sin(back / 17)
    insert.run(date, 'EUR', 'EUR', 1, now.toISOString())
    const rsd = 117.1 + wave * 0.3
    insert.run(date, 'EUR', 'RSD', rsd, now.toISOString())
    insert.run(date, 'EUR', 'USD', 1.08 + wave * 0.02, now.toISOString())
    insert.run(date, 'EUR', 'RUB', 96 + wave * 3, now.toISOString())
    insert.run(date, 'EUR', 'GBP', 0.85 + wave * 0.01, now.toISOString())
    // В базе — монет за евро.
    for (const [code, , price] of coins) insert.run(date, 'EUR', code, rsd / price(back, wave), now.toISOString())
  }
})()

// Каждый адрес — свой http-сервер с одним обработчиком (так Fastify сам слушает несколько адресов): GET /__stand
// отвечает id запуска, всё остальное — приложение.
await app.ready()
const handle = (request, response) => {
  if (request.url !== '/__stand') return app.routing(request, response)
  response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  response.end(JSON.stringify({ run, port, pid: process.pid }))
}
// Оба loopback и (у up --lan, STAND_HOST — через запятую) адреса Mac в сети — каждый отдельно. Чужой сервер на любом
// из них и том же порту не даёт стенду подняться (EADDRINUSE); чужой на всех адресах сразу (0.0.0.0, ::) не
// перехватывает: соединение достаётся тому, кто слушает именно этот адрес. Поэтому, пока процесс жив, запросы на
// localhost — fetch уходит на ::1 или 127.0.0.1 — и переход браузера по ссылке входа попадают только сюда.
const hosts = [...new Set(['127.0.0.1', '::1', ...(process.env.STAND_HOST ? process.env.STAND_HOST.split(',') : [])])]
for (const host of hosts) {
  try {
    await new Promise((done, fail) => {
      const server = createServer(handle)
      server.once('error', fail)
      server.listen({ host, port }, done)
    })
  } catch (error) {
    // Без IPv6 на машине localhost — только 127.0.0.1, и чужому на ::1 сесть некуда.
    if (host === '::1' && ['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(error.code)) continue
    throw error
  }
}
console.log(`stand server ${run} on ${process.env.APP_ORIGIN} (${hosts.join(', ')})`)
// stand.mjs ждёт этого сообщения: все адреса заняты этим процессом. Сервер посева (STAND_TIED=1) живёт, пока жив
// посев: канал к нему закрылся — посев упал или убит, и сервер выходит сам, не оставляя порт и базу занятыми.
if (process.send) {
  if (process.env.STAND_TIED === '1') {
    process.on('disconnect', () => process.exit(0))
    process.send({ listening: port, run })
  } else {
    process.send({ listening: port, run }, () => process.disconnect())
  }
}
