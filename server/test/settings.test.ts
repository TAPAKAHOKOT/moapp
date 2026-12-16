import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { cleanupExpiredAccessRows } from "../src/access/index.js";
import { createSession, sessionCookieName } from "../src/auth.js";
import { registerSettingsRoutes } from "../src/settings.js";
import { registerTenantDomainRoutes } from "../src/tenant-domain.js";
import { createUser } from "../src/users.js";
import { reorderBlocks, screenBlocks, toBlockLayout } from "./old-app-blocks.js";
import { buildTestApp, testConfig } from "./test-app.js";

const config = testConfig();
const app = await buildTestApp({ config, plugins: [registerTenantDomainRoutes, registerSettingsRoutes] });
after(async () => app.close());

type Device = { userId: string; headers: Record<string, string> };

/* Ещё одна сессия того же человека — как второй телефон. Сессия живёт от реального времени, см. tags.test.ts. */
function device(userId: string): Device {
  const session = createSession(app.db, config, { userId });
  return { userId, headers: {
    cookie: `${sessionCookieName(config)}=${app.signCookie(session.token)}`,
    origin: config.appOrigin,
    "x-moapp-expected-user-id": userId,
    "x-moapp-expected-session-id": session.id
  } };
}

function person(displayName: string): Device {
  return device(createUser(app.db, displayName).id);
}

function workspaceOf(owner: Device, ...members: Device[]): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  app.db.transaction(() => {
    app.db.prepare("INSERT INTO workspaces(id,name,owner_user_id,version,created_at,updated_at) VALUES (?,?,?,1,?,?)").run(id, "Дом", owner.userId, now, now);
    for (const who of [owner, ...members]) app.db.prepare("INSERT INTO memberships(workspace_id,user_id,joined_at,added_by_user_id) VALUES (?,?,?,NULL)").run(id, who.userId, now);
  })();
  return id;
}

const session = (who: Device) => app.inject({ method: "GET", url: "/api/session", headers: { cookie: who.headers.cookie! } });
const bootstrap = (who: Device, workspaceId: string) => app.inject({ method: "GET", url: `/api/workspaces/${workspaceId}/bootstrap`, headers: who.headers });
const saveAccount = (who: Device, settings: unknown, headers: Record<string, string> = who.headers) =>
  app.inject({ method: "PATCH", url: "/api/me/settings", headers, payload: { settings } });
const saveMember = (who: Device, workspaceId: string, settings: unknown) =>
  app.inject({ method: "PATCH", url: `/api/workspaces/${workspaceId}/me/settings`, headers: who.headers, payload: { settings } });

test("a new profile has no settings, and the theme it picks follows it to another device", async () => {
  const phone = person("Аня");
  assert.deepEqual((await session(phone)).json().settings, {});

  const saved = await saveAccount(phone, { theme: "dark" });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(saved.json(), { settings: { theme: "dark" } });

  const laptop = device(phone.userId);
  assert.deepEqual((await session(laptop)).json().settings, { theme: "dark" });
  assert.deepEqual((await session(person("Боря"))).json().settings, {}, "another person keeps the defaults");
});

test("the appearance of a profile is its theme, its own colour and its text size", async () => {
  const phone = person("Аня");
  const saved = await saveAccount(phone, { theme: "dark", accent: "terracotta", textSize: "large" });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(saved.json(), { settings: { theme: "dark", accent: "terracotta", textSize: "large" } });
  for (const settings of [{ accent: "red" }, { accent: "#ff0000" }, { textSize: "huge" }, { textSize: 1.2 }]) {
    const refused = await saveAccount(phone, settings);
    assert.equal(refused.statusCode, 400, JSON.stringify(settings));
    assert.equal(refused.json().error.details.key, Object.keys(settings)[0]);
  }
  assert.deepEqual((await session(device(phone.userId))).json().settings, { theme: "dark", accent: "terracotta", textSize: "large" });
});

