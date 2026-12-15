import { z } from "zod";
import { bootstrapPlaces, coinStarts } from "../places.js";
import { bootstrapPositions } from "../positions.js";
import { convertMajor, ensureRates, requestRates, waitForRates } from "../rates.js";
import { leftFor, savingsForMonths } from "../shared/savings.js";
import { COIN_SCALE, moneyMonths, moneySummary, stocksOnDay } from "../shared/wallets.js";
import { dailyRates, walletRateDays } from "../tenant-domain.js";
import { isCurrency, minorDigits } from "../validation.js";
import {
  type Context, type Data, ToolError, currency, date, decimal, decimalString, id, money, present, rounded,
  toMinor, today, tool, tz, uuid, version
} from "./tools.js";

// Тот же набор данных, что у «Денег», с окном вокруг нужного дня. Не читаем настройки участника.
function walletData({ app, workspace }: Context, day: string, zone: string, series: boolean) {
  const { places, placeAmounts } = bootstrapPlaces(app, workspace.id, day, workspace.currency);
  const holdings = bootstrapPositions(app, workspace.id, day);
  const codes = new Set([workspace.currency, ...places.map((p) => p.currency),
    ...holdings.positionDays.map((p) => p.currency)]);
  const amounts = day === today(zone) ? placeAmounts : placeAmounts.filter((row) => row.day <= day);
  const days = new Set([day, ...(series ? walletRateDays(day, amounts, places.length > 0) : [])]);
  const coins = coinStarts(app, workspace.id, day);
  const from = [...days].sort()[0]!;
  const pending = codes.size > 1 && requestRates(app, from, day, coins);
  const rates = dailyRates(app, codes.add("RSD"), days, coins, day);
  return { places, placeAmounts: amounts, ...holdings, rates, ratesPending: pending, from };
}

function wallets(ctx: Context, day: string, zone: string) {
  const data = walletData(ctx, day, zone, false);
  const currency = ctx.workspace.currency;
  const summary = moneySummary({ ...data, amounts: data.placeAmounts, currency, today: day });
  return {
    day, ...rounded(summary.total, currency), missingRates: summary.missingRates, ratesPending: data.ratesPending,
    wallets: summary.rows.map(({ place, amount, value }) => {
      const shares = place.kind === "shares";
      const unit = shares ? currency : place.currency;
      const positions = shares ? stocksOnDay({ ...data, currency }, place.id, day, minorDigits(currency)).rows
        .map(({ position, current }) => ({ ...position, day: present(current, zone) })) : undefined;
      return {
        ...place, lastDay: amount?.day ?? null, scale: amount?.scale,
        ...(amount ? money(amount.amountMinor, unit, amount.scale) : { currency: unit, amountMinor: null, amount: null }),
        workspaceValue: value === null ? null : rounded(value, currency), positions
      };
    })
  };
}

async function moneyByMonth(ctx: Context, day: string, zone: string) {
  let data = walletData(ctx, day, zone, true);
  if (data.ratesPending) {
    await waitForRates(ctx.app, data.from, day);
    data = walletData(ctx, day, zone, true);
  }
  const { currency } = ctx.workspace;
  const { firstMonth, series, rateDay, missingRates = [] } = moneyMonths(data, currency, day);
  return {
    firstMonth, currency, rateDay, ratesPending: data.ratesPending, missingRates,
    series: data.ratesPending || missingRates.length ? null : series && {
      since: series.since, change: rounded(series.change, currency),
      points: series.points.map(({ day, total }) => ({ day, ...rounded(total, currency) }))
    }
  };
}

async function report({ api }: Context, path: string, query: Record<string, string>) {
  const first = await api("GET", path, undefined, query);
  return first.ratesPending ? api("GET", path, undefined, { ...query, afterRates: "1" }) : first;
}

const walletCurrency = z.string().regex(/^[A-Z0-9]+$/).max(32).describe("ISO currency or supported coin code.");
const name = z.string().min(1).max(160);
const day = date.optional().describe("Calendar day, defaults to today.");
const shares = decimal.describe("Number of shares, up to 6 decimal places.");
const price = decimal.describe("Unit price in the record's currency, up to 4 decimal places.");

