import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { registerCardQueueRoutes } from "../src/card-queue.js";
import { registerModRoutes } from "../src/mods.js";
import { parseTbankStatement, registerTbankStatementRoutes, wallTimeToIso } from "../src/tbank-statement.js";
import { registerTenantDomainRoutes } from "../src/tenant-domain.js";
import { buildTestApp, coverRates, testConfig } from "./test-app.js";

const config = testConfig();
const app = await buildTestApp({ config, plugins: [registerTenantDomainRoutes, registerCardQueueRoutes, registerTbankStatementRoutes, registerModRoutes] });
const origin = { origin: config.appOrigin };
let cookie = "";
let userId = "";
let sessionId = "";
let workspaceId = "";

function contextHeaders() {
  return { cookie, "x-moapp-expected-user-id": userId, "x-moapp-expected-session-id": sessionId };
}

/* Шапка и строки — в точности как в выгрузке tbank.ru сентября 2026: UTF‑8, `;`, всё в кавычках, CRLF. */
const HEADER = ["Имя счёта", "Номер карты", "Дата операции", "Сумма операции", "Валюта операции", "Сумма в валюте счёта", "Валюта счёта",
  "Статус", "Категория по-умолчанию", "Ваша категория", "MCC", "Описание", "Сообщение", "Округление", "Сумма операции с округлением",
  "Бонусы (включая кэшбэк)", "Учёт в аналитике"];

type Line = { card?: string; at: string; amount: string; currency?: string; status?: string; category?: string; mcc?: string; description: string; counted?: string };

function line(item: Line): string[] {
  const currency = item.currency ?? "RUB";
  return ["Black Premium", item.card ?? "*6703", item.at, item.amount, currency, item.amount, "RUB", item.status ?? "Ок",
    item.category ?? "Различные товары", "", item.mcc ?? "", item.description, "", "0,00", item.amount, "0,00", item.counted ?? "Да"];
}

function statement(lines: Line[]): string {
  return [HEADER, ...lines.map(line)].map((cells) => cells.map((value) => `"${value.replace(/"/g, '""')}"`).join(";")).join("\r\n") + "\r\n";
}

const hosting: Line = { at: "01.09.2026 09:05:00", amount: "-2500,00", mcc: "5734", description: "selectel" };
const ownTransfer: Line = { at: "01.09.2026 09:04:55", amount: "2500,00", category: "Переводы", description: "Между своими счетами", counted: "Нет" };
const trains: Line = { at: "20.08.2026 12:55:18", amount: "-10302,60", category: "Ж/д билеты", mcc: "4112", description: "Федеральная пассажирская компания" };
const outgoingOwn: Line = { at: "29.08.2026 16:01:56", amount: "-8700,00", category: "Переводы", description: "Между своими счетами", counted: "Нет" };
const declined: Line = { at: "23.09.2026 17:05:26", amount: "-449,00", status: "Ошибка", category: "Экосистема Яндекс", mcc: "3990", description: "Яндекс Плюс", counted: "Нет" };
const noCard: Line = { card: "", at: "10.09.2026 16:02:55", amount: "-10,00", category: "Связь", mcc: "4816", description: "vpn.example" };

function upload(csv: string, timeZone = "Europe/Belgrade", headers: Record<string, string> = { ...origin, ...contextHeaders() }) {
  return app.inject({
    method: "POST", url: `/api/workspaces/${workspaceId}/integrations/tbank/statement`, headers, payload: { csv, timeZone }
  });
}

async function queue() {
  const response = await app.inject({ method: "GET", url: `/api/workspaces/${workspaceId}/integrations/card-queue/transactions`, headers: contextHeaders() });
  assert.equal(response.statusCode, 200, response.body);
  return response.json() as { transactions: Array<Record<string, unknown>>; pendingCount: number };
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
  const mod = await app.inject({ method: "PUT", url: `/api/workspaces/${workspaceId}/mods/tbank`, headers: { ...origin, ...contextHeaders() }, payload: {} });
  assert.equal(mod.statusCode, 200, mod.body);
});

after(async () => app.close());

