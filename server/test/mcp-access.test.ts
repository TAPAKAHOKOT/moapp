import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { yearSavings } from "../../client/src/money-math.js";
import { yearPeriod } from "../../client/src/balance.js";
import { buildApp } from "../src/app.js";
import { injectWorkspace } from "../src/workspace-injection.js";
import { hashSecret } from "../src/auth.js";
import { localDateKey } from "../src/calendar.js";
import { registerCardQueueRoutes } from "../src/card-queue.js";
import { registerMcpRoutes } from "../src/mcp.js";
import { registerOAuthRoutes } from "../src/oauth.js";
import { waitForRates } from "../src/rates.js";
import { monthDateRange } from "../src/shared/dates.js";
import { registerTenantDomainRoutes } from "../src/tenant-domain.js";
import { buildTestApp, coverRates, testConfig } from "./test-app.js";
import { connect, createIdentity, mcpRequest } from "./mcp-helpers.js";

const readTools = new Set([
  "list_workspaces", "get_expense_history", "get_income_history", "list_income_sources", "list_categories", "list_tags",
  "list_wallets", "search_moex", "get_goals", "get_analytics", "convert_currency", "list_card_queue"
]);

async function setup(t: TestContext) {
  const app = await buildTestApp({ plugins: [registerOAuthRoutes, registerMcpRoutes, registerTenantDomainRoutes, registerCardQueueRoutes] });
  t.after(() => app.close());
  const owner = await createIdentity(app, "Профиль 1", "Общее");
  const member = await createIdentity(app, "Профиль 2", "Своё");
  const foreign = await createIdentity(app, "Профиль 3", "Постороннее");
  const workspaceId = owner.workspaceId;
  const now = new Date();
  const today = localDateKey(now);
  app.db.prepare("INSERT INTO memberships(workspace_id,user_id,joined_at,added_by_user_id) VALUES (?,?,?,?)")
    .run(workspaceId, member.userId, now.toISOString(), owner.userId);
  coverRates(app, "2000-01-01", "2099-12-31");
  const rate = app.db.prepare("INSERT INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at) VALUES (?,'EUR',?,?,?)");
  rate.run(today, "RSD", 10, now.toISOString());
  rate.run(today, "BTC", 0.01, now.toISOString());
  rate.run(today, "RUB", 5, now.toISOString());
  const read = (await connect(app, member, "read", null, [workspaceId])).accessToken;
  const write = (await connect(app, member, "write", null, [workspaceId])).accessToken;
  const old = (await connect(app, member, "read")).accessToken;
  app.db.prepare("UPDATE oauth_tokens SET scope='history:read' WHERE access_token_hash=?").run(hashSecret(old));
  const invoke = (token: string, name: string, args: object) =>
    mcpRequest(app, token, 1, "tools/call", { name, arguments: args });
  const tools = (await mcpRequest(app, read, 2, "tools/list", {})).json().result.tools;
  const tested = new Set<string>();

  async function success(name: string, fields: object = {}) {
    const token = readTools.has(name) ? read : write;
    const args = name === "list_workspaces" ? {} : { workspaceId, ...fields };
    if (!tested.has(name) && name !== "list_workspaces") {
      // Своё пространство без галочки неотличимо от чужого для каждого инструмента.
      for (const deniedId of [member.workspaceId, foreign.workspaceId]) {
        const denied = await invoke(token, name, { ...fields, workspaceId: deniedId });
        assert.equal(denied.json().result?.isError, true, name);
        assert.equal(denied.json().result.content[0].text, "Workspace not found.", name);
        assert.doesNotMatch(denied.body, /Постороннее|Своё|SQLITE|stack/);
      }
    }
    const response = await invoke(token, name, args);
    assert.equal(response.statusCode, 200, name);
    const result = response.json().result;
    assert.ok(result?.structuredContent && !result.isError, `${name}: ${response.body}`);
    tested.add(name);
    return result.structuredContent;
  }
  async function error(name: string, fields: object, pattern: RegExp) {
    const response = await invoke(write, name, { workspaceId, ...fields });
    assert.equal(response.json().result?.isError, true, response.body);
    assert.match(response.json().result.content[0].text, pattern);
    assert.doesNotMatch(response.body, /SQLITE|node_modules|raw_json|stack/);
    return response.json().result.structuredContent;
  }
  const bootstrap = async () => (await app.inject({ url: `/api/workspaces/${workspaceId}/bootstrap`, headers: {
    cookie: owner.cookie, "x-moapp-expected-user-id": owner.userId, "x-moapp-expected-session-id": owner.sessionId
  } })).json();
  return { app, read, write, old, tools, tested, success, error, invoke, workspaceId, member, owner, foreign, today, bootstrap };
}

