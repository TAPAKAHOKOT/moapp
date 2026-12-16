import { DEBT_CATEGORY } from "../shared/debts.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { DEFAULT_TIME_ZONE, isTimeZone, localDateKey } from "../calendar.js";
import { scaled } from "../positions.js";
import { isCalendarDate, isCurrency, minorDigits } from "../validation.js";
import { injectWorkspace } from "../workspace-injection.js";
import { allowsWorkspace, type WorkspaceGrant } from "../oauth-connections.js";
import { getWorkspaceSummary } from "../workspaces.js";

export const tz = z.string().refine(isTimeZone, "Use an IANA time zone.").default(DEFAULT_TIME_ZONE);
export const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isCalendarDate, "Use a real YYYY-MM-DD date.");
export const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
export const currency = z.string().regex(/^[A-Z]{3}$/).refine(isCurrency, "Use an ISO 4217 currency.");
export const decimal = z.string().max(32).regex(/^\d+([.,]\d+)?$/).describe("Decimal string in the record's currency.");
export const uuid = z.uuid();
export const id = uuid.optional().describe("Provide a UUID and reuse it for retries.");
// Path segments include built-in IDs such as products and side-job. No URL syntax.
export const key = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
export const recordCategory = z.union([key, z.literal(DEBT_CATEGORY.id)])
  .describe("Use builtin:debt for Займ. Each loan is independent and excluded from spending and income.");
export const version = z.number().int().positive().describe("Current version from the record. Re-read on conflict.");
export const limit = z.number().int().min(1).max(200).default(100);
export const today = (zone: string) => localDateKey(new Date(), zone);

export class ToolError extends Error {
  constructor(message: string, readonly details?: Record<string, unknown>) { super(message); }
}

export function toMinor(amount: string, code: string, scale = minorDigits(code)) {
  const result = scaled(amount, scale);
  if (result === null) throw new ToolError(`Use a smaller amount with at most ${scale} decimal places for ${code}.`);
  return result;
}

export function decimalString(minor: number | bigint, scale: number) {
  const signed = String(BigInt(minor));
  const digits = signed.replace(/^-/, "").padStart(scale + 1, "0");
  return (signed.startsWith("-") ? "-" : "") + (scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}` : digits);
}

export function money(minor: number | bigint, currency: string, scale = minorDigits(currency)) {
  const amountMinor = Number.isSafeInteger(Number(minor)) ? Number(minor) : String(minor);
  return { currency, amountMinor, amount: decimalString(minor, scale) };
}

export function rounded(major: number, code: string) {
  return money(Math.round(major * 10 ** minorDigits(code)), code);
}

// Дата ввода — местный полдень, устойчивый при повторе с тем же id и при переводе часов.
export function localNoon(day: string, zone: string) {
  const noon = Date.parse(`${day}T12:00:00Z`);
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit"
  });
  let time = noon;
  for (let i = 0; i < 3; i++) {
    const p = Object.fromEntries(formatter.formatToParts(time).map(({ type, value }) => [type, value]));
    const local = Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);
    if (local === noon) return new Date(time).toISOString();
    time += noon - local;
  }
  throw new ToolError("This calendar date is unavailable in the selected time zone.");
}

export type McpPrincipal = { userId: string; grant: WorkspaceGrant };
export type Data = Record<string, unknown>;

// Сохраняем поля REST, в том числе version и признаки неполного расчёта.
export function present(record: Data, zone: string, fallback?: string): Data {
  const code = typeof record.currency === "string" ? record.currency : fallback;
  const result: Data = {};
  for (const [field, value] of Object.entries(record)) {
    const child = (v: unknown): unknown => v && typeof v === "object" ? present(v as Data, zone, code) : v;
    result[field] = Array.isArray(value) ? value.map(child) : child(value);
    if (field === "occurredAt" && typeof value === "string") result.date = localDateKey(value, zone);
    if (typeof value !== "number") continue;
    if (field === "priceE4") result.price = decimalString(value, 4);
    if (field === "sharesE6") result.shares = decimalString(value, 6);
    if (field.endsWith("Minor") && code) {
      const scale = typeof record.scale === "number" ? record.scale : minorDigits(code);
      result[field.slice(0, -5)] = decimalString(value, scale);
    }
  }
  if (record.categoryId === DEBT_CATEGORY.id) result.category = DEBT_CATEGORY.name;
  return result;
}

type Access = "read" | "write" | "destructive";
type Method = Parameters<typeof injectWorkspace>[2];
export type Context = {
  app: FastifyInstance;
  workspace: { id: string; name: string; currency: string };
  api: (method: Method, path: string, body?: object, query?: Record<string, string>) => Promise<Data>;
};

export function requestError(error: { code: string; message: string }, current?: Data): never {
  const conflict = error.code === "VERSION_CONFLICT" ? " Read the latest version and check with the user before retrying." : "";
  throw new ToolError(`${error.code}: ${error.message}${conflict}`, { code: error.code, ...(current && { current }) });
}

export function tool<T extends z.ZodRawShape>(name: string, access: Access, description: string, shape: T,
  handle: (context: Context, args: z.output<z.ZodObject<T>>) => Data | Promise<Data>,
  legacyOutput?: z.ZodObject) {
  const schema = legacyOutput ? z.object(shape).strip() : z.strictObject(shape);
  const input = schema.extend({ workspaceId: uuid.describe("Workspace ID from list_workspaces") });
  return {
    name, access, description, inputSchema: z.toJSONSchema(input, { io: "input", ...(legacyOutput && { target: "draft-7" }) }),
    outputSchema: legacyOutput && z.toJSONSchema(legacyOutput, { io: "output", target: "draft-7" }),
    async call(app: FastifyInstance, { userId, grant }: McpPrincipal, args: Data) {
      const { workspaceId, ...fields } = args;
      if (typeof workspaceId !== "string" || !uuid.safeParse(workspaceId).success) throw new ToolError("Use a workspaceId from list_workspaces.");
      const requireWorkspace = () => {
        const workspace = getWorkspaceSummary(app.db, workspaceId, userId);
        if (!workspace || !allowsWorkspace(grant, workspace)) throw new ToolError("Workspace not found.");
        return workspace;
      };
      const workspace = requireWorkspace();
      const parsed = schema.safeParse(fields);
      if (!parsed.success) {
        const issue = parsed.error.issues[0]!;
        throw new ToolError(`Invalid ${issue.path.join(".") || "arguments"}: ${issue.message}`);
      }
      const api: Context["api"] = async (method, path, body, query) => {
        if (method !== "GET" && access === "read") throw new ToolError("This tool is read-only.");
        const response = await injectWorkspace(app, { userId, workspaceId: workspace.id }, method, path, body, query);
        if (response.statusCode >= 500) throw new ToolError("The service is unavailable. Try again later.");
        if (response.statusCode >= 400) {
          const { error } = response.json();
          if (error?.code === "WORKSPACE_NOT_FOUND") throw new ToolError("Workspace not found.");
          if (error?.code && error.code !== "REQUEST_ERROR") requestError(error, error.details?.current);
          throw new ToolError("Check the request fields and try again.");
        }
        return response.json();
      };
      const { id, name, currency } = workspace;
      const response = await handle({ app, workspace: { id, name, currency }, api }, parsed.data);
      // Во время ожидания курсов или котировки участник мог выйти из пространства.
      requireWorkspace();
      return response;
    }
  };
}