test("the statement parser reads the real export by column names and skips unreadable rows", () => {
  const csv = `﻿${statement([hosting, ownTransfer])}"Black Premium";"*6703";"not a date";"-1,00";"RUB";"-1,00";"RUB";"Ок";"";"";"";"x";"";"0,00";"-1,00";"0,00";"Да"\r\n`;
  const parsed = parseTbankStatement(csv);
  assert.ok(!("error" in parsed));
  assert.equal(parsed.skipped, 1);
  assert.deepEqual(parsed.rows.map((row) => [row.wall, row.outflow, row.amountMinor, row.currency, row.status, row.counted, row.mcc, row.description]), [
    ["2026-09-01T09:05:00", true, 250000, "RUB", "ok", true, "5734", "selectel"],
    ["2026-09-01T09:04:55", false, 250000, "RUB", "ok", false, null, "Между своими счетами"]
  ]);
  const reordered = parseTbankStatement(`"Описание";"Статус";"Валюта операции";"Сумма операции";"Дата операции"\n"Кафе";"OK";"eur";"-12,5";"02.09.2026 10:00"\n`);
  assert.ok(!("error" in reordered));
  assert.deepEqual(reordered.rows.map((row) => [row.wall, row.amountMinor, row.currency, row.card, row.counted]), [["2026-09-02T10:00:00", 1250, "EUR", "", true]]);
  assert.ok("error" in parseTbankStatement("Date,Amount\n2026-09-01,-10\n"), "a foreign file is refused, not half-imported");
});

test("statement times are read in the uploading device's time zone", () => {
  assert.equal(wallTimeToIso("2026-09-23T17:05:26", "Europe/Belgrade"), "2026-09-23T15:05:26.000Z");
  assert.equal(wallTimeToIso("2026-12-01T10:00:00", "Europe/Belgrade"), "2026-12-01T09:00:00.000Z");
  assert.equal(wallTimeToIso("2026-09-23T17:05:26", "Europe/Moscow"), "2026-09-23T14:05:26.000Z");
  assert.equal(wallTimeToIso("2026-03-29T03:30:00", "Europe/Belgrade"), "2026-03-29T01:30:00.000Z", "the hour after the spring jump");
});

test("only counted card spending enters the queue, in the purchase currency", async () => {
  const first = await upload(statement([declined, noCard, hosting, ownTransfer, outgoingOwn, trains]));
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual(first.json(), { imported: 3, known: 0, skipped: 0, pendingCount: 3 });
  const { transactions } = await queue();
  assert.deepEqual(transactions.map((item) => [item.source, item.merchantName, item.amountMinor, item.currency, item.mccCode, item.merchantCategory, item.occurredAt, item.settled]), [
    ["tbank", "Федеральная пассажирская компания", 1030260, "RUB", "4112", "Ж/д билеты", "2026-08-20T10:55:18.000Z", true],
    ["tbank", "selectel", 250000, "RUB", "5734", "Различные товары", "2026-09-01T07:05:00.000Z", true],
    ["tbank", "vpn.example", 1000, "RUB", "4816", "Связь", "2026-09-10T14:02:55.000Z", true]
  ]);
});

test("an overlapping statement adds only what is new", async () => {
  const later: Line = { at: "24.09.2026 08:15:00", amount: "-275,00", mcc: "3990", description: "Бери заряд" };
  const again = await upload(statement([later, declined, noCard, hosting, ownTransfer]));
  assert.equal(again.statusCode, 200, again.body);
  assert.deepEqual(again.json(), { imported: 1, known: 2, skipped: 0, pendingCount: 4 });
  const same = await upload(statement([later, declined, noCard, hosting, ownTransfer, outgoingOwn, trains]));
  assert.deepEqual(same.json(), { imported: 0, known: 4, skipped: 0, pendingCount: 4 });
  assert.equal((app.db.prepare("SELECT count(*) count FROM card_transactions WHERE workspace_id=? AND source='tbank'").get(workspaceId) as { count: number }).count, 4,
    "transfers between own accounts and declined operations are never stored");
});

