import { categoryColumn, changeCategory, recordCategory, validateCategory, type LoanColumns, type RecordCategory } from "./debts.js";
import { DEBT_CATEGORY } from "./shared/debts.js";
import { injectedPrincipal } from "./workspace-injection.js";
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { normalizeCategoryName, parseEmoji } from "./categories.js";
import { incomeCategoryNameKey } from "./db.js";
import { hasWorkspaceMembership, noStore, rejectsWorkspaceId, requireMutationOrigin, sendWorkspaceNotFound, workspaceContext } from "./tenant-domain-guard.js";
import { isCurrency, isTimestamp, isUuid, jsonError, repeatedQueryError } from "./validation.js";

/*
 * Доходы — отдельный учёт рядом с тратами: своя таблица, свой список категорий, свои маршруты. С расходами они
 * встречаются только в аналитике («Итог»), поэтому ни одна сумма трат не может случайно захватить зарплату.
 * Контракт записи тот же, что у расхода (id от клиента, версия, мягкое удаление), но без тегов, деления и
 * операций с карты.
 */

export type IncomeCategoryRow = {
  workspace_id: string;
  id: string;
  name: string;
  name_key: string;
  sort_order: number;
  color: string | null;
  emoji: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
};

export type IncomeRow = LoanColumns & {
  workspace_id: string;
  id: string;
  amount_minor: number;
  currency: string;
  occurred_at: string;
  note: string | null;
  created_by_user_id: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
};

export type IncomeInput = RecordCategory & {
  id: string;
  amountMinor: number;
  currency: string;
  occurredAt: string;
  note?: string | null;
  version?: number;
};

export function incomeCategoryJson(row: IncomeCategoryRow) {
  return {
    id: row.id,
    name: row.name,
    sortOrder: row.sort_order,
    color: row.color,
    emoji: row.emoji,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at
  };
}

export function incomeJson(row: IncomeRow) {
  return {
    id: row.id,
    amountMinor: row.amount_minor,
    currency: row.currency,
    ...recordCategory(row),
    occurredAt: row.occurred_at,
    note: row.note,
    createdByUserId: row.created_by_user_id,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at
  };
}

type IncomeJson = ReturnType<typeof incomeJson>;
export type IncomeChange = { income?: IncomeJson; error?: string; code?: string; current?: IncomeJson };

export const INCOME_CATEGORIES_ORDERED = `SELECT * FROM income_categories WHERE workspace_id=? ORDER BY sort_order,name`;

function validate(input: IncomeInput): string | undefined {
  if (!isUuid(input.id)) return "id must be a UUID";
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) return "amountMinor must be a positive safe integer";
  if (!isCurrency(input.currency)) return "currency must be an ISO 4217 code";
  const categoryError = validateCategory(input);
  if (categoryError) return categoryError;
  if (!isTimestamp(input.occurredAt)) return "occurredAt must be an ISO timestamp";
  if (input.note !== undefined && input.note !== null && (typeof input.note !== "string" || input.note.length > 500)) return "note must be at most 500 characters";
  return undefined;
}

function normalizedNote(note: string | null | undefined): string | null {
  return note?.trim() || null;
}

function readIncome(app: FastifyInstance, workspaceId: string, id: string): IncomeRow | undefined {
  return app.db.prepare("SELECT * FROM incomes WHERE workspace_id=? AND id=?").get(workspaceId, id) as IncomeRow | undefined;
}

