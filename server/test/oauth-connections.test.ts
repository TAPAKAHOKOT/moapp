import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { registerAccessRoutes } from "../src/access/index.js";
import { hashSecret } from "../src/auth.js";
import { createWorkspace } from "../src/workspaces.js";
import { registerMcpRoutes } from "../src/mcp.js";
import { registerOAuthRoutes } from "../src/oauth.js";
import { authorize, connect, createIdentity, exchangeCode, mcpRequest, registerClient, submitAuthorization, type Identity } from "./mcp-helpers.js";
import { buildTestApp } from "./test-app.js";

async function setup(t: TestContext) {
  const app = await buildTestApp({ plugins: [registerOAuthRoutes, registerMcpRoutes, registerAccessRoutes] });
  t.after(() => app.close());
  const user = await createIdentity(app, "Профиль", "Общее");
  const other = await createIdentity(app, "Другой профиль", "Другое");
  const origin = app.config.appOrigin;
  const context = (who: Identity) => ({
    origin, cookie: who.cookie, "x-moapp-expected-session-id": who.sessionId, "x-moapp-expected-user-id": who.userId
  });
  const list = async (who = user) => {
    const response = await app.inject({ url: "/api/me/sessions", headers: context(who) });
    assert.equal(response.statusCode, 200);
    return response.json().connections as { id: string; domain: string; name: string; canWrite: boolean; workspaceNames: string[] }[];
  };
  const refresh = (clientId: string, token: string) => app.inject({ method: "POST", url: "/oauth/token",
    payload: { grant_type: "refresh_token", client_id: clientId, refresh_token: token } });
  const checkRevoked = async (clientId: string, accessToken: string, refreshToken: string) => {
    assert.equal((await mcpRequest(app, accessToken, 1, "tools/list", {})).statusCode, 401);
    const response = await refresh(clientId, refreshToken);
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().error, "invalid_grant");
  };
  return { app, user, other, origin, context, list, refresh, checkRevoked };
}

test("a connection follows the selected redirect and rotation, only the current profile may disconnect it", async (t) => {
  const { app, user, other, context, list, refresh, checkRevoked } = await setup(t);
  assert.deepEqual(await list(), []);
  const uris = ["https://chatgpt.com/test", "https://custom.invalid/cb?x=private"];
  const registration = await app.inject({ method: "POST", url: "/oauth/register",
    payload: { client_name: "ChatGPT test", redirect_uris: uris } });
  const clientId = registration.json().client_id;
  async function grant(index: number, access: "read" | "write") {
    const client = { clientId, redirectUri: uris[index]! };
    const { approved, verifier, page } = await submitAuthorization(app, user, client, undefined, { access });
    assert.equal(page.includes("Это не ChatGPT"), index === 1);
    const code = new URL(approved.headers.location!).searchParams.get("code")!;
    return (await exchangeCode(app, client, code, verifier)).json();
  }
  const read = await grant(0, "read");
  const write = await grant(1, "write");
  const profile = async (who: Identity) => {
    const response = await app.inject({ url: "/api/session", headers: { cookie: who.cookie } });
    assert.equal(response.statusCode, 200);
    return response.json().connections;
  };
  const connections = await list();
  assert.deepEqual(await profile(user), connections);
  assert.deepEqual(await profile(other), []);
  assert.deepEqual(connections.map(({ id, ...info }) => info), [
    { domain: "chatgpt.com", name: "ChatGPT test", canWrite: false, workspaceNames: ["Общее"] },
    { domain: "custom.invalid", name: "ChatGPT test", canWrite: true, workspaceNames: ["Общее"] }
  ]);
  assert.deepEqual(await list(other), []);
  const url = "/api/me/connections/" + connections[1]!.id;
  const remove = (headers: Record<string, string>) => app.inject({ method: "DELETE", url, headers });
  assert.equal((await remove({})).statusCode, 401);
  assert.equal((await remove(context(other))).statusCode, 404);
  assert.equal((await remove({ ...context(user), origin: "https://unrelated.invalid" })).statusCode, 403);
  assert.equal((await remove({ ...context(user), "x-moapp-expected-session-id": other.sessionId })).statusCode, 409);
  app.db.prepare("UPDATE oauth_tokens SET access_expires_at=? WHERE access_token_hash=?")
    .run(new Date(Date.now() - 1000).toISOString(), hashSecret(write.access_token));
  assert.deepEqual(await list(), connections);
  const rotated = (await refresh(clientId, write.refresh_token)).json();
  assert.deepEqual(await list(), connections);
  assert.equal((await remove(context(user))).statusCode, 204);
  await checkRevoked(clientId, rotated.access_token, rotated.refresh_token);
  assert.deepEqual(await list(), connections.slice(0, 1));
  assert.deepEqual(await profile(user), connections.slice(0, 1));
  assert.equal((await mcpRequest(app, read.access_token, 1, "tools/list", {})).statusCode, 200);
  app.db.prepare("UPDATE oauth_tokens SET refresh_expires_at=?, access_expires_at=? WHERE user_id=?")
    .run(new Date(0).toISOString(), new Date(0).toISOString(), user.userId);
  assert.deepEqual(await list(), []);
  assert.deepEqual(await profile(user), []);
});

