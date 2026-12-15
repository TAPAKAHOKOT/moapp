import { Readable } from "node:stream";
import type { FastifyInstance, FastifyRequest } from "fastify";

// Fastify inject создаёт raw с заданным прототипом. Символ остаётся внутри процесса,
// HTTP-клиент не может передать ни его, ни прототип. Никакой сессии телефона не создаём.
const principal = Symbol("workspace principal");
type Principal = { userId: string; workspaceId: string };

export function injectedPrincipal(request: FastifyRequest) {
  return (request.raw as { [principal]?: Principal })[principal];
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
