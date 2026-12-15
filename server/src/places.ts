import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { bootstrapWindowStart, localDateKey, requestTimeZone } from "./calendar.js";
import { coinCatalogue, convertMajor } from "./rates.js";
import { COIN_SCALE } from "./shared/wallets.js";
import { hasWorkspaceMembership, noStore, rejectsWorkspaceId, requireMutationOrigin, sendWorkspaceNotFound, workspaceContext } from "./tenant-domain-guard.js";
import { isPlaceDay, normalizePlaceName } from "./place-input.js";
import { bootstrapPositions, insertPosition, positionQuotes, positionInput, preparePositionChanges, type NewPosition } from "./positions.js";
import { getWorkspaceCurrency } from "./workspaces.js";
import { isUuid, jsonError, isCurrency, minorDigits } from "./validation.js";

export { isPlaceDay, normalizePlaceName };

/*
 * Места «Денег»: карта, наличные, кошелёк, брокер. По дням хранятся суммы (у брокера — ноль).
 * Траты их не трогают. Место общее для пространства: добавляет, меняет и удаляет любой участник. Меняется только
 * при сети, как категории: offline-операций у мест нет.
 */
export type PlaceRow = {
  workspace_id: string;
  id: string;
  name: string;
  currency: string;
  kind: "shares" | "sum";
  sort_order: number;
  version: number;
  created_at: string;
  created_by_user_id: string | null;
  archived_at: string | null;
  create_request: string;
};

export type PlaceAmountRow = {
  place_id: string;
  day: string;
  amount_minor: number;
  scale: number;
};

export function placeJson(row: PlaceRow) {
  return {
    id: row.id,
    name: row.name,
    currency: row.currency,
    kind: row.kind,
    sortOrder: row.sort_order,
    version: row.version,
    createdAt: row.created_at,
    createdByUserId: row.created_by_user_id,
    archivedAt: row.archived_at
  };
}

export function placeAmountJson(row: PlaceAmountRow) {
  return { placeId: row.place_id, day: row.day, amountMinor: row.amount_minor, scale: row.scale };
}

// Сумма места — сколько там лежит сейчас: ноль бывает (карту опустошили), минуса нет.
function isPlaceAmount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}


function exceedsCoinLimit(scale: number, amountMinor: number) {
  return scale === COIN_SCALE && amountMinor > 10_000_000 * 10 ** COIN_SCALE;
}

export function fallbackCoins(held: Iterable<string>) {
  return [...new Set(["BTC", "ETH", "USDT", "USDC", "SOL", ...held])].map((code) => ({ code, name: code }));
}

/*
 * Места для первичной загрузки: живые места пространства, их суммы за окно истории (13 месяцев по календарю
 * клиента) и для каждого места последняя сумма до окна — без неё место, которое давно не обновляли, выпало бы
 * из «всего» и из сравнения с 1-м числом.
 */
export function bootstrapPlaces(app: FastifyInstance, workspaceId: string, today: string, currency: string) {
  const places = app.db.prepare(`SELECT * FROM places WHERE workspace_id=? AND archived_at IS NULL
    ORDER BY sort_order,created_at,id`).all(workspaceId) as PlaceRow[];
  if (!places.length) return { places: [], placeAmounts: [] };
  const since = bootstrapWindowStart(today);
  const amounts = app.db.prepare(`SELECT amount.place_id,amount.day,amount.amount_minor,amount.scale,place.currency
    FROM place_amounts amount
    JOIN places place ON place.workspace_id=amount.workspace_id AND place.id=amount.place_id
    WHERE amount.workspace_id=? AND place.archived_at IS NULL AND (amount.day>=? OR amount.day=(
      SELECT MAX(earlier.day) FROM place_amounts earlier
      WHERE earlier.workspace_id=amount.workspace_id AND earlier.place_id=amount.place_id AND earlier.day<?))
    ORDER BY amount.place_id,amount.day`).all(workspaceId, since, since) as Array<PlaceAmountRow & { currency: string }>;
  const placeAmounts = amounts.map((row) => {
    const amount = placeAmountJson(row);
    if (row.day >= since || row.scale !== COIN_SCALE) return amount;
    // График ограничен окном. Для сравнения цен нужна ещё одна точка, если количество
    // не менялось с тех пор. Повторные записи того же количества пропускаем.
    let day = row.day;
    let added = true;
    const earlier = app.db.prepare(`SELECT day,amount_minor FROM place_amounts
      WHERE workspace_id=? AND place_id=? AND day<? ORDER BY day DESC`);
    for (const previous of earlier.iterate(workspaceId, row.place_id, row.day) as Iterable<Pick<PlaceAmountRow, "day" | "amount_minor">>) {
      added = false;
      if (previous.amount_minor !== row.amount_minor) break;
      day = previous.day;
    }
    const rate = convertMajor(app, 1, row.currency, currency, day)?.amount ?? null;
    return { ...amount, coinBase: { day, rate, added } };
  });
  return { places: places.map(placeJson), placeAmounts };
}

