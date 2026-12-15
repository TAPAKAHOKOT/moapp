import { Readable } from "node:stream";
import type { FastifyInstance, FastifyRequest } from "fastify";

// Fastify inject создаёт raw с заданным прототипом. Символ остаётся внутри процесса,
// HTTP-клиент не может передать ни его, ни прототип. Никакой сессии телефона не создаём.
const principal = Symbol("workspace principal");
type Principal = { userId: string; workspaceId: string };

// Сравниваем с шаблоном, который уже выбрал Fastify. Новые соседние маршруты
// (особенно у модов) не должны автоматически получать внутреннюю личность.
const root = "/api/workspaces/:workspaceId/";
const allowed = new Set([
  "POST sync", "GET analytics", "GET analytics/balance", "PUT goal", "DELETE goal",
  ...["categories", "income-categories", "tags"].flatMap((path) =>
    [`GET ${path}`, `POST ${path}`, `PATCH ${path}/:id`, `DELETE ${path}/:id`]),
  "POST places", "PATCH places/:placeId", "DELETE places/:placeId", "PUT places/:placeId/amounts/:day",
  "POST places/:placeId/positions", "PUT positions/:positionId/days/:day", "DELETE positions/:positionId",
  "GET moex/search", "POST positions/:positionId/moex", "DELETE positions/:positionId/moex",
  "POST integrations/card-queue/transactions/:transactionId/classify",
  "POST integrations/card-queue/transactions/:transactionId/ignore"
]);

export function injectedPrincipal(request: FastifyRequest) {
  const actor = (request.raw as { [principal]?: Principal })[principal];
  if (!actor) return;
  const route = request.routeOptions.url;
  if (route?.startsWith(root) && allowed.has(`${request.method} ${route.slice(root.length)}`)) return actor;
}

export function injectWorkspace(app: FastifyInstance, actor: Principal, method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  path: string, payload?: object, query?: Record<string, string>) {
  return app.inject({
    method, url: `/api/workspaces/${actor.workspaceId}/${path}`,
    ...(query && { query }),
    ...(payload && { payload }),
    headers: { origin: app.config.appOrigin },
    Request: class extends Readable {
      get [principal]() { return actor; }
    }
  });
}