test("identical rows are separate operations and stay separate on the next upload", async () => {
  const metro: Line = { at: "05.09.2026 08:00:01", amount: "-60,00", category: "Транспорт", mcc: "4111", description: "Метро" };
  const twice = await upload(statement([metro, metro]));
  assert.deepEqual(twice.json(), { imported: 2, known: 0, skipped: 0, pendingCount: 6 });
  const overlap = await upload(statement([metro, metro, hosting]));
  assert.deepEqual(overlap.json(), { imported: 0, known: 3, skipped: 0, pendingCount: 6 });
});

test("a statement exported in another time zone does not duplicate operations", async () => {
  /* Та же выгрузка с компьютера, переставленного на час вперёд: все времена сдвинулись, операции те же. */
  const shift = (item: Line): Line => {
    const [date, time] = item.at.split(" ") as [string, string];
    const [hour, rest] = [Number(time.slice(0, 2)), time.slice(2)];
    return { ...item, at: `${date} ${String(hour + 1).padStart(2, "0")}${rest}` };
  };
  const moved = await upload(statement([shift(noCard), shift(hosting), shift(trains)]), "Europe/Moscow");
  assert.deepEqual(moved.json(), { imported: 0, known: 3, skipped: 0, pendingCount: 6 });
  /* А две настоящие покупки из одного файла, ровно через час одна от другой, остаются двумя. */
  const coffee: Line = { at: "12.09.2026 09:10:11", amount: "-250,00", mcc: "5814", description: "Кофейня" };
  const both = await upload(statement([coffee, shift(coffee)]));
  assert.deepEqual(both.json(), { imported: 2, known: 0, skipped: 0, pendingCount: 8 });
});

test("a recorded operation that later fails leaves the totals but stays in history", async () => {
  const pending = (await queue()).transactions.find((item) => item.merchantName === "selectel")!;
  const classified = await app.inject({
    method: "POST", url: `/api/workspaces/${workspaceId}/integrations/card-queue/transactions/${pending.id}/classify`,
    headers: { ...origin, ...contextHeaders() }, payload: { categoryId: "products", comment: "сервер" }
  });
  assert.equal(classified.statusCode, 200, classified.body);
  assert.equal(classified.json().expense.currency, "RUB");
  assert.equal(classified.json().expense.note, "selectel · сервер");
  const failed = await upload(statement([{ ...hosting, status: "Ошибка", counted: "Нет" }]));
  assert.deepEqual(failed.json(), { imported: 0, known: 1, skipped: 0, pendingCount: 7 });
  const expense = app.db.prepare("SELECT voided_at,void_reason FROM expenses WHERE workspace_id=? AND id=?")
    .get(workspaceId, classified.json().expense.id) as { voided_at: string | null; void_reason: string };
  assert.ok(expense.voided_at);
  assert.deepEqual(JSON.parse(expense.void_reason), { provider: "tbank", kind: "declined", txnId: null, merchantName: "selectel", amountMinor: 250000, currency: "RUB" });
  const status = await app.inject({ method: "GET", url: `/api/workspaces/${workspaceId}/integrations/card-queue`, headers: contextHeaders() });
  assert.deepEqual(status.json(), { pendingCount: 7 });
});

test("a pending bank status is reviewable and settles on the next upload", async () => {
  const hold: Line = { at: "15.09.2026 20:00:00", amount: "-1200,00", status: "В обработке", mcc: "5812", description: "Ресторан" };
  await upload(statement([hold]));
  const queued = (await queue()).transactions.find((item) => item.merchantName === "Ресторан")!;
  assert.equal(queued.settled, false);
  await upload(statement([{ ...hold, status: "Ок" }]));
  assert.equal((await queue()).transactions.find((item) => item.id === queued.id)!.settled, true);
});