test("the screens of a profile keep their blocks and the analytics period, the same in every workspace", async () => {
  const phone = person("Аня");
  const screens = {
    analyticsPeriod: "range",
    analyticsRange: { from: "2026-09-03", to: "2026-09-17" },
    entryBlocks: { shown: ["tags"], hidden: ["note"] },
    historyBlocks: { shown: ["filters", "filters", "day-totals"], hidden: ["total"] },
    analyticsBlocks: { shown: ["categories", "trend", "weekdays", "future-block"], hidden: ["tags"], small: ["trend", "tags"] }
  };
  const saved = await saveAccount(phone, screens);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(saved.json().settings.historyBlocks, { shown: ["filters", "day-totals"], hidden: ["total"] });
  assert.deepEqual(saved.json().settings.analyticsBlocks.shown, ["categories", "trend", "weekdays", "future-block"], "a block from a newer app is kept");
  assert.deepEqual(saved.json().settings.analyticsBlocks.small, ["trend", "tags"], "a removed card keeps its size");
  assert.deepEqual((await session(device(phone.userId))).json().settings.entryBlocks, { shown: ["tags"], hidden: ["note"] });
  assert.deepEqual((await session(device(phone.userId))).json().settings.analyticsRange, { from: "2026-09-03", to: "2026-09-17" });

  for (const settings of [
    { analyticsPeriod: "year" },
    { analyticsRange: { from: "2026-09-17", to: "2026-09-03" } },
    { analyticsRange: { from: "2026-09-03" } },
    { analyticsRange: { from: "2026-09-03", to: "2026-09-31" } },
    { analyticsRange: { from: "2026-09-03", to: "2026-09-17", days: 15 } },
    { analyticsRange: "2026-09-03..2026-09-17" },
    { entryBlocks: { shown: ["note"], hidden: ["note"] } },
    { entryBlocks: { shown: ["note"] } },
    { historyBlocks: { shown: ["Filters"], hidden: [] } },
    { analyticsBlocks: { shown: Array.from({ length: 25 }, (_, index) => `b${"x".repeat(index)}`), hidden: [] } },
    { analyticsBlocks: ["trend"] },
    { analyticsBlocks: { shown: ["trend"], hidden: [], small: ["categories"] } },
    { analyticsBlocks: { shown: ["trend"], hidden: [], small: "trend" } }
  ]) {
    const refused = await saveAccount(phone, settings);
    assert.equal(refused.statusCode, 400, JSON.stringify(settings));
    assert.equal(refused.json().error.details.key, Object.keys(settings)[0]);
  }
});

/*
 * Раскладка экрана: в каждом списке — `shown`, `hidden`, `small` — до 24 блоков. Для каждого ключа и списка: 13 и 24
 * блока сохраняются как есть, 25 — 400 с ключом в ошибке, а сохранённая раскладка остаётся. Остальные списки — по
 * одному блоку; `small` — блоки из `shown` и `hidden`, иначе раскладка не годится по другой причине.
 */
const blockIds = (letter: string, count: number) => Array.from({ length: count }, (_, index) => `${letter}${"x".repeat(index)}`);
function layoutWith(list: "shown" | "hidden" | "small", count: number) {
  if (list === "shown") return { shown: blockIds("a", count), hidden: ["b"] };
  if (list === "hidden") return { shown: ["a"], hidden: blockIds("b", count) };
  const shown = blockIds("a", Math.min(count, 24));
  const hidden = blockIds("b", Math.max(count - 24, 1));
  return { shown, hidden, small: [...shown, ...hidden].slice(0, count) };
}

