import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { mcpResource } from "../src/oauth.js";

export type Identity = {
  cookie: string;
  userId: string;
  sessionId: string;
  workspaceId: string;
};

export async function createIdentity(app: FastifyInstance, name: string, workspaceName: string): Promise<Identity> {
  const identity = await app.inject({
    method: "POST",
    url: "/api/identity",
    headers: { origin: app.config.appOrigin, "content-type": "application/json", "user-agent": "MCP test" },
    payload: { displayName: name }
  });
  assert.equal(identity.statusCode, 201, identity.body);
  const session = identity.json() as { user: { id: string }; currentSessionId: string };
  const setCookie = identity.headers["set-cookie"];
  const cookieHeader = (Array.isArray(setCookie) ? setCookie[0] : setCookie)?.split(";", 1)[0];
  assert.ok(cookieHeader);
  const workspaceId = randomUUID();
  const workspace = await app.inject({
    method: "POST",
    url: "/api/workspaces",
    headers: {
      cookie: cookieHeader,
      origin: app.config.appOrigin,
      "content-type": "application/json",
      "x-moapp-expected-user-id": session.user.id,
      "x-moapp-expected-session-id": session.currentSessionId
    },
    payload: { id: workspaceId, name: workspaceName }
  });
  assert.equal(workspace.statusCode, 201, workspace.body);
  return { cookie: cookieHeader, userId: session.user.id, sessionId: session.currentSessionId, workspaceId };
}

export async function registerClient(app: FastifyInstance, redirectUri = "https://chatgpt.com/connector/oauth/test") {
  const response = await app.inject({
    method: "POST",
    url: "/oauth/register",
    headers: { "content-type": "application/json" },
    payload: {
      client_name: "ChatGPT test",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"]
    }
  });
  assert.equal(response.statusCode, 201, response.body);
  return { clientId: (response.json() as { client_id: string }).client_id, redirectUri };
}

export async function submitAuthorization(
  app: FastifyInstance,
  identity: Identity,
  client: { clientId: string; redirectUri: string },
  origin: string | null = app.config.appOrigin,
  choice: { access?: string; scope?: string | null; decision?: string; workspaceIds?: string[] } = {}
) {
  const verifier = "mcp-test-verifier-that-is-long-enough-for-pkce-1234567890";
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const fields = new URLSearchParams({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: client.redirectUri,
    ...(choice.scope === null ? {} : { scope: choice.scope ?? "history:read" }),
    state: "state-1",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: mcpResource(app)
  });
  const consent = await app.inject({ method: "GET", url: `/oauth/authorize?${fields}`, headers: { cookie: identity.cookie } });
  assert.equal(consent.statusCode, 200, consent.body);
  assert.ok(consent.body.includes('<h1 id="question">Подключить <bdi>ChatGPT test</bdi></h1>'));
  assert.ok(consent.body.includes(`<p class="domain"><bdi>${new URL(client.redirectUri).hostname}</bdi></p>`));
  assert.match(consent.body, /type="radio" name="access" value="read" checked/);
  assert.match(consent.body, /type="radio" name="access" value="write">/);
  assert.match(consent.body, /Только смотреть/);
  assert.match(consent.body, /Смотреть и менять/);
  assert.match(consent.body, /Отказать/);
  const csrfToken = /name="csrf_token" value="([A-Za-z0-9_.-]+)"/.exec(consent.body)?.[1];
  assert.ok(csrfToken);
  const offered = Array.from(consent.body.matchAll(/type="checkbox" name="workspace_id" value="([^"]+)" checked/g), (match) => match[1]!);
  const approval = new URLSearchParams(fields);
  for (const id of choice.workspaceIds ?? offered) approval.append("workspace_id", id);
  approval.set("decision", choice.decision ?? "approve");
  approval.set("access", choice.access ?? "read");
  approval.set("csrf_token", csrfToken);
  const headers: Record<string, string> = {
    cookie: identity.cookie,
    "content-type": "application/x-www-form-urlencoded"
  };
  if (origin !== null) headers.origin = origin;
  const approved = await app.inject({
    method: "POST",
    url: "/oauth/authorize",
    headers,
    payload: approval.toString()
  });
  return { approved, verifier, page: consent.body };
}

export async function authorize(app: FastifyInstance, identity: Identity, client: { clientId: string; redirectUri: string }, origin?: string | null) {
  const { approved, verifier } = await submitAuthorization(app, identity, client, origin === undefined ? app.config.appOrigin : origin);
  assert.equal(approved.statusCode, 302, approved.body);
  const callback = new URL(approved.headers.location!);
  assert.equal(callback.searchParams.get("state"), "state-1");
  assert.equal(callback.searchParams.get("iss"), app.config.appOrigin);
  const code = callback.searchParams.get("code");
  assert.ok(code);
  return { code, verifier };
}

export async function exchangeCode(app: FastifyInstance, client: { clientId: string; redirectUri: string }, code: string, verifier: string) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: client.clientId,
    code,
    redirect_uri: client.redirectUri,
    code_verifier: verifier,
    resource: mcpResource(app)
  });
  return app.inject({
    method: "POST",
    url: "/oauth/token",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: body.toString()
  });
}

export async function mcpRequest(app: FastifyInstance, accessToken: string, id: number, method: string, params: Record<string, unknown>) {
  return app.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2025-11-25"
    },
    payload: { jsonrpc: "2.0", id, method, params }
  });
}

export async function connect(app: FastifyInstance, identity: Identity, access: "read" | "write", scope: string | null = null, workspaceIds?: string[]) {
  const client = await registerClient(app);
  const { approved, verifier } = await submitAuthorization(app, identity, client, undefined, { access, scope, workspaceIds });
  assert.equal(approved.statusCode, 302, approved.body);
  const code = new URL(approved.headers.location!).searchParams.get("code");
  assert.ok(code);
  const tokens = await exchangeCode(app, client, code, verifier);
  assert.equal(tokens.statusCode, 200, tokens.body);
  assert.equal(tokens.json().scope, access === "write" ? "moapp:read moapp:write" : "moapp:read");
  return { clientId: client.clientId, accessToken: tokens.json().access_token as string, refreshToken: tokens.json().refresh_token as string };
}