test("the upload refuses foreign files, other workspaces and cross-site requests", async () => {
  const foreign = await upload("Date,Amount\n2026-09-01,-10\n");
  assert.equal(foreign.statusCode, 422, foreign.body);
  assert.equal(foreign.json().error.code, "TBANK_STATEMENT_INVALID");
  const empty = await upload("");
  assert.equal(empty.statusCode, 400, empty.body);
  const crossSite = await upload(statement([hosting]), "Europe/Belgrade", { origin: "https://evil.example", ...contextHeaders() });
  assert.equal(crossSite.statusCode, 403, crossSite.body);
  const stranger = await app.inject({
    method: "POST", url: `/api/workspaces/${randomUUID()}/integrations/tbank/statement`,
    headers: { ...origin, ...contextHeaders() }, payload: { csv: statement([hosting]), timeZone: "Europe/Belgrade" }
  });
  assert.equal(stranger.statusCode, 404, stranger.body);
});

test("spending whose moment falls outside the supported years in UTC is skipped, not queued", async () => {
  const before = (await queue()).pendingCount;
  const tooEarly: Line = { at: "01.01.1970 00:30:00", amount: "-100,00", description: "too early" };
  const firstMoment: Line = { at: "01.01.1970 01:00:00", amount: "-110,00", description: "first moment" };
  const ordinary: Line = { at: "18.11.2026 11:00:00", amount: "-120,00", description: "ordinary" };
  const belgrade = await upload(statement([tooEarly, firstMoment, ordinary]));
  assert.equal(belgrade.statusCode, 200, belgrade.body);
  assert.deepEqual(belgrade.json(), { imported: 2, known: 0, skipped: 1, pendingCount: before + 2 }, "00:30 in Belgrade is still 1969 in UTC");
  const lastMoment: Line = { at: "31.12.9999 18:59:59", amount: "-130,00", description: "last moment" };
  const tooLate: Line = { at: "31.12.9999 23:00:00", amount: "-140,00", description: "too late" };
  const newYork = await upload(statement([lastMoment, tooLate]), "America/New_York");
  assert.deepEqual(newYork.json(), { imported: 1, known: 0, skipped: 1, pendingCount: before + 3 }, "23:00 in New York is already the year 10000 in UTC");
  const names = new Set(["too early", "first moment", "ordinary", "last moment", "too late"]);
  const queued = (await queue()).transactions.filter((item) => names.has(String(item.merchantName))).map((item) => [item.merchantName, item.occurredAt]);
  assert.deepEqual(queued.sort(), [["first moment", "1970-01-01T00:00:00.000Z"], ["last moment", "9999-12-31T23:59:59.000Z"], ["ordinary", "2026-11-18T10:00:00.000Z"]]);
});

test("a skipped row still counts as a key of its file, so another operation is not taken for it", async () => {
  // Расход 01.01.1970 00:30 загрузили по UTC и записали. В Белграде то же время — ещё 1969 год, строку пропускают.
  const early: Line = { card: "*1111", at: "01.01.1970 00:30:00", amount: "-240,00", currency: "RSD", description: "early shop" };
  const first = await upload(statement([early]), "UTC");
  assert.equal(first.json().imported, 1, first.body);
  const pending = (await queue()).transactions.find((item) => item.merchantName === "early shop")!;
  const classified = await app.inject({
    method: "POST", url: `/api/workspaces/${workspaceId}/integrations/card-queue/transactions/${pending.id}/classify`,
    headers: { ...origin, ...contextHeaders() }, payload: { categoryId: "products" }
  });
  assert.equal(classified.statusCode, 200, classified.body);
  // В новом файле та же операция и неуспешная на три часа позже: её нельзя принять за пропущенную со сдвигом пояса.
  const failure: Line = { ...early, at: "01.01.1970 03:30:00", status: "Ошибка", counted: "Нет", description: "early failure" };
  const again = await upload(statement([early, failure]));
  assert.equal(again.statusCode, 200, again.body);
  assert.deepEqual([again.json().imported, again.json().known, again.json().skipped], [0, 0, 1]);
  const expense = app.db.prepare("SELECT voided_at FROM expenses WHERE workspace_id=? AND id=?").get(workspaceId, classified.json().expense.id) as { voided_at: string | null };
  assert.equal(expense.voided_at, null, "the recorded expense is not voided by another operation");
  coverRates(app, "1969-12-25", "1970-01-01");
  const balance = await app.inject({
    method: "GET", url: `/api/workspaces/${workspaceId}/analytics/balance?from=1970-01-01&to=1970-01-01&currency=RSD&tz=UTC`, headers: contextHeaders()
  });
  assert.equal(balance.statusCode, 200, balance.body);
  assert.equal(balance.json().expenseMinor, 24_000, "«Итог» still has 240 RSD");
});

