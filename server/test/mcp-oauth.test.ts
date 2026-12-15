import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { hashSecret } from "../src/auth.js";
import { createWorkspace } from "../src/workspaces.js";
import { registerMcpRoutes } from "../src/mcp.js";
import { mcpResource, registerOAuthRoutes } from "../src/oauth.js";
import { authorize, connect, createIdentity, exchangeCode, mcpRequest, registerClient, submitAuthorization } from "./mcp-helpers.js";
import { buildTestApp, testConfig } from "./test-app.js";

const apps: FastifyInstance[] = [];
afterEach(async () => Promise.all(apps.splice(0).map((app) => app.close())));

test("OAuth discovery, DCR and PKCE issue only hashed, refreshable credentials", async () => {
  const app = await buildTestApp({ plugins: [registerOAuthRoutes, registerMcpRoutes] });
  apps.push(app);
  const metadata = await app.inject({ method: "GET", url: "/.well-known/oauth-authorization-server" });
  assert.equal(metadata.statusCode, 200);
  assert.deepEqual(metadata.json().code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(metadata.json().token_endpoint_auth_methods_supported, ["none"]);
  const resource = await app.inject({ method: "GET", url: "/.well-known/oauth-protected-resource" });
  const scopes = ["history:read", "moapp:read", "moapp:write"];
  assert.deepEqual(metadata.json().scopes_supported, scopes);
  assert.deepEqual(resource.json().scopes_supported, scopes);
  assert.equal(resource.json().resource, "http://moapp.test/mcp");

  const invalidClient = await app.inject({
    method: "POST",
    url: "/oauth/register",
    headers: { "content-type": "application/json" },
    payload: { redirect_uris: ["http://attacker.example/callback"] }
  });
  assert.equal(invalidClient.statusCode, 400);
  assert.equal(invalidClient.json().error, "invalid_redirect_uri");

  const identity = await createIdentity(app, "Владелец", "Дом");
  const client = await registerClient(app);
  const verifier = "mcp-test-verifier-that-is-long-enough-for-pkce-1234567890";
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({
    response_type: "code", client_id: client.clientId, redirect_uri: client.redirectUri, scope: "history:read",
    code_challenge: challenge, code_challenge_method: "S256", resource: mcpResource(app)
  });
  const crossSiteStart = await app.inject({ method: "GET", url: `/oauth/authorize?${query}` });
  assert.equal(crossSiteStart.statusCode, 401);
  assert.match(crossSiteStart.body, /Продолжить/);

  const authorization = await authorize(app, identity, client);
  const wrongVerifier = await exchangeCode(app, client, authorization.code, `${authorization.verifier}x`);
  assert.equal(wrongVerifier.statusCode, 400);
  assert.equal(wrongVerifier.json().error, "invalid_grant");
  const tokenResponse = await exchangeCode(app, client, authorization.code, authorization.verifier);
  assert.equal(tokenResponse.statusCode, 200, tokenResponse.body);
  const tokens = tokenResponse.json() as { access_token: string; refresh_token: string; expires_in: number; resource: string };
  assert.equal(tokens.expires_in, 3600);
  assert.equal(tokens.resource, mcpResource(app));
  assert.equal(app.db.prepare("SELECT 1 FROM oauth_tokens WHERE access_token_hash=? AND refresh_token_hash=?")
    .get(hashSecret(tokens.access_token), hashSecret(tokens.refresh_token)) !== undefined, true);
  assert.equal(app.db.prepare("SELECT 1 FROM oauth_tokens WHERE access_token_hash=? OR refresh_token_hash=?")
    .get(tokens.access_token, tokens.refresh_token), undefined);
  const replay = await exchangeCode(app, client, authorization.code, authorization.verifier);
  assert.equal(replay.statusCode, 400);
  assert.equal(replay.json().error, "invalid_grant");

  const refreshed = await app.inject({
    method: "POST",
    url: "/oauth/token",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({ grant_type: "refresh_token", client_id: client.clientId, refresh_token: tokens.refresh_token, resource: mcpResource(app) }).toString()
  });
  assert.equal(refreshed.statusCode, 200, refreshed.body);
  assert.equal(refreshed.json().scope, "moapp:read");
  assert.notEqual(refreshed.json().access_token, tokens.access_token);
  const oldAccess = await app.inject({ method: "GET", url: "/mcp", headers: { authorization: `Bearer ${tokens.access_token}` } });
  assert.equal(oldAccess.statusCode, 401);
  assert.match(String(oldAccess.headers["www-authenticate"]), /invalid_token/);
});

test("OAuth consent allows only the registered callback origin for the ChatGPT history request", async () => {
  const app = await buildApp(testConfig(), { logger: false, scheduler: false });
  apps.push(app);
  const { cookie } = await createIdentity(app, "Профиль для проверки", "Дом");
  const client = await registerClient(app, "https://chatgpt.com/connector_platform_oauth_redirect");
  const verifier = "mcp-test-verifier-that-is-long-enough-for-pkce-1234567890";
  const query = new URLSearchParams({
    response_type: "code", client_id: client.clientId, redirect_uri: client.redirectUri,
    scope: "history:read", continue: "1", state: "test-state", resource: mcpResource(app),
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256"
  });
  const url = `/oauth/authorize?${query}`;
  const csp = "content-security-policy";
  const baseline = (await app.inject({ url: "/api/health" })).headers[csp];
  assert.match(baseline, /form-action 'self'$/);
  const guest = await app.inject({ url });
  assert.equal(guest.statusCode, 401);
  assert.equal(guest.headers[csp], baseline);

  const consent = await app.inject({ url, headers: { cookie } });
  assert.equal(consent.statusCode, 200);
  assert.equal(consent.headers[csp], `${baseline} https://chatgpt.com`);
  const form = new URLSearchParams();
  for (const [, name, value] of consent.body.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    form.set(name, value);
  }
  assert.equal(form.get("scope"), "history:read");
  assert.match(consent.body, /name="access" value="read" checked/);
  const checked = [...consent.body.matchAll(/type="checkbox" name="workspace_id" value="([^"]+)" checked/g)];
  assert.equal(checked.length, 1);
  form.append("workspace_id", checked[0]![1]!);
  form.set("access", "read");
  form.set("decision", "approve");
  const approved = await app.inject({
    method: "POST", url: "/oauth/authorize",
    headers: { cookie, origin: app.config.appOrigin, "content-type": "application/x-www-form-urlencoded" },
    payload: form.toString()
  });
  assert.equal(approved.statusCode, 302);
  assert.equal(approved.headers[csp], baseline);
  const callback = new URL(approved.headers.location!);
  assert.equal(callback.origin + callback.pathname, client.redirectUri);
  assert.equal(callback.searchParams.get("state"), "test-state");
  const code = callback.searchParams.get("code");
  assert.ok(code);
  const tokens = await exchangeCode(app, client, code, verifier);
  assert.equal(tokens.statusCode, 200);
  assert.equal(tokens.json().scope, "moapp:read");
});

test("OAuth form-action is scoped to one consent and excludes paths, query strings and CSP metacharacters", async () => {
  const app = await buildApp(testConfig(), { logger: false, scheduler: false });
  apps.push(app);
  const { cookie } = await createIdentity(app, "Профиль для проверки", "Дом");
  const csp = "content-security-policy";
  const baseline = (await app.inject({ url: "/api/health" })).headers[csp];
  const consent = (clientId: string, redirectUri: string) => {
    const query = new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: redirectUri, resource: mcpResource(app),
      code_challenge: "a".repeat(43), code_challenge_method: "S256"
    });
    return app.inject({ url: `/oauth/authorize?${query}`, headers: { cookie } });
  };
  const client = await registerClient(app, "https://callback.invalid:8443/return?next=https://other.invalid");
  const valid = await consent(client.clientId, client.redirectUri);
  assert.equal(valid.statusCode, 200);
  assert.equal(valid.headers[csp], `${baseline} https://callback.invalid:8443`);
  const invalid = await consent(client.clientId, "https://other.invalid");
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.headers[csp], baseline);
  for (const host of ["*.invalid", "callback.invalid;other", "callback.invalid,other"]) {
    const unsafe = await registerClient(app, `https://${host}/return`);
    assert.equal((await consent(unsafe.clientId, unsafe.redirectUri)).headers[csp], baseline);
  }
});

