import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Database } from "better-sqlite3";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { hashSecret } from "./auth.js";
import { listWorkspaceSummaries } from "./users.js";
import type { WorkspaceSummary } from "./types.js";
import { encodeWorkspaceGrant, HISTORY_SCOPE, READ_SCOPE, WRITE_SCOPE } from "./oauth-connections.js";

const MCP_SCOPES = [HISTORY_SCOPE, READ_SCOPE, WRITE_SCOPE];
const AUTHORIZATION_CODE_TTL_MS = 5 * 60_000;
const CONSENT_CSRF_TTL_MS = 10 * 60_000;
const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
const REFRESH_TOKEN_TTL_MS = 30 * 86_400_000;
const REDIRECT_URI_LIMIT = 10;

type OAuthClientRow = {
  client_id: string;
  redirect_uris_json: string;
  client_name: string;
  created_at: string;
};

type AuthorizationCodeRow = {
  workspace_grants_json: string | null;
  code_hash: string;
  client_id: string;
  user_id: string;
  redirect_uri: string;
  scope: string;
  code_challenge: string;
  resource: string;
  created_at: string;
  expires_at: string;
  consumed_at: string | null;
};

export type OAuthTokenRow = {
  workspace_grants_json: string | null;
  connection_id: string;
  redirect_host: string | null;
  access_token_hash: string;
  refresh_token_hash: string;
  client_id: string;
  user_id: string;
  scope: string;
  resource: string;
  created_at: string;
  access_expires_at: string;
  refresh_expires_at: string;
  revoked_at: string | null;
};

type AuthorizationInput = {
  responseType: "code";
  client: OAuthClientRow;
  redirectUri: string;
  scope: string;
  state?: string;
  codeChallenge: string;
  resource: string;
};

function noStore(reply: FastifyReply): FastifyReply {
  return reply.header("Cache-Control", "no-store").header("Pragma", "no-cache");
}

export function mcpResource(app: FastifyInstance): string {
  return `${app.config.appOrigin}/mcp`;
}

export function protectedResourceMetadataUrl(app: FastifyInstance): string {
  return `${app.config.appOrigin}/.well-known/oauth-protected-resource`;
}

function oauthError(reply: FastifyReply, status: number, error: string, description: string): FastifyReply {
  return noStore(reply).code(status).send({ error, error_description: description });
}

function htmlEscape(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]!);
}

// На странице OAuth нет клиентского скрипта, который устанавливает data-theme.
// Включаем тот же блок переменных по системной теме. CSS читается один раз при старте.
const pageStyles = readFileSync(new URL("./shared/moapp.css", import.meta.url), "utf8")
  .replace(/:root\[data-theme="dark"\]\s*(\{[^{}]*\})/, "@media (prefers-color-scheme: dark) { :root $1 }");