/* `createdByUserId` приходит от маршрута, а не из тела запроса: автора нельзя назначить чужим id. */
export function createIncome(
  app: FastifyInstance,
  workspaceId: string,
  input: IncomeInput,
  createdByUserId: string | null
): { status: "created" | "existing"; income: IncomeJson } | { error: string; code?: string; current?: IncomeJson } {
  const error = validate(input);
  if (error) return { error };
  const existing = readIncome(app, workspaceId, input.id);
  if (existing) {
    const compatible = existing.amount_minor === input.amountMinor
      && existing.currency === input.currency
      && existing.category_id === categoryColumn(input.categoryId)
      && existing.returned_on === (input.returnedOn ?? null)
      && existing.occurred_at === new Date(input.occurredAt).toISOString()
      && existing.note === normalizedNote(input.note);
    return compatible
      ? { status: "existing", income: incomeJson(existing) }
      : { error: "Income id already exists with different fields", code: "IDEMPOTENCY_CONFLICT", current: incomeJson(existing) };
  }
  const category = input.categoryId === DEBT_CATEGORY.id || app.db.prepare(`SELECT 1 FROM income_categories
    WHERE workspace_id=? AND id=? AND archived_at IS NULL`).get(workspaceId, input.categoryId);
  if (!category) return { error: "Income category not found or archived", code: "CATEGORY_INVALID" };
  const now = new Date().toISOString();
  app.db.prepare(`INSERT INTO incomes
    (workspace_id,id,amount_minor,currency,category_id,returned_on,occurred_at,note,created_by_user_id,version,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,1,?,?)`)
    .run(workspaceId, input.id, input.amountMinor, input.currency, categoryColumn(input.categoryId), input.returnedOn ?? null,
      new Date(input.occurredAt).toISOString(), normalizedNote(input.note), createdByUserId, now, now);
  return { status: "created", income: incomeJson(readIncome(app, workspaceId, input.id)!) };
}

export function updateIncome(
  app: FastifyInstance,
  workspaceId: string,
  id: string,
  input: Partial<IncomeInput> & { version: number }
): IncomeChange {
  const current = readIncome(app, workspaceId, id);
  if (!current) return { error: "Income not found", code: "NOT_FOUND" };
  if (current.version !== input.version) return { error: "Income was changed", code: "VERSION_CONFLICT", current: incomeJson(current) };
  // Пропущенное поле остаётся прежним, а `null` у обязательного — ошибка, а не «оставить как было»: иначе такая
  // правка проходила бы и заодно возвращала удалённую запись.
  const nulled = (["amountMinor", "currency", "categoryId", "occurredAt"] as const).find((key) => input[key] === null);
  if (nulled) return { error: `${nulled} cannot be null`, code: "VALIDATION" };
  const merged: IncomeInput = {
    id,
    amountMinor: input.amountMinor ?? current.amount_minor,
    currency: input.currency ?? current.currency,
    ...changeCategory(input, current),
    occurredAt: input.occurredAt ?? current.occurred_at,
    note: input.note === undefined ? current.note : input.note
  };
  const error = validate(merged);
  if (error) return { error, code: "VALIDATION" };
  const category = app.db.prepare("SELECT archived_at FROM income_categories WHERE workspace_id=? AND id=?")
    .get(workspaceId, merged.categoryId) as { archived_at: string | null } | undefined;
  // Как и у трат: скрытая категория остаётся у своей записи, чтобы сумму и дату можно было править, но выбрать её заново нельзя.
  if (merged.categoryId !== DEBT_CATEGORY.id && (!category || (category.archived_at && merged.categoryId !== current.category_id))) {
    return { error: "Income category not found or archived", code: "CATEGORY_INVALID" };
  }
  app.db.prepare(`UPDATE incomes SET amount_minor=?,currency=?,category_id=?,returned_on=?,occurred_at=?,note=?,deleted_at=NULL,
    version=version+1,updated_at=? WHERE workspace_id=? AND id=? AND version=?`)
    .run(merged.amountMinor, merged.currency, categoryColumn(merged.categoryId), merged.returnedOn ?? null, new Date(merged.occurredAt).toISOString(),
      normalizedNote(merged.note), new Date().toISOString(), workspaceId, id, input.version);
  return { income: incomeJson(readIncome(app, workspaceId, id)!) };
}

