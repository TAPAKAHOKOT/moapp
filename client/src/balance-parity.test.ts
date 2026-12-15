// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { balancePeriod, fallbackBalance, yearPeriod } from './balance'
import { incomeSourcesByMonth, monthPlan, sharedMonth, splitFromMonth, yearSavings } from './money-math'
import { moneyMonths } from './places'
import * as february from './test/fixtures/february-2027'
import type { BalancePeriod } from './balance'
import type { BalanceData, Income, WorkspaceBootstrap } from './types'
import { localDateKey, monthDateRange, shiftDateKey } from './utils'

/*
 * Сверка «Итога»: один и тот же набор записей и курсов считают настоящий маршрут сервера (/analytics/balance) и
 * телефон — по снимку пространства, который отдал тот же сервер. Числа совпадают до копейки: в валюте пространства,
 * в кросс-курсах, на дробных суммах, где другой порядок действий сдвигает округление (13 USD → 1 269,78 RSD), и в
 * валюте без копеек. Сервер поднимается в памяти из его собственной тестовой обвязки. Путь к нему собирается на ходу:
 * проверка типов клиента не должна уходить в код сервера.
 *
 * Даты — от сегодняшнего дня: снимок отдаёт записи за последние двенадцать месяцев, и набор с датами-константами через
 * год выпал бы из него.
 */
type Inject = (options: { method: string; url: string; headers: Record<string, string>; payload?: unknown }) => Promise<{ statusCode: number; body: string; json: () => any }> // eslint-disable-line @typescript-eslint/no-explicit-any
type ServerApp = { inject: Inject; db: any; signCookie: (value: string) => string; close: () => Promise<void> } // eslint-disable-line @typescript-eslint/no-explicit-any

const server = (path: string) => import(/* @vite-ignore */ new URL(`../../server/${path}`, import.meta.url).href)
const TZ = 'Europe/Belgrade'
const today = localDateKey(new Date(), TZ)
const previous = monthDateRange(today, -1)
const before = monthDateRange(today, -2)
const middle = shiftDateKey(previous.from, 14)
const day = (month: { from: string }, number: number) => shiftDateKey(month.from, number - 1)
// Момент по часам Белграда: у границы суток запись должна попасть в свой день и там, и там.
const local = (date: string, time = '12:00') => new Date(`${date}T${time}:00`).toISOString()

// Курсы к евро на каждый день. В середине прошлого месяца курсы меняются, а последний курс фунта — не тот, что был
// в прошлые месяцы: телефон не должен подставить его вместо курса дня.
const quotes = (date: string): Record<string, number> => ({
  EUR: 1,
  RSD: date < middle ? 117.21 : 117.35,
  USD: date < middle ? 1.2 : 1.1785,
  GBP: date < monthDateRange(today).from ? 0.8 : 0.9,
  JPY: 161.42,
})

let app: ServerApp
let config: { appOrigin: string }
let tools: Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const now = new Date().toISOString()

beforeAll(async () => {
  const [testApp, auth, db, tenant, settings, users] = await Promise.all([server('test/test-app.ts'), server('src/auth.ts'), server('src/db.ts'), server('src/tenant-domain.ts'), server('src/settings.ts'), server('src/users.ts')])
  tools = { ...auth, ...db, ...users }
  config = testApp.testConfig()
  app = await testApp.buildTestApp({ config, plugins: [tenant.registerTenantDomainRoutes, settings.registerSettingsRoutes] })
  const first = shiftDateKey(monthDateRange(today, -7).from, -10)
  const insert = app.db.prepare(`INSERT INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at) VALUES (?,'EUR',?,?,?)`)
  app.db.transaction(() => {
    for (let date = first; date <= today; date = shiftDateKey(date, 1)) for (const [quote, rate] of Object.entries(quotes(date))) insert.run(date, quote, rate, now)
    // Дни покрыты: маршрут не пойдёт за курсами в сеть.
    app.db.prepare('INSERT INTO exchange_rate_coverage(from_date,to_date) VALUES (?,?)').run(first, today)
  })()
})
afterAll(async () => { await app?.close() })

