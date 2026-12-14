import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { bootstrapWindowStart, localDateKey, requestTimeZone } from "./calendar.js";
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
};

type DayRow = { position_id: string; day: string; shares_e6: number; price_e4: number };

function positionJson(row: PositionRow) {
  return {
    id: row.id, placeId: row.place_id, name: row.name, currency: row.currency, sortOrder: row.sort_order, version: row.version,
    createdAt: row.created_at, createdDay: row.created_day, archivedAt: row.archived_at, archivedDay: row.archived_day
  };
}

function dayJson(row: DayRow) {
  return { positionId: row.position_id, day: row.day, sharesE6: row.shares_e6, priceE4: row.price_e4 };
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
function scaled(value: unknown, digits: number) {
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
  return isUuid(body.id) && name && currency && values ? { id: body.id, name, currency, ...values } : null;
}

export type NewPosition = NonNullable<ReturnType<typeof positionInput>>;

function positionRequest(placeId: string, item: NewPosition, day: unknown, tz?: unknown) {
  return JSON.stringify([placeId, item.name, item.currency, item.shares, item.price, day ?? null, day === undefined ? tz : null]);
}

function writeDay(app: FastifyInstance, workspaceId: string, id: string, day: string, { shares, price }: { shares: number; price: number }) {
  const row = app.db.prepare(`INSERT INTO position_days(workspace_id,position_id,day,shares_e6,price_e4) VALUES (?,?,?,?,?)
    ON CONFLICT(workspace_id,position_id,day) DO UPDATE SET shares_e6=excluded.shares_e6,price_e4=excluded.price_e4
    RETURNING *`).get(workspaceId, id, day, shares, price) as DayRow;
  return dayJson(row);
}

// Оба маршрута вызывают запись внутри транзакции кошелька или отдельной акции.
export function insertPosition(app: FastifyInstance, workspaceId: string, placeId: string, item: NewPosition,
  order: number, day: string, now: Date, createRequest = positionRequest(placeId, item, day)) {
  const row = app.db.prepare(`INSERT INTO place_positions(workspace_id,id,place_id,name,currency,sort_order,created_at,created_day,create_request)
    VALUES (?,?,?,?,?,?,?,?,?) RETURNING *`).get(workspaceId, item.id, placeId, item.name, item.currency, order, now.toISOString(), day, createRequest) as PositionRow;
  return { position: positionJson(row), day: writeDay(app, workspaceId, item.id, day, item) };
}

const invalid = (message: string) => ({ status: 400, body: jsonError("VALIDATION", message) });
const missing = { status: 404, body: jsonError("NOT_FOUND", "Position or place not found") };
type Result = { status: number; body: unknown };

// В PUT кошелька передают только затронутые строки. Проверяем весь список до первой
// записи, внутри той же транзакции, что и название кошелька.
export function preparePositionChanges(app: FastifyInstance, workspaceId: string, placeId: string,
  changes: unknown[], day: string, now: Date) {
  const find = app.db.prepare("SELECT * FROM place_positions WHERE workspace_id=? AND id=?");
  const ids = new Set<string>();
  const writes: Array<() => void> = [];
  let next = app.db.prepare("SELECT COALESCE(MAX(sort_order)+1,0) FROM place_positions WHERE workspace_id=? AND place_id=?")
    .pluck().get(workspaceId, placeId) as number;
  for (const change of changes) {
    if (!change || typeof change !== "object" || Array.isArray(change) || rejectsWorkspaceId(change)) return invalid("Invalid position");
    const item = change as Record<string, unknown>;
    if (Object.keys(item).some((key) => !["id", "currency", "name", "version", "shares", "price", "removed"].includes(key))) {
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
      writes.push(() => insertPosition(app, workspaceId, placeId, added, order, day, now));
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
    if (item.shares !== undefined || item.price !== undefined || item.name === undefined) {
      const values = fields(item);
      if (!values) return invalid("Invalid shares or price");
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

  app.post(`${root}/places/:placeId/positions`, options, change((workspaceId, { placeId }, body) => {
    const item = positionInput(body.id === undefined ? { ...body, id: randomUUID() } : body);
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
      const last = app.db.prepare("SELECT * FROM position_days WHERE workspace_id=? AND position_id=? ORDER BY day DESC LIMIT 1")
        .get(workspaceId, id) as DayRow;
      const current = { position: positionJson(existing), day: dayJson(last) };
      return !existing.archived_at && existing.create_request === createRequest
        ? { status: 200, body: current }
        : { status: 409, body: jsonError("IDEMPOTENCY_CONFLICT", "Position id already exists", { current }) };
    }
    if (place.kind !== "shares") return invalid("The place must hold shares");
    const next = app.db.prepare("SELECT COALESCE(MAX(sort_order)+1,0) FROM place_positions WHERE workspace_id=? AND place_id=?")
      .pluck().get(workspaceId, placeId);
    return { status: 201, body: insertPosition(app, workspaceId, placeId, item, next as number, day, now, createRequest) };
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
    const values = fields(body);
    if (!values || !isPlaceDay(params.day) || params.day < current.created_day) return invalid("Invalid day, shares or price");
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