test("MCP checks every advertised scope before argument parsing and never trusts HTTP identity hints", async (t) => {
  const { app, member, tools, read, old, write, invoke, workspaceId } = await setup(t);
  for (const tool of tools) {
    const { name, annotations } = tool;
    const isRead = readTools.has(name);
    const scope = isRead ? "moapp:read" : "moapp:write";
    assert.equal(annotations.readOnlyHint, isRead, name);
    assert.equal(annotations.destructiveHint, /^(delete_|remove_|ignore_|unlink_|set_obligatory)/.test(name), name);
    assert.deepEqual(tool.securitySchemes, [{ type: "oauth2", scopes: [scope] }], name);
    assert.deepEqual(tool._meta.securitySchemes, tool.securitySchemes);
    assert.equal(tool.inputSchema.additionalProperties, false);
    if (["list_workspaces", "get_expense_history"].includes(name)) continue;
    for (const token of isRead ? [old] : [old, read]) {
      const denied = await invoke(token, name, { workspaceId });
      assert.equal(denied.statusCode, 403, name);
      assert.equal(denied.json().error, "insufficient_scope");
      const challenge = String(denied.headers["www-authenticate"]);
      assert.match(challenge, /Bearer .*resource_metadata=.*error="insufficient_scope"/);
      assert.ok(challenge.includes(`scope="${scope}"`));
    }
  }
  assert.deepEqual((await invoke(old, "get_expense_history", { workspaceId, text: "test" })).json().result.structuredContent.expenses, []);
  assert.equal((await invoke(read, "get_expense_history", { workspaceId, unknown: true })).json().result.isError, true);
  for (const name of ["get_settings", "list_members", "get_bybit_keys", "import_csv", "delete_workspace", "constructor"]) {
    assert.equal((await invoke(write, name, { workspaceId })).json().result.isError, true);
  }
  const spoof = await app.inject({
    method: "POST", url: `/api/workspaces/${workspaceId}/tags`,
    headers: { authorization: `Bearer ${write}`, origin: app.config.appOrigin,
      "x-moapp-user-id": member.userId, "x-moapp-internal": "true",
      "x-moapp-expected-user-id": member.userId, "x-moapp-expected-session-id": member.sessionId },
    payload: { name: "Нельзя" }
  });
  assert.equal(spoof.statusCode, 401);
  const args = { workspaceId, name: "Нельзя" };
  const batch = await app.inject({
    method: "POST", url: "/mcp", headers: { authorization: `Bearer ${read}`, accept: "application/json, text/event-stream" },
    payload: ["list_tags", "create_tag"].map((name, id) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }))
  });
  assert.equal(batch.statusCode, 403);
  assert.equal((await invoke(read, "list_tags", { workspaceId })).json().result.structuredContent.tags.length, 0);
  app.db.prepare("DELETE FROM memberships WHERE workspace_id=? AND user_id=?").run(workspaceId, member.userId);
  assert.equal((await invoke(write, "create_tag", args)).json().result.content[0].text, "Workspace not found.");
  assert.equal((await invoke(read, "list_wallets", { workspaceId })).json().result.content[0].text, "Workspace not found.");
});

