import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { bootstrapWindowStart, localDateKey, requestTimeZone } from "./calendar.js";
import { moexQuote, moexUnavailable, paperOf, searchMoex, type Paper, type Quote } from "./moex.js";
import { isPlaceDay, normalizePlaceName } from "./place-input.js";
import { hasWorkspaceMembership, noStore, rejectsWorkspaceId, requireMutationOrigin, workspaceContext } from "./tenant-domain-guard.js";
import { isUuid, jsonError, normalizeCurrencyCode } from "./validation.js";

type PositionRow = {
  id: string;
  place_id: string;
  name: string;
  currency: string;
  sort_order: number;
  version: number;
  created_at: string;
  created_day: string;
  archived_at: string | null;
  archived_day: string | null;
  create_request: string;
  moex_secid: string | null;
  moex_board: string | null;
  moex_lost: number | null;
};

type DayRow = {
  position_id: string; day: string; shares_e6: number; price_e4: number; price_currency: string;
  moex_price_day: string | null; moex_closed: number | null;
};

function positionJson(row: PositionRow) {
  return {
    id: row.id, placeId: row.place_id, name: row.name, currency: row.currency, sortOrder: row.sort_order, version: row.version,
    moex: row.moex_secid ? { secid: row.moex_secid, board: row.moex_board!, lost: !!row.moex_lost } : null,
    createdAt: row.created_at, createdDay: row.created_day, archivedAt: row.archived_at, archivedDay: row.archived_day
  };
}

function dayJson(row: DayRow) {
  return { positionId: row.position_id, day: row.day, sharesE6: row.shares_e6, priceE4: row.price_e4, currency: row.price_currency,
    ...(row.moex_price_day ? { priceDay: row.moex_price_day } : {}) };
}

// В истории нужны и убранные акции, даже если само место уже вернули к одной сумме.
export function bootstrapPositions(app: FastifyInstance, workspaceId: string, today: string, placeId?: string) {
  const filter = placeId ? " AND p.place_id=?" : "";
  const params = placeId ? [placeId] : [];
  const since = bootstrapWindowStart(today);
  const positions = app.db.prepare(`SELECT p.* FROM place_positions p
    JOIN places m ON m.workspace_id=p.workspace_id AND m.id=p.place_id
    WHERE p.workspace_id=?${filter} AND m.archived_at IS NULL ORDER BY p.place_id,p.sort_order,p.created_at,p.id`)
    .all(workspaceId, ...params) as PositionRow[];
  const days = app.db.prepare(`SELECT d.* FROM position_days d
    JOIN place_positions p ON p.workspace_id=d.workspace_id AND p.id=d.position_id
    JOIN places m ON m.workspace_id=p.workspace_id AND m.id=p.place_id
    WHERE d.workspace_id=?${filter} AND m.archived_at IS NULL AND (d.day>=? OR d.day=(
      SELECT MAX(prev.day) FROM position_days prev
      WHERE prev.workspace_id=d.workspace_id AND prev.position_id=d.position_id AND prev.day<?))
    ORDER BY d.position_id,d.day`).all(workspaceId, ...params, since, since) as DayRow[];
  return { positions: positions.map(positionJson), positionDays: days.map(dayJson) };
}

// Разбираем десятичную запись целиком, без умножения дробного Number и округлений.
export function scaled(value: unknown, digits: number) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const match = /^(\d+)(?:[.,](\d+))?$/.exec(String(value));
  if (!match || (match[2]?.length ?? 0) > digits) return null;
  const integer = Number(match[1] + (match[2] ?? "").padEnd(digits, "0"));
  return Number.isSafeInteger(integer) ? integer : null;
}

function fields(body: Record<string, unknown>) {
  const shares = scaled(body.shares, 6);
  const price = scaled(body.price, 4);
  return shares === null || price === null ? null : { shares, price };
}

