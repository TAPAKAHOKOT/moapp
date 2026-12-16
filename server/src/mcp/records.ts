import { DEBT_CATEGORY } from "../shared/debts.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { DEFAULT_TIME_ZONE, localDateKey, utcBound } from "../calendar.js";
import { expenseJson, type ExpenseRow } from "../expenses.js";
import { incomeJson, type IncomeRow } from "../incomes.js";
import { recurringForMonth } from "../shared/recurring.js";
import { isTimestamp } from "../validation.js";
import {
  type Context, type Data, ToolError, currency, date, decimal, id, key, limit, localNoon, money, month, present,
  recordCategory, requestError, toMinor, today, tool, tz, uuid, version
} from "./tools.js";

const filterId = z.string().min(1).max(100).optional();
const filters = {
  from: date.optional(), to: date.optional(), categoryId: filterId, currency: z.string().regex(/^[A-Z]{3}$/).optional(), limit,
  cursor: z.string().max(512).optional().describe("Opaque nextCursor from the previous page.")
};
const text = z.string().trim().min(1).max(500).optional().describe("Case-insensitive substring of note, category or tag.");
const spending = { ...filters, tagId: filterId };

function cursorOf(value: string) {
  try {
    const cursor = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (/^[A-Za-z0-9_-]+$/.test(value) && isTimestamp(cursor.occurredAt) && typeof cursor.id === "string" && cursor.id) {
      return { time: new Date(cursor.occurredAt).toISOString(), id: cursor.id as string };
    }
  } catch { /* Invalid opaque cursor. */ }
  throw new ToolError("Use nextCursor from the previous page.");
}

type Page = z.output<z.ZodObject<typeof spending>> & { tz?: string; text?: string | undefined; includeVoided?: boolean };
type Row = (IncomeRow | ExpenseRow) & { category: string | null; pairs: string };

function history({ app, workspace }: Context, kind: "expenses" | "incomes", args: Page, legacy = false) {
  const { from, to, tagId, categoryId, currency, tz = DEFAULT_TIME_ZONE } = args;
  if (from && to && from > to) throw new ToolError("from must not be later than to.");
  const expenses = kind === "expenses";
  const where = ["e.workspace_id=?", "e.deleted_at IS NULL"];
  const values: string[] = [workspace.id];
  if (expenses && !args.includeVoided) where.push("e.voided_at IS NULL");
  if (categoryId === DEBT_CATEGORY.id) where.push("e.category_id IS NULL");
  else if (categoryId) { where.push("e.category_id=?"); values.push(categoryId); }
  if (currency) { where.push("e.currency=?"); values.push(currency); }
  if (tagId) {
    where.push("EXISTS (SELECT 1 FROM expense_tags f WHERE f.workspace_id=e.workspace_id AND f.expense_id=e.id AND f.tag_id=?)");
    values.push(tagId);
  }
  if (from) { where.push("e.occurred_at>=?"); values.push(utcBound(from, -1)); }
  if (to && !utcBound(to, 2).startsWith("+")) { where.push("e.occurred_at<?"); values.push(utcBound(to, 2)); }
  if (args.cursor !== undefined) {
    const cursor = cursorOf(args.cursor);
    where.push("(e.occurred_at, e.id) < (?, ?)");
    values.push(cursor.time, cursor.id);
  }
  const tags = expenses ? `, (SELECT json_group_array(json_array(t.id,t.name)) FROM expense_tags et
    JOIN tags t ON t.workspace_id=et.workspace_id AND t.id=et.tag_id
    WHERE et.workspace_id=e.workspace_id AND et.expense_id=e.id) AS pairs` : "";
  const rows = app.db.prepare(`SELECT e.*, c.name AS category${tags} FROM ${kind} e
    ${legacy ? "JOIN" : "LEFT JOIN"} ${expenses ? "categories" : "income_categories"} c ON c.workspace_id=e.workspace_id AND c.id=e.category_id
    WHERE ${where.join(" AND ")} ORDER BY e.occurred_at DESC, e.id DESC`).iterate(...values) as Iterable<Row>;
  const records = [];
  const search = args.text?.toLowerCase();
  let nextCursor = null;
  for (const row of rows) {
    const day = localDateKey(row.occurred_at, tz);
    if ((from && day < from) || (to && day > to)) continue;
    const pairs: [string, string][] = expenses ? JSON.parse(row.pairs) : [];
    pairs.sort((a, b) => a[1].localeCompare(b[1], "ru"));
    const names = pairs.map((pair) => pair[1]);
    const category = row.category_id === null ? DEBT_CATEGORY.name : row.category;
    if (search && ![row.note, category, ...names].some((value) => value?.toLowerCase().includes(search))) continue;
    if (records.length === args.limit) {
      const { id, occurredAt } = records.at(-1)!;
      nextCursor = Buffer.from(JSON.stringify({ occurredAt, id })).toString("base64url");
      break;
    }
    const item = legacy ? { id: row.id, occurredAt: row.occurred_at, note: row.note, categoryId: row.category_id }
      : expenses ? expenseJson(row as ExpenseRow) : incomeJson(row as IncomeRow);
    records.push({
      ...item, date: day, category, ...money(row.amount_minor, row.currency),
      ...(expenses && { tags: names, tagIds: pairs.map((pair) => pair[0]) })
    });
  }
  return {
    workspace: legacy ? { id: workspace.id, name: workspace.name } : workspace,
    from: from ?? null, to: to ?? null, [kind]: records, nextCursor
  };
}