test("every tool succeeds for a member and hides foreign workspaces, with app versions, log and peer bootstrap", async (t) => {
  const { app, tools, tested, success, error, workspaceId, member, foreign, today, bootstrap } = await setup(t);
  const { workspaces } = await success("list_workspaces");
  assert.equal(workspaces.length, 1);
  assert.ok(workspaces.some((w: { id: string }) => w.id === workspaceId));
  assert.doesNotMatch(JSON.stringify(workspaces), new RegExp(foreign.workspaceId));
  const before = monthDateRange(today, -2).from;
  const previous = monthDateRange(today, -1).from;
  const currency = "RSD";
  const tag = await success("create_tag", { id: randomUUID(), name: "Один" });
  const renamed = await success("rename_tag", { id: tag.id, version: tag.version, name: "Два" });
  assert.equal((await success("list_tags")).tags[0].name, "Два");
  const cat = await success("create_category", { name: "Новая" });
  await success("rename_category", { id: cat.id, version: 1, name: "Обязательная" });
  await success("set_obligatory_categories", { obligatoryCategoryIds: [cat.id] });
  const category = (await success("list_categories")).categories.find((row: { id: string }) => row.id === cat.id);
  assert.equal(category.obligatory, true);
  assert.equal(category.version, 3);
  const source = await success("create_income_source", { name: "Источник" });
  await success("rename_income_source", { id: source.id, name: "Начисление", version: 1 });

  const expense = { id: randomUUID(), amount: "3.21", currency, date: today, note: "ТЕСТ", categoryId: cat.id, tagIds: [tag.id] };
  const saved = await success("create_expense", expense);
  assert.equal(saved.amountMinor, 321);
  assert.equal(saved.createdByUserId, member.userId);
  assert.deepEqual(await success("create_expense", expense), saved);
  await error("create_expense", { ...expense, amount: "2" }, /IDEMPOTENCY_CONFLICT/);
  const updated = await success("update_expense", { id: expense.id, version: 1, amount: "4.05", currency });
  const conflict = await error("update_expense", { id: expense.id, version: 1, note: null }, /VERSION_CONFLICT/);
  assert.equal(conflict.current.version, updated.version);
  const page = await success("get_expense_history", { text: "тест", from: today, to: today });
  assert.equal(page.expenses.length, 1);
  assert.deepEqual(page.expenses[0].tags, ["Два"]);
  assert.equal(page.expenses[0].amount, "4.05");
  const payment = { categoryId: source.id, currency, amount: "2.30" };
  for (const date of [before, previous]) await success("create_income", { ...payment, date });
  const sources = (await success("list_income_sources")).sources;
  assert.equal(sources.find((row: { id: string }) => row.id === source.id).recurring.amount, "2.30");
  const income = await success("create_income", { ...payment, date: today });
  assert.equal(income.createdByUserId, member.userId);
  const corrected = await success("update_income", { id: income.id, version: 1, note: "Поправка" });
  const incomes = await success("get_income_history", { limit: 1 });
  assert.equal(incomes.incomes[0].note, "Поправка");
  assert.ok(incomes.nextCursor);
  assert.equal((await success("get_income_history", { cursor: incomes.nextCursor })).incomes.length, 2);
  const count = app.db.prepare("SELECT count(*) FROM sync_operations WHERE workspace_id=?").pluck().get(workspaceId);
  assert.equal(count, 9);

  await success("set_goal", { amount: "9", currency });
  const month = today.slice(0, 7);
  await success("set_goal", { amount: "4", month, currency });
  assert.equal((await success("get_goals")).goal.amount, "4.00");
  await error("set_goal", { amount: "4", month: previous.slice(0, 7), currency }, /GOAL_MONTH_CLOSED/);
  await success("remove_goal", { month });
  assert.equal((await success("get_goals")).goal.amountMinor, 900);

  const wallet = { id: randomUUID(), name: "Копилка", day: before, amount: "2", currency: "EUR" };
  const created = await success("create_wallet", wallet);
  assert.equal(created.place.createdByUserId, member.userId);
  assert.equal((await success("rename_wallet", { id: wallet.id, name: "Кошелёк", version: 1 })).version, 2);
  const sum = await success("set_wallet_amount", { id: wallet.id, day: today, amount: "3.01", currency: "EUR" });
  assert.equal(sum.amountMinor, 301);
  assert.equal((await success("create_wallet", wallet)).amount.amount, "3.01");
  await error("set_wallet_amount", { id: wallet.id, amount: "2", currency }, /EUR/);
  const past = (await success("list_wallets", { day: previous })).wallets[0];
  assert.equal(past.amount, "2.00");
  assert.equal(past.workspaceValue.amount, "20.00");
  const coin = await success("create_wallet", { name: "Монета", currency: "BTC", amount: "0.01000001" });
  assert.equal(coin.amount.amount, "0.01000001");
  const broker = await success("create_wallet", { name: "Бумаги", kind: "shares" });
  const stock = await success("create_position", { walletId: broker.place.id, name: "Фонд", currency, shares: "2", price: "3.1234" });
  const id = stock.position.id;
  assert.equal((await success("update_position", { id, shares: "3.1" })).price, "3.1234");
  assert.equal((await success("update_position", { id, price: "2", currency })).shares, "3.100000");

  t.mock.method(globalThis, "fetch", async (url: string) => Response.json(url.includes("boards/") ? {
    securities: { columns: ["secid", "currencyid", "prevprice", "prevdate"], data: [["TEST", "RUB", 7, today]] },
    marketdata: { columns: [], data: [] }
  } : { securities: { columns: ["secid", "primary_boardid", "is_traded", "shortname"], data: [["TEST", "TQBR", 1, "Фонд"]] } }));
  const paper = (await success("search_moex", { q: "TEST" })).securities[0];
  const linked = await success("link_position_moex", { id, secid: paper.secid, board: paper.board });
  assert.equal(linked.day.price, "7.0000");
  const current = await success("list_wallets");
  assert.equal(current.wallets[2].positions[0].moex.secid, "TEST");
  assert.equal(current.wallets[2].amount, "43.40");
  assert.equal(current.wallets[1].workspaceValue.amount, "10.00");
  assert.equal((await success("unlink_position_moex", { id })).position.moex, null);
  assert.equal((await success("convert_currency", { amount: "1.23", from: "EUR", to: currency, date: today })).amount, "12.30");
  const report = await success("get_analytics", { from: today, to: today });
  assert.equal(report.spending.tags[0].amount, "4.05");
  assert.equal(report.spending.categories[0].amountMinor, 405);
  assert.equal(report.balance.saved, "-1.75");
  assert.equal(report.balance.incomeCategories[0].amount, "2.30");
  assert.equal(report.moneyByMonth.series.points.at(-1).amount, current.amount);

  const now = new Date().toISOString();
  for (const source of ["bybit-card", "tbank"]) {
    app.db.prepare(`INSERT INTO card_transactions(id,workspace_id,source,external_key,side,trade_status,provider_status,
      amount_minor,currency,occurred_at,review_status,raw_json,created_at,updated_at)
      VALUES (?,?,?,'private-key','1','1','1',111,'RSD',?,'pending','{"secret":"raw-marker"}',?,?)`)
      .run(randomUUID(), workspaceId, source, now, now, now);
  }
  const queue = await success("list_card_queue", { limit: 1 });
  assert.doesNotMatch(JSON.stringify(queue), /private-key|raw-marker|connection_id/);
  assert.equal(queue.pendingCount, 2);
  const second = await success("list_card_queue", { offset: queue.nextOffset });
  assert.notEqual(second.transactions[0].source, queue.transactions[0].source);
  const request = { transactionId: queue.transactions[0].id, categoryId: cat.id };
  const recorded = await success("classify_card_transaction", request);
  assert.equal(recorded.expense.createdByUserId, member.userId);
  assert.equal(recorded.expense.amount, "1.11");
  assert.equal((await success("classify_card_transaction", request)).expense.id, recorded.expense.id);
  assert.equal((await success("ignore_card_transaction", { transactionId: second.transactions[0].id })).transaction.reviewStatus, "ignored");

  const peer = await bootstrap();
  assert.equal(peer.incomes.length, 3);
  assert.equal(peer.expenses.length, 2);
  assert.ok(peer.placeAmounts.some((a: typeof sum) => a.placeId === wallet.id && a.amountMinor === 301));
  assert.ok((await success("delete_expense", { id: expense.id, version: updated.version })).deletedAt);
  assert.ok((await success("delete_income", { id: income.id, version: corrected.version })).deletedAt);
  assert.ok((await success("delete_tag", { id: tag.id, version: renamed.version })).deleted);
  assert.ok((await success("delete_category", { id: cat.id, version: category.version })).archivedAt);
  assert.ok((await success("delete_income_source", { id: source.id, version: 2 })).archivedAt);
  assert.ok((await success("delete_position", { id })).archivedAt);
  assert.ok((await success("delete_wallet", { id: wallet.id })).archivedAt);
  await success("remove_goal");
  assert.equal((await success("get_goals")).goal, null);
  assert.equal((await bootstrap()).expenses.length, 1);
  const loan = await success("create_income", { categoryId: "builtin:debt", amount: "1", currency: "EUR", date: today });
  const marked = await success("set_loan_returned", { kind: "income", id: loan.id, version: loan.version, returned: true });
  assert.equal(marked.returnedOn, today);
  assert.deepEqual(tested, new Set(tools.map((tool: { name: string }) => tool.name)));
});