test("OAuth pages use the app theme and controls, and consent contains only the choice and its context", async () => {
  const app = await buildTestApp({ plugins: [registerOAuthRoutes] });
  apps.push(app);
  const identity = await createIdentity(app, "Профиль для проверки", "Дом & сад");
  createWorkspace(app.db, { id: randomUUID(), name: "Отпуск", currency: "RSD", ownerUserId: identity.userId });
  const client = await registerClient(app);
  const query = new URLSearchParams({
    client_id: client.clientId, redirect_uri: client.redirectUri, response_type: "code",
    code_challenge: "a".repeat(43), code_challenge_method: "S256", resource: mcpResource(app)
  });
  const start = await app.inject({ url: `/oauth/authorize?${query}` });
  assert.equal(start.statusCode, 401);
  const retry = /<a class="primary" href="([^"]+)">Продолжить<\/a>/.exec(start.body)?.[1];
  assert.ok(retry);
  const url = new URL(retry.replaceAll("&amp;", "&"));
  assert.equal(url.origin, app.config.appOrigin);
  assert.equal(url.searchParams.get("continue"), "1");
  for (const [key, value] of query) assert.equal(url.searchParams.get(key), value);
  const continued = await app.inject({ url: url.pathname + url.search });
  assert.equal(continued.statusCode, 401);
  assert.match(continued.body, /Проверить снова/);
  assert.match(continued.body, /Открыть Moapp/);
  const consent = await app.inject({ url: url.pathname + url.search, headers: { cookie: identity.cookie } });
  assert.equal(consent.statusCode, 200);
  const error = await app.inject({ url: "/oauth/authorize" });
  assert.equal(error.statusCode, 400);
  assert.match(error.body, /invalid_client/);

  const shared = readFileSync(new URL("../src/shared/moapp.css", import.meta.url), "utf8");
  const dark = /:root\[data-theme="dark"\]\s*(\{[^}]*\})/.exec(shared)?.[1];
  assert.ok(dark);
  for (const response of [start, continued, consent, error]) {
    assert.equal(response.headers["cache-control"], "no-store");
    assert.doesNotMatch(response.body, /<script\b/);
    assert.ok(response.body.includes(`@media (prefers-color-scheme: dark) { :root ${dark} }`));
    for (const rule of shared.matchAll(/(?:^:root|^\.primary|^\.sheet-cancel|^\.select-option) \{[^}]*\}/gm)) {
      assert.ok(response.body.includes(rule[0]));
    }
  }
  const text = consent.body.split("<main>")[1]!.split("</main>")[0]!.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
  assert.match(text, /^Подключить ChatGPT test chatgpt.com Только смотреть Смотреть и менять Дом &amp; сад Отпуск /);
  assert.equal(consent.body.match(/type="checkbox" name="workspace_id" value="[^"]+" checked/g)?.length, 2);
  assert.match(consent.body, /Выберите хотя бы одно пространство/);
  assert.match(consent.body, /<button class="primary" type="button" disabled>Разрешить/);
  assert.match(consent.body, /<button class="primary" [^>]*value="approve">Разрешить<\/button>/);
  assert.match(consent.body, /<button class="sheet-cancel" [^>]*value="deny">Отказать<\/button>/);
});