const expenseDescription = "Read expenses newest first, with inclusive calendar dates. Pass nextCursor as cursor to continue.";
export const legacyHistory = tool("get_expense_history", "read", expenseDescription, spending,
  (ctx, args) => history(ctx, "expenses", args, true), z.object({
    workspace: z.object({ id: z.string(), name: z.string() }),
    from: z.string().nullable(),
    to: z.string().nullable(),
    expenses: z.array(z.object({
      id: z.string(), occurredAt: z.string(), date: z.string(), amountMinor: z.number().int(),
      amount: z.string(), currency: z.string(), categoryId: z.string(), category: z.string(),
      tagIds: z.array(z.string()), tags: z.array(z.string()), note: z.string().nullable()
    })),
    nextCursor: z.string().nullable()
  }));

const note = z.string().max(500).nullable().optional();
const tagIds = z.array(key).optional();
const create = { id, amount: decimal, currency, categoryId: recordCategory, note, date, tz };
const update = {
  id: uuid, version, amount: decimal.optional(), currency: currency.optional(),
  categoryId: recordCategory.optional(), note, date: date.optional(), tz
};
const remove = { id: uuid, version, tz };

async function save({ api }: Context, type: string, args: {
  id?: string | undefined; amount?: string | undefined; currency?: string | undefined; date?: string | undefined; tz: string;
  version?: number; returnedOn?: string | null; note?: string | null | undefined; tagIds?: string[] | undefined; categoryId?: string | undefined;
}) {
  const { id = randomUUID(), amount, currency, date, tz, ...changes } = args;
  if ((amount === undefined) !== (currency === undefined)) throw new ToolError("Provide amount and currency together.");
  if (type.startsWith("update") && !amount && !date && !Object.keys(changes).some((field) => field !== "version")) {
    throw new ToolError("Specify at least one field to change.");
  }
  const payload = { id, ...changes,
    ...(amount && currency && { currency, amountMinor: toMinor(amount, currency) }),
    ...(date && { occurredAt: localNoon(date, tz) }) };
  const result = await api("POST", "sync", { operations: [{ operationId: randomUUID(), type, payload }] });
  const [row] = result.results as [{ error?: { code: string; message: string }; current?: Data; expense?: Data; income?: Data }];
  if (row.error) requestError(row.error, row.current && present(row.current, tz));
  return present(row.expense ?? row.income!, tz);
}

export const records = [
  tool("set_loan_returned", "write", "Mark one Займ as returned today or clear its return date. Use the id, kind and version from the corresponding history. Never create a counter-entry.",
    { kind: z.enum(["expense", "income"]), id: uuid, version, returned: z.boolean(), tz },
    async (ctx, { kind, id, version, returned, tz }) => {
      const expense = kind === "expense";
      const loan = ctx.app.db.prepare(`SELECT 1 FROM ${expense ? "expenses" : "incomes"}
        WHERE workspace_id=? AND id=? AND category_id IS NULL AND deleted_at IS NULL${expense ? " AND voided_at IS NULL" : ""}`)
        .get(ctx.workspace.id, id);
      if (!loan) throw new ToolError("Loan not found.");
      return save(ctx, expense ? "updateExpense" : "updateIncome", { id, version, returnedOn: returned ? today(tz) : null, tz });
    }),
  tool("get_expense_history", "read", expenseDescription + " Filter by builtin:debt for loans you made. returnedOn is null until returned.", { ...spending, text, tz, includeVoided: z.boolean().default(false) },
    (ctx, args) => history(ctx, "expenses", args)),
  tool("get_income_history", "read", "Read income payments newest first. Use inclusive calendar dates and nextCursor. Filter by builtin:debt for loans you took. returnedOn is null until returned.",
    { ...filters, text, tz }, (ctx, args) => history(ctx, "incomes", args)),
  tool("list_income_sources", "read", "List income categories and recurring payments inferred from both previous months. There is no separate payment schedule.",
    { tz, month: month.optional(), includeArchived: z.boolean().default(false) }, async ({ app, api, workspace }, args) => {
      const selected = args.month ?? today(args.tz).slice(0, 7);
      const response = await api("GET", "income-categories", undefined, { includeArchived: String(args.includeArchived) });
      const incomes = app.db.prepare(`SELECT * FROM incomes WHERE workspace_id=? AND deleted_at IS NULL
        ORDER BY occurred_at DESC,id DESC`).all(workspace.id) as IncomeRow[];
      const recurring = recurringForMonth(selected, incomes.map(incomeJson), (time) => localDateKey(time, args.tz));
      const sources: Data[] = [...response.categories as Data[], { ...DEBT_CATEGORY, builtIn: true }];
      return { month: selected, sources: sources.map((source) => {
        const payment = recurring.find((item) => item.categoryId === source.id);
        return { ...source, recurring: payment && !source.archivedAt ? present(payment, args.tz) : null };
      }) };
    }),
  tool("create_expense", "write", "Add an expense in its own currency. Choose Займ for lending.",
    { ...create, tagIds }, (ctx, args) => save(ctx, "createExpense", args)),
  tool("update_expense", "write", "Edit an expense. Send amount and currency together. tagIds replaces all tags. Use null to clear the note.",
    { ...update, tagIds }, (ctx, args) => save(ctx, "updateExpense", args)),
  tool("delete_expense", "destructive", "Delete an expense after user confirmation.", remove, (ctx, args) => save(ctx, "deleteExpense", args)),
  tool("create_income", "write", "Record an income payment in its own currency. Choose Займ for borrowing.",
    create, (ctx, args) => save(ctx, "createIncome", args)),
  tool("update_income", "write", "Edit an income payment. Send amount and currency together. Use null to clear the note.",
    update, (ctx, args) => save(ctx, "updateIncome", args)),
  tool("delete_income", "destructive", "Delete an income payment after user confirmation.", remove, (ctx, args) => save(ctx, "deleteIncome", args))
];