test("MCP rejects invalid fields and preserves local days, decimal precision and cursor ordering", async (t) => {
  const { success, error, foreign } = await setup(t);
  const payment = { amount: "2.50", currency: "EUR", categoryId: "products", date: "2025-03-30", tz: "Pacific/Kiritimati" };
  await error("create_expense", { ...payment, createdByUserId: foreign.userId }, /Invalid arguments/);
  await error("create_expense", { ...payment, amount: "1.001" }, /decimal/);
  await error("create_expense", { ...payment, amount: 1 }, /amount/);
  await error("create_expense", { ...payment, tz: "Nowhere" }, /tz/);
  await error("create_expense", { ...payment, date: "2025-02-30" }, /date/);
  await error("delete_tag", { id: "../members/me", version: 1 }, /id/);
  await error("get_expense_history", { cursor: "!" }, /nextCursor/);
  const a = await success("create_expense", payment);
  assert.equal(a.date, payment.date);
  const b = await success("create_expense", payment);
  const query = { from: payment.date, to: payment.date, limit: 1 };
  assert.equal((await success("get_expense_history", { ...query, tz: "UTC" })).expenses.length, 0);
  const first = await success("get_expense_history", { ...query, tz: payment.tz });
  const last = await success("get_expense_history", { ...query, tz: payment.tz, cursor: first.nextCursor });
  assert.deepEqual(new Set([first.expenses[0].id, last.expenses[0].id]), new Set([a.id, b.id]));
  assert.equal(last.nextCursor, null);
});