export function deleteIncome(app: FastifyInstance, workspaceId: string, id: string, version: number): IncomeChange {
  const current = readIncome(app, workspaceId, id);
  if (!current) return { error: "Income not found", code: "NOT_FOUND" };
  if (current.version !== version) return { error: "Income was changed", code: "VERSION_CONFLICT", current: incomeJson(current) };
  const now = new Date().toISOString();
  app.db.prepare(`UPDATE incomes SET deleted_at=?,updated_at=?,version=version+1
    WHERE workspace_id=? AND id=? AND version=?`).run(now, now, workspaceId, id, version);
  return { income: incomeJson(readIncome(app, workspaceId, id)!) };
}

function sendResult(reply: FastifyReply, result: IncomeChange) {
  if (!result.error) return reply.send(result.income);
  const status = result.code === "NOT_FOUND" ? 404 : result.code === "VERSION_CONFLICT" || result.code === "IDEMPOTENCY_CONFLICT" ? 409 : 400;
  return reply.code(status).send(jsonError(result.code ?? "VALIDATION", result.error,
    result.current ? { current: result.current } : undefined));
}

function parseColor(value: unknown): string | null | false {
  if (value === undefined || value === null) return null;
  const color = String(value);
  return /^#[0-9a-f]{6}$/i.test(color) ? color : false;
}

