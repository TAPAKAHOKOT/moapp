import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { localDateKey, requestTimeZone } from "./calendar.js";
import { noStore, rejectsWorkspaceId, requireMutationOrigin, sendWorkspaceNotFound, workspaceContext } from "./tenant-domain-guard.js";
import { jsonError, minorDigits } from "./validation.js";
import { getWorkspaceSummary } from "./workspaces.js";

type GoalPlan = { fromMonth: string; amountMinor: number | null; currency: string };

export function readGoal(app: FastifyInstance, workspaceId: string) {
  const plans = app.db.prepare(`SELECT from_month AS fromMonth, amount_minor AS amountMinor, currency
    FROM goal_plans WHERE workspace_id=? ORDER BY from_month`).all(workspaceId) as GoalPlan[];
  return { plans };
}

export async function registerGoalRoutes(app: FastifyInstance): Promise<void> {
  const path = "/api/workspaces/:workspaceId/goal";
  const guard = (request: FastifyRequest, reply: FastifyReply) => requireMutationOrigin(app, request, reply, request.method === "PUT");
  const options = { preHandler: [app.requireWorkspaceMember, guard], onSend: noStore };

  function change(request: FastifyRequest, reply: FastifyReply, remove: boolean) {
    if (rejectsWorkspaceId(request.body)) return reply.code(400).send(jsonError("VALIDATION", "workspaceId is defined by the route"));
    const { workspaceId, userId } = workspaceContext(request);
    const workspace = getWorkspaceSummary(app.db, workspaceId, userId);
    if (!workspace) return sendWorkspaceNotFound(reply);
    const { currency } = workspace;
    const input = (remove ? request.query : request.body) as { tz?: unknown; amountMinor?: unknown };
    const amount = remove ? null : input.amountMinor;
    if (!remove && (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0 || amount % 10 ** minorDigits(currency) !== 0)) {
      return reply.code(400).send(jsonError("VALIDATION", "Expected a positive whole amount in workspace currency"));
    }
    const now = new Date();
    const month = localDateKey(now, requestTimeZone(input.tz)).slice(0, 7);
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
      // Таблицу своих сумм добавит этап 04. Тогда их отмена и общая цель меняются вместе.
      if (remove && app.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='goal_months'").get()) {
        app.db.prepare("DELETE FROM goal_months WHERE workspace_id=? AND month>=?").run(workspaceId, month);
      }
      return readGoal(app, workspaceId);
    })();
  }

  app.put(path, options, async (request, reply) => change(request, reply, false));
  app.delete(path, options, async (request, reply) => change(request, reply, true));
}
