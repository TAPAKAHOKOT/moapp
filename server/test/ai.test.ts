import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { registerAiRoutes } from "../src/ai.js";
import { checkBaseUrl } from "../src/ai-providers.js";
import { registerCardQueueRoutes } from "../src/card-queue.js";
import { forgetMemberInMods, registerModRoutes } from "../src/mods.js";
import { registerTbankStatementRoutes } from "../src/tbank-statement.js";
import { buildTestApp, testConfig } from "./test-app.js";

const config = testConfig();
const origin = { origin: config.appOrigin };

/* Провайдеры понарошку: поведение задаётся по ключу, запросы записываются. */
type Behaviour = "ok" | "no-money" | "bad-key" | "down" | "silent";
const behaviour = new Map<string, Behaviour>();
const requests: Array<{ url: string; key: string; body: Record<string, any> }> = []; // eslint-disable-line @typescript-eslint/no-explicit-any
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const answerText = JSON.stringify({ found: true, summary: "Хостинг Selectel.", country: "Россия", city: "Санкт-Петербург", category: "для дома", confidence: "high", source: "https://selectel.ru" });

const providerFetch: typeof fetch = async (input, init) => {
  const headers = new Headers(init?.headers);
  const key = headers.get("x-api-key") ?? headers.get("authorization")!.replace("Bearer ", "");
  const url = String(input);
  requests.push({ url, key, body: JSON.parse(String(init?.body)) });
  const mode = behaviour.get(key) ?? "ok";
  if (mode === "no-money") return json(400, { error: { type: "invalid_request_error", message: "Your credit balance is too low to access the API" } });
  if (mode === "bad-key") return json(401, { error: { type: "authentication_error", message: "invalid x-api-key" } });
  if (mode === "down") return json(529, { error: { type: "overloaded_error", message: "Overloaded" } });
  if (url.endsWith("/responses")) return json(200, { output: [
    ...(mode === "silent" ? [] : [{ type: "web_search_call", status: "completed", action: { type: "search", sources: [{ type: "url", url: "https://selectel.ru" }] } }]),
    { type: "message", content: [{ type: "output_text", text: answerText, annotations: [] }] }
  ] });
  return json(200, { stop_reason: "end_turn", content: [
    ...(mode === "silent" ? [] : [{ type: "server_tool_use", name: "web_search" }, { type: "web_search_tool_result", content: [{ type: "web_search_result", url: "https://selectel.ru" }] }]),
    { type: "text", text: answerText }
  ] });
};

const resolveHost = async (host: string) => host === "inside.example.com" ? ["10.0.0.5"] : ["93.184.216.34"];

const app = await buildTestApp({
  config,
  plugins: [registerCardQueueRoutes, registerTbankStatementRoutes, registerModRoutes, (instance) => registerAiRoutes(instance, { fetch: providerFetch, resolveHost })]
});
after(async () => app.close());

const identity = await app.inject({ method: "POST", url: "/api/identity", headers: origin, payload: { displayName: "Owner" } });
const session = identity.json() as { user: { id: string }; currentSessionId: string };
const headers = { cookie: String(identity.headers["set-cookie"]).split(";", 1)[0]!, "x-moapp-expected-user-id": session.user.id, "x-moapp-expected-session-id": session.currentSessionId };
const workspaceId = randomUUID();
assert.equal((await app.inject({ method: "POST", url: "/api/workspaces", headers: { ...origin, ...headers }, payload: { id: workspaceId, name: "Home" } })).statusCode, 201);

const call = (method: "GET" | "PUT" | "POST" | "PATCH" | "DELETE", path: string, payload?: Record<string, unknown>) =>
  app.inject({ method, url: `/api/workspaces/${workspaceId}${path}`, headers: method === "GET" ? headers : { ...origin, ...headers }, ...(payload ? { payload } : {}) });
const ai = "/integrations/ai";
const add = (apiKey: string, extra: Record<string, unknown> = {}) => call("POST", `${ai}/providers`, { kind: "claude", model: "claude-haiku-5-5", apiKey, ...extra });
type Provider = { id: string; kind: string; problem: string | null; enabled: boolean; model: string };
const providers = async () => (await call("GET", ai)).json().providers as Provider[];
const modState = async () => ((await call("GET", "/mods")).json().mods as Array<{ id: string; state?: Record<string, unknown> }>).find((mod) => mod.id === "ai")!.state!;

test("routes need the mod", async () => {
  const response = await add("key-a");
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(response.json().error.code, "MOD_NOT_ADDED");
  assert.equal((await call("PUT", "/mods/ai", {})).statusCode, 200);
  assert.equal((await call("PUT", "/mods/tbank", {})).statusCode, 200);
});

