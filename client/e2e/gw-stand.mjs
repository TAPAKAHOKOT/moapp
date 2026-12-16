// Стенд «Целей и кошельков» для e2e этапов: открыть его Сашей или Женей, в светлой или тёмной теме, в WebKit (или
// Chromium) на 430×932 — iPhone 16 Plus, размер макетов, — и отдать страницу.
//   import { openGwStand } from './gw-stand.mjs'
//   const { page, close } = await openGwStand({ port: 4601, as: 'Женя', theme: 'dark' })
//   …
//   await close()
// Стенд поднимает `stand.mjs up <rev> --gw --port=N [--lan]`, адрес берётся из его записи. До браузера — проверка
// (gwStand), что на порту живой свой сервер этого запуска, что это стенд «Целей и кошельков» и что он поднят с
// нынешнего посева; профиль и вход — из одного поколения посева. Сценарий, которому стенд нужен и до openGwStand (свой
// браузер, запросы), проверяет его сам — `const stand = await gwStand(port)` — и отдаёт ту же запись:
// openGwStand({ stand, … }).
// Без --lan вход — из storageState посева (кука на localhost годится любому порту). С --lan у стенда адрес Mac
// в сети: сервер принимает изменения только со своего Origin, а кука localhost туда не идёт, поэтому вход — по свежей
// одноразовой ссылке, как у посева; к стенду с именем Mac (`--lan=<имя Mac>.local`) браузер ходит через прокси стенда
// (perf/common.mjs, standProxy): WebKit Playwright такие имена не открывает. Тема — prefers-color-scheme контекста; тема
// аккаунта, заданная явно, возвращается к «как в системе». Сервис-воркер выключен, как в остальных сценариях.
// setup(context) вызывается до первой загрузки (pinClock и т. п.).
import { existsSync } from 'node:fs'
import { chromium, devices, webkit } from 'playwright'
import { acceptDeviceLink, patchSettings } from './common.mjs'
import { api, gwSet, liveStand, normalizePort, reach, staleGwMessage, standProxy } from './perf/common.mjs'

export const GW_VIEWPORT = { width: 430, height: 932 }

const shownTheme = (page) => page.evaluate(() => document.documentElement.dataset.theme)

/**
 * Стенд «Целей и кошельков» на порту, проверенный до любого браузера и запроса с сессией: записи порта — свой живой
 * сервер, вид — «Цели и кошельки», поднят с нынешнего посева; потом GET /__stand этого запуска по localhost и по адресу
 * стенда (reach). Ответ — запись стенда с портом, адресами в сети, по которым ответил запуск (lan), и набором посева
 * (set): по ней идут адрес страницы, прокси и вход.
 */
export async function gwStand(port) {
  port = normalizePort(port)
  const record = liveStand(port, { kind: 'gw' })
  if (record.kind !== 'gw') throw new Error(`на ${port} стенд замеров, а не «Целей и кошельков»: node client/e2e/perf/stand.mjs up <rev> --gw --port=${port}`)
  const set = gwSet()
  if (record.workspaceId !== set.profile.workspaceId) throw new Error(staleGwMessage(port))
  return { ...await reach(port), port, set }
}

export async function openGwStand({ port = 4600, stand, as, theme = 'light', engine = 'webkit', viewport = GW_VIEWPORT, setup } = {}) {
  stand ??= await gwStand(port)
  port = stand.port
  const member = stand.set.member(as)
  const storage = stand.set.storage(member.key, engine)
  const saved = new URL(stand.origin).hostname === 'localhost' && existsSync(storage)
  const stale = `вход посева не подходит стенду на ${port}: он поднят до последнего seed --gw — поднимите его заново (up … --gw)`
  const route = await standProxy(stand)
  const browser = await (engine === 'chromium' ? chromium : webkit).launch({ proxy: route.proxy }).catch(async (error) => { await route.close(); throw error })
  const close = async () => { await browser.close(); await route.close() }
  try {
    const context = await browser.newContext({
      ...devices['iPhone 16 Plus'], viewport, colorScheme: theme, serviceWorkers: 'block',
      ...(saved ? { storageState: storage } : {}),
    })
    context.setDefaultTimeout(15000)
    context.setDefaultNavigationTimeout(20000)
    if (setup) await setup(context)
    const page = await context.newPage()
    if (saved) await page.goto(stand.origin)
    else {
      const link = await api(port, 'POST', '/api/me/device-links', {}, member).catch((error) => { throw new Error(`${stale} (${error.message})`) })
      await acceptDeviceLink(page, context, null, link.url)
    }
    const screen = await page.waitForSelector('.app-shell .bottom-nav, .empty-state')
    if (await screen.evaluate((node) => node.classList.contains('empty-state'))) throw new Error(stale)
    if (await shownTheme(page) !== theme) {
      await patchSettings(page, { theme: null })
      await page.reload()
      await page.waitForSelector('.app-shell .bottom-nav')
      if (await shownTheme(page) !== theme) throw new Error(`тема не стала ${theme}: data-theme=${await shownTheme(page)}`)
    }
    return { browser, context, page, origin: stand.origin, member: member.name, close }
  } catch (error) {
    await close()
    throw error
  }
}