for (const key of ["entryBlocks", "historyBlocks", "analyticsBlocks"]) {
  for (const list of ["shown", "hidden", "small"] as const) {
    test(`${key}.${list} keeps 13 and 24 blocks and refuses the 25th`, async () => {
      const phone = person("Аня");
      for (const count of [13, 24]) {
        const layout = layoutWith(list, count);
        assert.equal(layout[list]?.length, count);
        const saved = await saveAccount(phone, { [key]: layout });
        assert.equal(saved.statusCode, 200, `${count}: ${saved.body}`);
        assert.deepEqual(saved.json().settings[key], layout);
      }
      const tooMany = layoutWith(list, 25);
      assert.equal(tooMany[list]?.length, 25);
      const refused = await saveAccount(phone, { [key]: tooMany });
      assert.equal(refused.statusCode, 400, refused.body);
      assert.equal(refused.json().error.details.key, key);
      const kept = (await session(device(phone.userId))).json().settings[key];
      assert.deepEqual(kept, layoutWith(list, 24), "a refused layout leaves the saved one in place");
    });
  }
}

test("waiting blocks of a screen are a list of its shown ones, checked like the other lists", async () => {
  const phone = person("Аня");
  const ids = (letter: string, count: number) => Array.from({ length: count }, (_, index) => `${letter}${"x".repeat(index)}`);
  const full = { shown: ids("a", 24), hidden: ids("b", 24), small: ids("a", 3), waiting: ids("a", 24) };
  const saved = await saveAccount(phone, { analyticsBlocks: full });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(saved.json().settings.analyticsBlocks, full);
  const empty = await saveAccount(phone, { entryBlocks: { shown: ["note"], hidden: [], waiting: [] } });
  assert.deepEqual(empty.json().settings.entryBlocks, { shown: ["note"], hidden: [] }, "an empty list is not stored");
  for (const layout of [
    { shown: ["trend"], hidden: [], waiting: ["balance"] },
    { shown: ["trend"], hidden: ["balance"], waiting: ["balance"] },
    { shown: ["trend"], hidden: [], waiting: "trend" },
    { shown: ["trend"], hidden: [], waiting: ["Trend"] },
    { shown: ids("a", 24), hidden: [], waiting: [...ids("a", 24), "a"] }
  ]) {
    const refused = await saveAccount(phone, { analyticsBlocks: layout });
    assert.equal(refused.statusCode, 400, JSON.stringify(layout));
    assert.equal(refused.json().error.details.key, "analyticsBlocks");
  }
});

test("оба участника получают общую цель, а «Неделю до цели» на «Расходе» убирают каждый у себя", async () => {
  const first = person("Владелец"), second = person("Участник");
  const id = workspaceOf(first, second);
  const saved = await app.inject({ method: "PUT", url: `/api/workspaces/${id}/goal`, headers: second.headers,
    payload: { amountMinor: 40_000_00, tz: "Europe/Belgrade" } });
  assert.equal(saved.statusCode, 200, saved.body);
  const waiting = { shown: ["week", "today", "keypad", "tiles"], hidden: [], waiting: ["week"] };
  const removed = { shown: ["today", "keypad", "tiles"], hidden: ["week"] };
  for (const who of [first, second]) {
    assert.deepEqual((await bootstrap(who, id)).json().goal, saved.json());
    assert.equal((await saveAccount(who, { entryBlocks: waiting })).statusCode, 200);
  }
  assert.equal((await saveAccount(first, { entryBlocks: removed })).statusCode, 200);
  assert.deepEqual((await session(device(first.userId))).json().settings.entryBlocks, removed);
  assert.deepEqual((await session(second)).json().settings.entryBlocks, waiting);
  assert.equal((await saveAccount(second, { entryBlocks: removed })).statusCode, 200);
  const restored = { shown: waiting.shown, hidden: [] };
  assert.equal((await saveAccount(first, { entryBlocks: restored })).statusCode, 200);
  assert.deepEqual((await session(first)).json().settings.entryBlocks, restored);
  assert.deepEqual((await session(device(second.userId))).json().settings.entryBlocks, removed);
});