test("workspace consent survives code exchange and rotation, follows renames and ends on leaving", async (t) => {
  const { app, user, other, context, list, refresh } = await setup(t);
  const shared = other.workspaceId;
  const join = app.db.prepare("INSERT INTO memberships(workspace_id,user_id,joined_at,added_by_user_id) VALUES (?,?,?,?)");
  join.run(shared, user.userId, new Date(Date.now() - 60_000).toISOString(), other.userId);
  const client = await registerClient(app);
  const { approved, verifier } = await submitAuthorization(app, user, client, undefined, {
    access: "write", workspaceIds: [shared]
  });
  assert.equal(approved.statusCode, 302);
  const code = new URL(approved.headers.location!).searchParams.get("code")!;
  const later = randomUUID();
  createWorkspace(app.db, { id: later, name: "Позже", currency: "RSD", ownerUserId: user.userId });
  const pair = (await exchangeCode(app, client, code, verifier)).json();
  const call = async (token: string, name: string, args: object = {}) =>
    (await mcpRequest(app, token, 1, "tools/call", { name, arguments: args })).json().result;
  const visible = async (token: string) => (await call(token, "list_workspaces")).structuredContent.workspaces;
  const hidden = async (token: string, workspaceId: string) => {
    const result = await call(token, "create_tag", { workspaceId, name: "Проверка" });
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, "Workspace not found.");
  };
  assert.deepEqual(await visible(pair.access_token), [{ id: shared, name: "Другое", role: "member", currency: "RSD" }]);
  assert.deepEqual((await list())[0]!.workspaceNames, ["Другое"]);
  await hidden(pair.access_token, user.workspaceId);
  await hidden(pair.access_token, later);

  app.db.prepare("UPDATE workspaces SET name=? WHERE id=?").run("Вместе", shared);
  const rotated = (await refresh(client.clientId, pair.refresh_token)).json();
  assert.deepEqual(await visible(rotated.access_token), [{ id: shared, name: "Вместе", role: "member", currency: "RSD" }]);
  assert.deepEqual((await list())[0]!.workspaceNames, ["Вместе"]);
  await hidden(rotated.access_token, later);
  await hidden(rotated.access_token, user.workspaceId);

  const left = await app.inject({ method: "DELETE", url: `/api/workspaces/${shared}/members/me`, headers: context(user) });
  assert.equal(left.statusCode, 204);
  assert.deepEqual(await visible(rotated.access_token), []);
  assert.deepEqual((await list())[0]!.workspaceNames, []);
  await hidden(rotated.access_token, shared);
  join.run(shared, user.userId, new Date().toISOString(), other.userId);
  assert.deepEqual(await visible(rotated.access_token), []);
  await hidden(rotated.access_token, shared);
});