test("parallel calls use the bearer owner, and waiting for exchange results does not preserve lost membership", async (t) => {
  const { app, member, owner, workspaceId, write, read, invoke, today } = await setup(t);
  const second = await connect(app, owner, "write");
  const payment = { workspaceId, currency: "RSD", amount: "1.10", categoryId: "salary", date: today };
  const [a, b] = await Promise.all([invoke(write, "create_income", payment), invoke(second.accessToken, "create_income", payment)]);
  assert.equal(a.json().result.structuredContent.createdByUserId, member.userId);
  assert.equal(b.json().result.structuredContent.createdByUserId, owner.userId);
  const response = await app.inject({
    method: "POST", url: "/mcp", headers: { authorization: `Bearer ${read}`, cookie: owner.cookie,
      "x-moapp-expected-user-id": owner.userId, "x-moapp-expected-session-id": owner.sessionId },
    payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_income", arguments: payment } }
  });
  assert.equal(response.statusCode, 403);
  assert.equal(app.db.prepare("SELECT count(*) FROM incomes WHERE workspace_id=?").pluck().get(workspaceId), 2);
  t.mock.method(globalThis, "fetch", async () => {
    app.db.prepare("DELETE FROM memberships WHERE workspace_id=? AND user_id=?").run(workspaceId, member.userId);
    return Response.json({ securities: { columns: [], data: [] } });
  });
  const lost = await invoke(read, "search_moex", { workspaceId, q: "TEST" });
  assert.equal(lost.json().result.content[0].text, "Workspace not found.");
});

test("wallet valuations request missing coin prices even on days already covered for fiat", async (t) => {
  const { app, success, today } = await setup(t);
  await success("create_wallet", { name: "Крипта", currency: "ETH", amount: "0.125" });
  const prices = t.mock.method(globalThis, "fetch", async () => Response.json([
    { date: today, base: "EUR", quote: "ETH", rate: 0.5 }
  ]));
  const first = await success("list_wallets");
  assert.equal(first.ratesPending, true);
  assert.deepEqual(first.missingRates, ["ETH"]);
  await waitForRates(app, today, today);
  const next = await success("list_wallets");
  assert.equal(next.ratesPending, false);
  assert.equal(next.wallets[0].workspaceValue.amount, "2.50");
  assert.equal(prices.mock.callCount(), 1);
});