test("a removed block stays removed when another device saves the screen without it or with it still waiting", async () => {
  const phone = person("Аня");
  const tablet = device(phone.userId);
  // Телефон с новой версией: «Итог» и «Деньги» стояли сами, человек убрал маленький «Итог».
  const removed = { shown: ["money", "trend", "categories", "weekdays"], hidden: ["balance", "pace"], small: ["balance"], waiting: ["money"] };
  assert.equal((await saveAccount(phone, { analyticsBlocks: removed })).statusCode, 200);

  // Планшет со старой версией этих блоков не знает и сохраняет перестановку без них: оба остаются, как были.
  const old = await saveAccount(tablet, { analyticsBlocks: { shown: ["categories", "trend", "weekdays"], hidden: ["pace"] } });
  assert.equal(old.statusCode, 200, old.body);
  assert.deepEqual(old.json().settings.analyticsBlocks,
    { shown: ["money", "categories", "trend", "weekdays"], hidden: ["balance", "pace"], small: ["balance"], waiting: ["money"] });

  // Новая версия, собравшая экран до того, как «Итог» убрали: у неё он ещё ждёт на своём месте.
  const stale = await saveAccount(tablet, { analyticsBlocks: { shown: ["trend", "balance", "money", "categories", "weekdays"], hidden: ["pace"], waiting: ["balance", "money"] } });
  assert.equal(stale.statusCode, 200, stale.body);
  assert.deepEqual(stale.json().settings.analyticsBlocks,
    { shown: ["trend", "money", "categories", "weekdays"], hidden: ["balance", "pace"], small: ["balance"], waiting: ["money"] });

  // Вернуть его можно только «＋»: блок приходит в `shown`, и не среди ждущих.
  const back = await saveAccount(phone, { analyticsBlocks: { shown: ["balance", "trend", "money", "categories", "weekdays"], hidden: ["pace"], small: ["balance"], waiting: ["money"] } });
  assert.deepEqual(back.json().settings.analyticsBlocks,
    { shown: ["balance", "trend", "money", "categories", "weekdays"], hidden: ["pace"], small: ["balance"], waiting: ["money"] });
  assert.deepEqual((await session(device(phone.userId))).json().settings.analyticsBlocks.shown, ["balance", "trend", "money", "categories", "weekdays"]);

  // `null` по-прежнему возвращает экран к исходному виду, и после этого ничего не держится убранным.
  const reset = await saveAccount(tablet, { analyticsBlocks: null });
  assert.equal(reset.statusCode, 200, reset.body);
  assert.equal(reset.json().settings.analyticsBlocks, undefined);
  const fresh = await saveAccount(phone, { analyticsBlocks: { shown: ["trend"], hidden: [] } });
  assert.deepEqual(fresh.json().settings.analyticsBlocks, { shown: ["trend"], hidden: [] }, "after a reset nothing is kept removed");
});