async function member(name: string) {
  const user = tools.createUser(app.db, name, now)
  const session = tools.createSession(app.db, config, { userId: user.id })
  const workspaceId = crypto.randomUUID()
  app.db.transaction(() => {
    app.db.prepare('INSERT INTO workspaces(id,name,owner_user_id,version,created_at,updated_at) VALUES (?,?,?,1,?,?)').run(workspaceId, 'Дом', user.id, now, now)
    tools.seedWorkspaceCategories(app.db, workspaceId)
    tools.seedWorkspaceIncomeCategories(app.db, workspaceId, now)
    app.db.prepare('INSERT INTO memberships(workspace_id,user_id,joined_at,added_by_user_id) VALUES (?,?,?,?)').run(workspaceId, user.id, now, null)
  })()
  const headers = { cookie: `${tools.sessionCookieName(config)}=${app.signCookie(session.token)}`, origin: config.appOrigin, 'x-moapp-expected-user-id': user.id, 'x-moapp-expected-session-id': session.id }
  const call = async (method: string, path: string, payload?: unknown) => {
    const answer = await app.inject({ method, url: `/api/workspaces/${workspaceId}${path}`, headers, ...(payload === undefined ? {} : { payload }) })
    if (answer.statusCode >= 300) throw new Error(`${method} ${path}: ${answer.statusCode} ${answer.body}`)
    return answer.statusCode === 204 ? null : answer.json()
  }
  const write = (kind: 'expenses' | 'incomes', amountMinor: number, currency: string, occurredAt: string, categoryId: string) =>
    call('POST', `/${kind}`, { id: crypto.randomUUID(), amountMinor, currency, categoryId, note: null, occurredAt })
  return { workspaceId, call, write }
}

type Member = Awaited<ReturnType<typeof member>>
const snapshot = async (who: Member) => await who.call('GET', `/bootstrap?tz=${encodeURIComponent(TZ)}`) as WorkspaceBootstrap
const routeBalance = async (who: Member, period: BalancePeriod & { sources?: '6'; split?: '1' }, currency: string) =>
  await who.call('GET', `/analytics/balance?${new URLSearchParams({ ...period, currency, tz: TZ })}`) as BalanceData