function page(title: string, content: string): string {
  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>${htmlEscape(title)} · Moapp</title>
  <style>
    ${pageStyles}
    html { -webkit-text-size-adjust: 100%; -webkit-tap-highlight-color: transparent; }
    body {
      margin: 0;
      min-height: 100dvh;
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      place-items: center;
      padding: max(16px, env(safe-area-inset-top)) max(16px, env(safe-area-inset-right))
        max(16px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left));
    }
    main {
      width: min(100%, 408px);
      min-width: 0;
      padding: 20px 16px 12px;
      border: 1px solid var(--line);
      border-radius: var(--radius-card);
      background: var(--card);
      overflow-wrap: anywhere;
    }
    h1 { margin: 0; font-size: 18px; line-height: 1.3; }
    p { margin: 12px 0; color: var(--muted); font-size: 13px; line-height: 1.5; }
    .domain { margin: 4px 0 0; color: var(--sage); font-size: 22px; font-weight: 600; line-height: 1.3; }
    .warning { margin: 10px 0 0; color: var(--pending); font-weight: 500; }
    .error { color: var(--danger); }
    .choices { margin: 20px -8px 0; }
    label { display: block; position: relative; }
    label + label { margin-top: 2px; }
    label input { position: absolute; inset: 0; margin: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
    input:checked + .select-option { background: var(--selected-option); }
    .select-option svg { flex: none; color: var(--sage); visibility: hidden; }
    input:checked + .select-option svg { visibility: visible; }
    .spaces {
      margin: 14px -8px 0;
      padding-top: 14px;
      border-top: 1px solid var(--line);
      max-height: min(32dvh, 274px);
      overflow-y: auto;
    }
    .space-hint { margin: 6px 0 12px; text-align: center; }
    form:has(input[type="checkbox"]:checked) .space-hint { visibility: hidden; }
    /* Без скрипта видна и доступна ровно одна версия кнопки. Подсказка сохраняет высоту. */
    .primary:disabled { display: none; opacity: .45; cursor: default; }
    form:not(:has(input[type="checkbox"]:checked)) .primary:disabled { display: grid; }
    form:not(:has(input[type="checkbox"]:checked)) .primary:enabled { display: none; }
    button, a { display: grid; place-items: center; cursor: pointer; text-decoration: none; }
    :is(button, a):focus-visible, input:focus-visible + .select-option { outline: 3px solid var(--focus); outline-offset: 2px; }
    .primary:not(:disabled):active { filter: brightness(.92); }
    .sheet-cancel:active { color: var(--ink); }
  </style>
</head>
<body><main>${content}</main></body>
</html>`;
}

function choice(name: "access" | "workspace_id", value: string, label: string, checked: boolean): string {
  const type = name === "access" ? "radio" : "checkbox";
  return `<label>
    <input type="${type}" name="${name}" value="${htmlEscape(value)}"${checked ? " checked" : ""}>
    <span class="select-option"><b dir="auto">${htmlEscape(label)}</b>
      <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5l3.2 3L13 4.5"/></svg>
    </span>
  </label>`;
}

function sendPage(reply: FastifyReply, status: number, title: string, content: string): FastifyReply {
  return noStore(reply).code(status).type("text/html; charset=utf-8").send(page(title, content));
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function validRedirectUri(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    const localHttp = url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]");
    return (url.protocol === "https:" || localHttp)
      && url.username === "" && url.password === "" && url.hash === "";
  } catch {
    return false;
  }
}

function redirectUris(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > REDIRECT_URI_LIMIT) return undefined;
  if (!value.every(validRedirectUri)) return undefined;
  const unique = [...new Set(value)];
  return unique.length === value.length ? unique : undefined;
}

function clientRedirectUris(client: OAuthClientRow): string[] {
  const parsed = JSON.parse(client.redirect_uris_json) as unknown;
  if (!Array.isArray(parsed) || !parsed.every((value) => typeof value === "string")) throw new Error(`OAuth client ${client.client_id} has invalid redirect URIs`);
  return parsed;
}

function clientById(app: FastifyInstance, clientId: string | undefined): OAuthClientRow | undefined {
  if (!clientId) return undefined;
  return app.db.prepare("SELECT * FROM oauth_clients WHERE client_id=?").get(clientId) as OAuthClientRow | undefined;
}

function authorizationInput(app: FastifyInstance, raw: Record<string, unknown>): AuthorizationInput | { error: string; description: string; redirectUri?: string; state?: string } {
  const clientId = stringValue(raw.client_id);
  const client = clientById(app, clientId);
  if (!client) return { error: "invalid_client", description: "Приложение не зарегистрировано в Moapp." };
  const redirectUri = stringValue(raw.redirect_uri);
  if (!redirectUri || !clientRedirectUris(client).includes(redirectUri)) {
    return { error: "invalid_request", description: "Адрес возврата не зарегистрирован для этого приложения." };
  }
  const state = stringValue(raw.state);
  const redirectError = (error: string, description: string) => ({
    error,
    description,
    redirectUri,
    ...(state === undefined ? {} : { state })
  });
  if (state !== undefined && state.length > 2048) return redirectError("invalid_request", "state is too long");
  if (raw.response_type !== "code") return redirectError("unsupported_response_type", "Only the authorization code flow is supported");
  const scope = raw.scope ?? "";
  if (typeof scope !== "string" || scope.split(/\s+/).some((part) => part && !MCP_SCOPES.includes(part))) {
    return redirectError("invalid_scope", "Unsupported Moapp scope");
  }
  const codeChallenge = stringValue(raw.code_challenge);
  if (raw.code_challenge_method !== "S256" || !codeChallenge || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) {
    return redirectError("invalid_request", "S256 PKCE is required");
  }
  const resource = stringValue(raw.resource);
  if (resource !== mcpResource(app)) return redirectError("invalid_target", "The OAuth resource does not match this MCP server");
  return {
    responseType: "code",
    client,
    redirectUri,
    scope,
    ...(state === undefined ? {} : { state }),
    codeChallenge,
    resource
  };
}

function redirectAuthorizationResult(app: FastifyInstance, reply: FastifyReply, redirectUri: string, values: Record<string, string | undefined>): FastifyReply {
  const target = new URL(redirectUri);
  for (const [key, value] of Object.entries(values)) if (value !== undefined) target.searchParams.set(key, value);
  target.searchParams.set("iss", app.config.appOrigin);
  return noStore(reply).redirect(target.toString());
}

function hidden(name: string, value: string | undefined): string {
  return value === undefined ? "" : `<input type="hidden" name="${htmlEscape(name)}" value="${htmlEscape(value)}">`;
}

function authorizationFields(input: AuthorizationInput, csrfToken: string): string {
  return [
    hidden("response_type", input.responseType),
    hidden("client_id", input.client.client_id),
    hidden("redirect_uri", input.redirectUri),
    hidden("scope", input.scope),
    hidden("state", input.state),
    hidden("code_challenge", input.codeChallenge),
    hidden("code_challenge_method", "S256"),
    hidden("resource", input.resource),
    hidden("csrf_token", csrfToken)
  ].join("");
}

function consentCsrfToken(
  app: FastifyInstance, input: AuthorizationInput, userId: string, sessionId: string,
  workspaces: WorkspaceSummary[], issuedAt = Math.floor(Date.now() / 1000)
): string {
  // Подписываем все предложенные строки. Выбор внутри этого списка делает человек.
  const message = JSON.stringify([
    "moapp-access-v3",
    encodeWorkspaceGrant(workspaces),
    issuedAt,
    userId,
    sessionId,
    input.client.client_id,
    input.redirectUri,
    input.scope,
    input.state ?? null,
    input.codeChallenge,
    input.resource
  ]);
  const signature = createHmac("sha256", app.config.sessionSecret).update(message).digest("base64url");
  return `${issuedAt.toString(36)}.${signature}`;
}

function validConsentCsrfToken(
  app: FastifyInstance,
  token: string | undefined,
  input: AuthorizationInput,
  userId: string,
  sessionId: string,
  workspaces: WorkspaceSummary[]
): boolean {
  const match = /^([0-9a-z]+)\.([A-Za-z0-9_-]{43})$/.exec(token ?? "");
  if (!match) return false;
  const issuedAt = Number.parseInt(match[1]!, 36);
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(issuedAt) || issuedAt > nowSeconds + 60 || issuedAt < nowSeconds - CONSENT_CSRF_TTL_MS / 1000) return false;
  const expectedBytes = Buffer.from(consentCsrfToken(app, input, userId, sessionId, workspaces, issuedAt));
  const actualBytes = Buffer.from(match[0]);
  return expectedBytes.length === actualBytes.length && timingSafeEqual(expectedBytes, actualBytes);
}

function retryUrl(app: FastifyInstance, input: AuthorizationInput): string {
  const target = new URL("/oauth/authorize", app.config.appOrigin);
  const fields: Record<string, string | undefined> = {
    response_type: input.responseType,
    client_id: input.client.client_id,
    redirect_uri: input.redirectUri,
    scope: input.scope,
    state: input.state,
    code_challenge: input.codeChallenge,
    code_challenge_method: "S256",
    resource: input.resource,
    continue: "1"
  };
  for (const [key, value] of Object.entries(fields)) if (value !== undefined) target.searchParams.set(key, value);
  return target.toString();
}

function authorizationErrorPage(reply: FastifyReply, error: string, description: string): FastifyReply {
  return sendPage(reply, 400, "Ошибка подключения", `
    <h1>Не удалось подключить приложение</h1>
    <p class="error">${htmlEscape(description)}</p>
    <p>${htmlEscape(error)}</p>`);
}

function issueTokenPair(db: Database, input: {
  clientId: string; userId: string; scope: string; resource: string; now: Date;
  connectionId: string; redirectHost: string | null; workspaceGrantsJson: string | null;
}): { accessToken: string; refreshToken: string; accessExpiresAt: string; refreshExpiresAt: string } {
  const accessToken = randomBytes(32).toString("base64url");
  const refreshToken = randomBytes(32).toString("base64url");
  const createdAt = input.now.toISOString();
  const accessExpiresAt = new Date(input.now.getTime() + ACCESS_TOKEN_TTL_SECONDS * 1000).toISOString();
  const refreshExpiresAt = new Date(input.now.getTime() + REFRESH_TOKEN_TTL_MS).toISOString();
  db.prepare(`INSERT INTO oauth_tokens
    (access_token_hash,refresh_token_hash,client_id,user_id,scope,resource,created_at,access_expires_at,refresh_expires_at,connection_id,redirect_host,workspace_grants_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(hashSecret(accessToken), hashSecret(refreshToken), input.clientId, input.userId, input.scope, input.resource, createdAt, accessExpiresAt, refreshExpiresAt,
      input.connectionId, input.redirectHost, input.workspaceGrantsJson);
  return { accessToken, refreshToken, accessExpiresAt, refreshExpiresAt };
}

function tokenResponse(reply: FastifyReply, tokens: { accessToken: string; refreshToken: string }, scope: string, resource: string): FastifyReply {
  return noStore(reply).send({
    access_token: tokens.accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: tokens.refreshToken,
    scope,
    resource
  });
}

function pkceMatches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const actual = createHash("sha256").update(verifier).digest("base64url");
  const actualBytes = Buffer.from(actual);
  const challengeBytes = Buffer.from(challenge);
  return actualBytes.length === challengeBytes.length && timingSafeEqual(actualBytes, challengeBytes);
}