export function positionInput(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input) || rejectsWorkspaceId(input)) return null;
  const body = input as Record<string, unknown>;
  const name = normalizePlaceName(body.name);
  const currency = normalizeCurrencyCode(body.currency);
  const values = fields(body);
  const moex = paperOf(body.moex);
  if (body.moex !== undefined && !moex) return null;
  return isUuid(body.id) && name && currency && values ? { id: body.id, name, currency, ...values, ...(moex ? { moex } : {}) } : null;
}

export type NewPosition = NonNullable<ReturnType<typeof positionInput>>;

function positionRequest(placeId: string, item: NewPosition, day: unknown, tz?: unknown) {
  return JSON.stringify([placeId, item.name, item.currency, item.shares, item.price, day ?? null, day === undefined ? tz : null, ...(item.moex ? [item.moex] : [])]);
}

type DayValues = { shares: number; price: number; priceDay?: string; closed?: boolean };

function latestDay(app: FastifyInstance, workspaceId: string, id: string) {
  return app.db.prepare("SELECT * FROM position_days WHERE workspace_id=? AND position_id=? ORDER BY day DESC LIMIT 1")
    .get(workspaceId, id) as DayRow;
}

export function writeDay(app: FastifyInstance, workspaceId: string, id: string, day: string, values: DayValues) {
  const { shares, price, priceDay, closed } = values;
  // У ручной правки за прошлый день своя валюта, включая промежутки между записями.
  // Для привязки и котировок берём валюту самой бумаги, даже при замене строки за сегодня.
  const row = app.db.prepare(`INSERT INTO position_days(workspace_id,position_id,day,shares_e6,price_e4,moex_price_day,moex_closed,price_currency)
    SELECT p.workspace_id,p.id,?,?,?,?,?,COALESCE((
      SELECT d.price_currency FROM position_days d
      WHERE ? IS NULL AND d.workspace_id=p.workspace_id AND d.position_id=p.id AND d.day<=?
      ORDER BY d.day DESC LIMIT 1
    ),p.currency) FROM place_positions p WHERE p.workspace_id=? AND p.id=?
    ON CONFLICT(workspace_id,position_id,day) DO UPDATE SET shares_e6=excluded.shares_e6,
      price_e4=excluded.price_e4,price_currency=excluded.price_currency,moex_price_day=excluded.moex_price_day,moex_closed=excluded.moex_closed
    RETURNING *`).get(day, shares, price, priceDay ?? null, priceDay ? Number(!!closed) : null, priceDay ?? null, day, workspaceId, id) as DayRow;
  return dayJson(row);
}

// Оба маршрута вызывают запись внутри транзакции кошелька или отдельной акции.
export function insertPosition(app: FastifyInstance, workspaceId: string, placeId: string, item: NewPosition,
  order: number, day: string, now: Date, quote?: Quote, createRequest = positionRequest(placeId, item, day)) {
  const row = app.db.prepare(`INSERT INTO place_positions(workspace_id,id,place_id,name,currency,sort_order,created_at,created_day,create_request,
    moex_secid,moex_board,moex_lost) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`)
    .get(workspaceId, item.id, placeId, item.name, quote?.currency ?? item.currency, order, now.toISOString(), day, createRequest,
      item.moex?.secid ?? null, item.moex?.board ?? null, item.moex ? 0 : null) as PositionRow;
  return { position: positionJson(row), day: writeDay(app, workspaceId, item.id, day, { ...item, ...quote }) };
}

const invalid = (message: string) => ({ status: 400, body: jsonError("VALIDATION", message) });
const missing = { status: 404, body: jsonError("NOT_FOUND", "Position or place not found") };
type Result = { status: number; body: unknown };

const manualPrice = { status: 400, body: jsonError("MOEX_PRICE", "Цена с Мосбиржи. Чтобы вписать свою, отвяжите бумагу.") };

