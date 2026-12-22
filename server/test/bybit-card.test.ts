import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { registerBybitCardRoutes } from "../src/bybit-card.js";
import { registerCardQueueRoutes } from "../src/card-queue.js";
import { registerModRoutes } from "../src/mods.js";
import { registerTenantDomainRoutes } from "../src/tenant-domain.js";
import { buildTestApp, coverRates, testConfig } from "./test-app.js";

const config = testConfig();
const assetRequests: Array<Record<string, unknown>> = [];
const assetRequestIds: string[] = [];
let validationTime = 0;
let rateLimited = false;
let phase = 1;
/*
 * Каждый новый ключ проверяется заново. Настоящий Bybit не повторяет номера операций, а новое подключение
 * читает только то, что было после него, — поэтому после переподключения мок отдаёт операции с новыми номерами.
 */
let keyChecks = 0;
const operationId = (base: string) => (keyChecks > 1 ? `${base}-${keyChecks}` : base);

function payment(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    pan4: "4242", tradeStatus: "1", status: "1", side: "1", declinedReason: "0",
    basicCurrency: "USD", transactionCurrency: "USD", paidCurrency: "RSD", totalFees: "0.17000000",
    ...overrides
  };
}

const mockFetch: typeof fetch = async (input, init) => {
  const url = String(input);
  assert.equal(init?.headers instanceof Headers, false);
  const headers = init?.headers as Record<string, string>;
  assert.equal(headers["X-BAPI-API-KEY"], "read-only-card-key");
  assert.equal(headers["X-BAPI-RECV-WINDOW"], "5000");
  assert.match(headers["cdn-request-id"], /^[0-9a-f-]{36}$/);
  const requestBody = String(init?.body ?? "");
  const signaturePayload = `${headers["X-BAPI-TIMESTAMP"]}read-only-card-key5000${init?.method === "POST" ? requestBody : ""}`;
  assert.equal(headers["X-BAPI-SIGN"], createHmac("sha256", "super-secret").update(signaturePayload).digest("hex"));
  if (url.endsWith("/v5/user/query-api")) {
    assert.equal(init?.method, "GET");
    assert.equal(requestBody, "");
    assert.equal(headers["Content-Type"], undefined);
    validationTime = Date.now();
    keyChecks += 1;
    return new Response(JSON.stringify({ retCode: 0, retMsg: "OK", result: { readOnly: 1, permissions: { BitCard: ["BitCard"] } } }), {
      status: 200, headers: { "content-type": "application/json" }
    });
  }
  const requestUrl = new URL(url);
  assert.equal(init?.method, "POST");
  assert.equal(requestUrl.pathname, "/v5/card/transaction/query-asset-records");
  assert.equal(requestUrl.search, "", "asset-record parameters must travel in the JSON body, not the query string");
  assert.equal(headers["Content-Type"], "application/json");
  const assetRequest = JSON.parse(requestBody) as Record<string, unknown>;
  assetRequests.push(assetRequest);
  assetRequestIds.push(headers["cdn-request-id"]!);
  if (assetRequest.type !== "SIDE_QUERY_AUTH" || Number(assetRequest.limit) > 100) {
    return new Response(JSON.stringify({ retCode: 120110001, retMsg: "param_illegal", result: {} }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (!rateLimited) {
    rateLimited = true;
    return new Response(JSON.stringify({ retCode: 10006, retMsg: "Too many visits. Exceeded the API Rate Limit.", result: {} }), {
      status: 200,
      headers: { "content-type": "application/json", "X-Bapi-Limit-Reset-Timestamp": String(Date.now()) }
    });
  }
  /* Records are placed relative to the requested window: the mocked fetch answers within the same
     millisecond, so anything "after" createEndTime would be legitimately outside the sync window. */
  const begin = Number(assetRequest.createBeginTime);
  const end = Number(assetRequest.createEndTime);
  const at = (offset: number) => String(Math.min(begin + offset, end));
  const data = [
    payment({
      basicAmount: "19.250000000000000000", transactionAmount: "18.870000000000000000", transactionCurrencyAmount: "19.2500000000",
      paidAmount: "1925.000000000000000000", txnCreate: String(begin - 60_000), merchName: "Old merchant", merchCountry: "SRB",
      txnId: operationId("old"), orderNo: operationId("old-order"), mccCode: "5411"
    }),
    payment({
      tradeStatus: phase >= 4 ? "3" : "1", basicAmount: "12.460000000000000000", transactionAmount: "12.220000000000000000", transactionCurrencyAmount: "12.4600000000",
      paidAmount: "1234.000000000000000000", txnCreate: at(1), merchName: "WOLT", merchCity: "Belgrade", merchCountry: "SRB",
      txnId: operationId("new"), orderNo: operationId("new-order"), mccCode: "5812", merchCategoryDesc: "Eating Places"
    }),
    /* An open authorization: reviewable immediately, settled in phase 2 and re-settled at another amount in phase 3. */
    payment({
      tradeStatus: phase === 1 ? "0" : "1", basicAmount: "5.000000000000000000", transactionAmount: "4.900000000000000000", transactionCurrencyAmount: "5.0000000000",
      paidAmount: phase === 1 ? "500.000000000000000000" : phase >= 3 ? "600.000000000000000000" : "550.000000000000000000",
      txnCreate: at(2), merchName: "Pending", merchCountry: "SRB", txnId: operationId("pending"), mccCode: "5411"
    }),
    /* An open authorization that Bybit reverses in phase 2: it must leave the review queue. */
    payment({
      tradeStatus: phase === 1 ? "0" : "3", basicAmount: "9.000000000000000000", transactionAmount: "8.820000000000000000", transactionCurrencyAmount: "9.0000000000",
      paidAmount: "900.000000000000000000", txnCreate: at(3), merchName: "Reversed", merchCountry: "SRB", txnId: operationId("reversed"), mccCode: "5411"
    }),
    payment({
      tradeStatus: "2", status: "2", declinedReason: "51", basicAmount: "3.000000000000000000", transactionAmount: "2.940000000000000000",
      transactionCurrencyAmount: "3.0000000000", paidAmount: "300.000000000000000000", txnCreate: at(4), merchName: "Declined",
      merchCountry: "SRB", txnId: operationId("declined"), mccCode: "5411"
    })
  ];
  return new Response(JSON.stringify({ retCode: 0, retMsg: "success", result: { pageSize: 100, pageNo: 1, totalCount: data.length, data } }), {
    status: 200, headers: { "content-type": "application/json" }
  });
};

const app = await buildTestApp({ config, plugins: [registerTenantDomainRoutes, registerCardQueueRoutes, (instance) => registerBybitCardRoutes(instance, { fetch: mockFetch }), registerModRoutes] });
const origin = { origin: config.appOrigin };
let cookie = "";
let userId = "";
let sessionId = "";
let workspaceId = "";

function contextHeaders() {
  return { cookie, "x-moapp-expected-user-id": userId, "x-moapp-expected-session-id": sessionId };
}

before(async () => {
  const identity = await app.inject({ method: "POST", url: "/api/identity", headers: origin, payload: { displayName: "Owner" } });
  assert.equal(identity.statusCode, 201, identity.body);
  const session = identity.json();
  userId = session.user.id;
  sessionId = session.currentSessionId;
  cookie = String(identity.headers["set-cookie"]).split(";", 1)[0]!;
  workspaceId = randomUUID();
  const workspace = await app.inject({
    method: "POST", url: "/api/workspaces", headers: { ...origin, ...contextHeaders() }, payload: { id: workspaceId, name: "Home" }
  });
  assert.equal(workspace.statusCode, 201, workspace.body);
  const mod = await app.inject({ method: "PUT", url: `/api/workspaces/${workspaceId}/mods/bybit-card`, headers: { ...origin, ...contextHeaders() }, payload: {} });
  assert.equal(mod.statusCode, 200, mod.body);
  /* Analytics loads rates for the requested day and the week before it; seed them as already downloaded so the test never reaches the network. */
  const today = new Date().toISOString().slice(0, 10);
  const now = new Date().toISOString();
  app.db.prepare("INSERT INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at) VALUES (?,'EUR','RSD',117,?)").run(today, now);
  app.db.prepare("INSERT INTO exchange_rates(rate_date,base_currency,quote_currency,rate,fetched_at) VALUES (?,'EUR','EUR',1,?)").run(today, now);
  coverRates(app, new Date(Date.now() - 8 * 86_400_000).toISOString().slice(0, 10), new Date(Date.now() + 86_400_000).toISOString().slice(0, 10));
});

after(async () => app.close());

test("Bybit Card imports only records at or after the exact connection boundary", async () => {
  const connected = await app.inject({
    method: "POST",
    url: `/api/workspaces/${workspaceId}/integrations/bybit-card`,
    headers: { ...origin, ...contextHeaders() },
    payload: { apiKey: "read-only-card-key", apiSecret: "super-secret", region: "global" }
  });
  assert.equal(connected.statusCode, 201, connected.body);
  assert.equal(connected.json().connected, true);
  assert.equal(connected.json().pendingCount, 3, "one settled payment plus two open authorizations are reviewable");
  assert.equal(assetRequests.length, 2, "the rate-limited first attempt is retried once");
  for (const assetRequest of assetRequests) {
    assert.equal(assetRequest.type, "SIDE_QUERY_AUTH");
    assert.equal(assetRequest.limit, 100);
    assert.equal(assetRequest.page, 1);
    assert.equal(assetRequest.createBeginTime, Date.parse(connected.json().enabledAt));
    assert.equal(typeof assetRequest.createEndTime, "number");
    assert.ok((assetRequest.createEndTime as number) >= (assetRequest.createBeginTime as number));
  }
  assert.equal(new Set(assetRequestIds).size, 2);

  const storedConnection = app.db.prepare("SELECT * FROM bybit_card_connections WHERE workspace_id=?").get(workspaceId) as { credentials_encrypted: string };
  assert.doesNotMatch(storedConnection.credentials_encrypted, /read-only-card-key|super-secret/);
  assert.equal((app.db.prepare("SELECT count(*) count FROM card_transactions WHERE workspace_id=?").get(workspaceId) as { count: number }).count, 3, "declined and pre-boundary records are never stored");

  const repeatedSync = await app.inject({
    method: "POST",
    url: `/api/workspaces/${workspaceId}/integrations/bybit-card/sync`,
    headers: { ...origin, ...contextHeaders() },
    payload: {}
  });
  assert.equal(repeatedSync.statusCode, 200, repeatedSync.body);
  assert.equal(assetRequests.length, 2, "a repeated sync inside the cooldown must not call Bybit");
  assert.equal(repeatedSync.json().throttled, true, "the response says why nothing was fetched so the UI can explain it");

  const queue = await app.inject({ method: "GET", url: `/api/workspaces/${workspaceId}/integrations/bybit-card/transactions`, headers: contextHeaders() });
  assert.equal(queue.statusCode, 200, queue.body);
  const byName = (items: Array<{ merchantName: string }>) => [...items].sort((a, b) => a.merchantName.localeCompare(b.merchantName));
  const imported = byName(queue.json().transactions) as Array<{ merchantName: string; settled: boolean; amountMinor: number; currency: string; type: string }>;
  assert.deepEqual(imported.map((item) => [item.merchantName, item.settled, item.amountMinor]), [["Pending", false, 50000], ["Reversed", false, 90000], ["WOLT", true, 123400]]);
  assert.equal(imported[2]!.currency, "RSD", "the amount actually paid (RSD) is imported, not the card-currency total");
  assert.equal(imported[2]!.type, "purchase");
});

test("a later sync settles open authorizations and drops reversed ones from review", async () => {
  /* The reversed authorization was already classified: its expense must be voided, not deleted. */
  const reversedRow = app.db.prepare("SELECT id FROM card_transactions WHERE workspace_id=? AND merchant_name='Reversed'").get(workspaceId) as { id: string };
  const classified = await app.inject({
    method: "POST",
    url: `/api/workspaces/${workspaceId}/integrations/bybit-card/transactions/${reversedRow.id}/classify`,
    headers: { ...origin, ...contextHeaders() },
    payload: { categoryId: "eating-out", comment: "Lunch" }
  });
  assert.equal(classified.statusCode, 200, classified.body);
  const reversedExpense = classified.json().expense as { id: string; version: number };

  phase = 2;
  app.db.prepare("UPDATE bybit_card_connections SET last_synced_at=? WHERE workspace_id=?").run(new Date(Date.now() - 10 * 60_000).toISOString(), workspaceId);
  const requestsBefore = assetRequests.length;
  const sync = await app.inject({
    method: "POST",
    url: `/api/workspaces/${workspaceId}/integrations/bybit-card/sync`,
    headers: { ...origin, ...contextHeaders() },
    payload: {}
  });
  assert.equal(sync.statusCode, 200, sync.body);
  assert.equal(assetRequests.length, requestsBefore + 1);
  assert.ok((assetRequests.at(-1)!.createBeginTime as number) <= Date.parse((app.db.prepare("SELECT min(occurred_at) occurred_at FROM card_transactions WHERE workspace_id=? AND merchant_name='Pending'").get(workspaceId) as { occurred_at: string }).occurred_at),
    "the window reaches back to the oldest open authorization even after the overlap would have passed");
  assert.equal(sync.json().imported, 0, "settling an already imported authorization is not a new import");
  assert.equal(sync.json().pendingCount, 2);

  const queue = await app.inject({ method: "GET", url: `/api/workspaces/${workspaceId}/integrations/bybit-card/transactions`, headers: contextHeaders() });
  const settled = [...(queue.json().transactions as Array<{ merchantName: string; settled: boolean; amountMinor: number }>)].sort((a, b) => a.merchantName.localeCompare(b.merchantName));
  assert.deepEqual(settled.map((item) => [item.merchantName, item.settled, item.amountMinor]), [["Pending", true, 55000], ["WOLT", true, 123400]]);
  const reversed = app.db.prepare("SELECT review_status, trade_status, expense_id FROM card_transactions WHERE workspace_id=? AND merchant_name='Reversed'").get(workspaceId) as { review_status: string; trade_status: string; expense_id: string };
  assert.deepEqual(reversed, { review_status: "classified", trade_status: "3", expense_id: reversedExpense.id }, "a classified operation keeps its link; only pending ones are ignored");

  const voided = await app.inject({ method: "GET", url: `/api/workspaces/${workspaceId}/expenses/${reversedExpense.id}`, headers: contextHeaders() });
  assert.equal(voided.statusCode, 200, voided.body);
  assert.equal(voided.json().deletedAt, null);
  assert.ok(voided.json().voidedAt, "the linked expense is marked as declined by the provider");
  assert.equal(voided.json().version, reversedExpense.version + 1);
  assert.deepEqual(voided.json().voidReason, { provider: "bybit-card", kind: "reversed", txnId: "reversed", merchantName: "Reversed", amountMinor: 90000, currency: "RSD" });

  // День — по календарю UTC, и аналитике он передаётся тем же календарём: иначе с полуночи до двух ночи по Белграду
  // (поясу по умолчанию) сегодняшняя запись попадала в завтрашний день и тест падал.
  const day = new Date().toISOString().slice(0, 10);
  const analytics = await app.inject({ method: "GET", url: `/api/workspaces/${workspaceId}/analytics?from=${day}&to=${day}&currency=RSD&tz=UTC`, headers: contextHeaders() });
  assert.equal(analytics.statusCode, 200, analytics.body);
  assert.equal(analytics.json().totalMinor, 0, "a voided expense is excluded from analytics");

  const stale = await app.inject({
    method: "POST", url: `/api/workspaces/${workspaceId}/expenses/${reversedExpense.id}/include`,
    headers: { ...origin, ...contextHeaders() }, payload: { version: reversedExpense.version }
  });
  assert.equal(stale.statusCode, 409, stale.body);
  const included = await app.inject({
    method: "POST", url: `/api/workspaces/${workspaceId}/expenses/${reversedExpense.id}/include`,
    headers: { ...origin, ...contextHeaders() }, payload: { version: voided.json().version }
  });
  assert.equal(included.statusCode, 200, included.body);
  assert.equal(included.json().voidedAt, null);
  assert.equal(included.json().voidReason, null);
  assert.equal(included.json().version, voided.json().version + 1);
  const counted = await app.inject({ method: "GET", url: `/api/workspaces/${workspaceId}/analytics?from=${day}&to=${day}&currency=RSD&tz=UTC`, headers: contextHeaders() });
  assert.equal(counted.json().totalMinor, 90000, "counting it again restores it everywhere");
});

test("review actions can be safely undone and disconnect keeps the final expense and the unreviewed operations", async () => {
  const row = app.db.prepare("SELECT id FROM card_transactions WHERE workspace_id=? AND merchant_name='WOLT'").get(workspaceId) as { id: string };
  const classify = async () => app.inject({
    method: "POST",
    url: `/api/workspaces/${workspaceId}/integrations/bybit-card/transactions/${row.id}/classify`,
    headers: { ...origin, ...contextHeaders() },
    payload: { categoryId: "eating-out", comment: "Dinner" }
  });
  const first = await classify();
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().pendingCount, 1);
  assert.equal(first.json().expense.amountMinor, 123400);
  assert.equal(first.json().expense.currency, "RSD");
  assert.equal(first.json().expense.note, "WOLT · Dinner");
  const replay = await classify();
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json().expense.id, first.json().expense.id);
  assert.equal((app.db.prepare("SELECT count(*) count FROM expenses WHERE workspace_id=?").get(workspaceId) as { count: number }).count, 2, "the WOLT expense plus the reversed operation's expense");

  const undo = async (payload: Record<string, unknown>) => app.inject({
    method: "POST",
    url: `/api/workspaces/${workspaceId}/integrations/bybit-card/transactions/${row.id}/undo`,
    headers: { ...origin, ...contextHeaders() },
    payload
  });
  const staleUndo = await undo({ expenseId: first.json().expense.id, expenseVersion: first.json().expense.version + 1 });
  assert.equal(staleUndo.statusCode, 409, staleUndo.body);
  assert.equal(staleUndo.json().error.code, "UNDO_CONFLICT");

  const undoneClassification = await undo({ expenseId: first.json().expense.id, expenseVersion: first.json().expense.version });
  assert.equal(undoneClassification.statusCode, 200, undoneClassification.body);
  assert.equal(undoneClassification.json().pendingCount, 2);
  assert.equal(undoneClassification.json().transaction.reviewStatus, "pending");
  assert.equal((app.db.prepare("SELECT count(*) count FROM expenses WHERE workspace_id=? AND deleted_at IS NULL").get(workspaceId) as { count: number }).count, 1);

  const ignored = await app.inject({
    method: "POST",
    url: `/api/workspaces/${workspaceId}/integrations/bybit-card/transactions/${row.id}/ignore`,
    headers: { ...origin, ...contextHeaders() },
    payload: {}
  });
  assert.equal(ignored.statusCode, 200, ignored.body);
  assert.equal(ignored.json().pendingCount, 1);
  const undoneIgnore = await undo({});
  assert.equal(undoneIgnore.statusCode, 200, undoneIgnore.body);
  assert.equal(undoneIgnore.json().pendingCount, 2);

  const finalClassification = await classify();
  assert.equal(finalClassification.statusCode, 200, finalClassification.body);
  assert.notEqual(finalClassification.json().expense.id, first.json().expense.id);

  const disconnected = await app.inject({
    method: "DELETE", url: `/api/workspaces/${workspaceId}/integrations/bybit-card`, headers: { ...origin, ...contextHeaders() }, payload: {}
  });
  assert.equal(disconnected.statusCode, 204, disconnected.body);
  assert.deepEqual(app.db.prepare("SELECT merchant_name,connection_id,review_status FROM card_transactions WHERE workspace_id=? ORDER BY merchant_name").all(workspaceId), [
    { merchant_name: "Pending", connection_id: null, review_status: "pending" },
    { merchant_name: "Reversed", connection_id: null, review_status: "classified" },
    { merchant_name: "WOLT", connection_id: null, review_status: "classified" }
  ], "the operations outlive the key; only the key is forgotten");
  assert.equal((app.db.prepare("SELECT count(*) count FROM expenses WHERE workspace_id=? AND deleted_at IS NULL").get(workspaceId) as { count: number }).count, 2);

  /* Неразобранное ждёт людей и без ключа: здесь человек решает, что это не расход. */
  const leftover = app.db.prepare("SELECT id FROM card_transactions WHERE workspace_id=? AND review_status='pending'").pluck().get(workspaceId) as string;
  const dismissed = await app.inject({
    method: "POST", url: `/api/workspaces/${workspaceId}/integrations/card-queue/transactions/${leftover}/ignore`,
    headers: { ...origin, ...contextHeaders() }, payload: {}
  });
  assert.equal(dismissed.statusCode, 200, dismissed.body);
  assert.equal(dismissed.json().pendingCount, 0);
});

/*
 * Одним платежом закрывают сразу две категории. «Разделить» отвечает только на вопрос «на какие суммы»:
 * части встают в очередь обычными строками и разбираются каждая на своей карточке.
 */
test("a payment splits into ordinary queue rows and can be put back together", async () => {
  const reconnected = await app.inject({
    method: "POST",
    url: `/api/workspaces/${workspaceId}/integrations/bybit-card`,
    headers: { ...origin, ...contextHeaders() },
    payload: { apiKey: "read-only-card-key", apiSecret: "super-secret", region: "global" }
  });
  assert.equal(reconnected.statusCode, 201, reconnected.body);
  assert.equal(reconnected.json().pendingCount, 2, "the new key brings its own settled payment and settled authorization into review");

  const rowId = (name: string) => (app.db.prepare(`SELECT id FROM card_transactions
    WHERE workspace_id=? AND merchant_name=? AND split_of_id IS NULL AND connection_id IS NOT NULL`).get(workspaceId, name) as { id: string }).id;
  const wolt = rowId("WOLT");
  const post = (path: string, payload: Record<string, unknown>) => app.inject({
    method: "POST", url: `/api/workspaces/${workspaceId}/integrations/bybit-card/transactions/${path}`,
    headers: { ...origin, ...contextHeaders() }, payload
  });
  const queue = async () => (await app.inject({
    method: "GET", url: `/api/workspaces/${workspaceId}/integrations/bybit-card/transactions`, headers: contextHeaders()
  })).json() as { transactions: Array<{ id: string; merchantName: string; amountMinor: number; splitIndex: number | null; splitCount: number | null }>; pendingCount: number };

  const uneven = await post(`${wolt}/split`, { amounts: [100000, 20000] });
  assert.equal(uneven.statusCode, 400, uneven.body);
  assert.equal(uneven.json().error.code, "SPLIT_MISMATCH");
  assert.equal((await queue()).pendingCount, 2, "a rejected split leaves the payment whole");

  const split = await post(`${wolt}/split`, { amounts: [100000, 23400] });
  assert.equal(split.statusCode, 200, split.body);
  assert.equal(split.json().pendingCount, 3, "the payment leaves the queue and its two parts enter it");
  const parts = split.json().transactions as Array<{ id: string; amountMinor: number; merchantName: string; occurredAt: string; splitIndex: number; splitCount: number }>;
  assert.deepEqual(parts.map((part) => [part.amountMinor, part.splitIndex, part.splitCount]), [[100000, 1, 2], [23400, 2, 2]]);
  for (const part of parts) {
    assert.equal(part.merchantName, "WOLT", "a part carries the merchant of its payment");
    assert.equal(part.occurredAt, parts[0]!.occurredAt);
  }
  const afterSplit = await queue();
  assert.deepEqual(afterSplit.transactions.filter((item) => item.merchantName === "WOLT").map((item) => [item.amountMinor, item.splitIndex, item.splitCount]),
    [[100000, 1, 2], [23400, 2, 2]], "parts are listed in order and know they are halves of one payment");

  const again = await post(`${parts[0]!.id}/split`, { amounts: [50000, 50000] });
  assert.equal(again.statusCode, 409, again.body);
  assert.equal(again.json().error.code, "ALREADY_SPLIT", "a part is put back together, not split further");

  const classified = await post(`${parts[0]!.id}/classify`, { categoryId: "products", comment: "Trolley" });
  assert.equal(classified.statusCode, 200, classified.body);
  assert.equal(classified.json().expense.amountMinor, 100000);
  assert.equal(classified.json().expense.note, "WOLT · Trolley", "a part is classified exactly like a whole payment");
  assert.equal(classified.json().pendingCount, 2);

  const busy = await post(`${parts[1]!.id}/unsplit`, {});
  assert.equal(busy.statusCode, 409, busy.body);
  assert.equal(busy.json().error.code, "SPLIT_IN_USE", "a recorded part must be undone before the payment is whole again");
  assert.deepEqual((busy.json().error.details.recorded as Array<{ splitIndex: number; splitCount: number; amountMinor: number; currency: string; expenses: Array<{ id: string; version: number; categoryId: string }> }>)
    .map((part) => [part.splitIndex, part.splitCount, part.amountMinor, part.currency, part.expenses.map((expense) => [expense.id, expense.version, expense.categoryId])]),
    [[1, 2, 100000, "RSD", [[classified.json().expense.id, classified.json().expense.version, "products"]]]],
    "the refusal names the recorded parts so the screen can offer to remove them");

  const undone = await post(`${parts[0]!.id}/undo`, { expenses: [{ id: classified.json().expense.id, version: classified.json().expense.version }] });
  assert.equal(undone.statusCode, 200, undone.body);
  const merged = await post(`${parts[1]!.id}/unsplit`, {});
  assert.equal(merged.statusCode, 200, merged.body);
  assert.equal(merged.json().transaction.id, wolt);
  assert.equal(merged.json().transaction.amountMinor, 123400);
  assert.equal(merged.json().transaction.splitIndex, null);
  assert.equal(merged.json().pendingCount, 2);
  assert.equal((app.db.prepare("SELECT count(*) count FROM card_transactions WHERE split_of_id IS NOT NULL").get() as { count: number }).count, 0,
    "the parts are gone once the payment is whole again");
});

/* «Собрать части» умеет убрать записанные части сразу, но только по названным версиям расходов. */
test("collecting the parts removes the already recorded ones when their expenses are named", async () => {
  const wolt = (app.db.prepare(`SELECT id FROM card_transactions
    WHERE workspace_id=? AND merchant_name='WOLT' AND split_of_id IS NULL AND connection_id IS NOT NULL`).get(workspaceId) as { id: string }).id;
  const post = (path: string, payload: Record<string, unknown>) => app.inject({
    method: "POST", url: `/api/workspaces/${workspaceId}/integrations/bybit-card/transactions/${path}`,
    headers: { ...origin, ...contextHeaders() }, payload
  });
  const split = await post(`${wolt}/split`, { amounts: [23400, 100000] });
  assert.equal(split.statusCode, 200, split.body);
  const parts = split.json().transactions as Array<{ id: string }>;
  const classified = await post(`${parts[0]!.id}/classify`, { categoryId: "products", comment: "" });
  assert.equal(classified.statusCode, 200, classified.body);
  const expense = classified.json().expense as { id: string; version: number };

  const stale = await post(`${parts[1]!.id}/unsplit`, { expenses: [{ id: expense.id, version: expense.version + 1 }] });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal(stale.json().error.code, "SPLIT_IN_USE", "a version that does not match is asked about again, not applied");
  const stillThere = await app.inject({ method: "GET", url: `/api/workspaces/${workspaceId}/expenses/${expense.id}`, headers: contextHeaders() });
  assert.equal(stillThere.statusCode, 200, "the refused attempt leaves the recorded part untouched");
  assert.equal(stillThere.json().deletedAt, null);

  const merged = await post(`${parts[1]!.id}/unsplit`, { expenses: [{ id: expense.id, version: expense.version }] });
  assert.equal(merged.statusCode, 200, merged.body);
  assert.deepEqual(merged.json().undoneExpenseIds, [expense.id], "the removed records come back so the history can drop them");
  assert.equal(merged.json().transaction.id, wolt);
  assert.equal(merged.json().transaction.amountMinor, 123400);
  assert.equal(merged.json().transaction.reviewStatus, "pending");
  assert.equal(merged.json().pendingCount, 2);
  assert.equal((app.db.prepare("SELECT count(*) count FROM card_transactions WHERE split_of_id IS NOT NULL").get() as { count: number }).count, 0);
  const gone = await app.inject({ method: "GET", url: `/api/workspaces/${workspaceId}/expenses/${expense.id}`, headers: contextHeaders() });
  assert.ok(gone.statusCode === 404 || gone.json().deletedAt, "the part's expense is no longer in the history");
});

/* Незакрытая авторизация могла быть разделена до расчёта: если сумма изменилась, деление распускается само. */
test("a settled amount that no longer matches the parts puts the payment back together", async () => {
  const pending = (app.db.prepare(`SELECT id FROM card_transactions
    WHERE workspace_id=? AND merchant_name='Pending' AND split_of_id IS NULL AND connection_id IS NOT NULL`).get(workspaceId) as { id: string }).id;
  const split = await app.inject({
    method: "POST", url: `/api/workspaces/${workspaceId}/integrations/bybit-card/transactions/${pending}/split`,
    headers: { ...origin, ...contextHeaders() }, payload: { amounts: [30000, 25000] }
  });
  assert.equal(split.statusCode, 200, split.body);

  phase = 3;
  app.db.prepare("UPDATE bybit_card_connections SET last_synced_at=? WHERE workspace_id=?").run(new Date(Date.now() - 10 * 60_000).toISOString(), workspaceId);
  const sync = await app.inject({
    method: "POST", url: `/api/workspaces/${workspaceId}/integrations/bybit-card/sync`,
    headers: { ...origin, ...contextHeaders() }, payload: {}
  });
  assert.equal(sync.statusCode, 200, sync.body);

  const row = app.db.prepare("SELECT amount_minor,review_status FROM card_transactions WHERE id=?").get(pending) as { amount_minor: number; review_status: string };
  assert.deepEqual(row, { amount_minor: 60000, review_status: "pending" }, "the payment is back in review with the amount that was actually charged");
  assert.equal((app.db.prepare("SELECT count(*) count FROM card_transactions WHERE split_of_id=?").get(pending) as { count: number }).count, 0);
});

test("a reversal marks the expenses of every part as declined", async () => {
  const wolt = (app.db.prepare(`SELECT id FROM card_transactions
    WHERE workspace_id=? AND merchant_name='WOLT' AND split_of_id IS NULL AND connection_id IS NOT NULL`).get(workspaceId) as { id: string }).id;
  const post = (path: string, payload: Record<string, unknown>) => app.inject({
    method: "POST", url: `/api/workspaces/${workspaceId}/integrations/bybit-card/transactions/${path}`,
    headers: { ...origin, ...contextHeaders() }, payload
  });
  const split = await post(`${wolt}/split`, { amounts: [80000, 43400] });
  assert.equal(split.statusCode, 200, split.body);
  const recorded = [];
  for (const [index, part] of (split.json().transactions as Array<{ id: string }>).entries()) {
    const classified = await post(`${part.id}/classify`, { categoryId: index === 0 ? "products" : "eating-out", comment: "" });
    assert.equal(classified.statusCode, 200, classified.body);
    recorded.push(classified.json().expense as { id: string; version: number });
  }

  phase = 4;
  app.db.prepare("UPDATE bybit_card_connections SET last_synced_at=? WHERE workspace_id=?").run(new Date(Date.now() - 10 * 60_000).toISOString(), workspaceId);
  const sync = await app.inject({
    method: "POST", url: `/api/workspaces/${workspaceId}/integrations/bybit-card/sync`,
    headers: { ...origin, ...contextHeaders() }, payload: {}
  });
  assert.equal(sync.statusCode, 200, sync.body);

  for (const expense of recorded) {
    const voided = await app.inject({ method: "GET", url: `/api/workspaces/${workspaceId}/expenses/${expense.id}`, headers: contextHeaders() });
    assert.equal(voided.statusCode, 200, voided.body);
    assert.equal(voided.json().deletedAt, null);
    assert.ok(voided.json().voidedAt, "a reversal reaches every part, not only the first");
    assert.deepEqual(voided.json().voidReason, { provider: "bybit-card", kind: "reversed", txnId: "new-2", merchantName: "WOLT", amountMinor: 123400, currency: "RSD" },
      "the mark describes the payment, not the part");
  }
});

test("replacing the key keeps the boundary and fetches what was missed while the old key was broken", async () => {
  const url = `/api/workspaces/${workspaceId}/integrations/bybit-card`;
  const lastSyncedAt = new Date(Date.now() - 20 * 86_400_000).toISOString();
  const enabledAt = new Date(Date.now() - 60 * 86_400_000).toISOString();
  app.db.prepare(`UPDATE bybit_card_connections SET enabled_at=?,last_synced_at=?,status='error',last_error='Bybit rejected the request (33004)'
    WHERE workspace_id=?`).run(enabledAt, lastSyncedAt, workspaceId);
  const before = app.db.prepare("SELECT id,credentials_encrypted FROM bybit_card_connections WHERE workspace_id=?").get(workspaceId) as { id: string; credentials_encrypted: string };
  const requestsBefore = assetRequests.length;

  const replaced = await app.inject({
    method: "POST", url, headers: { ...origin, ...contextHeaders() },
    payload: { apiKey: "read-only-card-key", apiSecret: "super-secret", region: "global" }
  });
  assert.equal(replaced.statusCode, 201, replaced.body);
  assert.equal(replaced.json().enabledAt, enabledAt);
  assert.equal(replaced.json().status, "active");
  assert.equal(replaced.json().lastError, null);
  assert.equal(assetRequests[requestsBefore]!.createBeginTime, Date.parse(lastSyncedAt) - 7 * 86_400_000);
  const after = app.db.prepare("SELECT id,credentials_encrypted FROM bybit_card_connections WHERE workspace_id=?").get(workspaceId) as { id: string; credentials_encrypted: string };
  assert.equal(after.id, before.id);
  assert.notEqual(after.credentials_encrypted, before.credentials_encrypted);
});
