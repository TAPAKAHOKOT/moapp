import type { Database } from "better-sqlite3";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { hasWorkspaceMembership, noStore, requireMutationOrigin, sendWorkspaceNotFound, workspaceContext } from "./tenant-domain-guard.js";
import { isCalendarDate, jsonError, normalizeCurrencyCode } from "./validation.js";

/*
 * Личные настройки: как выглядит приложение у человека и что оно за ним запоминает. Видит и меняет их только
 * он сам. Живут они в аккаунте, поэтому переезжают на новый телефон и переживают выход. Настройки бывают
 * общими для всех пространств человека (тема, блоки экранов) и своими в каждом пространстве (валюты, фильтры истории, плитки);
 * вторые исчезают вместе с участием в пространстве. Какие ключи бывают и что в них можно положить — в каталогах
 * ниже. Незнакомый ключ — ошибка, `null` — возврат к значению по умолчанию.
 */

/** Возвращает приведённое значение или `undefined`, если такое значение в настройке лежать не может. */
type Normalize = (value: unknown) => unknown;

const MAX_VALUE_LENGTH = 8192;
const MAX_KEYS_PER_CHANGE = 20;
const HISTORY_PERIODS = ["all", "today", "this-week", "this-month", "range"];

const oneOf = (...allowed: string[]): Normalize => (value) => typeof value === "string" && allowed.includes(value) ? value : undefined;

function idList(value: unknown, valid: (item: string) => boolean, max = 50): string[] | undefined {
  if (!Array.isArray(value) || value.length > max) return undefined;
  if (!value.every((item) => typeof item === "string" && valid(item))) return undefined;
  return [...new Set(value as string[])];
}

const isId = (item: string) => item.length >= 1 && item.length <= 100;

/* Фильтры истории — без строки поиска: поиск разовый, его незачем помнить на другом телефоне. */
function historyFilters(value: unknown) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  const fields = ["period", "from", "to", "categoryIds", "tagIds", "currencies"];
  if (Object.keys(input).some((key) => !fields.includes(key))) return undefined;
  if (typeof input.period !== "string" || !HISTORY_PERIODS.includes(input.period)) return undefined;
  const date = (item: unknown) => item === "" || isCalendarDate(item);
  if (!date(input.from) || !date(input.to)) return undefined;
  const categoryIds = idList(input.categoryIds, isId);
  const tagIds = idList(input.tagIds, isId);
  const currencies = idList(input.currencies, (item) => normalizeCurrencyCode(item) === item);
  if (!categoryIds || !tagIds || !currencies) return undefined;
  return { period: input.period, from: input.from, to: input.to, categoryIds, tagIds, currencies };
}

/* Свои даты аналитики: с какого и по какой день включительно. */
function dateRange(value: unknown) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => key !== "from" && key !== "to")) return undefined;
  if (!isCalendarDate(input.from) || !isCalendarDate(input.to) || input.from > input.to) return undefined;
  return { from: input.from, to: input.to };
}

/*
 * Что человек видит на экране «Расход»: `shown` — плитки категорий или теги в ряду, по порядку, `more` — остальное
 * за «Ещё», тоже по порядку. Категории и теги общие, поэтому ссылка на удалённую не ошибка: клиент её пропускает,
 * а то, чего нет ни в одном списке (например, созданное другим участником), ставит в конец «Ещё».
 */
function screenOrder(value: unknown) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => key !== "shown" && key !== "more")) return undefined;
  const shown = idList(input.shown, isId, 20);
  const more = idList(input.more, isId, 100);
  if (!shown || !more || shown.some((id) => more.includes(id))) return undefined;
  return { shown, more };
}

/*
 * Какие блоки стоят на экране и в каком порядке (`shown`), какие человек убрал (`hidden`) и какие карточки сделал
 * маленькими (`small`, по две в ряд; размер помнится и у убранной). `waiting` — ждущие блоки из `shown`, которые
 * стоят на экране сами, только когда в пространстве есть что показать: для них `shown` хранит лишь место.
 * Каталог блоков знает клиент (screen-blocks.ts), поэтому незнакомое имя блока — не ошибка: так настройки переживают
 * и старую, и более новую версию приложения. В каждом списке до 24 блоков — с запасом над каталогом самого длинного
 * экрана, «Аналитики».
 */