// Только сервер знает дату исходной котировки. Сводку, суммы и все ряды сравниваем целиком.
async function comparableBalance(who: Member, period: BalancePeriod, currency: string) {
  const { rateDate, ...balance } = await routeBalance(who, period, currency)
  if (rateDate) expect(rateDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  return balance
}
const phoneBalance = (data: WorkspaceBootstrap, period: BalancePeriod, currency: string, incomes = data.incomes ?? []) =>
  fallbackBalance({ expenses: data.expenses, incomes, incomeCategories: data.incomeCategories ?? [], currencies: data.currencies, rates: data.rates }, currency, period, TZ)

it('сверяет месяцы из bootstrap с пересчётом сервера для валюты и акций на каждую дату', async () => {
  const who = await member('Кошельки')
  const { convertMajor } = await server('src/rates.ts')
  // Сессия создана по настоящим часам. Сумма и цена были записаны ещё до окна bootstrap.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2024-02-15T09:40:00+01:00') })
  try {
    const insert = app.db.prepare("INSERT INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at) VALUES (?,'EUR',?,?,?)")
    for (const [date, rsd, usd] of [['2023-02-14', 110, 1.1], ['2023-02-28', 115, 1.25], ['2024-02-12', 120, 1.2]]) {
      insert.run(date, 'RSD', rsd, now)
      insert.run(date, 'USD', usd, now)
    }
    const day = '2021-05-17'
    await who.call('POST', '/places', { name: 'Евро', currency: 'EUR', amountMinor: 30_00, day })
    await who.call('POST', '/places', { name: 'Брокер', kind: 'shares', day,
      positions: [{ id: crypto.randomUUID(), name: 'Фонд', currency: 'USD', shares: 2, price: 50 }] })
    const bootstrap = await snapshot(who)
    const { points, change } = moneyMonths(bootstrap, 'RSD', '2024-02-15').series!
    const total = (date: string) => convertMajor(app, 30, 'EUR', 'RSD', date).amount + convertMajor(app, 100, 'USD', 'RSD', date).amount
    expect(points).toHaveLength(13)
    for (const point of points) expect(point.total).toBeCloseTo(total(point.day), 6)
    expect(change).toBeCloseTo(total('2024-02-15') - total('2023-02-15'), 6)
  } finally {
    vi.useRealTimers()
  }
})

it('сверяет источники всех шести месяцев на записях сквозного примера', async () => {
  const who = await member('Полгода')
  const date = localDateKey(february.now, february.timeZone)
  const period = balancePeriod(date, date)
  for (const row of february.incomes) {
    await who.write('incomes', row.amountMinor, row.currency, row.occurredAt, row.categoryId === 'freelance' ? 'side-job' : row.categoryId)
  }
  // У сессии настоящие часы, у примера — свой календарь. Закрываем запрос курсов для фиксированных дат примера.
  app.db.prepare('INSERT OR IGNORE INTO exchange_rate_coverage(from_date,to_date) VALUES (?,?)').run('2026-08-01', date)
  const data = await snapshot(who)
  const phone = incomeSourcesByMonth({ ...data, incomes: data.incomes ?? [] }, february.currency, date, february.timeZone)
  const response = await routeBalance(who, { ...period, sources: '6' }, february.currency)
  expect(response.complete).toBe(true)
  expect(response.sourcesByMonth).toEqual(phone)
  expect(phone.at(-2)?.sources.map((item) => item.amountMinor)).toEqual([210_000_00, 35_000_00])
})

it('сверяет год на телефоне и /analytics/balance по всем записям сквозного примера', async () => {
  const who = await member('Год')
  const date = localDateKey(february.now, february.timeZone)
  const period = yearPeriod(date)
  // Даты примера независимы от скользящего окна bootstrap. Берём на телефон записи из ответов на запись.
  const incomes = [], expenses = []
  for (const row of february.incomes) {
    incomes.push(await who.write('incomes', row.amountMinor, row.currency, row.occurredAt, row.categoryId === 'freelance' ? 'side-job' : row.categoryId))
  }
  for (const row of february.expenses) {
    expenses.push(await who.write('expenses', row.amountMinor, row.currency, row.occurredAt, 'products'))
  }
  app.db.prepare('INSERT OR IGNORE INTO exchange_rate_coverage(from_date,to_date) VALUES (?,?)').run('2026-01-20', date)
  const data = { ...await snapshot(who), incomes, expenses, goal: february.goal }
  const phone = phoneBalance(data, period, february.currency)
  const response = await routeBalance(who, period, february.currency)
  expect(response.months).toEqual(phone.months)
  const year = yearSavings({ currency: february.currency, timeZone: february.timeZone }, data, date, sharedMonth)
  expect(yearSavings(phone, data, date)).toEqual(year)
  expect(yearSavings(response, data, date)).toEqual(year)
  expect(year).toMatchObject({ totalMinor: 421_000_00, averageMinor: 35_100_00, reached: 7, withGoal: 12 })
})

it('сверяет недели, оплаченные суммы и «можно» по данным телефона и разбивке сервера', async () => {
  const who = await member('Разбивка')
  const date = '2027-03-01'
  const { currency } = february
  const ids = new Map([['rent', 'home'], ['utilities', 'subscriptions'], ['phone', 'other']])
  const expenses = february.expenses.map((item) => ({ ...item, categoryId: ids.get(item.categoryId) ?? item.categoryId }))
  const incomes = february.incomes.map((item) => ({ ...item, categoryId: item.categoryId === 'freelance' ? 'side-job' : item.categoryId }))
  await who.call('PUT', '/goal', { amountMinor: 40_000_00, obligatoryCategoryIds: [...ids.values()], tz: TZ })
  for (const row of expenses) await who.write('expenses', row.amountMinor, currency, row.occurredAt, row.categoryId)
  for (const row of incomes) await who.write('incomes', row.amountMinor, currency, row.occurredAt, row.categoryId)
  app.db.prepare('INSERT OR IGNORE INTO exchange_rate_coverage(from_date,to_date) VALUES (?,?)').run('2025-12-01', date)
  const data = await snapshot(who)
  // Окно bootstrap зависит от настоящих часов сессии. На телефоне фиксируем все записи примера.
  for (const to of ['2027-01-31', '2027-02-28']) {
    const { split } = await routeBalance(who, { ...balancePeriod(to, date), split: '1' }, currency)
    expect(split).toBeDefined()
    const phone = splitFromMonth(monthPlan({ ...data, expenses, incomes }, currency, date, TZ, to))
    const remote = splitFromMonth(monthPlan({ ...data, expenses: [], incomes: [] }, currency, date, TZ, to, split))
    expect(remote).toMatchObject({ paidMinor: 68_700_00, spentMinor: to === '2027-02-28' ? 60_000_00 : 155_300_00 })
    expect(remote).toEqual(phone)
  }
})

it('сверяет факт ниже среднего и оценки по трём и двум месяцам из bootstrap и /analytics/balance', async () => {
  const who = await member('Счета')
  const { currency } = february
  await who.call('PUT', '/goal', { amountMinor: 40_000_00, obligatoryCategoryIds: ['home', 'subscriptions', 'other'], tz: TZ })
  const to = previous.to
  const expense = (back: number, id: string, amount: number, dayOfMonth = 1) =>
    who.write('expenses', amount * 100, currency, local(day(monthDateRange(to, -back), dayOfMonth)), id)
  await who.write('incomes', 210_000_00, currency, local(previous.from), 'salary')
  await expense(1, 'home', 50_000)
  await expense(0, 'home', 40_000)
  await expense(0, 'home', 5_000, 2)
  await expense(7, 'subscriptions', 20_000) // четвёртый месяц с тратами не входит
  await expense(5, 'subscriptions', 12_000)
  await expense(3, 'subscriptions', 12_600)
  await expense(1, 'subscriptions', 12_000)
  await expense(1, 'subscriptions', 301, 2)
  await expense(5, 'other', 6_100)
  await expense(2, 'other', 6_400)
  app.db.prepare('INSERT OR IGNORE INTO exchange_rate_coverage(from_date,to_date) VALUES (?,?)').run(monthDateRange(to, -13).from, today)
  const data = await snapshot(who)
  const { split } = await routeBalance(who, { ...balancePeriod(to, today), split: '1' }, currency)
  expect(split).toBeDefined()
  const phone = splitFromMonth(monthPlan(data, currency, today, TZ, to))
  const remote = splitFromMonth(monthPlan({ ...data, expenses: [], incomes: [] }, currency, today, TZ, to, split))
  // 45 000 факта + 12 350,50 и 6 300 по истории.
  expect(phone).toMatchObject({ paidMinor: 45_000_00, obligatoryMinor: 63_650_50, monthlyMinor: 106_349_50 })
  expect(remote).toEqual(phone)
})

describe('«Итог» on the phone and on the server', () => {
  let home: Member
  beforeAll(async () => {
    home = await member('Саша')
    await home.write('incomes', 11_700_00, 'RSD', local(day(previous, 2)), 'salary')
    await home.write('incomes', 13_00, 'USD', local(day(previous, 3)), 'side-job')
    await home.write('incomes', 100_05, 'EUR', local(day(previous, 20)), 'gifts')
    await home.write('incomes', 250_37, 'GBP', local(day(before, 10)), 'cashback')
    await home.write('incomes', 12_345, 'JPY', local(day(before, 5)), 'other')
    // Полчаса после полуночи по Белграду — уже прошлый месяц, а не позапрошлый.
    await home.write('incomes', 2_00, 'RSD', local(previous.from, '00:30'), 'salary')
    await home.write('expenses', 4_321_99, 'RSD', local(day(previous, 4)), 'products')
    await home.write('expenses', 7_77, 'USD', local(day(previous, 16)), 'products')
    await home.write('expenses', 1, 'EUR', local(day(previous, 17)), 'products')
    await home.write('expenses', 33_33, 'GBP', local(day(before, 11)), 'products')
    await home.write('expenses', 999, 'JPY', local(day(previous, 18)), 'products')
    await home.write('expenses', 1_50, 'USD', local(before.to, '23:50'), 'products')
    // Отменённая банком и удалённая траты не считаются ни там, ни там.
    const voided = await home.write('expenses', 5_000_00, 'RSD', local(day(previous, 6)), 'products')
    app.db.prepare('UPDATE expenses SET voided_at=? WHERE workspace_id=? AND id=?').run(now, home.workspaceId, voided.id)
    const removed = await home.write('expenses', 6_000_00, 'USD', local(day(previous, 7)), 'products')
    await home.call('DELETE', `/expenses/${removed.id}`, { version: removed.version })
  })

  const periods = () => [
    balancePeriod(previous.to, today),
    balancePeriod(day(previous, 17), today),
    { from: day(before, 9), to: day(previous, 17), seriesFrom: before.from },
  ]

  it.each(['RSD', 'EUR', 'USD', 'GBP', 'JPY'])('counts the same totals, months and sources in %s', async (currency) => {
    const data = await snapshot(home)
    for (const period of periods()) {
      const phone = phoneBalance(data, period, currency)
      expect(phone.missingCurrencies).toEqual([])
      expect(phone).toEqual(await comparableBalance(home, period, currency))
      const sources = incomeSourcesByMonth({ ...data, incomes: data.incomes ?? [] }, currency, period.to, TZ)
      const response = await routeBalance(home, { ...period, sources: '6' }, currency)
      expect(response.sourcesByMonth).toEqual(sources)
    }
  })

  it('turns 13 USD into 1 269,78 RSD at 1 EUR = 117,21 RSD = 1,2 USD, like the server', async () => {
    const data = await snapshot(home)
    const period = { from: day(previous, 3), to: day(previous, 3), seriesFrom: day(previous, 3) }
    expect([phoneBalance(data, period, 'RSD').incomeMinor, (await routeBalance(home, period, 'RSD')).incomeMinor]).toEqual([1_269_78, 1_269_78])
  })

  it('does not count a record written after the snapshot by a rate of another day, and counts like the server after a fresh one', async () => {
    const data = await snapshot(home)
    const late = await home.write('incomes', 13_00, 'USD', local(today, '00:05'), 'side-job') as Income
    const period = balancePeriod(today, today)
    // Курса дня этой записи в прошлом снимке нет: телефон её не считает и говорит, что посчитал не всё (с сетью итог
    // считает сервер). Последний курс к её дню не подставляется.
    for (const currency of ['RSD', 'EUR', 'GBP']) expect(phoneBalance(data, period, currency, [late, ...data.incomes ?? []]).missingCurrencies).toEqual(['USD'])
    const fresh = await snapshot(home)
    for (const currency of ['RSD', 'EUR', 'GBP']) expect(phoneBalance(fresh, period, currency)).toEqual(await comparableBalance(home, period, currency))
  })
})

describe('«Итог» in the analytics currency of a member', () => {
  it('finds the day rates of that currency in the snapshot and counts like the server', async () => {
    const flat = await member('Женя')
    await flat.write('incomes', 11_700_00, 'RSD', local(day(previous, 2)), 'salary')
    await flat.write('expenses', 1_170_00, 'RSD', local(day(previous, 5)), 'products')
    await flat.call('PATCH', '/me/settings', { settings: { analyticsCurrency: 'GBP' } })
    const data = await snapshot(flat)
    const tables = Object.values(data.rates.daily ?? {})
    expect(tables.length).toBeGreaterThan(0)
    for (const table of tables) expect(table).toHaveProperty('GBP')
    const period = balancePeriod(previous.to, today)
    const phone = phoneBalance(data, period, 'GBP')
    expect(phone.missingCurrencies).toEqual([])
    expect(phone).toEqual(await comparableBalance(flat, period, 'GBP'))
    // По курсу дня: 11 700 / 117,21 × 0,8 = 79,86 GBP, а не 89,84 по последнему курсу 0,9.
    expect([phone.incomeMinor, phone.expenseMinor]).toEqual([79_86, 7_99])
  })

  it('is incomplete on the phone when the currency was switched after the snapshot, even where the latest rates have different days', async () => {
    const flat = await member('Женя')
    // Курс фунта есть и на завтра, а последний курс динара — сегодняшний: последние даты у валют разные, и последний
    // курс фунта к сегодняшней записи не относится.
    app.db.prepare(`INSERT INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at) VALUES (?,'EUR','GBP',1,?)`).run(shiftDateKey(today, 1), now)
    await flat.write('incomes', 11_700_00, 'RSD', local(today, '00:05'), 'salary')
    // Снимок взят при валюте аналитики RSD: курсов дня фунта в нём нет.
    const data = await snapshot(flat)
    expect(data.rates.date).toBe(today)
    expect(Object.values(data.rates.daily ?? {}).some((table) => 'GBP' in table)).toBe(false)
    const period = balancePeriod(today, today)
    const phone = phoneBalance(data, period, 'GBP')
    expect([phone.incomeMinor, phone.incomeCount, phone.missingCurrencies]).toEqual([0, 1, ['RSD']])
    // Сервер считает по курсу дня записи: 11 700 / 117,35 × 0,9 = 89,73 GBP, а не 99,70 по завтрашнему курсу.
    expect((await routeBalance(flat, period, 'GBP')).incomeMinor).toBe(89_73)
  })
})