test("a workspace added after rendering the consent cannot be granted by modifying the form", async () => {
  const app = await buildTestApp({ plugins: [registerOAuthRoutes] });
  apps.push(app);
  const identity = await createIdentity(app, "Профиль", "Дом");
  const client = await registerClient(app);
  const query = new URLSearchParams({
    client_id: client.clientId, redirect_uri: client.redirectUri, response_type: "code",
    code_challenge: "a".repeat(43), code_challenge_method: "S256", resource: mcpResource(app)
  });
  const headers = { cookie: identity.cookie, origin: app.config.appOrigin };
  const consent = await app.inject({ url: `/oauth/authorize?${query}`, headers });
  const csrf = /name="csrf_token" value="([^"]+)"/.exec(consent.body)?.[1];
  assert.ok(csrf);
  const later = randomUUID();
  createWorkspace(app.db, { id: later, name: "Позже", currency: "RSD", ownerUserId: identity.userId });
  const changed = await app.inject({
    method: "POST", url: "/oauth/authorize", headers,
    payload: { ...Object.fromEntries(query), csrf_token: csrf, workspace_id: later, decision: "approve", access: "write" }
  });
  assert.equal(changed.statusCode, 400);
  assert.match(changed.body, /access_denied/);
  assert.equal(changed.headers.location, undefined);
});