const BLOCK_ID = /^[a-z][a-z-]{0,29}$/;
const MAX_SCREEN_BLOCKS = 24;
const BLOCK_LAYOUT_KEYS = new Set(["entryBlocks", "historyBlocks", "analyticsBlocks"]);

type BlockLayout = { shown: string[]; hidden: string[]; small?: string[]; waiting?: string[] };

function layoutOf(shown: string[], hidden: string[], small: string[], waiting: string[]): BlockLayout {
  return { shown, hidden, ...(small.length ? { small } : {}), ...(waiting.length ? { waiting } : {}) };
}

function blockLayout(value: unknown): BlockLayout | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => !["shown", "hidden", "small", "waiting"].includes(key))) return undefined;
  const block = (item: string) => BLOCK_ID.test(item);
  const shown = idList(input.shown, block, MAX_SCREEN_BLOCKS);
  const hidden = idList(input.hidden, block, MAX_SCREEN_BLOCKS);
  const small = input.small === undefined ? [] : idList(input.small, block, MAX_SCREEN_BLOCKS);
  const waiting = input.waiting === undefined ? [] : idList(input.waiting, block, MAX_SCREEN_BLOCKS);
  if (!shown || !hidden || !small || !waiting || shown.some((id) => hidden.includes(id))) return undefined;
  if (small.some((id) => !shown.includes(id) && !hidden.includes(id))) return undefined;
  if (waiting.some((id) => !shown.includes(id))) return undefined;
  return layoutOf(shown, hidden, small, waiting);
}

/* Порядок для слияния: список `present` как есть, а то, что надо сохранить из `saved`, — сразу за тем, за кем оно там стояло. */
function mergeOrder(saved: readonly string[], present: readonly string[], keep: (id: string) => boolean): string[] {
  const visible = new Set(present);
  const after = new Map<string | null, string[]>();
  let anchor: string | null = null;
  for (const id of saved) {
    if (visible.has(id)) { anchor = id; continue; }
    if (keep(id)) after.set(anchor, [...(after.get(anchor) ?? []), id]);
  }
  return [...(after.get(null) ?? []), ...present.flatMap((id) => [id, ...(after.get(id) ?? [])])];
}

/*
 * Сохранённая раскладка и пришедшая сливаются так. Блок, которого во входящей нет совсем (его не знает старая версия
 * приложения), остаётся как был: стоял — стоит сразу за тем, кто стоял перед ним и остался на экране, со своей пометкой
 * «ждёт» и размером; был убран — остаётся среди убранных на своём месте и со своим размером. Явные решения пометка
 * «ждёт» не отменяет: убранный блок возвращается только явно — его присылают в `shown`, и не среди ждущих, — а экран,
 * собранный до того, как блок убрали на другом устройстве, присылает его ждущим, и он остаётся убранным вместе с
 * размером; блок, который стоит в `shown` и не ждёт (его поставили «＋»), ждущим снова не становится. Ждущим блок
 * становится, только если его в сохранённой раскладке не было вовсе или экран сбросили через `null`. Место и размер
 * остальных решает входящая раскладка.
 */
function mergeLayouts(stored: BlockLayout | undefined, incoming: BlockLayout): BlockLayout {
  if (!stored) return incoming;
  const named = new Set([...incoming.shown, ...incoming.hidden]);
  const waiting = new Set(incoming.waiting);
  const absent = (id: string) => !named.has(id);
  const keptHidden = new Set(stored.hidden.filter((id) => absent(id) || waiting.has(id)));
  const storedWins = (id: string) => absent(id) || keptHidden.has(id);
  const shown = mergeOrder(stored.shown, incoming.shown.filter((id) => !keptHidden.has(id)), absent);
  const hidden = mergeOrder(stored.hidden, incoming.hidden, (id) => keptHidden.has(id));
  const storedWaiting = new Set(stored.waiting);
  const placed = new Set(stored.shown.filter((id) => !storedWaiting.has(id)));
  const small = [...(incoming.small ?? []).filter((id) => !storedWins(id)), ...(stored.small ?? []).filter(storedWins)]
    .filter((id) => shown.includes(id) || hidden.includes(id));
  return layoutOf(shown, hidden, small, shown.filter((id) => (absent(id) ? storedWaiting.has(id) : waiting.has(id) && !placed.has(id))));
}