// История начинается в день первой суммы по календарю телефона. created_at — время запроса (у demo это сегодня).
export function coinStarts(app: FastifyInstance, workspaceId: string, today: string) {
  const rows = app.db.prepare(`SELECT p.currency,MIN(a.day) AS first_day
    FROM places p JOIN place_amounts a ON a.workspace_id=p.workspace_id AND a.place_id=p.id
    WHERE p.workspace_id=? AND p.archived_at IS NULL AND a.scale=?
    GROUP BY p.currency`).all(workspaceId, COIN_SCALE) as Array<{ currency: string; first_day: string }>;
  // Самый ранний из 13 концов месяцев приходится на день перед окном ежедневной истории.
  const end = new Date(bootstrapWindowStart(today));
  end.setUTCDate(0);
  const since = end.toISOString().slice(0, 10);
  return new Map(rows.map(({ currency, first_day }) => [currency, first_day < since ? since : first_day > today ? today : first_day]));
}

export async function registerPlaceRoutes(app: FastifyInstance): Promise<void> {
  const prefix = "/api/workspaces/:workspaceId/places";
  const requireMutation = (request: FastifyRequest, reply: FastifyReply) => requireMutationOrigin(app, request, reply);
  const byId = (workspaceId: string, id: string) => app.db.prepare("SELECT * FROM places WHERE workspace_id=? AND id=?")
    .get(workspaceId, id) as PlaceRow | undefined;
  const amountOf = (workspaceId: string, placeId: string, day: string) => app.db.prepare(`SELECT place_id,day,amount_minor,scale
    FROM place_amounts WHERE workspace_id=? AND place_id=? AND day=?`).get(workspaceId, placeId, day) as PlaceAmountRow | undefined;
  const latestAmountOf = (workspaceId: string, placeId: string) => app.db.prepare(`SELECT place_id,day,amount_minor,scale
    FROM place_amounts WHERE workspace_id=? AND place_id=? ORDER BY day DESC LIMIT 1`).get(workspaceId, placeId) as PlaceAmountRow | undefined;
  const writeAmount = (workspaceId: string, placeId: string, day: string, amountMinor: number, scale: number) => app.db.prepare(`INSERT INTO
    place_amounts(workspace_id,place_id,day,amount_minor,scale) VALUES (?,?,?,?,?)
    ON CONFLICT(workspace_id,place_id,day) DO UPDATE SET amount_minor=excluded.amount_minor,scale=excluded.scale`)
    .run(workspaceId, placeId, day, amountMinor, scale);
  const tooManyCoins = (reply: FastifyReply) => reply.code(400).send(jsonError("VALIDATION", "A place can hold at most 10000000 coins"));
  const notFound = (reply: FastifyReply) => reply.code(404).send(jsonError("NOT_FOUND", "Place not found"));

  /*
   * Место создаётся сразу с первой суммой одной транзакцией: места без суммы не бывает.
   *
   * Повтор узнаётся по отпечатку запроса создания (create_request): те же имя, тип, валюта, сумма и тот же day — или,
   * если day не прислан, тот же tz. Поэтому повтор после полуночи или после чьих-то новых сумм всё равно получает 200,
   * а другой запрос с тем же id — 409, даже если случайно совпал с суммой, записанной позже. И то и другое отвечает
   * местом как оно есть сейчас и его последней суммой. Удалённое место повтором не вернуть — 409.
   */
  app.post(prefix, { preHandler: [app.requireWorkspaceMember, requireMutation], onSend: noStore }, async (request, reply) => {
    if (rejectsWorkspaceId(request.body)) return reply.code(400).send(jsonError("VALIDATION", "workspaceId is defined by the route"));
    const { workspaceId, userId } = workspaceContext(request);
    const body = request.body as Record<string, unknown>;
    const id = body.id === undefined ? randomUUID() : body.id;
    if (!isUuid(id)) return reply.code(400).send(jsonError("VALIDATION", "id must be a UUID"));
    const name = normalizePlaceName(body.name);
    if (!name) return reply.code(400).send(jsonError("VALIDATION", "name must contain 1-80 characters"));
    const supplied = typeof body.currency === "string" ? body.currency.trim().toUpperCase() : "";
    const kind = body.kind === undefined ? "sum" : body.kind;
    if (kind !== "sum" && (kind !== "shares" || (body.currency !== undefined && !isCurrency(supplied)))) {
      return reply.code(400).send(jsonError("VALIDATION", "Only fiat places can hold shares"));
    }
    const currency = kind === "shares" ? getWorkspaceCurrency(app.db, workspaceId) : supplied;
    if (currency === undefined) return sendWorkspaceNotFound(reply);
    const scale = isCurrency(currency) ? minorDigits(currency) : COIN_SCALE;
    // У кошелька с акциями первая сумма задаёт день и масштаб. Сумму от старого клиента игнорируем и при повторе.
    const amountMinor = kind === "shares" ? 0 : body.amountMinor;
    if (!isPlaceAmount(amountMinor)) return reply.code(400).send(jsonError("VALIDATION", "amountMinor must be a non-negative safe integer"));
    if (exceedsCoinLimit(scale, amountMinor)) return tooManyCoins(reply);
    if (body.positions !== undefined && (kind !== "shares" || !Array.isArray(body.positions))) {
      return reply.code(400).send(jsonError("VALIDATION", "Only shares wallets accept a positions list"));
    }
    const positions: NewPosition[] = [];
    const ids = new Set<string>();
    for (const item of body.positions ?? []) {
      const position = positionInput(item);
      if (!position || ids.has(position.id)) return reply.code(400).send(jsonError("VALIDATION", "Invalid or duplicate position"));
      positions.push(position);
      ids.add(position.id);
    }
    // Пустой список и запрос прежнего клиента без списка — одно и то же создание.
    const createRequest = JSON.stringify([name, kind === "shares" ? null : currency, amountMinor, body.day ?? null,
      body.day === undefined && typeof body.tz === "string" ? body.tz : null, ...(kind === "shares" ? [kind] : []),
      ...(positions.length ? [positions] : [])]);
    const now = new Date();
    // Первая сумма ложится на сегодняшний день телефона; без day — на сегодня по поясу tz (или поясу по умолчанию).
    const day = body.day === undefined ? localDateKey(now, requestTimeZone(body.tz)) : body.day;
    if (!isPlaceDay(day, now)) return reply.code(400).send(jsonError("VALIDATION", "day must be a calendar date that is not in the future"));
    const holdings = (place: PlaceRow) => place.kind === "shares" ? bootstrapPositions(app, workspaceId, day, place.id) : {};
    const prices = await positionQuotes(app, body.positions ?? [], day, now);
    if ("status" in prices) return reply.code(prices.status).send(prices.body);
    const catalogue = scale === COIN_SCALE ? coinCatalogue(app) : undefined;
    if (catalogue?.loading) await catalogue.loading;
    const outcome = app.db.transaction(() => {
      if (!hasWorkspaceMembership(app, workspaceId, userId)) return { member: false as const };
      const existing = byId(workspaceId, id);
      if (existing) {
        const compatible = !existing.archived_at && existing.create_request === createRequest;
        return { member: true as const, existing, amount: latestAmountOf(workspaceId, id), compatible, holdings: holdings(existing) };
      }
      // Пропавшая из каталога монета не мешает повтору создания уже записанного места.
      if (scale === COIN_SCALE) {
        const coins = catalogue?.current ?? fallbackCoins(coinStarts(app, workspaceId, day).keys());
        if (!coins.some((coin) => coin.code === currency)) return { member: true as const, invalidCurrency: true as const };
      }
      if (positions.length) {
        const taken = app.db.prepare("SELECT 1 FROM place_positions WHERE workspace_id=? AND id=?");
        if (positions.some((item) => taken.get(workspaceId, item.id))) return { member: true as const, occupied: true };
      }
      const { next } = app.db.prepare("SELECT COALESCE(MAX(sort_order)+1,0) next FROM places WHERE workspace_id=?")
        .get(workspaceId) as { next: number };
      app.db.prepare(`INSERT INTO places(workspace_id,id,name,currency,kind,sort_order,version,created_at,created_by_user_id,create_request)
        VALUES (?,?,?,?,?,?,1,?,?,?)`).run(workspaceId, id, name, currency, kind, next, now.toISOString(), userId, createRequest);
      writeAmount(workspaceId, id, day, amountMinor, scale);
      positions.forEach((position, index) => insertPosition(app, workspaceId, id, position, index, day, now, prices.quotes.get(position.id)));
      const place = byId(workspaceId, id)!;
      return { member: true as const, place, amount: amountOf(workspaceId, id, day)!, holdings: holdings(place) };
    })();
    if (!outcome.member) return sendWorkspaceNotFound(reply);
    if ("invalidCurrency" in outcome) return reply.code(400).send(jsonError("VALIDATION", "currency must be an ISO 4217 code or a supported coin"));
    if ("occupied" in outcome) return reply.code(409).send(jsonError("IDEMPOTENCY_CONFLICT", "Position id already exists"));
    if ("existing" in outcome) {
      const current = { place: placeJson(outcome.existing), amount: outcome.amount ? placeAmountJson(outcome.amount) : null, ...outcome.holdings };
      return outcome.compatible
        ? reply.code(200).send(current)
        : reply.code(409).send(jsonError("IDEMPOTENCY_CONFLICT", "Place id already exists with different fields", { current }));
    }
    return reply.code(201).send({ place: placeJson(outcome.place), amount: placeAmountJson(outcome.amount), ...outcome.holdings });
  });

  app.put(`${prefix}/:placeId`, { preHandler: [app.requireWorkspaceMember, requireMutation], onSend: noStore }, async (request, reply) => {
    const { workspaceId, userId } = workspaceContext(request);
    const { placeId } = request.params as { placeId: string };
    const body = request.body as Record<string, unknown>;
    const { day, positions } = body;
    const now = new Date();
    const name = body.name === undefined ? undefined : normalizePlaceName(body.name);
    if (Object.keys(body).some((key) => !["name", "version", "day", "positions"].includes(key)) ||
      !isPlaceDay(day, now) || !Array.isArray(positions) ||
      (body.name !== undefined && (!name || !Number.isSafeInteger(body.version)))) {
      return reply.code(400).send(jsonError("VALIDATION", "Invalid wallet changes"));
    }
    const prices = await positionQuotes(app, positions, day, now);
    if ("status" in prices) return reply.code(prices.status).send(prices.body);
    const result = app.db.transaction(() => {
      if (!hasWorkspaceMembership(app, workspaceId, userId)) return { status: 404, body: jsonError("WORKSPACE_NOT_FOUND", "Workspace not found") };
      const place = byId(workspaceId, placeId);
      if (!place || place.archived_at) return { status: 404, body: jsonError("NOT_FOUND", "Place not found") };
      if (place.kind !== "shares") return { status: 400, body: jsonError("VALIDATION", "The place must hold shares") };
      if (name && name !== place.name && body.version !== place.version) {
        return { status: 409, body: jsonError("VERSION_CONFLICT", "Place was changed", { current: placeJson(place) }) };
      }
      const changes = preparePositionChanges(app, workspaceId, placeId, positions, day, now, prices.quotes);
      if ("status" in changes) return changes;
      if (name && name !== place.name) {
        app.db.prepare("UPDATE places SET name=?,version=version+1 WHERE workspace_id=? AND id=?").run(name, workspaceId, placeId);
      }
      changes.write();
      return { status: 200, body: { place: placeJson(byId(workspaceId, placeId)!), ...bootstrapPositions(app, workspaceId, day, placeId) } };
    })();
    return reply.code(result.status).send(result.body);
  });

  // Имя и порядок — по version, как у категорий. Тип и валюта задаются только при создании.
  app.patch(`${prefix}/:placeId`, { preHandler: [app.requireWorkspaceMember, requireMutation], onSend: noStore }, async (request, reply) => {
    if (rejectsWorkspaceId(request.body)) return reply.code(400).send(jsonError("VALIDATION", "workspaceId is defined by the route"));
    const { workspaceId, userId } = workspaceContext(request);
    const { placeId } = request.params as { placeId: string };
    const body = request.body as Record<string, unknown>;
    if (typeof body.version !== "number" || !Number.isInteger(body.version)) {
      return reply.code(400).send(jsonError("VALIDATION", "version is required"));
    }
    if (body.currency !== undefined || body.kind !== undefined) {
      return reply.code(400).send(jsonError("VALIDATION", "Currency and kind cannot be changed"));
    }
    const name = body.name === undefined ? undefined : normalizePlaceName(body.name);
    if (body.name !== undefined && !name) return reply.code(400).send(jsonError("VALIDATION", "name must contain 1-80 characters"));
    const sortOrder = body.sortOrder === undefined ? undefined : body.sortOrder;
    if (sortOrder !== undefined && (!Number.isInteger(sortOrder) || (sortOrder as number) < 0)) {
      return reply.code(400).send(jsonError("VALIDATION", "sortOrder must be a non-negative integer"));
    }
    const outcome = app.db.transaction(() => {
      if (!hasWorkspaceMembership(app, workspaceId, userId)) return { member: false as const };
      const current = byId(workspaceId, placeId);
      if (!current || current.archived_at) return { member: true as const, missing: true as const };
      if (current.version !== body.version) return { member: true as const, conflict: current };
      app.db.prepare(`UPDATE places SET name=?,sort_order=?,version=version+1
        WHERE workspace_id=? AND id=? AND version=?`)
        .run(name ?? current.name, sortOrder ?? current.sort_order, workspaceId, placeId, body.version);
      return { member: true as const, row: byId(workspaceId, placeId)! };
    })();
    if (!outcome.member) return sendWorkspaceNotFound(reply);
    if ("missing" in outcome) return notFound(reply);
    if ("conflict" in outcome) return reply.code(409).send(jsonError("VERSION_CONFLICT", "Place was changed", { current: placeJson(outcome.conflict) }));
    return placeJson(outcome.row);
  });

  /*
   * Удаление — архив: место пропадает у всех, суммы остаются в базе. Повтор безвреден: уже удалённое место отвечает
   * 200 тем же архивным местом, поэтому version здесь не нужна — второй участник, удаляющий то же место, не получит
   * конфликт.
   */
  app.delete(`${prefix}/:placeId`, { preHandler: [app.requireWorkspaceMember, requireMutation], onSend: noStore }, async (request, reply) => {
    if (rejectsWorkspaceId(request.body)) return reply.code(400).send(jsonError("VALIDATION", "workspaceId is defined by the route"));
    const { workspaceId, userId } = workspaceContext(request);
    const { placeId } = request.params as { placeId: string };
    const outcome = app.db.transaction(() => {
      if (!hasWorkspaceMembership(app, workspaceId, userId)) return { member: false as const };
      const row = byId(workspaceId, placeId);
      if (!row) return { member: true as const, missing: true as const };
      if (!row.archived_at) {
        app.db.prepare("UPDATE places SET archived_at=?,version=version+1 WHERE workspace_id=? AND id=? AND archived_at IS NULL")
          .run(new Date().toISOString(), workspaceId, placeId);
      }
      return { member: true as const, row: byId(workspaceId, placeId)! };
    })();
    if (!outcome.member) return sendWorkspaceNotFound(reply);
    if ("missing" in outcome) return notFound(reply);
    return placeJson(outcome.row);
  });

  // Сумма дня: последний сохранивший побеждает, повторное обновление за день заменяет строку.
  app.put(`${prefix}/:placeId/amounts/:day`, { preHandler: [app.requireWorkspaceMember, requireMutation], onSend: noStore }, async (request, reply) => {
    if (rejectsWorkspaceId(request.body)) return reply.code(400).send(jsonError("VALIDATION", "workspaceId is defined by the route"));
    const { workspaceId, userId } = workspaceContext(request);
    const { placeId, day } = request.params as { placeId: string; day: string };
    if (!isPlaceDay(day)) return reply.code(400).send(jsonError("VALIDATION", "day must be a calendar date that is not in the future"));
    const { amountMinor } = request.body as { amountMinor?: unknown };
    if (!isPlaceAmount(amountMinor)) return reply.code(400).send(jsonError("VALIDATION", "amountMinor must be a non-negative safe integer"));
    const outcome = app.db.transaction(() => {
      if (!hasWorkspaceMembership(app, workspaceId, userId)) return { member: false as const };
      const place = byId(workspaceId, placeId);
      if (!place || place.archived_at) return { member: true as const, missing: true as const };
      if (place.kind === "shares" && amountMinor !== 0) return { member: true as const, stocksOnly: true as const };
      // Валюта и число знаков закреплены первой суммой, даже если монеты больше нет у источника.
      const scale = latestAmountOf(workspaceId, placeId)!.scale;
      if (exceedsCoinLimit(scale, amountMinor)) return { member: true as const, tooManyCoins: true as const };
      writeAmount(workspaceId, placeId, day, amountMinor, scale);
      return { member: true as const, amount: amountOf(workspaceId, placeId, day)! };
    })();
    if (!outcome.member) return sendWorkspaceNotFound(reply);
    if ("missing" in outcome) return notFound(reply);
    if ("stocksOnly" in outcome) return reply.code(400).send(jsonError("VALIDATION", "Only positions determine the value of a shares wallet"));
    if ("tooManyCoins" in outcome) return tooManyCoins(reply);
    return placeAmountJson(outcome.amount);
  });
}
