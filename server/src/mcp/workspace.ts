import { DEBT_CATEGORY } from "../shared/debts.js";
import { z } from "zod";
import { listPendingTransactions } from "../card-queue.js";
import { goalEntry } from "../shared/savings.js";
import { readGoal } from "../goals.js";
import { currency, decimal, id, key, limit, month, present, recordCategory, today, tool, ToolError, toMinor, tz, version } from "./tools.js";

const name = z.string().min(1).max(160);
const directories = [
  { entity: "category", path: "categories", label: "expense category" },
  { entity: "income_source", path: "income-categories", label: "income source (income category)" },
  { entity: "tag", path: "tags", label: "expense tag" }
] as const;
const queue = "integrations/card-queue/transactions";

export const workspaceTools = [
  tool("list_categories", "read", "List spending categories, their versions and obligatory flags.",
    { includeArchived: z.boolean().default(false) },
    async ({ api }, args) => {
      const data = await api("GET", "categories", undefined, { includeArchived: String(args.includeArchived) });
      return { ...data, categories: [...data.categories as unknown[], { ...DEBT_CATEGORY, builtIn: true }] };
    }),
  tool("list_tags", "read", "List expense tags and their versions.", {}, ({ api }) => api("GET", "tags")),
  ...directories.flatMap(({ entity, path, label }) => [
    tool(`create_${entity}`, "write", `Add a new ${label}.`, {
      id, name, ...(entity === "category" ? { placement: z.enum(["main", "additional"]).default("additional") } : {})
    }, ({ api }, fields) => api("POST", path, fields)),
    tool(`rename_${entity}`, "write", `Rename the ${label}.`, { id: key, version, name },
      ({ api }, { id, ...fields }) => api("PATCH", `${path}/${id}`, fields)),
    tool(`delete_${entity}`, "destructive", entity === "tag" ? "Confirm before deleting this tag from all expenses."
      : `Confirm before archiving this ${label}. Its records stay in history.`, { id: key, version },
      async ({ api }, { id, version }) => {
        const removed = await api("DELETE", `${path}/${id}`, { version });
        return entity === "tag" ? { ...removed, deleted: true } : removed;
      })
  ]),
  tool("set_obligatory_categories", "destructive",
    "Replace the full set of obligatory spending categories. Read list_categories first, retain unchanged flags and confirm removals.",
    { obligatoryCategoryIds: z.array(key), tz },
    async ({ api }, fields) => present(await api("PUT", "goal", fields), fields.tz)),
  tool("get_goals", "read", "Read the savings plan, monthly overrides and effective goal for a month (defaults to this month).",
    { month: month.optional(), tz }, ({ app, workspace }, args) => {
      const selected = args.month ?? today(args.tz).slice(0, 7);
      const goal = readGoal(app, workspace.id);
      const current = goalEntry(goal, selected);
      return present({ ...goal, month: selected, goal: current?.amountMinor == null ? null : current }, args.tz);
    }),
  tool("set_goal", "write", "Set a whole monthly savings amount in workspace currency. Omit month for the shared plan or specify a current/future month for an override.",
    { amount: decimal, currency, month: month.optional(), tz }, async ({ api, workspace }, args) => {
      if (args.currency !== workspace.currency) throw new ToolError(`Use workspace currency ${workspace.currency}.`);
      const amountMinor = toMinor(args.amount, args.currency);
      const change = args.month ? { months: [{ month: args.month, amountMinor }] } : { amountMinor };
      return present(await api("PUT", "goal", { ...change, tz: args.tz }), args.tz);
    }),
  tool("remove_goal", "destructive", "Confirm first. With month, reset only that override. Without month, remove the shared goal and all current and future overrides.",
    { month: month.optional(), tz }, async ({ api }, { month, tz }) => present(month
      ? await api("PUT", "goal", { months: [{ month, amountMinor: null }], tz })
      : await api("DELETE", "goal", undefined, { tz }), tz)),
  tool("list_card_queue", "read", "List pending Bybit and T-Bank operations, oldest first. Use nextOffset to continue.",
    { limit, offset: z.number().int().nonnegative().default(0), tz }, ({ app, workspace }, { limit, offset, tz }) => {
      const { transactions, pendingCount } = listPendingTransactions(app, workspace.id, limit, offset);
      const next = offset + transactions.length;
      return present({ transactions, pendingCount, nextOffset: next < pendingCount ? next : null }, tz);
    }),
  tool("classify_card_transaction", "write", "Record a pending card operation as an expense. Retry using the same transactionId.",
    { transactionId: key, categoryId: recordCategory, tagIds: z.array(key).optional(), comment: z.string().max(200).optional(), tz },
    async ({ api }, { transactionId, tz, ...fields }) => present(await api("POST", `${queue}/${transactionId}/classify`, fields), tz)),
  tool("ignore_card_transaction", "destructive", "Confirm before skipping a pending card operation without recording an expense.",
    { transactionId: key, tz }, async ({ api }, { transactionId, tz }) =>
      present(await api("POST", `${queue}/${transactionId}/ignore`, {}), tz))
];