// Одна проверка для PUT дня и общей кнопки «Сохранить». Количество можно прислать без цены.
function editedDay(app: FastifyInstance, workspaceId: string, row: PositionRow, day: string, body: Record<string, unknown>): DayValues | Result {
  if (!row.moex_secid) return fields(body) ?? invalid("Invalid shares or price");
  const last = latestDay(app, workspaceId, row.id);
  const shares = scaled(body.shares, 6);
  if (shares === null || day < last.day) return invalid("Invalid day or shares");
  if (body.price !== undefined && scaled(body.price, 4) !== last.price_e4) {
    return manualPrice;
  }
  return { shares, price: last.price_e4, priceDay: last.moex_price_day ?? last.day, closed: !!last.moex_closed };
}

const lostPaper = { status: 409, body: jsonError("MOEX_LOST", "Бумага больше не торгуется. Выберите другую.") };

function setLink(app: FastifyInstance, workspaceId: string, id: string, paper: Paper | null, currency: string, lost = false) {
  return app.db.prepare(`UPDATE place_positions SET moex_secid=?,moex_board=?,moex_lost=?,currency=?
    WHERE workspace_id=? AND id=? RETURNING *`).get(paper?.secid ?? null, paper?.board ?? null,
    paper ? Number(lost) : null, currency, workspaceId, id) as PositionRow;
}

// Запросы к бирже завершаются до начала транзакции кошелька.
export async function positionQuotes(app: FastifyInstance, items: unknown[], day: string, now: Date) {
  const quotes = new Map<string, Quote>();
  for (const input of items) {
    if (!input || typeof input !== "object" || !("moex" in input) || input.moex === null) continue;
    const paper = paperOf(input.moex);
    if (!paper || !("id" in input) || !isUuid(input.id) || day < localDateKey(now, "Etc/GMT+12")) return invalid("Invalid position or day");
    let quote;
    try { quote = await moexQuote(app, paper); }
    catch (error) { return moexUnavailable(app, error); }
    if (!quote) return lostPaper;
    quotes.set(input.id, quote);
  }
  return { quotes };
}