test("a block put with «＋» is not made waiting again by a device that has not heard of it, and a new block still waits", async () => {
  const phone = person("Аня");
  const tablet = device(phone.userId);
  // Оба устройства получили «Итог» ждущим: в одном пространстве ему есть что показать, в другом нет.
  assert.equal((await saveAccount(phone, { analyticsBlocks: { shown: ["balance", "trend", "categories"], hidden: ["pace"], waiting: ["balance"] } })).statusCode, 200);

  // Автоматическое против явного: на телефоне человек ставит «Итог» «＋» — он приходит в `shown` и не среди ждущих.
  const placed = await saveAccount(phone, { analyticsBlocks: { shown: ["balance", "trend", "categories"], hidden: ["pace"] } });
  assert.deepEqual(placed.json().settings.analyticsBlocks, { shown: ["balance", "trend", "categories"], hidden: ["pace"] });

  // Явное против автоматического: планшет, не знающий о «＋», делает маленькой «Динамику» и шлёт «Итог» по-прежнему ждущим.
  // Порядок и размер — его, видимость «Итога» остаётся явной.
  const stale = await saveAccount(tablet, { analyticsBlocks: { shown: ["trend", "balance", "categories"], hidden: ["pace"], small: ["trend"], waiting: ["balance"] } });
  assert.equal(stale.statusCode, 200, stale.body);
  assert.deepEqual(stale.json().settings.analyticsBlocks, { shown: ["trend", "balance", "categories"], hidden: ["pace"], small: ["trend"] });

  // Блок, которого в сохранённой раскладке не было, приходит ждущим и ждущим остаётся; ждущий и дальше ждёт.
  const fresh = await saveAccount(tablet, { analyticsBlocks: { shown: ["trend", "balance", "money", "categories"], hidden: ["pace"], small: ["trend"], waiting: ["balance", "money"] } });
  assert.deepEqual(fresh.json().settings.analyticsBlocks, { shown: ["trend", "balance", "money", "categories"], hidden: ["pace"], small: ["trend"], waiting: ["money"] });
  const moved = await saveAccount(phone, { analyticsBlocks: { shown: ["money", "trend", "balance", "categories"], hidden: ["pace"], small: ["trend"], waiting: ["balance", "money"] } });
  assert.deepEqual(moved.json().settings.analyticsBlocks, { shown: ["money", "trend", "balance", "categories"], hidden: ["pace"], small: ["trend"], waiting: ["money"] });

  // После сброса через `null` пометка «ждёт» снова принимается как пришла.
  assert.equal((await saveAccount(phone, { analyticsBlocks: null })).statusCode, 200);
  const reset = await saveAccount(tablet, { analyticsBlocks: { shown: ["balance", "trend"], hidden: [], waiting: ["balance"] } });
  assert.deepEqual(reset.json().settings.analyticsBlocks, { shown: ["balance", "trend"], hidden: [], waiting: ["balance"] });
});

/*
 * «Деньги» (этап 08) — ждущий блок аналитики. Раскладки — те же литералы, что отправляет приложение в
 * client/src/app-places.test.tsx: карточку поставили «＋», она встала сама с первым местом и её сделали маленькой,
 * её убрали «−». Сервер принимает все три как есть.
 */
test("the layouts the app sends for «Деньги» pass the check: put with «＋», stood by itself and made small, removed", async () => {
  const putWithPlus = { shown: ["money", "trend", "categories", "tags", "weekdays"], hidden: ["pace", "top", "calendar", "incomes"] };
  const stoodBySelfAndSmall = { shown: ["money", "trend", "categories", "tags", "weekdays"], hidden: ["pace", "top", "calendar", "incomes"], small: ["money"], waiting: ["money"] };
  const removed = { shown: ["trend", "categories", "tags", "weekdays"], hidden: ["money", "pace", "top", "calendar", "incomes"] };
  for (const layout of [putWithPlus, stoodBySelfAndSmall, removed]) {
    const phone = person("Женя");
    const saved = await saveAccount(phone, { analyticsBlocks: layout });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual(saved.json().settings.analyticsBlocks, layout);
    assert.deepEqual((await session(device(phone.userId))).json().settings.analyticsBlocks, layout, "another device gets it as sent");
  }
});