test("in-process identity is limited to MCP routes and gets a separate rate bucket per user", async (t) => {
  const app = await buildApp(testConfig(), { scheduler: false, logger: false });
  t.after(() => app.close());
  const owner = await createIdentity(app, "Первый", "Общее");
  const other = await createIdentity(app, "Второй", "Своё");
  const actor = { workspaceId: owner.workspaceId, userId: owner.userId };
  const tags = (who: typeof actor) => injectWorkspace(app, who, "GET", "tags");
  const first = await tags(actor);
  assert.equal(first.statusCode, 200);
  assert.equal(Number(first.headers["x-ratelimit-remaining"]), 299);
  assert.equal(Number((await tags(actor)).headers["x-ratelimit-remaining"]), 298);
  assert.equal(Number((await tags({ workspaceId: other.workspaceId, userId: other.userId })).headers["x-ratelimit-remaining"]), 299);
  for (const [method, path, payload] of [
    ["GET", "members"], ["DELETE", "members/me"], ["GET", "invitations"], ["POST", "invitations", {}],
    ["POST", "transfer-ownership", { userId: other.userId, version: 1 }],
    ["GET", "mods"], ["PUT", "mods/bybit-card", {}], ["GET", "integrations/bybit-card"],
    ["POST", "integrations/tbank/statement", { csv: "test" }], ["GET", "bootstrap"],
    ["POST", "integrations/card-queue/transactions/test/split", {}]
  ] as const) {
    const denied = await injectWorkspace(app, actor, method, path, payload);
    assert.equal(denied.statusCode, 401, path + " " + denied.body);
  }
});

test("MCP savings match the phone for the same year, including a payment rounded to zero and a month with only expenses", async (t) => {
  const { success, today, bootstrap, app, owner, workspaceId } = await setup(t);
  const { from, to } = yearPeriod(today);
  const dates = [-3, -2, -1].map((offset) => monthDateRange(today, offset).from);
  for (const date of dates) await success("create_expense", { date, categoryId: "products", amount: "1.20", currency: "RSD" });
  await success("create_income", { date: dates[0], categoryId: "salary", amount: "3.50", currency: "RSD" });
  app.db.prepare("INSERT INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at) VALUES (?,'EUR','USD',500,?)")
    .run(dates[2], new Date().toISOString());
  await success("create_income", { date: dates[2], categoryId: "salary", amount: "0.01", currency: "USD" });
  const response = await app.inject({ url: `/api/workspaces/${workspaceId}/analytics/balance?from=${from}&to=${to}`, headers: {
    cookie: owner.cookie, "x-moapp-expected-user-id": owner.userId, "x-moapp-expected-session-id": owner.sessionId
  } });
  assert.equal(response.statusCode, 200);
  const client = yearSavings(response.json(), await bootstrap(), today);
  const { balance } = await success("get_analytics", { from, to });
  assert.equal(client.months.length, 2);
  assert.deepEqual(balance.savingsByMonth.map((row: { month: string; savedMinor: number }) =>
    ({ month: row.month, leftMinor: row.savedMinor })), client.months.map(({ month, leftMinor }) => ({ month, leftMinor })));
  assert.equal(balance.savedMinor, client.totalMinor);
  assert.equal(balance.saved, "1.10");
  assert.equal(balance.balance, "-0.10");
  assert.equal(balance.months.at(-2).savedMinor, null);
  assert.equal(balance.months.at(-1).savedMinor, -120);
});

for (const available of [true, false]) {
  test("monthly wallet history waits for quotes and " + (available ? "uses them on the first call" : "hides an incomplete series"), async (t) => {
    const { success, app, today } = await setup(t);
    const from = monthDateRange(today, -3).from;
    await success("create_wallet", { name: "Кошелёк", currency: "USD", day: from, amount: "2" });
    app.db.prepare("DELETE FROM exchange_rate_coverage").run();
    const prices = t.mock.method(globalThis, "fetch", async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return Response.json(available ? [{ date: from, base: "EUR", quote: "USD", rate: 2 }] : []);
    });
    const { moneyByMonth } = await success("get_analytics", { from, to: today });
    assert.equal(prices.mock.callCount(), 1);
    assert.equal(moneyByMonth.ratesPending, false);
    if (available) {
      assert.deepEqual(moneyByMonth.missingRates, []);
      assert.equal(moneyByMonth.series.points.length, 4);
      for (const point of moneyByMonth.series.points) assert.equal(point.amount, "10.00");
    } else {
      assert.deepEqual(moneyByMonth.missingRates, ["USD"]);
      assert.equal(moneyByMonth.series, null);
    }
  });
}