test("a provider is saved only after a test request that really searched, and the key never comes back", async () => {
  for (const [key, mode, code] of [["k-money", "no-money", "AI_NO_MONEY"], ["k-bad", "bad-key", "AI_KEY_REJECTED"], ["k-silent", "silent", "AI_NO_SEARCH"]] as const) {
    behaviour.set(key, mode);
    const response = await add(key);
    assert.equal(response.statusCode, 422, response.body);
    assert.equal(response.json().error.code, code);
  }
  assert.equal((await add("key-a", { model: "claude-unknown" })).statusCode, 400);
  assert.equal((await providers()).length, 0);
  const saved = await add("key-a");
  assert.equal(saved.statusCode, 201, saved.body);
  assert.ok(!saved.body.includes("key-a"));
  assert.ok(!String(app.db.prepare("SELECT key_encrypted FROM ai_providers").pluck().get()).includes("key-a"));
});

test("a custom address must be public https, and moving it asks for the key again", async () => {
  for (const address of ["http://api.example.com", "https://localhost", "https://caddy", "https://127.0.0.1", "https://[::1]", "https://[::ffff:10.0.0.1]", "https://192.168.1.1", "https://inside.example.com"]) {
    assert.equal(await checkBaseUrl(address, resolveHost), null, address);
  }
  const custom = { kind: "custom", format: "openai", model: "some-model" };
  const refused = await add("key-b", { ...custom, baseUrl: "https://inside.example.com/v1" });
  assert.equal(refused.json().error.code, "AI_URL_NOT_ALLOWED", refused.body);
  const saved = await add("key-b", { ...custom, baseUrl: "https://llm.example.com/v1/" });
  assert.equal(saved.statusCode, 201, saved.body);
  assert.equal(requests.at(-1)!.url, "https://llm.example.com/v1/responses");
  const id = (await providers())[1]!.id;
  const moved = await call("PATCH", `${ai}/providers/${id}`, { baseUrl: "https://other.example.com/v1" });
  assert.equal(moved.json().error.code, "AI_KEY_REQUIRED", moved.body);
});

test("a lookup falls back to the next provider, remembers the problem and caches the answer", async () => {
  const statement = [
    ["Имя счёта", "Номер карты", "Дата операции", "Сумма операции", "Валюта операции", "Статус", "Описание", "Учёт в аналитике"],
    ["Black", "*6703", "01.09.2026 09:05:00", "-2500,00", "RUB", "Ок", "selectel", "Да"]
  ].map((cells) => cells.map((value) => `"${value}"`).join(";")).join("\r\n");
  const imported = await call("POST", "/integrations/tbank/statement", { csv: statement });
  assert.ok(imported.statusCode < 300, imported.body);
  const transactionId = (await call("GET", "/integrations/card-queue/transactions")).json().transactions[0].id as string;

  behaviour.set("key-a", "no-money");
  const first = await call("POST", `${ai}/lookup`, { transactionId });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().provider.kind, "custom");
  assert.equal(first.json().answer.summary, "Хостинг Selectel.");
  assert.deepEqual(first.json().answer.sources, ["https://selectel.ru"]);
  assert.ok(first.json().answer.categoryId, first.body + JSON.stringify(app.db.prepare("SELECT name FROM categories").pluck().all()));
  assert.equal((await providers())[0]!.problem, "no-money");
  assert.equal((await modState()).status, "error");

  const sent = requests.length;
  const cached = await call("POST", `${ai}/lookup`, { transactionId });
  assert.equal(cached.json().cached, true);
  assert.equal(requests.length, sent);

  behaviour.set("key-b", "down");
  const failed = await call("POST", `${ai}/lookup`, { transactionId, refresh: true });
  assert.equal(failed.statusCode, 502, failed.body);
  assert.deepEqual(failed.json().error.details.failures.map((item: { code: string }) => item.code), ["AI_NO_MONEY", "AI_PROVIDER_FAILED"]);
  assert.equal((await providers())[1]!.problem, null, "a temporary failure is not remembered");

  behaviour.set("key-a", "ok");
  const recovered = await call("POST", `${ai}/lookup`, { transactionId, refresh: true });
  assert.equal(recovered.json().provider.kind, "claude");
  assert.equal((await providers())[0]!.problem, null);
  assert.equal((await modState()).status, "active");
});

test("order, switching off, leaving and removing the mod", async () => {
  const [first, second] = await providers();
  await call("POST", `${ai}/providers/${second!.id}/move`, { direction: "up" });
  assert.deepEqual((await providers()).map((item) => item.id), [second!.id, first!.id]);
  await call("PATCH", `${ai}/providers/${first!.id}`, { enabled: false });
  assert.equal((await modState()).providers, 1);
  forgetMemberInMods(app.db, workspaceId, session.user.id);
  assert.equal((await providers()).length, 0);
  const again = await add("key-a");
  assert.equal(again.statusCode, 201, again.body);
  assert.equal((await call("DELETE", "/mods/ai", {})).statusCode, 200);
  assert.equal(app.db.prepare("SELECT (SELECT count(*) FROM ai_providers)+(SELECT count(*) FROM ai_lookups)").pluck().get(), 0);
});