test("the old app moving another card keeps a card it does not know in its place and size", async () => {
  for (const waiting of [[], ["balance"]]) {
    const phone = person("Аня");
    const tablet = device(phone.userId);
    // Новая версия: маленький «Итог» поставлен «＋» (или стоит сам, пока ждёт) вторым, после «Динамики».
    const layout = { shown: ["trend", "balance", "categories", "tags", "weekdays"], hidden: ["pace", "top", "calendar"], small: ["balance"],
      ...(waiting.length ? { waiting } : {}) };
    assert.equal((await saveAccount(phone, { analyticsBlocks: layout })).statusCode, 200);

    // Старое приложение получает свежую раскладку, поднимает «Категории» наверх и сохраняет, как оно умеет.
    const fresh = (await session(tablet)).json().settings.analyticsBlocks;
    const moved = toBlockLayout(reorderBlocks(screenBlocks(fresh), ["categories", "trend", "tags", "weekdays"]));
    assert.deepEqual(moved, { shown: ["categories", "trend", "tags", "weekdays"], hidden: ["pace", "top", "calendar"] }, "the old app drops what it does not know");
    const saved = await saveAccount(tablet, { analyticsBlocks: moved });
    assert.equal(saved.statusCode, 200, saved.body);

    const expected = { shown: ["categories", "trend", "balance", "tags", "weekdays"], hidden: ["pace", "top", "calendar"], small: ["balance"],
      ...(waiting.length ? { waiting } : {}) };
    assert.deepEqual(saved.json().settings.analyticsBlocks, expected, `waiting ${JSON.stringify(waiting)}: still right after «Динамика», still small`);
    assert.deepEqual((await session(device(phone.userId))).json().settings.analyticsBlocks, expected);
  }
});

test("a layout that cannot hold every saved decision is refused and the saved one stays", async () => {
  const phone = person("Аня");
  const tablet = device(phone.userId);
  const ids = (letter: string, count: number) => Array.from({ length: count }, (_, index) => `${letter}${"x".repeat(index)}`);
  // Убранный маленький «Итог». Другое устройство его не знает и присылает 24 своих убранных, или 24 своих маленьких,
  // или 24 своих блока на экране без «Динамики», которую тоже не знает.
  const removed = { shown: ["trend"], hidden: ["balance"], small: ["balance"] };
  assert.equal((await saveAccount(phone, { theme: "dark", analyticsBlocks: removed })).statusCode, 200);
  for (const layout of [
    { shown: ["trend"], hidden: ids("b", 24) },
    { shown: ["trend", ...ids("a", 23)], hidden: [], small: ["trend", ...ids("a", 23)] },
    { shown: ids("a", 24), hidden: [] }
  ]) {
    const refused = await saveAccount(tablet, { theme: "light", analyticsBlocks: layout });
    assert.equal(refused.statusCode, 400, refused.body);
    assert.deepEqual([refused.json().error.code, refused.json().error.details.key], ["VALIDATION", "analyticsBlocks"]);
    const kept = (await session(device(phone.userId))).json().settings;
    assert.deepEqual([kept.theme, kept.analyticsBlocks], ["dark", removed], "nothing of the request is written");
  }
  // То, что помещается, сохраняется и потом само проходит проверку.
  const fits = await saveAccount(tablet, { analyticsBlocks: { shown: ["trend"], hidden: ids("b", 23) } });
  assert.equal(fits.statusCode, 200, fits.body);
  assert.equal(fits.json().settings.analyticsBlocks.hidden.length, 24);
  assert.equal((await saveAccount(phone, { analyticsBlocks: fits.json().settings.analyticsBlocks })).statusCode, 200);
});

test("unknown keys and impossible values are refused, and null returns a setting to its default", async () => {
  const phone = person("Аня");
  for (const settings of [{ theme: "purple" }, { fontSize: 18 }, { theme: ["dark"] }]) {
    const refused = await saveAccount(phone, settings);
    assert.equal(refused.statusCode, 400, refused.body);
    assert.equal(refused.json().error.code, "VALIDATION");
    assert.equal(refused.json().error.details.key, Object.keys(settings)[0]);
  }
  for (const payload of [{ settings: {} }, { settings: null }, { settings: { theme: "dark" }, extra: 1 }, {}]) {
    const refused = await app.inject({ method: "PATCH", url: "/api/me/settings", headers: phone.headers, payload });
    assert.equal(refused.statusCode, 400, refused.body);
  }
  assert.deepEqual((await session(phone)).json().settings, {}, "a refused change stores nothing");

  await saveAccount(phone, { theme: "light" });
  const reset = await saveAccount(phone, { theme: null });
  assert.deepEqual(reset.json(), { settings: {} });
});