test("OAuth consent accepts opaque or missing Origin only with its signed session-bound form token", async () => {
  const app = await buildTestApp({ plugins: [registerOAuthRoutes, registerMcpRoutes] });
  apps.push(app);
  const identity = await createIdentity(app, "Владелец", "Дом");
  const client = await registerClient(app);

  const opaqueOrigin = await authorize(app, identity, client, "null");
  assert.ok(opaqueOrigin.code);
  const missingOrigin = await authorize(app, identity, client, null);
  assert.ok(missingOrigin.code);

  const foreignOrigin = await submitAuthorization(app, identity, client, "https://attacker.example");
  assert.equal(foreignOrigin.approved.statusCode, 400);
  assert.match(foreignOrigin.approved.body, /Разрешить доступ можно только со страницы Moapp/);

  const forged = new URLSearchParams({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: client.redirectUri,
    scope: "history:read",
    code_challenge: createHash("sha256").update("mcp-test-verifier-that-is-long-enough-for-pkce-1234567890").digest("base64url"),
    code_challenge_method: "S256",
    resource: mcpResource(app),
    decision: "approve",
    csrf_token: "forged.token"
  });
  const rejected = await app.inject({
    method: "POST",
    url: "/oauth/authorize",
    headers: { cookie: identity.cookie, "content-type": "application/x-www-form-urlencoded" },
    payload: forged.toString()
  });
  assert.equal(rejected.statusCode, 400);
  assert.match(rejected.body, /Ссылка недействительна или устарела/);
});

