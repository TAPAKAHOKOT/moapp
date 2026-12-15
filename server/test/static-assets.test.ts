import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildApp } from "../src/app.js";
import { createSession, sessionCookieName } from "../src/auth.js";
import { createUser } from "../src/users.js";
import { createWorkspace } from "../src/workspaces.js";
import { testConfig } from "./test-app.js";

test("SPA fallback never serves HTML for a missing static asset", async () => {
  const staticRoot = mkdtempSync(join(tmpdir(), "moapp-static-"));
  mkdirSync(join(staticRoot, "assets"));
  writeFileSync(join(staticRoot, "index.html"), "<!doctype html><title>Moapp</title><div id=\"root\"></div>");
  writeFileSync(join(staticRoot, "assets", "app.js"), "console.log('ok')");
  const app = await buildApp(testConfig(), { logger: false, scheduler: false, staticRoot });

  try {
    const existing = await app.inject({ method: "GET", url: "/assets/app.js" });
    assert.equal(existing.statusCode, 200);
    assert.match(String(existing.headers["content-type"]), /javascript/);

    const missing = await app.inject({ method: "GET", url: "/assets/missing-hash.js" });
    assert.equal(missing.statusCode, 404);
    assert.deepEqual(missing.json(), { error: { code: "NOT_FOUND", message: "Static asset not found" } });

    const deepLink = await app.inject({ method: "GET", url: "/settings/integrations" });
    assert.equal(deepLink.statusCode, 200);
    assert.match(String(deepLink.headers["content-type"]), /text\/html/);
  } finally {
    await app.close();
    rmSync(staticRoot, { recursive: true, force: true });
  }
});

test("loading settings chunks leaves room for a foreground session and the updated shared goal", async () => {
  const staticRoot = mkdtempSync(join(tmpdir(), "moapp-settings-"));
  const files = ["Mods.js", "Review.js", "qr.js"];
  mkdirSync(join(staticRoot, "assets"));
  writeFileSync(join(staticRoot, "index.html"), "<title>moapp</title>");
  for (const file of files) writeFileSync(join(staticRoot, "assets", file), "export {}");
  const config = testConfig();
  const app = await buildApp(config, { logger: false, scheduler: false, staticRoot });
  try {
    const now = new Date().toISOString();
    const member = (name: string) => {
      const { id } = createUser(app.db, name, now);
      const session = createSession(app.db, config, { userId: id });
      return { id, headers: {
        cookie: `${sessionCookieName(config)}=${app.signCookie(session.token)}`,
        origin: config.appOrigin, "x-moapp-expected-user-id": id, "x-moapp-expected-session-id": session.id
      } };
    };
    const first = member("Участник 1"), second = member("Участник 2");
    const id = randomUUID();
    createWorkspace(app.db, { id, name: "Общее", currency: "RSD", ownerUserId: first.id });
    app.db.prepare("INSERT INTO memberships(workspace_id,user_id,joined_at) VALUES (?,?,?)").run(id, second.id, now);
    const path = `/api/workspaces/${id}`;
    const saved = await app.inject({ method: "PUT", url: path + "/goal", headers: first.headers, payload: { amountMinor: 100 } });
    assert.equal(saved.statusCode, 200);
    // Два телефона за одним IP. Перед открытием настроек осталось четыре запроса к API.
    const limit = Number(saved.headers["x-ratelimit-limit"]);
    assert.equal(limit, 300);
    for (let used = 1; used < limit - 4; used++) await app.inject({ method: "GET", url: "/api/health" });
    for (const file of files) {
      const response = await app.inject({ method: "GET", url: "/assets/" + file });
      assert.equal(response.statusCode, 200);
    }
    const removed = await app.inject({ method: "DELETE", url: path + "/goal", headers: second.headers });
    assert.equal(removed.statusCode, 200);
    const session = await app.inject({ method: "GET", url: "/api/session", headers: first.headers });
    assert.equal(session.statusCode, 200, session.body);
    const bootstrap = await app.inject({ method: "GET", url: path + "/bootstrap", headers: first.headers });
    assert.equal(bootstrap.statusCode, 200, bootstrap.body);
    assert.equal(bootstrap.json().goal.plans.at(-1).amountMinor, null);
    assert.equal(bootstrap.json().rates.pending, undefined);
    assert.equal(bootstrap.headers["x-ratelimit-remaining"], "1");
    assert.equal((await app.inject({ method: "GET", url: "/api/health" })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: "/api/health" })).statusCode, 429);
    const asset = await app.inject({ method: "GET", url: "/assets/qr.js" });
    assert.equal(asset.headers["x-ratelimit-remaining"], String(limit - files.length - 1));
  } finally {
    await app.close();
    rmSync(staticRoot, { recursive: true, force: true });
  }
});