export const walletTools = [
  tool("list_wallets", "read", "Read fiat, crypto and stock wallets on a day. Returns native and workspace values, share quantities, prices and MOEX links. Null values indicate unavailable amounts.",
    { day, tz }, (ctx, args) => wallets(ctx, args.day ?? today(args.tz), args.tz)),
  tool("get_analytics", "read", "Report expenses by category and tag, income, savings and monthly flows for an inclusive period. Savings exclude months without income. Wallet history uses the app's trailing year ending on to. Check missing currencies.",
    { from: date, to: date, tz }, async (ctx, args) => {
      const query = { ...args, currency: ctx.workspace.currency };
      const balance = await report(ctx, "analytics/balance", { ...query, sources: "6" });
      const spending = await report(ctx, "analytics", query);
      const { incomeMonths, ...totals } = balance;
      const months = balance.months as { month: string; incomeMinor: number; expenseMinor: number }[];
      const saved = savingsForMonths(months, new Set(incomeMonths as string[]));
      const byMonth = new Map(saved.months.map((item) => [item.month, item.leftMinor]));
      const flows = {
        ...totals, balanceMinor: leftFor({ incomeMinor: Number(balance.incomeMinor), expenseMinor: Number(balance.expenseMinor) }),
        savedMinor: saved.totalMinor,
        // У «Итога» полная разбивка, а у «Отложено» только месяцы с поступлениями.
        months: months.map((item) => ({ ...item, balanceMinor: leftFor(item), savedMinor: byMonth.get(item.month) ?? null })),
        savingsByMonth: saved.months.map(({ month, leftMinor }) => ({ month, savedMinor: leftMinor }))
      };
      return { spending: present(spending, args.tz), balance: present(flows, args.tz),
        moneyByMonth: await moneyByMonth(ctx, args.to, args.tz) };
    }),
  tool("convert_currency", "read", "Convert a decimal amount between fiat currencies at the app's rate for a date.",
    { amount: decimal, from: currency, to: currency, date: date.optional(), tz }, async ({ app }, args) => {
      const day = args.date ?? today(args.tz);
      const source = money(toMinor(args.amount, args.from), args.from);
      await ensureRates(app, day, day);
      const result = convertMajor(app, Number(source.amount), args.from, args.to, day);
      if (!result) throw new ToolError("No exchange rate is available for these currencies.");
      return { date: day, source, rateDate: result.rateDate, ...rounded(result.amount, args.to) };
    }),
  tool("create_wallet", "write", "Create a sum wallet with amount and currency (fiat or coin). For shares omit both and add positions afterwards.",
    { id, name, kind: z.enum(["sum", "shares"]).default("sum"), currency: walletCurrency.optional(), amount: decimal.optional(), day, tz },
    async ({ api, workspace }, { currency, amount, ...fields }) => {
      if (fields.kind === "shares") {
        if (amount !== undefined || currency !== undefined) throw new ToolError("Omit amount and currency for a shares wallet.");
        return present(await api("POST", "places", fields), fields.tz, workspace.currency);
      }
      if (!currency || amount === undefined) throw new ToolError("Provide the amount and wallet currency.");
      const amountMinor = toMinor(amount, currency, isCurrency(currency) ? minorDigits(currency) : COIN_SCALE);
      return present(await api("POST", "places", { ...fields, currency, amountMinor }), fields.tz, currency);
    }),
  tool("rename_wallet", "write", "Rename a wallet using its current version.", { id: uuid, version, name },
    ({ api }, { id, ...fields }) => api("PATCH", `places/${id}`, fields)),
  tool("set_wallet_amount", "write", "Set the entire wallet amount for a day in its native currency. Replaces any earlier entry for that day.",
    { id: uuid, day, amount: decimal, currency: walletCurrency, tz }, async ({ api, app, workspace }, args) => {
      const wallet = app.db.prepare(`SELECT p.currency,a.scale FROM places p JOIN place_amounts a
        ON a.workspace_id=p.workspace_id AND a.place_id=p.id WHERE p.workspace_id=? AND p.id=? AND p.archived_at IS NULL
        ORDER BY a.day DESC LIMIT 1`).get(workspace.id, args.id) as { currency: string; scale: number } | undefined;
      if (!wallet) throw new ToolError("Wallet not found.");
      if (wallet.currency !== args.currency) throw new ToolError(`Use the wallet currency ${wallet.currency}.`);
      const amountMinor = toMinor(args.amount, args.currency, wallet.scale);
      const saved = await api("PUT", `places/${args.id}/amounts/${args.day ?? today(args.tz)}`, { amountMinor });
      return present({ ...saved, currency: args.currency }, args.tz);
    }),
  tool("delete_wallet", "destructive", "Confirm before archiving a wallet for everyone.", { id: uuid },
    ({ api }, { id }) => api("DELETE", `places/${id}`, {})),
  tool("search_moex", "read", "Find MOEX shares and funds by name or ticker. Use the returned secid and board to link a position.",
    { q: z.string().min(2).max(80) }, ({ api }, query) => api("GET", "moex/search", undefined, query)),
  tool("create_position", "write", "Add a share or fund with a manual price to a shares wallet.",
    { walletId: uuid, id, name, shares, price, currency, day, tz }, async ({ api }, { walletId, ...fields }) =>
      present(await api("POST", `places/${walletId}/positions`, fields), fields.tz)),
  tool("update_position", "write", "Change shares or price for a day. Provide currency with a manual price. Linked positions take prices from MOEX.",
    { id: uuid, day, shares: shares.optional(), price: price.optional(), currency: currency.optional(), tz },
    async ({ api, app, workspace }, args) => {
      const day = args.day ?? today(args.tz);
      if (!args.shares && !args.price) throw new ToolError("Provide shares or a price.");
      if (!!args.price !== !!args.currency) throw new ToolError("Provide price and currency together.");
      const data = bootstrapPositions(app, workspace.id, day);
      const position = data.positions.find((p) => p.id === args.id);
      const last = data.positionDays.findLast((p) => p.positionId === args.id && p.day <= day);
      if (!position || !last) throw new ToolError("Position not found on this day.");
      if (args.currency && args.currency !== last.currency) throw new ToolError(`Use ${last.currency} for this price.`);
      return present(await api("PUT", `positions/${args.id}/days/${day}`, {
        shares: args.shares ?? decimalString(last.sharesE6, 6),
        price: args.price ?? (position.moex ? undefined : decimalString(last.priceE4, 4))
      }), args.tz);
    }),
  tool("link_position_moex", "write", "Link a position to a security from search_moex and use its exchange price.",
    { id: uuid, secid: z.string(), board: z.enum(["TQBR", "TQTF", "TQIF"]), tz }, async ({ api }, { id, ...fields }) =>
      present(await api("POST", `positions/${id}/moex`, fields), fields.tz)),
  tool("unlink_position_moex", "destructive", "Confirm before disconnecting a position from MOEX. Keep its last price.",
    { id: uuid, tz }, async ({ api }, args) => present(await api("DELETE", `positions/${args.id}/moex`, {}), args.tz)),
  tool("delete_position", "destructive", "Confirm before removing a stock or fund from a wallet today.",
    { id: uuid, tz }, ({ api }, { id, tz }) => api("DELETE", `positions/${id}`, { tz }))
];