// В PUT кошелька передают только затронутые строки. Проверяем весь список до первой
// записи, внутри той же транзакции, что и название кошелька.
export function preparePositionChanges(app: FastifyInstance, workspaceId: string, placeId: string,
  changes: unknown[], day: string, now: Date, quotes: Map<string, Quote>) {
  const find = app.db.prepare("SELECT * FROM place_positions WHERE workspace_id=? AND id=?");
  const ids = new Set<string>();
  const writes: Array<() => void> = [];
  let next = app.db.prepare("SELECT COALESCE(MAX(sort_order)+1,0) FROM place_positions WHERE workspace_id=? AND place_id=?")
    .pluck().get(workspaceId, placeId) as number;
  for (const change of changes) {
    if (!change || typeof change !== "object" || Array.isArray(change) || rejectsWorkspaceId(change)) return invalid("Invalid position");
    const item = change as Record<string, unknown>;
    if (Object.keys(item).some((key) => !["id", "currency", "name", "version", "shares", "price", "removed", "moex"].includes(key))) {
      return invalid("Unexpected position field");
    }
    const { id } = item;
    if (!isUuid(id) || ids.has(id)) return invalid("Invalid or duplicate position id");
    ids.add(id);
    const current = find.get(workspaceId, id) as PositionRow | undefined;
    if (item.currency !== undefined) {
      const added = positionInput(item);
      if (!added || item.removed !== undefined || item.version !== undefined) return invalid("Invalid new position");
      if (current) {
        if (!current.archived_at && current.create_request === positionRequest(placeId, added, day)) continue;
        return { status: 409, body: jsonError("IDEMPOTENCY_CONFLICT", "Position id already exists") };
      }
      const order = next++;
      writes.push(() => insertPosition(app, workspaceId, placeId, added, order, day, now, quotes.get(id)));
      continue;
    }
    if (!current || current.place_id !== placeId || day < current.created_day) return invalid("Invalid position or day");
    if (item.removed === true) {
      if (Object.keys(item).length !== 2) return invalid("Unexpected fields for removal");
      if (!current.archived_at) writes.push(() => app.db.prepare(`UPDATE place_positions SET archived_at=?,archived_day=?,version=version+1
        WHERE workspace_id=? AND id=?`).run(now.toISOString(), day, workspaceId, id));
      continue;
    }
    if (current.archived_at || item.removed !== undefined) return invalid("Invalid position");
    if (item.name !== undefined) {
      const name = normalizePlaceName(item.name);
      if (!name || !Number.isSafeInteger(item.version)) return invalid("Invalid position name or version");
      if (name !== current.name) {
        if (item.version !== current.version) {
          return { status: 409, body: jsonError("VERSION_CONFLICT", "Position was changed", { position: positionJson(current) }) };
        }
        writes.push(() => app.db.prepare("UPDATE place_positions SET name=?,version=version+1 WHERE workspace_id=? AND id=?")
          .run(name, workspaceId, id));
      }
    }
    if (item.moex !== undefined) {
      const paper = paperOf(item.moex);
      const quote = quotes.get(id);
      const shares = scaled(item.shares, 6);
      if (shares === null || day < latestDay(app, workspaceId, id).day) return invalid("Invalid day or shares");
      if (item.moex !== null && (!paper || !quote)) return invalid("Invalid paper");
      if (quote && item.price !== undefined && scaled(item.price, 4) !== quote.price) return manualPrice;
      const values = quote ? { shares, ...quote } : fields(item);
      if (!values) return invalid("Invalid price");
      writes.push(() => {
        setLink(app, workspaceId, id, paper ?? null, quote?.currency ?? current.currency);
        writeDay(app, workspaceId, id, day, values);
      });
    } else if (item.shares !== undefined || item.price !== undefined || item.name === undefined) {
      const values = editedDay(app, workspaceId, current, day, item);
      if ("status" in values) return values;
      writes.push(() => writeDay(app, workspaceId, id, day, values));
    }
  }
  return { write: () => { for (const write of writes) write(); } };
}