test("an operation shifted by the time zone is recognised at the very end of the year 9999 too", async () => {
  // Расход 31.12.9999 21:30 загрузили по UTC и записали. В Нью-Йорке это 16:30 того же дня, и там операция неуспешна.
  const late: Line = { card: "*2222", at: "31.12.9999 21:30:00", amount: "-240,00", currency: "RSD", description: "late shop" };
  const first = await upload(statement([late]), "UTC");
  assert.equal(first.json().imported, 1, first.body);
  const pending = (await queue()).transactions.find((item) => item.merchantName === "late shop")!;
  const classified = await app.inject({
    method: "POST", url: `/api/workspaces/${workspaceId}/integrations/card-queue/transactions/${pending.id}/classify`,
    headers: { ...origin, ...contextHeaders() }, payload: { categoryId: "products" }
  });
  assert.equal(classified.statusCode, 200, classified.body);
  const failed = await upload(statement([{ ...late, at: "31.12.9999 16:30:00", status: "Ошибка", counted: "Нет", description: "late failure" }]), "America/New_York");
  assert.equal(failed.statusCode, 200, failed.body);
  assert.deepEqual([failed.json().imported, failed.json().known, failed.json().skipped], [0, 1, 0], "the same operation, shifted by five hours");
  const expense = app.db.prepare("SELECT voided_at FROM expenses WHERE workspace_id=? AND id=?").get(workspaceId, classified.json().expense.id) as { voided_at: string | null };
  assert.ok(expense.voided_at, "the failed operation voids its expense");
  coverRates(app, "9999-12-24", "9999-12-31");
  const balance = await app.inject({
    method: "GET", url: `/api/workspaces/${workspaceId}/analytics/balance?from=9999-12-31&to=9999-12-31&currency=RSD&tz=UTC`, headers: contextHeaders()
  });
  assert.equal(balance.statusCode, 200, balance.body);
  assert.equal(balance.json().expenseMinor, 0, "«Итог» has nothing left");
});

/*
 * Две покупки одной картой по 240 RSD, через час одна после другой. Файл загрузили по UTC, раньшую покупку (А) записали
 * расходом. Та же выгрузка пришла с компьютера в другом поясе, и позднюю покупку (Б) банк там отклонил. Обе строки
 * сдвинуты, и каждая подходит к обеим прежним; узнать её нужно по её собственному моменту в UTC. Отказ Б не снимает
 * расход А, итог дня — 240 RSD, в очереди ничего не остаётся; повтор одной отклонённой Б тоже ничего не меняет.
 * Случай идёт в своём пространстве, чтобы в его итоге и очереди были только эти две покупки.
 */