test("selecting all stores the checked rows, only old unscoped connections see later workspaces", async (t) => {
  const { app, user, other, list, refresh } = await setup(t);
  const add = (name: string) => createWorkspace(app.db, { id: randomUUID(), name, currency: "RSD", ownerUserId: user.userId });
  add("Второе");
  const client = await registerClient(app);
  const forged = await submitAuthorization(app, user, client, undefined, { workspaceIds: [user.workspaceId, other.workspaceId] });
  assert.equal(forged.approved.statusCode, 400);
  const current = await connect(app, user, "read");
  const old = await connect(app, user, "write");
  app.db.prepare("UPDATE oauth_tokens SET workspace_grants_json=NULL WHERE access_token_hash=?").run(hashSecret(old.accessToken));
  add("Позже");

  const names = async (token: string) => {
    const response = await mcpRequest(app, token, 1, "tools/call", { name: "list_workspaces", arguments: {} });
    return response.json().result.structuredContent.workspaces.map((workspace: { name: string }) => workspace.name).sort();
  };
  const selected = ["Второе", "Общее"];
  const all = [...selected, "Позже"];
  assert.deepEqual(await names(current.accessToken), selected);
  assert.deepEqual(await names(old.accessToken), all);
  assert.deepEqual(await names((await refresh(current.clientId, current.refreshToken)).json().access_token), selected);
  assert.deepEqual(await names((await refresh(old.clientId, old.refreshToken)).json().access_token), all);
  const connections = await list();
  assert.deepEqual(connections.find((row) => !row.canWrite)!.workspaceNames.sort(), selected);
  assert.deepEqual(connections.find((row) => row.canWrite)!.workspaceNames.sort(), all);
});

for (const action of ["logout everywhere", "recovery"]) {
  test(action + " revokes both OAuth tokens and outstanding codes for this profile alone", async (t) => {
    const { app, user, other, origin, context, checkRevoked } = await setup(t);
    const read = await connect(app, user, "read");
    const write = await connect(app, user, "write");
    const keep = await connect(app, other, "write");
    const client = await registerClient(app);
    const { code, verifier } = await authorize(app, user, client);
    if (action === "logout everywhere") {
      const url = "/api/me/sessions";
      assert.equal((await app.inject({ method: "DELETE", url, headers: { ...context(user), origin: "https://other.invalid" } })).statusCode, 403);
      assert.equal((await app.inject({ method: "DELETE", url, headers: context(user), payload: {} })).statusCode, 400);
      assert.equal((await mcpRequest(app, write.accessToken, 1, "tools/list", {})).statusCode, 200);
      const logout = await app.inject({ method: "DELETE", url, headers: context(user) });
      assert.equal(logout.statusCode, 204, logout.body);
    } else {
      const post = async (url: string, payload: object, headers: Record<string, string> = { origin }) => {
        const response = await app.inject({ method: "POST", url, headers, payload });
        assert.equal(response.statusCode, 200, response.body);
        return response.json();
      };
      const saved = await post("/api/me/recovery/rotation/prepare", {}, context(user));
      await post("/api/me/recovery/rotation/complete", { completionToken: saved.completionToken }, context(user));
      const prepared = await post("/api/access/recovery/prepare", { token: saved.recoveryUrl.split("/").at(-1) });
      assert.equal((await mcpRequest(app, read.accessToken, 1, "tools/list", {})).statusCode, 200);
      await post("/api/access/recovery/complete", { completionToken: prepared.completionToken });
    }
    assert.equal((await app.inject({ url: "/api/me/sessions", headers: context(user) })).statusCode, 401);
    for (const pair of [read, write]) await checkRevoked(pair.clientId, pair.accessToken, pair.refreshToken);
    assert.equal((await exchangeCode(app, client, code, verifier)).json().error, "invalid_grant");
    assert.equal((await mcpRequest(app, keep.accessToken, 1, "tools/list", {})).statusCode, 200);
  });
}
