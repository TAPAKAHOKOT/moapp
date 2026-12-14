import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { localDateKey, requestTimeZone } from "./calendar.js";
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
    const { month: selected } = request.params as { month?: string };
    const remove = request.method === "DELETE";
    const input = (remove ? request.query : request.body) as { tz?: unknown; amountMinor?: unknown };
    const amount = remove ? null : input.amountMinor;
    const reset = selected !== undefined && amount === null;
    if (!remove && !reset && (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0 || amount % 10 ** minorDigits(currency) !== 0)) {
      return reply.code(400).send(jsonError("VALIDATION", "Expected a positive whole amount in workspace currency"));
    }
    const now = new Date();
    const month = localDateKey(now, requestTimeZone(input.tz)).slice(0, 7);
    if (selected !== undefined) {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(selected)) return reply.code(400).send(jsonError("VALIDATION", "Expected YYYY-MM"));
      if (selected < month) return reply.code(409).send(jsonError("GOAL_MONTH_CLOSED", "This month has ended"));
      if (reset) {
        app.db.prepare("DELETE FROM goal_months WHERE workspace_id=? AND month=?").run(workspaceId, selected);
      } else {
        const plan = app.db.prepare(`SELECT amount_minor FROM goal_plans WHERE workspace_id=? AND from_month<=?
          ORDER BY from_month DESC LIMIT 1`).pluck().get(workspaceId, selected);
        if (plan == null) return reply.code(400).send(jsonError("VALIDATION", "Set a shared goal first"));
        app.db.prepare(`INSERT INTO goal_months(workspace_id,month,amount_minor,currency,updated_at,updated_by_user_id)
          VALUES (?,?,?,?,?,?) ON CONFLICT(workspace_id,month) DO UPDATE SET
          amount_minor=excluded.amount_minor,currency=excluded.currency,updated_at=excluded.updated_at,
          updated_by_user_id=excluded.updated_by_user_id`).run(workspaceId, selected, amount, currency, now.toISOString(), userId);
      }
      return readGoal(app, workspaceId);
    }
    return app.db.transaction(() => {
      const goal = readGoal(app, workspaceId);
      const current = goal.plans.findLast((plan) => plan.fromMonth <= month);
      // Первую сумму распространяем на прошлое. После отмены история уже есть.
      if (remove ? current?.amountMinor != null : current?.amountMinor !== amount || current?.currency !== currency) {
        const from = goal.plans.length ? month : "0000-01";
        app.db.prepare(`INSERT INTO goal_plans(workspace_id,from_month,amount_minor,currency,updated_at,updated_by_user_id)
          VALUES (?,?,?,?,?,?) ON CONFLICT(workspace_id,from_month) DO UPDATE SET
          amount_minor=excluded.amount_minor,currency=excluded.currency,updated_at=excluded.updated_at,
          updated_by_user_id=excluded.updated_by_user_id`).run(workspaceId, from, amount, currency, now.toISOString(), userId);
      }
      if (remove) {
        app.db.prepare("DELETE FROM goal_months WHERE workspace_id=? AND month>=?").run(workspaceId, month);
      }
      return readGoal(app, workspaceId);
    })();
  }

  app.put(path, options, change);
  app.put(path + "/months/:month", options, change);
  app.delete(path, options, change);
}