function parseFormBody(body: unknown): Record<string, unknown> {
  return body !== null && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
}

export function activeOAuthToken(db: Database, token: string, resource: string, now = new Date().toISOString()): OAuthTokenRow | undefined {
  return db.prepare(`SELECT * FROM oauth_tokens
    WHERE access_token_hash=? AND revoked_at IS NULL AND access_expires_at>? AND resource=?`)
    .get(hashSecret(token), now, resource) as OAuthTokenRow | undefined;
}

export function cleanupExpiredOAuthRows(db: Database, now = new Date()): void {
  const nowIso = now.toISOString();
  const retention = new Date(now.getTime() - 86_400_000).toISOString();
  db.prepare("DELETE FROM oauth_authorization_codes WHERE expires_at<=? OR (consumed_at IS NOT NULL AND consumed_at<=?)").run(nowIso, retention);
  db.prepare("DELETE FROM oauth_tokens WHERE refresh_expires_at<=? OR (revoked_at IS NOT NULL AND revoked_at<=?)").run(nowIso, retention);
}

export async function registerOAuthRoutes(app: FastifyInstance): Promise<void> {
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, body, done) => {
    try {
      const params = new URLSearchParams(body.toString());
      const fields: Record<string, unknown> = Object.fromEntries(params);
      if (params.has("workspace_id")) fields.workspace_id = params.getAll("workspace_id");
      done(null, fields);
    } catch (error) {
      done(error as Error);
    }
  });

  const metadata = () => ({
    issuer: app.config.appOrigin,
    authorization_endpoint: `${app.config.appOrigin}/oauth/authorize`,
    token_endpoint: `${app.config.appOrigin}/oauth/token`,
    registration_endpoint: `${app.config.appOrigin}/oauth/register`,
    revocation_endpoint: `${app.config.appOrigin}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: MCP_SCOPES,
    authorization_response_iss_parameter_supported: true
  });
  const resourceMetadata = () => ({
    resource: mcpResource(app),
    authorization_servers: [app.config.appOrigin],
    scopes_supported: MCP_SCOPES,
    bearer_methods_supported: ["header"],
    resource_documentation: `${app.config.appOrigin}/#mcp`
  });

  app.get("/.well-known/oauth-authorization-server", async (_request, reply) => noStore(reply).send(metadata()));
  app.get("/.well-known/oauth-protected-resource", async (_request, reply) => noStore(reply).send(resourceMetadata()));
  app.get("/.well-known/oauth-protected-resource/mcp", async (_request, reply) => noStore(reply).send(resourceMetadata()));

  app.post("/oauth/register", {
    config: { rateLimit: { max: 20, timeWindow: "1 hour" } }
  }, async (request, reply) => {
    const body = parseFormBody(request.body);
    const uris = redirectUris(body.redirect_uris);
    if (!uris) return oauthError(reply, 400, "invalid_redirect_uri", "redirect_uris must contain unique HTTPS callback URLs");
    if (body.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== "none") {
      return oauthError(reply, 400, "invalid_client_metadata", "Only public clients with token_endpoint_auth_method=none are supported");
    }
    const grantTypes = body.grant_types ?? ["authorization_code", "refresh_token"];
    if (!Array.isArray(grantTypes) || !grantTypes.includes("authorization_code")
      || grantTypes.some((value) => value !== "authorization_code" && value !== "refresh_token")) {
      return oauthError(reply, 400, "invalid_client_metadata", "Only authorization_code and refresh_token grants are supported");
    }
    const responseTypes = body.response_types ?? ["code"];
    if (!Array.isArray(responseTypes) || responseTypes.length !== 1 || responseTypes[0] !== "code") {
      return oauthError(reply, 400, "invalid_client_metadata", "Only response_type=code is supported");
    }
    const rawName = body.client_name === undefined ? "ChatGPT MCP client" : body.client_name;
    const clientName = typeof rawName === "string" ? rawName.normalize("NFKC").trim() : "";
    if (!clientName || Array.from(clientName).length > 100 || /[\p{Cc}\p{Cf}]/u.test(clientName)) {
      return oauthError(reply, 400, "invalid_client_metadata", "client_name must contain 1-100 printable characters");
    }
    const clientId = randomUUID();
    const createdAt = new Date();
    app.db.prepare("INSERT INTO oauth_clients(client_id,redirect_uris_json,client_name,created_at) VALUES (?,?,?,?)")
      .run(clientId, JSON.stringify(uris), clientName, createdAt.toISOString());
    return noStore(reply).code(201).send({
      client_id: clientId,
      client_id_issued_at: Math.floor(createdAt.getTime() / 1000),
      client_name: clientName,
      redirect_uris: uris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: MCP_SCOPES.join(" ")
    });
  });

  app.get("/oauth/authorize", { preHandler: app.optionalAuth }, async (request, reply) => {
    const raw = request.query as Record<string, unknown>;
    const input = authorizationInput(app, raw);
    if ("error" in input) {
      return input.redirectUri
        ? redirectAuthorizationResult(app, reply, input.redirectUri, { error: input.error, error_description: input.description, state: input.state })
        : authorizationErrorPage(reply, input.error, input.description);
    }
    const client = htmlEscape(input.client.client_name);
    const redirect = new URL(input.redirectUri);
    const domain = redirect.hostname;
    const trusted = /(^|\.)(chatgpt\.com|openai\.com)$/.test(domain);
    const header = `<h1 id="question">Подключить <bdi>${client}</bdi></h1>
      <p class="domain"><bdi>${htmlEscape(domain)}</bdi></p>
      ${trusted ? "" : '<p class="warning">Это не ChatGPT — разрешайте, только если подключаете сами</p>'}`;
    if (!request.auth || request.auth.sessionKind !== "normal") {
      const retry = retryUrl(app, input);
      const continued = raw.continue === "1";
      return sendPage(reply, 401, "Подключение", `
        ${header}
        <p>${continued ? "Войдите в Moapp в этом браузере и вернитесь сюда." : "Нажмите «Продолжить», чтобы проверить вход в Moapp."}</p>
        <a class="primary" href="${htmlEscape(retry)}">${continued ? "Проверить снова" : "Продолжить"}</a>
        <a class="sheet-cancel" href="${htmlEscape(app.config.appOrigin)}" target="_blank" rel="noopener">Открыть Moapp</a>`);
    }
    const workspaces = listWorkspaceSummaries(app.db, request.auth.userId);
    const csrfToken = consentCsrfToken(app, input, request.auth.userId, request.auth.sessionId, workspaces);
    // WebKit проверяет form-action и при переходе по 302. URL допускает в имени хоста
    // символы вроде «*», «,» и «;», у которых в CSP есть собственный смысл.
    if (request.method === "GET" && /^(?:[a-z0-9._-]+|\[[a-f0-9:]+\])$/i.test(domain)) {
      request.oauthConsentOrigin = redirect.origin;
    }
    return sendPage(reply, 200, "Разрешить доступ", `
      ${header}
      <form method="post" action="/oauth/authorize">
        ${authorizationFields(input, csrfToken)}
        <div class="choices" role="radiogroup" aria-labelledby="question">
          ${choice("access", "read", "Только смотреть", true)}
          ${choice("access", "write", "Смотреть и менять", false)}
        </div>
        <div class="spaces" role="group" aria-label="Пространства">
          ${workspaces.map(({ id, name }) => choice("workspace_id", id, name, true)).join("")}
        </div>
        <p class="space-hint" role="status">${workspaces.length ? "Выберите хотя бы одно пространство" : "Пока нет пространств"}</p>
        <button class="primary" type="submit" name="decision" value="approve">Разрешить</button>
        <button class="primary" type="button" disabled>Разрешить</button>
        <button class="sheet-cancel" type="submit" name="decision" value="deny">Отказать</button>
      </form>`);
  });

  app.post("/oauth/authorize", { preHandler: app.optionalAuth }, async (request, reply) => {
    const requestOrigin = request.headers.origin;
    if (requestOrigin !== undefined && requestOrigin !== "null" && requestOrigin !== app.config.appOrigin) {
      return authorizationErrorPage(reply, "access_denied", "Разрешить доступ можно только со страницы Moapp.");
    }
    const raw = parseFormBody(request.body);
    const input = authorizationInput(app, raw);
    if ("error" in input) {
      return input.redirectUri
        ? redirectAuthorizationResult(app, reply, input.redirectUri, { error: input.error, error_description: input.description, state: input.state })
        : authorizationErrorPage(reply, input.error, input.description);
    }
    if (!request.auth || request.auth.sessionKind !== "normal") {
      return sendPage(reply, 401, "Нужен профиль", `<h1>Нужен вход в Moapp</h1><p>Войдите в этом браузере и повторите подключение.</p>`);
    }
    const workspaces = listWorkspaceSummaries(app.db, request.auth.userId);
    if (!validConsentCsrfToken(app, stringValue(raw.csrf_token), input, request.auth.userId, request.auth.sessionId, workspaces)) {
      return authorizationErrorPage(reply, "access_denied", "Ссылка недействительна или устарела. Начните подключение заново.");
    }
    if (raw.decision === "deny") {
      return redirectAuthorizationResult(app, reply, input.redirectUri, { error: "access_denied", state: input.state });
    }
    if (raw.decision !== "approve") return authorizationErrorPage(reply, "invalid_request", "Выберите «Разрешить» или «Отказать».");
    if (raw.access !== "read" && raw.access !== "write") return authorizationErrorPage(reply, "invalid_request", "Выберите, что разрешить");
    const ids = new Set(Array.isArray(raw.workspace_id) ? raw.workspace_id : [raw.workspace_id]);
    const selected = workspaces.filter(({ id }) => ids.has(id));
    if (!selected.length || selected.length !== ids.size) {
      return authorizationErrorPage(reply, "invalid_request", "Выберите хотя бы одно доступное пространство.");
    }
    // Запрошенный scope подписан как часть запроса. Права задаёт только выбор на новой форме.
    const granted = raw.access === "write" ? `${READ_SCOPE} ${WRITE_SCOPE}` : READ_SCOPE;
    const code = randomBytes(32).toString("base64url");
    const now = new Date();
    app.db.prepare(`INSERT INTO oauth_authorization_codes
      (code_hash,client_id,user_id,redirect_uri,scope,code_challenge,resource,created_at,expires_at,workspace_grants_json)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(hashSecret(code), input.client.client_id, request.auth.userId, input.redirectUri, granted,
        input.codeChallenge, input.resource, now.toISOString(), new Date(now.getTime() + AUTHORIZATION_CODE_TTL_MS).toISOString(),
        encodeWorkspaceGrant(selected));
    return redirectAuthorizationResult(app, reply, input.redirectUri, { code, state: input.state });
  });

  app.post("/oauth/token", async (request, reply) => {
    const body = parseFormBody(request.body);
    const grantType = stringValue(body.grant_type);
    const clientId = stringValue(body.client_id);
    const client = clientById(app, clientId);
    if (!client) return oauthError(reply, 401, "invalid_client", "OAuth client is not registered");
    if (grantType === "authorization_code") {
      const code = stringValue(body.code);
      const redirectUri = stringValue(body.redirect_uri);
      const verifier = stringValue(body.code_verifier);
      const resource = stringValue(body.resource);
      if (!code || !redirectUri || !verifier || !resource) return oauthError(reply, 400, "invalid_request", "code, redirect_uri, code_verifier and resource are required");
      const now = new Date();
      const row = app.db.prepare("SELECT * FROM oauth_authorization_codes WHERE code_hash=?")
        .get(hashSecret(code)) as AuthorizationCodeRow | undefined;
      if (!row || row.client_id !== client.client_id || row.redirect_uri !== redirectUri || row.resource !== resource
        || row.resource !== mcpResource(app) || row.consumed_at !== null || row.expires_at <= now.toISOString()
        || !pkceMatches(verifier, row.code_challenge)) {
        return oauthError(reply, 400, "invalid_grant", "Authorization code is invalid, expired, consumed, or PKCE verification failed");
      }
      const result = app.db.transaction(() => {
        const consumed = app.db.prepare("UPDATE oauth_authorization_codes SET consumed_at=? WHERE code_hash=? AND consumed_at IS NULL AND expires_at>?")
          .run(now.toISOString(), row.code_hash, now.toISOString());
        if (consumed.changes !== 1) return undefined;
        return issueTokenPair(app.db, { clientId: row.client_id, userId: row.user_id, scope: row.scope, resource: row.resource, now,
          workspaceGrantsJson: row.workspace_grants_json,
          connectionId: randomBytes(16).toString("hex"), redirectHost: new URL(row.redirect_uri).hostname });
      })();
      return result ? tokenResponse(reply, result, row.scope, row.resource) : oauthError(reply, 400, "invalid_grant", "Authorization code was already consumed");
    }
    if (grantType === "refresh_token") {
      const refreshToken = stringValue(body.refresh_token);
      if (!refreshToken) return oauthError(reply, 400, "invalid_request", "refresh_token is required");
      const now = new Date();
      const row = app.db.prepare("SELECT * FROM oauth_tokens WHERE refresh_token_hash=?")
        .get(hashSecret(refreshToken)) as OAuthTokenRow | undefined;
      const requestedResource = stringValue(body.resource);
      if (!row || row.client_id !== client.client_id || row.revoked_at !== null || row.refresh_expires_at <= now.toISOString()
        || row.resource !== mcpResource(app) || (requestedResource !== undefined && requestedResource !== row.resource)) {
        return oauthError(reply, 400, "invalid_grant", "Refresh token is invalid, expired or revoked");
      }
      // Обновление сохраняет выданный набор, в том числе при запросе только его части.
      const granted = new Set(row.scope.split(/\s+/));
      if (body.scope !== undefined && (typeof body.scope !== "string" || body.scope.split(/\s+/).some((scope) => scope && !granted.has(scope)))) {
        return oauthError(reply, 400, "invalid_scope", "Requested scope exceeds the original grant");
      }
      const result = app.db.transaction(() => {
        const revoked = app.db.prepare("UPDATE oauth_tokens SET revoked_at=? WHERE refresh_token_hash=? AND revoked_at IS NULL AND refresh_expires_at>?")
          .run(now.toISOString(), row.refresh_token_hash, now.toISOString());
        if (revoked.changes !== 1) return undefined;
        return issueTokenPair(app.db, { clientId: row.client_id, userId: row.user_id, scope: row.scope, resource: row.resource, now,
          workspaceGrantsJson: row.workspace_grants_json, connectionId: row.connection_id, redirectHost: row.redirect_host });
      })();
      return result ? tokenResponse(reply, result, row.scope, row.resource) : oauthError(reply, 400, "invalid_grant", "Refresh token was already rotated");
    }
    return oauthError(reply, 400, "unsupported_grant_type", "Only authorization_code and refresh_token grants are supported");
  });

  app.post("/oauth/revoke", async (request, reply) => {
    const body = parseFormBody(request.body);
    const clientId = stringValue(body.client_id);
    const token = stringValue(body.token);
    if (!clientById(app, clientId)) return oauthError(reply, 401, "invalid_client", "OAuth client is not registered");
    if (!token) return oauthError(reply, 400, "invalid_request", "token is required");
    const hash = hashSecret(token);
    app.db.prepare(`UPDATE oauth_tokens SET revoked_at=COALESCE(revoked_at,?)
      WHERE client_id=? AND (access_token_hash=? OR refresh_token_hash=?)`)
      .run(new Date().toISOString(), clientId, hash, hash);
    return noStore(reply).send({});
  });
}