test("MCP exposes paginated read-only history and rechecks workspace membership", async () => {
  const app = await buildTestApp({ plugins: [registerOAuthRoutes, registerMcpRoutes] });
  apps.push(app);
  const owner = await createIdentity(app, "Первый", "Дом");
  const foreign = await createIdentity(app, "Второй", "Секретное пространство");
  const now = "2026-08-30T12:00:00.000Z";
  const insertExpense = app.db.prepare(`INSERT INTO expenses
    (workspace_id,id,amount_minor,currency,category_id,occurred_at,note,version,created_at,updated_at,deleted_at)
    VALUES (?,?,?,?,?,?,?,1,?,?,?)`);
  insertExpense.run(owner.workspaceId, "owner-eur", 1234, "EUR", "products", "2026-08-29T22:30:00.000Z", "кофе", now, now, null);
  insertExpense.run(owner.workspaceId, "owner-rsd", 5000, "RSD", "products", "2026-08-31T10:00:00.000Z", null, now, now, null);
  insertExpense.run(owner.workspaceId, "owner-deleted", 999, "EUR", "products", "2026-08-30T10:00:00.000Z", "deleted", now, now, now);
  insertExpense.run(foreign.workspaceId, "foreign-secret", 7777, "EUR", "products", "2026-08-30T10:00:00.000Z", "never expose", now, now, null);

  const client = await registerClient(app);
  const authorization = await authorize(app, owner, client);
  const tokenResponse = await exchangeCode(app, client, authorization.code, authorization.verifier);
  assert.equal(tokenResponse.statusCode, 200, tokenResponse.body);
  const accessToken = tokenResponse.json().access_token as string;
  // Имитируем пару, выданную до появления нового согласия.
  app.db.prepare("UPDATE oauth_tokens SET scope='history:read' WHERE access_token_hash=?").run(hashSecret(accessToken));

  const initialize = await mcpRequest(app, accessToken, 1, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "test", version: "1.0.0" }
  });
  assert.equal(initialize.statusCode, 200, initialize.body);
  assert.equal(initialize.json().result.serverInfo.name, "moapp-expense-history");

  const tools = await mcpRequest(app, accessToken, 2, "tools/list", {});
  assert.equal(tools.statusCode, 200, tools.body);
  assert.deepEqual(tools.json().result.tools.map((tool: { name: string }) => tool.name), ["list_workspaces", "get_expense_history"]);
  assert.deepEqual(tools.json().result.tools[0]._meta.securitySchemes, [{ type: "oauth2", scopes: ["history:read"] }]);

  const output = tools.json().result.tools[1].outputSchema;
  assert.deepEqual(output.required, ["workspace", "from", "to", "expenses", "nextCursor"]);
  assert.deepEqual(output.properties.expenses.items.required, [
    "id", "occurredAt", "date", "amountMinor", "amount", "currency", "categoryId", "category", "tagIds", "tags", "note"
  ]);
  const workspaces = await mcpRequest(app, accessToken, 3, "tools/call", { name: "list_workspaces", arguments: {} });
  assert.equal(workspaces.statusCode, 200, workspaces.body);
  assert.deepEqual(workspaces.json().result.structuredContent.workspaces, [{ id: owner.workspaceId, name: "Дом", role: "owner" }]);

  const history = await mcpRequest(app, accessToken, 4, "tools/call", { name: "get_expense_history", arguments: {
    workspaceId: owner.workspaceId,
    text: "not a matching note", tz: "UTC", includeVoided: true, extra: "ignored",
    from: "2026-08-30",
    to: "2026-08-30",
    currency: "EUR",
    limit: 1
  } });
  assert.equal(history.statusCode, 200, history.body);
  assert.deepEqual(history.json().result.structuredContent.expenses, [{
    id: "owner-eur",
    occurredAt: "2026-08-29T22:30:00.000Z",
    date: "2026-08-30",
    amountMinor: 1234,
    amount: "12.34",
    currency: "EUR",
    categoryId: "products",
    category: "Продукты",
    tagIds: [],
    tags: [],
    note: "кофе"
  }]);
  assert.equal(history.json().result.structuredContent.nextCursor, null);
  assert.doesNotMatch(history.body, /owner-deleted|never expose/);

  const forbidden = await mcpRequest(app, accessToken, 5, "tools/call", { name: "get_expense_history", arguments: { workspaceId: foreign.workspaceId } });
  assert.equal(forbidden.statusCode, 200, forbidden.body);
  assert.equal(forbidden.json().result.isError, true);
  assert.equal(forbidden.json().result.content[0].text, "Workspace not found.");
  assert.doesNotMatch(forbidden.body, /Секретное пространство|never expose/);

  app.db.transaction(() => {
    app.db.prepare("INSERT INTO memberships(workspace_id,user_id,joined_at,added_by_user_id) VALUES (?,?,?,?)")
      .run(owner.workspaceId, foreign.userId, now, owner.userId);
    app.db.prepare("UPDATE workspaces SET owner_user_id=? WHERE id=?").run(foreign.userId, owner.workspaceId);
    app.db.prepare("DELETE FROM memberships WHERE workspace_id=? AND user_id=?").run(owner.workspaceId, owner.userId);
  })();
  const afterRemoval = await mcpRequest(app, accessToken, 6, "tools/call", { name: "get_expense_history", arguments: { workspaceId: owner.workspaceId } });
  assert.equal(afterRemoval.json().result.isError, true);
  assert.equal(afterRemoval.json().result.content[0].text, "Workspace not found.");
});