async function refusedNeighbour(item: { date: string; utc: [string, string]; zone: string; there: [string, string]; laterFirst: boolean }) {
  const home = workspaceId;
  workspaceId = randomUUID();
  try {
    const space = await app.inject({ method: "POST", url: "/api/workspaces", headers: { ...origin, ...contextHeaders() }, payload: { id: workspaceId, name: "Case" } });
    assert.equal(space.statusCode, 201, space.body);
    const mod = await app.inject({ method: "PUT", url: `/api/workspaces/${workspaceId}/mods/tbank`, headers: { ...origin, ...contextHeaders() }, payload: {} });
    assert.equal(mod.statusCode, 200, mod.body);
    const purchase = (time: string, description: string): Line => ({ card: "*3333", at: `${item.date} ${time}`, amount: "-240,00", currency: "RSD", description });
    const first = await upload(statement([purchase(item.utc[0], "покупка А"), purchase(item.utc[1], "покупка Б")]), "UTC");
    assert.deepEqual(first.json(), { imported: 2, known: 0, skipped: 0, pendingCount: 2 });
    const pending = (await queue()).transactions.find((entry) => entry.merchantName === "покупка А")!;
    const classified = await app.inject({
      method: "POST", url: `/api/workspaces/${workspaceId}/integrations/card-queue/transactions/${pending.id}/classify`,
      headers: { ...origin, ...contextHeaders() }, payload: { categoryId: "products" }
    });
    assert.equal(classified.statusCode, 200, classified.body);
    const day = `${item.date.slice(6)}-${item.date.slice(3, 5)}-${item.date.slice(0, 2)}`;
    // Покрытие курсов у приложения общее, и эти дни мог покрыть прежний тест файла.
    app.db.prepare("INSERT OR IGNORE INTO exchange_rate_coverage(from_date,to_date) VALUES (?,?)")
      .run(new Date(Date.parse(`${day}T00:00:00.000Z`) - 7 * 86_400_000).toISOString().slice(0, 10), day);
    const keeps = async (moment: string) => {
      const expense = app.db.prepare("SELECT voided_at FROM expenses WHERE workspace_id=? AND id=?").get(workspaceId, classified.json().expense.id) as { voided_at: string | null };
      assert.equal(expense.voided_at, null, `${moment}: the expense of А stays`);
      const balance = await app.inject({
        method: "GET", url: `/api/workspaces/${workspaceId}/analytics/balance?from=${day}&to=${day}&currency=RSD&tz=UTC`, headers: contextHeaders()
      });
      assert.equal(balance.statusCode, 200, balance.body);
      assert.equal(balance.json().expenseMinor, 24_000, `${moment}: «Итог» has 240 RSD`);
    };
    const earlier = purchase(item.there[0], "покупка А");
    const refused: Line = { ...purchase(item.there[1], "покупка Б"), status: "Ошибка", counted: "Нет" };
    const again = await upload(statement(item.laterFirst ? [refused, earlier] : [earlier, refused]), item.zone);
    assert.equal(again.statusCode, 200, again.body);
    assert.deepEqual(again.json(), { imported: 0, known: 2, skipped: 0, pendingCount: 0 }, "both are recognised, Б leaves the queue, nothing is added");
    await keeps("after the repeated file");
    const alone = await upload(statement([refused]), item.zone);
    assert.deepEqual(alone.json(), { imported: 0, known: 1, skipped: 0, pendingCount: 0 }, "Б alone is recognised again");
    await keeps("after Б alone");
  } finally { workspaceId = home; }
}

test("a shifted row takes the stored operation of its own moment: a refused later purchase keeps the earlier expense at the end of 9999", async () => {
  // Случай Codex: по UTC А в 20:30 и Б в 21:30; в Нью-Йорке это 15:30 и 16:30, и первой идёт отклонённая Б.
  await refusedNeighbour({ date: "31.12.9999", utc: ["20:30:00", "21:30:00"], zone: "America/New_York", there: ["15:30:00", "16:30:00"], laterFirst: true });
});

test("a shifted row takes the stored operation of its own moment with the rows of the repeated file in the other order", async () => {
  await refusedNeighbour({ date: "31.12.9999", utc: ["20:30:00", "21:30:00"], zone: "America/New_York", there: ["15:30:00", "16:30:00"], laterFirst: false });
});

test("a shifted row takes the stored operation of its own moment at the beginning of 1970 in Moscow", async () => {
  // По UTC А в 00:00 и Б в 01:00 первого дня 1970 года; в Москве это 03:00 и 04:00.
  await refusedNeighbour({ date: "01.01.1970", utc: ["00:00:00", "01:00:00"], zone: "Europe/Moscow", there: ["03:00:00", "04:00:00"], laterFirst: true });
});

test("a shifted row takes the stored operation of its own moment on ordinary dates in the middle of the range", async () => {
  await refusedNeighbour({ date: "18.11.2026", utc: ["20:30:00", "21:30:00"], zone: "America/New_York", there: ["15:30:00", "16:30:00"], laterFirst: true });
});