/*
 * Внешний вид (тема, свой цвет, размер текста; палитры — в клиенте, appearance.ts) и устройство экранов: блоки
 * «Расхода», «Истории» и «Аналитики» и период аналитики: неделя, месяц или свои даты (`analyticsRange` помнит их и тогда,
 * когда человек вернулся к неделе). Всё это одинаково во всех пространствах человека.
 */
const ACCOUNT_SETTINGS: Readonly<Record<string, Normalize>> = {
  theme: oneOf("system", "light", "dark"),
  accent: oneOf("sage", "terracotta", "sand", "blue", "lilac", "graphite"),
  textSize: oneOf("normal", "large"),
  analyticsPeriod: oneOf("week", "month", "range"),
  analyticsRange: dateRange,
  entryBlocks: blockLayout,
  historyBlocks: blockLayout,
  analyticsBlocks: blockLayout
};

const booleanSetting: Normalize = (value) => typeof value === "boolean" ? value : undefined;

const MEMBER_SETTINGS: Readonly<Record<string, Normalize>> = {
  lastCurrency: normalizeCurrencyCode,
  analyticsCurrency: normalizeCurrencyCode,
  historyFilters,
  categoryOrder: screenOrder,
  incomeCategoryOrder: screenOrder,
  expenseDebtHidden: booleanSetting,
  incomeDebtHidden: booleanSetting,
  tagOrder: screenOrder
};

type SettingRow = { key: string; value_json: string };

/* Строки, чьи ключи пропали из каталога, не отдаются: клиент видит только то, что сервер ещё понимает. */
function settingsFromRows(rows: SettingRow[], catalog: Readonly<Record<string, Normalize>>): Record<string, unknown> {
  const settings: Record<string, unknown> = {};
  for (const row of rows) if (Object.hasOwn(catalog, row.key)) settings[row.key] = JSON.parse(row.value_json) as unknown;
  return settings;
}

export function readUserSettings(db: Database, userId: string): Record<string, unknown> {
  return settingsFromRows(db.prepare("SELECT key,value_json FROM user_settings WHERE user_id=?").all(userId) as SettingRow[], ACCOUNT_SETTINGS);
}

export function readMemberSettings(db: Database, workspaceId: string, userId: string): Record<string, unknown> {
  return settingsFromRows(db.prepare("SELECT key,value_json FROM member_settings WHERE workspace_id=? AND user_id=?")
    .all(workspaceId, userId) as SettingRow[], MEMBER_SETTINGS);
}

/* `value: null` — вернуть ключ к значению по умолчанию. */
type Change = { key: string; value: unknown };

/* Тело `{settings: {ключ: значение | null}}` → список изменений, либо ключ, на котором проверка споткнулась. */
function parseChanges(body: unknown, catalog: Readonly<Record<string, Normalize>>): { changes: Change[] } | { invalid: string | null } {
  const settings = (body as { settings?: unknown }).settings;
  if (settings === null || typeof settings !== "object" || Array.isArray(settings)) return { invalid: null };
  const entries = Object.entries(settings as Record<string, unknown>);
  if (!entries.length || entries.length > MAX_KEYS_PER_CHANGE || Object.keys(body as object).some((key) => key !== "settings")) return { invalid: null };
  const changes: Change[] = [];
  for (const [key, value] of entries) {
    if (!Object.hasOwn(catalog, key)) return { invalid: key };
    if (value === null) { changes.push({ key, value: null }); continue; }
    const normalized = catalog[key]!(value);
    if (normalized === undefined || JSON.stringify(normalized).length > MAX_VALUE_LENGTH) return { invalid: key };
    changes.push({ key, value: normalized });
  }
  return { changes };
}