test("settings change only from the app itself and only for the session the app expects", async () => {
  const phone = person("Аня");
  const { origin: _origin, ...withoutOrigin } = phone.headers;
  assert.equal((await saveAccount(phone, { theme: "dark" }, withoutOrigin)).statusCode, 403);
  const { "x-moapp-expected-session-id": _session, ...withoutContext } = phone.headers;
  const stale = await saveAccount(phone, { theme: "dark" }, withoutContext);
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().error.code, "SESSION_CONTEXT_CHANGED");
  assert.equal((await app.inject({ method: "PATCH", url: "/api/me/settings", payload: { settings: { theme: "dark" } }, headers: { origin: config.appOrigin } })).statusCode, 401);
  assert.deepEqual((await session(phone)).json().settings, {});
});

test("settings in a workspace are personal: each member sees only their own", async () => {
  const owner = person("Ваня");
  const member = person("Уля");
  const workspaceId = workspaceOf(owner, member);

  const ownerSaved = await saveMember(owner, workspaceId, { lastCurrency: "eur", analyticsCurrency: "USD" });
  assert.equal(ownerSaved.statusCode, 200, ownerSaved.body);
  assert.deepEqual(ownerSaved.json(), { settings: { lastCurrency: "EUR", analyticsCurrency: "USD" } });
  const filters = { period: "range", from: "2026-09-01", to: "2026-09-25", categoryIds: ["products"], tagIds: [], currencies: ["RSD"] };
  assert.equal((await saveMember(member, workspaceId, { historyFilters: filters })).statusCode, 200);

  assert.deepEqual((await bootstrap(owner, workspaceId)).json().settings, { lastCurrency: "EUR", analyticsCurrency: "USD" });
  assert.deepEqual((await bootstrap(member, workspaceId)).json().settings, { historyFilters: filters });
  assert.deepEqual((await session(owner)).json().settings, {}, "workspace settings are not account settings");
});

test("history filters keep their shape and never carry the search text", async () => {
  const owner = person("Ваня");
  const workspaceId = workspaceOf(owner);
  const valid = { period: "all", from: "", to: "", categoryIds: [], tagIds: [], currencies: [] };
  for (const historyFilters of [
    { ...valid, query: "кофе" },
    { ...valid, period: "yesterday" },
    { ...valid, from: "2026-02-30" },
    { ...valid, currencies: ["rsd"] },
    { ...valid, categoryIds: Array.from({ length: 51 }, (_, index) => `c${index}`) },
    "all"
  ]) {
    const refused = await saveMember(owner, workspaceId, { historyFilters });
    assert.equal(refused.statusCode, 400, JSON.stringify(historyFilters));
  }
  assert.equal((await saveMember(owner, workspaceId, { lastCurrency: "XYZ" })).statusCode, 400);
  assert.equal((await saveMember(owner, workspaceId, { theme: "dark" })).statusCode, 400, "account keys do not belong to a workspace");
  const saved = await saveMember(owner, workspaceId, { historyFilters: { ...valid, categoryIds: ["a", "a", "b"] } });
  assert.deepEqual(saved.json().settings.historyFilters.categoryIds, ["a", "b"]);
});