async function registerIncomeCategoryRoutes(app: FastifyInstance): Promise<void> {
  const prefix = "/api/workspaces/:workspaceId/income-categories";
  const requireMutation = (request: FastifyRequest, reply: FastifyReply) => requireMutationOrigin(app, request, reply);
  const byId = (workspaceId: string, id: string) => app.db.prepare("SELECT * FROM income_categories WHERE workspace_id=? AND id=?")
    .get(workspaceId, id) as IncomeCategoryRow | undefined;
  // Имя занимают и скрытые категории: вернуть скрытую можно именно по имени.
  const byName = (workspaceId: string, name: string) => app.db.prepare("SELECT * FROM income_categories WHERE workspace_id=? AND name_key=?")
    .get(workspaceId, incomeCategoryNameKey(name)) as IncomeCategoryRow | undefined;

  app.get(prefix, { preHandler: app.requireWorkspaceMember, onSend: noStore }, async (request) => {
    const { workspaceId } = workspaceContext(request);
    const query = request.query as { includeArchived?: string };
    const rows = app.db.prepare(`SELECT * FROM income_categories WHERE workspace_id=?
      ${query.includeArchived === "true" ? "" : "AND archived_at IS NULL"} ORDER BY sort_order,name`).all(workspaceId) as IncomeCategoryRow[];
    return { categories: rows.map(incomeCategoryJson) };
  });

  app.post(prefix, { preHandler: [app.requireWorkspaceMember, requireMutation], onSend: noStore }, async (request, reply) => {
    if (rejectsWorkspaceId(request.body)) return reply.code(400).send(jsonError("VALIDATION", "workspaceId is defined by the route"));
    const { workspaceId, userId } = workspaceContext(request);
    const body = request.body as Record<string, unknown>;
    const id = body.id === undefined ? randomUUID() : body.id;
    if (!isUuid(id)) return reply.code(400).send(jsonError("VALIDATION", "id must be a UUID"));
    const name = normalizeCategoryName(body.name);
    if (!name) return reply.code(400).send(jsonError("VALIDATION", "name must contain 1-80 characters"));
    const sortOrder = body.sortOrder === undefined ? undefined : Number(body.sortOrder);
    if (sortOrder !== undefined && (!Number.isInteger(sortOrder) || sortOrder < 0)) {
      return reply.code(400).send(jsonError("VALIDATION", "sortOrder must be a non-negative integer"));
    }
    const color = parseColor(body.color);
    if (color === false) return reply.code(400).send(jsonError("VALIDATION", "color must be #RRGGBB"));
    const parsedEmoji = parseEmoji(body.emoji);
    if (parsedEmoji === false) return reply.code(400).send(jsonError("VALIDATION", "emoji must be a single emoji"));
    const emoji = parsedEmoji ?? null;
    const outcome = app.db.transaction(() => {
      if (!hasWorkspaceMembership(app, workspaceId, userId)) return { member: false as const };
      const existing = byId(workspaceId, id);
      if (existing) {
        const compatible = existing.name === name && existing.color === color && existing.emoji === emoji
          && (sortOrder === undefined || existing.sort_order === sortOrder);
        return { member: true as const, existing, compatible };
      }
      const now = new Date().toISOString();
      // Новая категория встаёт в конец списка, если место не названо.
      const order = sortOrder ?? (app.db.prepare("SELECT coalesce(max(sort_order) + 1, 0) FROM income_categories WHERE workspace_id=? AND archived_at IS NULL")
        .pluck().get(workspaceId) as number);
      const sameName = byName(workspaceId, name);
      if (sameName?.archived_at) {
        app.db.prepare(`UPDATE income_categories SET name=?,name_key=?,sort_order=?,color=?,emoji=?,archived_at=NULL,
          version=version+1,updated_at=? WHERE workspace_id=? AND id=?`)
          .run(name, incomeCategoryNameKey(name), order, color, emoji, now, workspaceId, sameName.id);
        return { member: true as const, restored: byId(workspaceId, sameName.id)! };
      }
      if (sameName) return { member: true as const, duplicate: sameName };
      app.db.prepare(`INSERT INTO income_categories
        (workspace_id,id,name,name_key,sort_order,color,emoji,version,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,1,?,?)`).run(workspaceId, id, name, incomeCategoryNameKey(name), order, color, emoji, now, now);
      return { member: true as const, created: byId(workspaceId, id)! };
    })();
    if (!outcome.member) return sendWorkspaceNotFound(reply);
    if ("existing" in outcome) {
      return outcome.compatible
        ? reply.code(200).send(incomeCategoryJson(outcome.existing))
        : reply.code(409).send(jsonError("IDEMPOTENCY_CONFLICT", "Income category id already exists with different fields", { current: incomeCategoryJson(outcome.existing) }));
    }
    if ("duplicate" in outcome) {
      return reply.code(409).send(jsonError("DUPLICATE", "Income category name already exists", { current: incomeCategoryJson(outcome.duplicate) }));
    }
    if ("restored" in outcome) return reply.code(200).send(incomeCategoryJson(outcome.restored));
    return reply.code(201).send(incomeCategoryJson(outcome.created));
  });

  app.put(`${prefix}/order`, { preHandler: [app.requireWorkspaceMember, requireMutation], onSend: noStore }, async (request, reply) => {
    if (rejectsWorkspaceId(request.body)) return reply.code(400).send(jsonError("VALIDATION", "workspaceId is defined by the route"));
    const { workspaceId, userId } = workspaceContext(request);
    const { ids } = request.body as { ids?: unknown };
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string") || new Set(ids).size !== ids.length) {
      return reply.code(400).send(jsonError("VALIDATION", "ids must be a unique string array"));
    }
    const outcome = app.db.transaction(() => {
      if (!hasWorkspaceMembership(app, workspaceId, userId)) return { member: false as const };
      const active = app.db.prepare("SELECT id FROM income_categories WHERE workspace_id=? AND archived_at IS NULL")
        .pluck().all(workspaceId) as string[];
      if (active.length !== ids.length || (ids as string[]).some((id) => !active.includes(id))) {
        return { member: true as const, validation: "ids must list every active income category once" };
      }
      const set = app.db.prepare(`UPDATE income_categories SET sort_order=?,version=version+1,updated_at=?
        WHERE workspace_id=? AND id=? AND sort_order<>?`);
      const now = new Date().toISOString();
      (ids as string[]).forEach((id, index) => set.run(index, now, workspaceId, id, index));
      return { member: true as const, rows: app.db.prepare(`SELECT * FROM income_categories WHERE workspace_id=? AND archived_at IS NULL
        ORDER BY sort_order,name`).all(workspaceId) as IncomeCategoryRow[] };
    })();
    if (!outcome.member) return sendWorkspaceNotFound(reply);
    if ("validation" in outcome) return reply.code(400).send(jsonError("VALIDATION", outcome.validation));
    return { categories: outcome.rows.map(incomeCategoryJson) };
  });

  app.patch(`${prefix}/:id`, { preHandler: [app.requireWorkspaceMember, requireMutation], onSend: noStore }, async (request, reply) => {
    if (rejectsWorkspaceId(request.body)) return reply.code(400).send(jsonError("VALIDATION", "workspaceId is defined by the route"));
    const { workspaceId, userId } = workspaceContext(request);
    const { id } = request.params as { id: string };
    const body = request.body as Record<string, unknown>;
    if (typeof body.version !== "number" || !Number.isInteger(body.version)) {
      return reply.code(400).send(jsonError("VALIDATION", "version is required"));
    }
    const emoji = parseEmoji(body.emoji);
    if (emoji === false) return reply.code(400).send(jsonError("VALIDATION", "emoji must be a single emoji"));
    const outcome = app.db.transaction(() => {
      if (!hasWorkspaceMembership(app, workspaceId, userId)) return { member: false as const };
      const current = byId(workspaceId, id);
      if (!current) return { member: true as const, missing: true as const };
      if (current.version !== body.version) return { member: true as const, conflict: current };
      const name = body.name === undefined ? current.name : normalizeCategoryName(body.name);
      const sortOrder = body.sortOrder === undefined ? current.sort_order : Number(body.sortOrder);
      const color = body.color === undefined ? current.color : parseColor(body.color);
      if (!name || !Number.isInteger(sortOrder) || sortOrder < 0 || color === false) {
        return { member: true as const, validation: "Invalid income category fields" };
      }
      if (body.archivedAt !== undefined && body.archivedAt !== null
        && (typeof body.archivedAt !== "string" || Number.isNaN(Date.parse(body.archivedAt)))) {
        return { member: true as const, validation: "archivedAt must be an ISO timestamp or null" };
      }
      const sameName = byName(workspaceId, name);
      if (sameName && sameName.id !== id) return { member: true as const, duplicate: sameName };
      const archivedAt = body.archivedAt !== undefined
        ? body.archivedAt === null ? null : new Date(body.archivedAt as string).toISOString()
        : body.archived === undefined ? current.archived_at : body.archived ? new Date().toISOString() : null;
      app.db.prepare(`UPDATE income_categories SET name=?,name_key=?,sort_order=?,color=?,emoji=?,archived_at=?,
        version=version+1,updated_at=? WHERE workspace_id=? AND id=? AND version=?`)
        .run(name, incomeCategoryNameKey(name), sortOrder, color, emoji === undefined ? current.emoji : emoji, archivedAt, new Date().toISOString(), workspaceId, id, body.version);
      return { member: true as const, row: byId(workspaceId, id)! };
    })();
    if (!outcome.member) return sendWorkspaceNotFound(reply);
    if ("missing" in outcome) return reply.code(404).send(jsonError("NOT_FOUND", "Income category not found"));
    if ("conflict" in outcome) return reply.code(409).send(jsonError("VERSION_CONFLICT", "Income category was changed", { current: incomeCategoryJson(outcome.conflict) }));
    if ("validation" in outcome) return reply.code(400).send(jsonError("VALIDATION", outcome.validation));
    if ("duplicate" in outcome) return reply.code(409).send(jsonError("DUPLICATE", "Income category name already exists", { current: incomeCategoryJson(outcome.duplicate) }));
    return incomeCategoryJson(outcome.row);
  });

  // Категория дохода не удаляется, а скрывается: её записи остаются в истории под прежним именем.
  app.delete(`${prefix}/:id`, { preHandler: [app.requireWorkspaceMember, requireMutation], onSend: noStore }, async (request, reply) => {
    if (rejectsWorkspaceId(request.body)) return reply.code(400).send(jsonError("VALIDATION", "workspaceId is defined by the route"));
    const { workspaceId, userId } = workspaceContext(request);
    const { id } = request.params as { id: string };
    const { version } = (request.body ?? {}) as { version?: number };
    if (!Number.isInteger(version)) return reply.code(400).send(jsonError("VALIDATION", "version is required"));
    const outcome = app.db.transaction(() => {
      if (!hasWorkspaceMembership(app, workspaceId, userId)) return { member: false as const };
      const row = byId(workspaceId, id);
      if (!row) return { member: true as const, missing: true as const };
      if (row.version !== version) return { member: true as const, conflict: row };
      const now = new Date().toISOString();
      app.db.prepare(`UPDATE income_categories SET archived_at=?,updated_at=?,version=version+1
        WHERE workspace_id=? AND id=? AND version=?`).run(now, now, workspaceId, id, version);
      return { member: true as const, removed: injectedPrincipal(request) && incomeCategoryJson(byId(workspaceId, id)!) };
    })();
    if (!outcome.member) return sendWorkspaceNotFound(reply);
    if ("missing" in outcome) return reply.code(404).send(jsonError("NOT_FOUND", "Income category not found"));
    if ("conflict" in outcome) return reply.code(409).send(jsonError("VERSION_CONFLICT", "Income category was changed", { current: incomeCategoryJson(outcome.conflict) }));
    return outcome.removed ? reply.send(outcome.removed) : reply.code(204).send();
  });
}