test("consent alone selects the grant, refresh cannot widen it and legacy pairs stay legacy", async () => {
  const app = await buildTestApp({ plugins: [registerOAuthRoutes, registerMcpRoutes] });
  apps.push(app);
  const owner = await createIdentity(app, "Профиль", "Общее");
  const refresh = (pair: Awaited<ReturnType<typeof connect>>, scope?: string) => app.inject({
    method: "POST", url: "/oauth/token",
    payload: { grant_type: "refresh_token", client_id: pair.clientId, refresh_token: pair.refreshToken, scope }
  });
  const read = await connect(app, owner, "read", "moapp:read moapp:write");
  assert.equal((await refresh(read, "moapp:read moapp:write")).json().error, "invalid_scope");
  assert.equal((await refresh(read)).json().scope, "moapp:read");
  for (const requested of [null, "history:read", "moapp:read", "moapp:write", "history:read moapp:read moapp:write"]) {
    const write = await connect(app, owner, "write", requested);
    assert.equal((await refresh(write)).json().scope, "moapp:read moapp:write");
  }
  for (const scope of ["moapp:read", "moapp:write", "moapp:write moapp:read", "moapp:read  moapp:read"]) {
    const write = await connect(app, owner, "write");
    const rotated = (await refresh(write, scope)).json();
    assert.equal(rotated.scope, "moapp:read moapp:write");
    assert.equal((await refresh({ ...write, refreshToken: rotated.refresh_token })).json().scope, rotated.scope);
  }
  const pair = await connect(app, owner, "read");
  app.db.prepare("UPDATE oauth_tokens SET scope='history:read' WHERE access_token_hash=?").run(hashSecret(pair.accessToken));
  assert.equal((await refresh(pair, "moapp:read")).json().error, "invalid_scope");
  assert.equal((await refresh(pair)).json().scope, "history:read");
  const client = await registerClient(app);
  for (const workspaceIds of [[], [randomUUID()], [owner.workspaceId, randomUUID()]]) {
    const invalid = await submitAuthorization(app, owner, client, undefined, { workspaceIds });
    assert.equal(invalid.approved.statusCode, 400);
    assert.equal(invalid.approved.headers.location, undefined);
    assert.match(invalid.approved.body, /invalid_request/);
  }
  const denied = await submitAuthorization(app, owner, client, undefined, { decision: "deny", access: "write", workspaceIds: [] });
  assert.equal(new URL(denied.approved.headers.location!).searchParams.get("error"), "access_denied");
  const invalid = await submitAuthorization(app, owner, client, undefined, { access: "admin" });
  assert.equal(invalid.approved.statusCode, 400);
  const query = new URLSearchParams({ client_id: client.clientId, redirect_uri: client.redirectUri, response_type: "code", scope: "unknown" });
  const response = await app.inject({ url: `/oauth/authorize?${query}`, headers: { cookie: owner.cookie } });
  assert.equal(new URL(response.headers.location!).searchParams.get("error"), "invalid_scope");
});

test("consent identifies the actual callback host and warns outside ChatGPT and OpenAI domains", async () => {
  const app = await buildTestApp({ plugins: [registerOAuthRoutes] });
  apps.push(app);
  const owner = await createIdentity(app, "Профиль", "Общее");
  const warning = "Это не ChatGPT — разрешайте, только если подключаете сами";
  for (const domain of ["chatgpt.com", "test.chatgpt.com", "openai.com", "a.b.openai.com",
    "chatgpt.com.invalid", "otheropenai.com", "callback.invalid"]) {
    const client = await registerClient(app, "https://" + domain + "/cb");
    const { page, approved } = await submitAuthorization(app, owner, client);
    assert.equal(approved.statusCode, 302);
    const foreign = ["chatgpt.com.invalid", "otheropenai.com", "callback.invalid"].includes(domain);
    assert.equal(page.includes(warning), foreign);
    if (foreign) assert.ok(page.indexOf(warning) < page.indexOf('role="radiogroup"'));
  }
});
