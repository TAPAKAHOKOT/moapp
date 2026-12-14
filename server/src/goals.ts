import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { localDateKey, requestTimeZone } from "./calendar.js";
import { readCategories } from "./categories.js";
import { noStore, rejectsWorkspaceId, requireMutationOrigin, sendWorkspaceNotFound, workspaceContext } from "./tenant-domain-guard.js";
import { jsonError, minorDigits } from "./validation.js";
import { getWorkspaceSummary } from "./workspaces.js";

type GoalPlan = { fromMonth: string; amountMinor: number | null; currency: string };
type GoalMonth = { month: string; amountMinor: number; currency: string };

export function readGoal(app: FastifyInstance, workspaceId: string) {
  const plans = app.db.prepare(`SELECT from_month AS fromMonth, amount_minor AS amountMinor, currency
    FROM goal_plans WHERE workspace_id=? ORDER BY from_month`).all(workspaceId) as GoalPlan[];
  const months = app.db.prepare(`SELECT month, amount_minor AS amountMinor, currency
    FROM goal_months WHERE workspace_id=? ORDER BY month`).all(workspaceId) as GoalMonth[];
  return { plans, months };
}

// Внутри транзакции цели. Скрытые категории сохраняют отметки до восстановления.
function replaceObligatoryCategories(app: FastifyInstance, workspaceId: string, ids: Set<string>, now: string) {
  const active = readCategories(app, workspaceId, false);
  if (active.filter((row) => ids.has(row.id)).length !== ids.size) return false;
  const update = app.db.prepare(`UPDATE categories SET obligatory=?,updated_at=?,version=version+1
    WHERE workspace_id=? AND id=? AND archived_at IS NULL`);
  for (const row of active) {
    const flag = ids.has(row.id);
    if (flag !== row.obligatory) update.run(Number(flag), now, workspaceId, row.id);
  }
  return true;
}

export async function registerGoalRoutes(app: FastifyInstance): Promise<void> {
  const path = "/api/workspaces/:workspaceId/goal";
  const guard = (request: FastifyRequest, reply: FastifyReply) => requireMutationOrigin(app, request, reply, request.method === "PUT");
  const options = { preHandler: [app.requireWorkspaceMember, guard], onSend: noStore };

  async function change(request: FastifyRequest, reply: FastifyReply) {
    if (rejectsWorkspaceId(request.body)) return reply.code(400).send(jsonError("VALIDATION", "workspaceId is defined by the route"));
    const { workspaceId, userId } = workspaceContext(request);
    const workspace = getWorkspaceSummary(app.db, workspaceId, userId);
    if (!workspace) return sendWorkspaceNotFound(reply);
    const { currency } = workspace;
    const remove = request.method === "DELETE";
    const input = (remove ? request.query : request.body) as { tz?: unknown; amountMinor?: unknown; months?: unknown; obligatoryCategoryIds?: unknown };
    const scale = 10 ** minorDigits(currency);
    const valid = (value: unknown): value is number =>
      typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value % scale === 0;
    // Отсутствующая сумма не меняет общий план. null внутри months снимает только свою сумму.
    const amount = remove ? null : input.amountMinor;
    if (!remove && amount !== undefined && !valid(amount)) {
      return reply.code(400).send(jsonError("VALIDATION", "Expected a positive whole amount in workspace currency"));
    }
    const now = new Date();
    const month = localDateKey(now, requestTimeZone(input.tz)).slice(0, 7);
    const changes = new Map<string, number | null>();
    if (!remove && input.months !== undefined) {
      if (!Array.isArray(input.months)) return reply.code(400).send(jsonError("VALIDATION", "Expected a list of months"));
      for (const item of input.months) {
        if (typeof item?.month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(item.month) || changes.has(item.month)
          || rejectsWorkspaceId(item) || (item.amountMinor !== null && !valid(item.amountMinor))) {
          return reply.code(400).send(jsonError("VALIDATION", "Expected unique YYYY-MM months with whole amounts or null"));
        }
        if (item.month < month) {
          return reply.code(409).send(jsonError("GOAL_MONTH_CLOSED", "This month has ended", { month: item.month }));
        }
        changes.set(item.month, item.amountMinor);
      }
    }
    let obligatory: Set<string> | undefined;
    if (!remove && input.obligatoryCategoryIds !== undefined) {
      const ids = input.obligatoryCategoryIds;
      if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string") || new Set(ids).size !== ids.length) {
        return reply.code(400).send(jsonError("VALIDATION", "obligatoryCategoryIds must be a unique string array"));
      }
      obligatory = new Set(ids);
    }
    if (amount === undefined && !changes.size && !obligatory) return reply.code(400).send(jsonError("VALIDATION", "Expected a goal change"));

    const saved = app.db.transaction(() => {
      const goal = readGoal(app, workspaceId);
      const current = goal.plans.findLast((plan) => plan.fromMonth <= month);
      if (changes.size && amount === undefined && current?.amountMinor == null) return { error: "Set a shared goal first" };
      if (obligatory && !replaceObligatoryCategories(app, workspaceId, obligatory, now.toISOString())) {
        return { error: "Expected active spending categories in this workspace" };
      }
      // Первую сумму распространяем на прошлое. После отмены история уже есть.
      const changed = remove ? current?.amountMinor != null : current?.amountMinor !== amount || current?.currency !== currency;
      if (amount !== undefined && changed) {
        const from = goal.plans.length ? month : "0000-01";
        app.db.prepare(`INSERT INTO goal_plans(workspace_id,from_month,amount_minor,currency,updated_at,updated_by_user_id)
          VALUES (?,?,?,?,?,?) ON CONFLICT(workspace_id,from_month) DO UPDATE SET
          amount_minor=excluded.amount_minor,currency=excluded.currency,updated_at=excluded.updated_at,
          updated_by_user_id=excluded.updated_by_user_id`).run(workspaceId, from, amount, currency, now.toISOString(), userId);
      }
      if (remove) {
        app.db.prepare("DELETE FROM goal_months WHERE workspace_id=? AND month>=?").run(workspaceId, month);
      }
      for (const [selected, value] of changes) {
        if (value === null) {
          app.db.prepare("DELETE FROM goal_months WHERE workspace_id=? AND month=?").run(workspaceId, selected);
        } else {
          app.db.prepare(`INSERT INTO goal_months(workspace_id,month,amount_minor,currency,updated_at,updated_by_user_id)
            VALUES (?,?,?,?,?,?) ON CONFLICT(workspace_id,month) DO UPDATE SET
            amount_minor=excluded.amount_minor,currency=excluded.currency,updated_at=excluded.updated_at,
            updated_by_user_id=excluded.updated_by_user_id`).run(workspaceId, selected, value, currency, now.toISOString(), userId);
        }
      }
      const result = readGoal(app, workspaceId);
      return obligatory ? { ...result, categories: readCategories(app, workspaceId, true) } : result;
    })();
    if ("error" in saved) return reply.code(400).send(jsonError("VALIDATION", saved.error));
    return saved;
  }

  app.put(path, options, change);
  app.delete(path, options, change);
}