test("tiles and tags on «Расход» are a member's own, and a stale reference does not break them", async () => {
  const owner = person("Ваня");
  const member = person("Уля");
  const workspaceId = workspaceOf(owner, member);
  const categoryOrder = { shown: ["eating-out", "products", "gone"], more: ["home", "other"] };
  const incomeCategoryOrder = { shown: ["side", "builtin:debt", "salary"], more: ["other"] };
  const saved = await saveMember(owner, workspaceId, { categoryOrder, incomeCategoryOrder, tagOrder: { shown: [], more: ["t1", "t1", "t2"] } });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(saved.json().settings, { categoryOrder, incomeCategoryOrder, tagOrder: { shown: [], more: ["t1", "t2"] } }, "an id of a removed category may stay");
  assert.deepEqual((await bootstrap(device(owner.userId), workspaceId)).json().settings.incomeCategoryOrder, incomeCategoryOrder);
  assert.deepEqual((await bootstrap(member, workspaceId)).json().settings, {}, "another member keeps the shared layout");

  for (const key of ["expenseDebtHidden", "incomeDebtHidden"]) {
    assert.equal((await saveMember(owner, workspaceId, { [key]: "yes" })).statusCode, 400);
    assert.equal((await saveMember(owner, workspaceId, { [key]: true })).statusCode, 200);
    assert.equal((await bootstrap(device(owner.userId), workspaceId)).json().settings[key], true);
    assert.deepEqual((await bootstrap(member, workspaceId)).json().settings, {});
    assert.equal((await saveMember(owner, workspaceId, { [key]: null })).json().settings[key], undefined);
  }

  for (const order of [
    { shown: ["products"], more: ["products"] },
    { shown: ["products"] },
    { shown: ["products"], more: [], hidden: [] },
    { shown: Array.from({ length: 21 }, (_, index) => `c${index}`), more: [] },
    { shown: [""], more: [] },
    ["products"]
  ]) {
    for (const key of ["categoryOrder", "incomeCategoryOrder"]) {
      const refused = await saveMember(owner, workspaceId, { [key]: order });
      assert.equal(refused.statusCode, 400, JSON.stringify(order));
      assert.equal(refused.json().error.details.key, key);
    }
  }
  const reset = (await saveMember(owner, workspaceId, { incomeCategoryOrder: null })).json().settings;
  assert.equal(reset.incomeCategoryOrder, undefined);
  assert.deepEqual(reset.categoryOrder, categoryOrder);
  assert.equal((await saveMember(owner, workspaceId, { categoryOrder: null })).json().settings.categoryOrder, undefined, "null returns the shared layout");
});

test("leaving a workspace forgets the settings there, and nobody outside can write them", async () => {
  const owner = person("Ваня");
  const member = person("Уля");
  const removed = person("Гость");
  const stranger = person("Чужой");
  const workspaceId = workspaceOf(owner, member, removed);
  const rows = (who: Device) => (app.db.prepare("SELECT count(*) count FROM member_settings WHERE workspace_id=? AND user_id=?").get(workspaceId, who.userId) as { count: number }).count;
  for (const who of [owner, member, removed]) assert.equal((await saveMember(who, workspaceId, { lastCurrency: "EUR" })).statusCode, 200);

  const strangerWrite = await saveMember(stranger, workspaceId, { lastCurrency: "EUR" });
  assert.equal(strangerWrite.statusCode, 404);
  assert.equal(strangerWrite.json().error.code, "WORKSPACE_NOT_FOUND");

  assert.equal((await app.inject({ method: "DELETE", url: `/api/workspaces/${workspaceId}/members/me`, headers: member.headers })).statusCode, 204);
  assert.equal((await app.inject({ method: "DELETE", url: `/api/workspaces/${workspaceId}/members/${removed.userId}`, headers: owner.headers })).statusCode, 204);
  assert.equal(rows(member), 0);
  assert.equal(rows(removed), 0);
  assert.equal(rows(owner), 1);
});

test("a profile nobody can reach any more is cleaned up together with its settings", () => {
  const orphan = createUser(app.db, "Забытый");
  app.db.prepare("INSERT INTO user_settings(user_id,key,value_json,updated_at) VALUES (?,?,?,?)").run(orphan.id, "theme", "\"dark\"", new Date().toISOString());
  cleanupExpiredAccessRows(app.db);
  assert.equal(app.db.prepare("SELECT 1 FROM users WHERE id=?").get(orphan.id), undefined);
  assert.equal(app.db.prepare("SELECT 1 FROM user_settings WHERE user_id=?").get(orphan.id), undefined);
});