function sendInvalid(reply: FastifyReply, key: string | null) {
  return reply.code(400).send(jsonError("VALIDATION", key ? `Setting ${key} has an invalid value or is unknown` : "Body must be {settings: {...}} with 1-20 keys", key ? { key } : undefined));
}

export async function registerSettingsRoutes(app: FastifyInstance): Promise<void> {
  const mutation = (request: FastifyRequest, reply: FastifyReply) => requireMutationOrigin(app, request, reply);

  /* Настройки аккаунта меняются по ключам: что не прислали, остаётся как было. Ответ — все настройки целиком. */
  app.patch("/api/me/settings", { preHandler: [app.requireAuth, mutation], onSend: noStore }, async (request, reply) => {
    const userId = request.auth!.userId;
    const parsed = parseChanges(request.body, ACCOUNT_SETTINGS);
    if ("invalid" in parsed) return sendInvalid(reply, parsed.invalid);
    const now = new Date().toISOString();
    const stored = (key: string) => {
      const json = app.db.prepare("SELECT value_json FROM user_settings WHERE user_id=? AND key=?").pluck().get(userId, key) as string | undefined;
      return json === undefined ? undefined : blockLayout(JSON.parse(json));
    };
    /*
     * Раскладка экрана пишется уже слитой с сохранённой и проверяется ещё раз: сервер не пишет того, что сам бы не
     * принял. Не помещается, не потеряв ни одного решения, — отказ, и не меняется ни один ключ запроса.
     */
    const overflow = app.db.transaction(() => {
      const values = parsed.changes.map((change) => change.value === null || !BLOCK_LAYOUT_KEYS.has(change.key)
        ? change
        : { key: change.key, value: blockLayout(mergeLayouts(stored(change.key), change.value as BlockLayout)) });
      const refused = values.find((change) => change.value === undefined);
      if (refused) return refused.key;
      for (const change of values) {
        if (change.value === null) { app.db.prepare("DELETE FROM user_settings WHERE user_id=? AND key=?").run(userId, change.key); continue; }
        app.db.prepare(`INSERT INTO user_settings(user_id,key,value_json,updated_at) VALUES (?,?,?,?)
          ON CONFLICT(user_id,key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`).run(userId, change.key, JSON.stringify(change.value), now);
      }
      return undefined;
    })();
    if (overflow) {
      return reply.code(400).send(jsonError("VALIDATION", `Setting ${overflow} does not fit together with the saved layout`, { key: overflow }));
    }
    return { settings: readUserSettings(app.db, userId) };
  });

  /* Настройки человека в одном пространстве: другие участники их не видят и не меняют. */
  app.patch("/api/workspaces/:workspaceId/me/settings", { preHandler: [app.requireWorkspaceMember, mutation], onSend: noStore }, async (request, reply) => {
    const { workspaceId, userId } = workspaceContext(request);
    const parsed = parseChanges(request.body, MEMBER_SETTINGS);
    if ("invalid" in parsed) return sendInvalid(reply, parsed.invalid);
    const now = new Date().toISOString();
    const saved = app.db.transaction(() => {
      if (!hasWorkspaceMembership(app, workspaceId, userId)) return false;
      for (const change of parsed.changes) {
        if (change.value === null) app.db.prepare("DELETE FROM member_settings WHERE workspace_id=? AND user_id=? AND key=?").run(workspaceId, userId, change.key);
        else app.db.prepare(`INSERT INTO member_settings(workspace_id,user_id,key,value_json,updated_at) VALUES (?,?,?,?,?)
          ON CONFLICT(workspace_id,user_id,key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`)
          .run(workspaceId, userId, change.key, JSON.stringify(change.value), now);
      }
      return true;
    })();
    if (!saved) return sendWorkspaceNotFound(reply);
    return { settings: readMemberSettings(app.db, workspaceId, userId) };
  });
}