export async function registerIncomeRoutes(app: FastifyInstance): Promise<void> {
  await registerIncomeCategoryRoutes(app);
  const prefix = "/api/workspaces/:workspaceId/incomes";
  const requireMutation = (request: FastifyRequest, reply: FastifyReply) => requireMutationOrigin(app, request, reply);

  app.get(prefix, { preHandler: app.requireWorkspaceMember, onSend: noStore }, async (request, reply) => {
    const { workspaceId } = workspaceContext(request);
    const repeated = repeatedQueryError(request.query);
    if (repeated) return reply.code(400).send(jsonError("VALIDATION", repeated));
    const q = request.query as { from?: string; to?: string; categoryId?: string; currency?: string; cursor?: string; limit?: string; includeDeleted?: string };
    const limit = Number(q.limit ?? 50);
    if (!Number.isInteger(limit) || limit < 1) return reply.code(400).send(jsonError("VALIDATION", "limit must be a positive integer"));
    const boundedLimit = Math.min(limit, 200);
    if ((q.from && Number.isNaN(Date.parse(q.from))) || (q.to && Number.isNaN(Date.parse(q.to)))) {
      return reply.code(400).send(jsonError("VALIDATION", "from and to must be ISO timestamps"));
    }
    const where: string[] = ["workspace_id=?", q.includeDeleted === "true" ? "1=1" : "deleted_at IS NULL"];
    const values: unknown[] = [workspaceId];
    if (q.from) { where.push("occurred_at >= ?"); values.push(new Date(q.from).toISOString()); }
    if (q.to) { where.push("occurred_at <= ?"); values.push(new Date(q.to).toISOString()); }
    if (q.categoryId === DEBT_CATEGORY.id) where.push("category_id IS NULL");
    else if (q.categoryId) { where.push("category_id = ?"); values.push(q.categoryId); }
    if (q.currency) { where.push("currency = ?"); values.push(q.currency.toUpperCase()); }
    if (q.cursor) {
      const separator = q.cursor.lastIndexOf("|");
      const occurred = q.cursor.slice(0, separator);
      const id = q.cursor.slice(separator + 1);
      if (separator < 1 || !isTimestamp(occurred) || !id) return reply.code(400).send(jsonError("VALIDATION", "cursor is invalid"));
      where.push("(occurred_at < ? OR (occurred_at = ? AND id < ?))");
      values.push(occurred, occurred, id);
    }
    const rows = app.db.prepare(`SELECT * FROM incomes WHERE ${where.join(" AND ")}
      ORDER BY occurred_at DESC,id DESC LIMIT ?`).all(...values, boundedLimit + 1) as IncomeRow[];
    const hasMore = rows.length > boundedLimit;
    const items = rows.slice(0, boundedLimit);
    const last = items.at(-1);
    return { incomes: items.map(incomeJson), nextCursor: hasMore && last ? `${last.occurred_at}|${last.id}` : null };
  });

  app.get(`${prefix}/:id`, { preHandler: app.requireWorkspaceMember, onSend: noStore }, async (request, reply) => {
    const { workspaceId } = workspaceContext(request);
    const row = readIncome(app, workspaceId, (request.params as { id: string }).id);
    return row ? incomeJson(row) : reply.code(404).send(jsonError("NOT_FOUND", "Income not found"));
  });

  app.post(prefix, { preHandler: [app.requireWorkspaceMember, requireMutation], onSend: noStore }, async (request, reply) => {
    if (rejectsWorkspaceId(request.body)) return reply.code(400).send(jsonError("VALIDATION", "workspaceId is defined by the route"));
    const { workspaceId, userId } = workspaceContext(request);
    const body = request.body as IncomeInput;
    if (typeof body.currency === "string") body.currency = body.currency.toUpperCase();
    const outcome = app.db.transaction(() => {
      if (!hasWorkspaceMembership(app, workspaceId, userId)) return { member: false as const };
      return { member: true as const, result: createIncome(app, workspaceId, body, userId) };
    })();
    if (!outcome.member) return sendWorkspaceNotFound(reply);
    if ("error" in outcome.result) return sendResult(reply, outcome.result);
    return reply.code(outcome.result.status === "created" ? 201 : 200).send(outcome.result.income);
  });

  app.patch(`${prefix}/:id`, { preHandler: [app.requireWorkspaceMember, requireMutation], onSend: noStore }, async (request, reply) => {
    if (rejectsWorkspaceId(request.body)) return reply.code(400).send(jsonError("VALIDATION", "workspaceId is defined by the route"));
    const { workspaceId, userId } = workspaceContext(request);
    const body = request.body as Partial<IncomeInput> & { version: number };
    if (!Number.isInteger(body.version)) return reply.code(400).send(jsonError("VALIDATION", "version is required"));
    if (typeof body.currency === "string") body.currency = body.currency.toUpperCase();
    const outcome = app.db.transaction(() => {
      if (!hasWorkspaceMembership(app, workspaceId, userId)) return { member: false as const };
      return { member: true as const, result: updateIncome(app, workspaceId, (request.params as { id: string }).id, body) };
    })();
    return outcome.member ? sendResult(reply, outcome.result) : sendWorkspaceNotFound(reply);
  });

  app.delete(`${prefix}/:id`, { preHandler: [app.requireWorkspaceMember, requireMutation], onSend: noStore }, async (request, reply) => {
    if (rejectsWorkspaceId(request.body)) return reply.code(400).send(jsonError("VALIDATION", "workspaceId is defined by the route"));
    const { workspaceId, userId } = workspaceContext(request);
    const { version } = (request.body ?? {}) as { version?: number };
    if (!Number.isInteger(version)) return reply.code(400).send(jsonError("VALIDATION", "version is required"));
    const outcome = app.db.transaction(() => {
      if (!hasWorkspaceMembership(app, workspaceId, userId)) return { member: false as const };
      return { member: true as const, result: deleteIncome(app, workspaceId, (request.params as { id: string }).id, version!) };
    })();
    if (!outcome.member) return sendWorkspaceNotFound(reply);
    if (outcome.result.error) return sendResult(reply, outcome.result);
    return reply.code(204).send();
  });
}