export async function registerPositionRoutes(app: FastifyInstance): Promise<void> {
  const root = "/api/workspaces/:workspaceId";
  const path = `${root}/positions/:positionId`;
  const guard = (request: FastifyRequest, reply: FastifyReply) => requireMutationOrigin(app, request, reply);
  const options = { preHandler: [app.requireWorkspaceMember, guard], onSend: noStore };

  // Проверки места, акции и запись проходят вместе. Ответ отправляется после фиксации.
  function change(write: (workspaceId: string, params: Record<string, string>, body: Record<string, unknown>) => Result) {
    return async (request: FastifyRequest, reply: FastifyReply) => {
      const { workspaceId, userId } = workspaceContext(request);
      const result = app.db.transaction(() => {
        if (!hasWorkspaceMembership(app, workspaceId, userId)) return { status: 404, body: jsonError("WORKSPACE_NOT_FOUND", "Workspace not found") };
        if (rejectsWorkspaceId(request.body)) return invalid("workspaceId is defined by the route");
        return write(workspaceId, request.params as Record<string, string>, request.body as Record<string, unknown>);
      })();
      return reply.code(result.status).send(result.body);
    };
  }

  const byId = (workspaceId: string, id: string) => app.db.prepare(`SELECT p.* FROM place_positions p
    JOIN places m ON m.workspace_id=p.workspace_id AND m.id=p.place_id
    WHERE p.workspace_id=? AND p.id=? AND m.archived_at IS NULL`).get(workspaceId, id) as PositionRow | undefined;

  const read = { preHandler: app.requireWorkspaceMember, onSend: noStore };
  app.get(`${root}/moex/search`, read, async (request, reply) => {
    const { q } = request.query as { q?: unknown };
    if (typeof q !== "string" || q.trim().length < 2 || q.length > 80) {
      return reply.code(400).send(jsonError("VALIDATION", "Expected 2 to 80 characters"));
    }
    try { return { securities: await searchMoex(app, q.trim()) }; }
    catch (error) { return reply.code(502).send(moexUnavailable(app, error).body); }
  });

  // Предпросмотр в ещё не сохранённом кошельке. При записи цену также берёт сервер.
  app.get(`${root}/moex/quote`, read, async (request, reply) => {
    const paper = paperOf(request.query);
    if (!paper) return reply.code(400).send(jsonError("VALIDATION", "Invalid paper"));
    let quote;
    try { quote = await moexQuote(app, paper); }
    catch (error) { return reply.code(502).send(moexUnavailable(app, error).body); }
    if (!quote) return reply.code(lostPaper.status).send(lostPaper.body);
    return { priceE4: quote.price, priceDay: quote.priceDay, currency: quote.currency };
  });

  app.post(`${path}/moex`, options, async (request, reply) => {
    const { workspaceId } = workspaceContext(request);
    const { positionId } = request.params as { positionId: string };
    const body = request.body as Record<string, unknown>;
    if (rejectsWorkspaceId(body)) return reply.code(400).send(invalid("workspaceId is defined by the route").body);
    const position = byId(workspaceId, positionId);
    if (!position || position.archived_at) return reply.code(404).send(missing.body);
    const refresh = body.refresh === true;
    const paper = refresh ? positionJson(position).moex : paperOf(body);
    if (!paper) return reply.code(400).send(invalid("Invalid paper").body);
    let quote: Quote | null;
    try { quote = await moexQuote(app, paper); }
    catch (error) { return reply.code(502).send(moexUnavailable(app, error).body); }

    return change(() => {
      const current = byId(workspaceId, positionId);
      if (!current || current.archived_at) return missing;
      const last = latestDay(app, workspaceId, positionId);
      const same = current.moex_secid === paper.secid && current.moex_board === paper.board;
      if (refresh && !same) return { status: 200, body: { position: positionJson(current), day: dayJson(last) } };
      if (!quote && same) {
        const lost = setLink(app, workspaceId, positionId, paper, current.currency, true);
        return { status: 200, body: { position: positionJson(lost), day: dayJson(last) } };
      }
      if (!quote) return lostPaper;
      const price = quote;
      const binding = !same || !!current.moex_lost || current.currency !== price.currency;
      const now = new Date();
      const today = localDateKey(now, requestTimeZone(body.tz));
      if (binding && today < last.day) return invalid("Invalid day");
      const row = binding ? setLink(app, workspaceId, positionId, paper, price.currency) : current;
      let day = dayJson(last);
      if (binding) {
        // PREVDATE может быть до привязки. Предыдущие дни не переписываем.
        day = writeDay(app, workspaceId, positionId, today, { shares: last.shares_e6, ...price });
      } else if (price.priceDay === localDateKey(now, "Europe/Moscow") && price.priceDay <= today && price.priceDay >= last.day &&
          !(last.moex_closed && price.priceDay === last.moex_price_day) &&
          (price.priceDay !== last.moex_price_day || price.price !== last.price_e4)) {
        // В выходной не переносим PREVPRICE задним числом. Закрытие важнее LAST.
        day = writeDay(app, workspaceId, positionId, price.priceDay, { shares: last.shares_e6, ...price });
      }
      return { status: 200, body: { position: positionJson(row), day } };
    })(request, reply);
  });

  app.delete(`${path}/moex`, options, change((workspaceId, params) => {
    const current = byId(workspaceId, params.positionId!);
    if (!current || current.archived_at) return missing;
    const row = setLink(app, workspaceId, current.id, null, current.currency);
    return { status: 200, body: { position: positionJson(row), day: dayJson(latestDay(app, workspaceId, row.id)) } };
  }));

  app.post(`${root}/places/:placeId/positions`, options, change((workspaceId, { placeId }, body) => {
    const item = positionInput(body.id === undefined ? { ...body, id: randomUUID() } : body);
    if (item?.moex) return invalid("Use the position link route");
    if (!placeId || !item) return invalid("Expected a UUID, name, fiat currency, shares (up to 6 decimals) and price (up to 4)");
    const { id } = item;
    const now = new Date();
    const day = body.day === undefined ? localDateKey(now, requestTimeZone(body.tz)) : body.day;
    if (!isPlaceDay(day, now)) return invalid("Invalid day");
    const place = app.db.prepare("SELECT kind FROM places WHERE workspace_id=? AND id=? AND archived_at IS NULL")
      .get(workspaceId, placeId) as { kind: string } | undefined;
    if (!place) return missing;
    const createRequest = positionRequest(placeId, item, body.day, body.tz);
    const existing = app.db.prepare("SELECT * FROM place_positions WHERE workspace_id=? AND id=?").get(workspaceId, id) as PositionRow | undefined;
    if (existing) {
      const last = latestDay(app, workspaceId, id);
      const current = { position: positionJson(existing), day: dayJson(last) };
      return !existing.archived_at && existing.create_request === createRequest
        ? { status: 200, body: current }
        : { status: 409, body: jsonError("IDEMPOTENCY_CONFLICT", "Position id already exists", { current }) };
    }
    if (place.kind !== "shares") return invalid("The place must hold shares");
    const next = app.db.prepare("SELECT COALESCE(MAX(sort_order)+1,0) FROM place_positions WHERE workspace_id=? AND place_id=?")
      .pluck().get(workspaceId, placeId);
    return { status: 201, body: insertPosition(app, workspaceId, placeId, item, next as number, day, now, undefined, createRequest) };
  }));

  app.patch(path, options, change((workspaceId, params, body) => {
    const current = byId(workspaceId, params.positionId!);
    if (!current || current.archived_at) return missing;
    if (body.currency !== undefined) return invalid("Position currency cannot be changed");
    const name = body.name === undefined ? current.name : normalizePlaceName(body.name);
    const order = body.sortOrder === undefined ? current.sort_order : body.sortOrder;
    if (!name || !Number.isSafeInteger(order) || (order as number) < 0 || !Number.isSafeInteger(body.version)) {
      return invalid("Invalid name, sortOrder or version");
    }
    if (current.version !== body.version) {
      return { status: 409, body: jsonError("VERSION_CONFLICT", "Position was changed", { current: positionJson(current) }) };
    }
    const row = app.db.prepare(`UPDATE place_positions SET name=?,sort_order=?,version=version+1
      WHERE workspace_id=? AND id=? RETURNING *`).get(name, order, workspaceId, current.id) as PositionRow;
    return { status: 200, body: positionJson(row) };
  }));

  app.put(`${path}/days/:day`, options, change((workspaceId, params, body) => {
    const current = byId(workspaceId, params.positionId!);
    if (!current || current.archived_at) return missing;
    if (body.currency !== undefined) return invalid("Position currency cannot be changed");
    if (!isPlaceDay(params.day) || params.day < current.created_day) return invalid("Invalid day");
    const values = editedDay(app, workspaceId, current, params.day, body);
    if ("status" in values) return values;
    return { status: 200, body: writeDay(app, workspaceId, current.id, params.day, values) };
  }));

  app.delete(path, options, change((workspaceId, params, body) => {
    const current = byId(workspaceId, params.positionId!);
    if (!current) return missing;
    if (current.archived_at) return { status: 200, body: positionJson(current) };
    const now = new Date();
    const row = app.db.prepare(`UPDATE place_positions SET archived_at=?,archived_day=?,version=version+1
      WHERE workspace_id=? AND id=? RETURNING *`)
      .get(now.toISOString(), localDateKey(now, requestTimeZone(body.tz)), workspaceId, current.id) as PositionRow;
    return { status: 200, body: positionJson(row) };
  }));
}