test("займ в своём пространстве без разрешения недоступен этому подключению ChatGPT", async (t) => {
  const { app, member, read, write, invoke, today, error } = await setup(t);
  // У одного участника два подключения с разным выбором пространств на экране согласия.
  const workspaceId = member.workspaceId;
  const own = (await connect(app, member, "write", null, [workspaceId])).accessToken;
  const categoryId = "builtin:debt";
  for (const kind of ["expense", "income"] as const) {
    const fields = { workspaceId, categoryId, currency: "EUR", amount: "1", date: today, note: "Личная запись" };
    const created = (await invoke(own, `create_${kind}`, fields)).json().result.structuredContent;
    assert.equal(created.categoryId, categoryId);
    const { id, version } = created;
    const mark = { kind, id, version, returned: true };
    const history = `get_${kind}_history`;
    for (const [token, name, args] of [
      [read, history, { workspaceId, categoryId }],
      [write, `create_${kind}`, fields],
      [write, `update_${kind}`, { workspaceId, id, version, categoryId, amount: "2" }],
      [write, "set_loan_returned", { workspaceId, ...mark }]
    ] as const) {
      const denied = await invoke(token, name, args);
      assert.equal(denied.json().result.isError, true, name);
      assert.equal(denied.json().result.content[0].text, "Workspace not found.", name);
      assert.doesNotMatch(denied.body, /Личная запись|returnedOn/);
    }
    // В разрешённом пространстве тот же идентификатор не даёт доступа к займу из другого.
    await error("set_loan_returned", mark, /Loan not found/);
    const result = (await invoke(own, history, { workspaceId, categoryId })).json().result.structuredContent;
    const rows = result[kind === "expense" ? "expenses" : "incomes"];
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, id);
    assert.equal(rows[0].version, version);
    assert.equal(rows[0].returnedOn, null);
    assert.equal((await invoke(own, "set_loan_returned", { workspaceId, ...mark })).json().result.structuredContent.returnedOn, today);
  }
});

test("займы в ChatGPT независимы, не меняют кошельки, график и аналитику", async (t) => {
  const { success, error, today, old, invoke, workspaceId } = await setup(t);
  const categoryId = (await success("list_categories")).categories.at(-1).id;
  assert.equal(categoryId, "builtin:debt");
  assert.equal((await success("list_income_sources")).sources.at(-1).id, categoryId);
  const first = monthDateRange(today, -2).from;
  const prev = monthDateRange(today, -1).from;
  const report = () => success("get_analytics", { from: first, to: today });
  const before = await report();
  const wallets = await success("list_wallets");
  const base = { currency: "RSD", categoryId, amount: "2.00" };
  const created = await success("create_expense", { ...base, date: first, amount: "8", note: "Залог" });
  for (const date of [first, prev]) await success("create_income", { ...base, date });
  const after = await report();
  assert.deepEqual(after.spending, before.spending);
  assert.deepEqual(after.balance, before.balance);
  assert.deepEqual(after.moneyByMonth, before.moneyByMonth);
  assert.deepEqual(await success("list_wallets"), wallets);
  assert.equal(created.categoryId, categoryId);
  const entry = (await success("get_expense_history", { categoryId, text: "займ" })).expenses[0];
  assert.equal(entry.categoryId, categoryId);
  assert.equal(entry.category, "Займ");
  assert.equal(entry.note, "Залог");
  assert.equal((await success("get_income_history")).incomes[0].returnedOn, null);
  assert.deepEqual((await invoke(old, "get_expense_history", { workspaceId })).json().result.structuredContent.expenses, []);
  assert.ok((await success("list_income_sources")).sources.every((s: {recurring: unknown}) => !s.recurring));
  const mark = { id: created.id, kind: "expense", version: 1, returned: true };
  assert.equal((await success("set_loan_returned", mark)).returnedOn, today);
  assert.equal((await success("get_expense_history", { categoryId })).expenses[0].returnedOn, today);
  await error("set_loan_returned", mark, /VERSION_CONFLICT/);
  assert.equal((await success("set_loan_returned", { ...mark, returned: false, version: 2 })).returnedOn, null);
  await success("update_expense", { id: created.id, version: 3, categoryId: "products" });
  await error("set_loan_returned", { ...mark, version: 4 }, /Loan not found/);
  assert.equal((await report()).spending.totalMinor, 800);
  await success("update_expense", { id: created.id, version: 4, ...base });
  assert.deepEqual((await report()).spending, before.spending);
});
