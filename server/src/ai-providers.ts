import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

/*
 * Провайдеры ИИ: два формата запроса — «как Claude» (Messages API) и «как OpenAI» (Responses API), у обоих
 * с поиском в интернете на стороне провайдера. Запросы идут обычным fetch: адрес и ключ у каждого свои,
 * поэтому SDK одного поставщика здесь не подходит.
 */
export type AiFormat = "anthropic" | "openai";
export type AiKind = "claude" | "openai" | "deepseek" | "custom";
/** То, что остаётся в настройках, пока запрос снова не пройдёт. */
export type AiProblem = "no-money" | "bad-key" | "broken";

export type AiPreset = { kind: Exclude<AiKind, "custom">; label: string; format: AiFormat; baseUrl: string; models: string[] };

/* В списке только модели, у которых поиск подтверждён документацией провайдера. Первая — по умолчанию. */
export const AI_PRESETS: readonly AiPreset[] = [
  { kind: "claude", label: "Claude", format: "anthropic", baseUrl: "https://api.anthropic.com", models: ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"] },
  { kind: "openai", label: "OpenAI", format: "openai", baseUrl: "https://api.openai.com/v1", models: ["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol"] },
  { kind: "deepseek", label: "DeepSeek", format: "anthropic", baseUrl: "https://api.deepseek.com/anthropic", models: ["deepseek-flash"] }
];

export type AiTarget = { kind: AiKind; format: AiFormat; baseUrl: string; model: string; apiKey: string };
export type AiReply = { text: string; searched: boolean; sources: string[] };

export class AiError extends Error {
  constructor(readonly reason: AiProblem | "unavailable", message: string) { super(message); }
}

export type FetchLike = typeof fetch;
export type ResolveHost = (host: string) => Promise<string[]>;
export const resolveHost: ResolveHost = async (host) => (await dnsLookup(host, { all: true })).map((item) => item.address);

const PRIVATE = new BlockList();
for (const [network, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]] as const) PRIVATE.addSubnet(network, prefix, "ipv4");
/* Всё IPv6 вне глобальных unicast-адресов 2000::/3 внутреннее или служебное; 6to4 и Teredo могут вести внутрь. */
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet("2000::", 3, "ipv6");
PRIVATE.addSubnet("2002::", 16, "ipv6");
PRIVATE.addSubnet("2001::", 32, "ipv6");

function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !PRIVATE.check(address, "ipv4");
  return family === 6 && GLOBAL_V6.check(address, "ipv6") && !PRIVATE.check(address, "ipv6");
}

/*
 * Свой адрес вписывает участник, а ходит по нему сервер: пускаем только внешние HTTPS-адреса, чтобы запросом
 * нельзя было дотянуться до соседей сервера. Перенаправления тоже запрещены (см. send).
 */
export async function checkBaseUrl(value: string, resolve: ResolveHost): Promise<string | null> {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!isIP(host) && (!host.includes(".") || /\.(local|localhost|internal|lan|home|arpa)$/i.test(host))) return null;
  let addresses: string[];
  try { addresses = isIP(host) ? [host] : await resolve(host); } catch { return null; }
  if (!addresses.length || !addresses.every(isPublicAddress)) return null;
  return url.href.replace(/\/+$/, "");
}

type Json = Record<string, unknown>;
const object = (value: unknown): Json => value !== null && typeof value === "object" ? value as Json : {};
const list = (value: unknown): Json[] => Array.isArray(value) ? value.map(object) : [];

function failure(status: number, payload: unknown): AiError {
  const error = object(object(payload).error);
  const detail = typeof error.message === "string" ? error.message.slice(0, 200) : `HTTP ${status}`;
  const codes = `${String(error.type ?? "")} ${String(error.code ?? "")} ${String(object(error.details).error_code ?? "")}`;
  const noMoney = status === 402
    || /insufficient_quota|credit_balance_exhausted|billing_error|spend_limit/i.test(codes)
    || /credit balance|insufficient (balance|funds|quota)/i.test(detail);
  if (noMoney) return new AiError("no-money", detail);
  if (status === 401 || status === 403) return new AiError("bad-key", detail);
  if (status === 404) return new AiError("broken", detail);
  return new AiError("unavailable", detail);
}

async function send(fetchImpl: FetchLike, url: string, headers: Record<string, string>, body: Json, signal: AbortSignal): Promise<Json> {
  let response: Response;
  let payload: unknown;
  try {
    response = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), redirect: "error", signal });
    payload = await response.json().catch(() => null);
  } catch (error) {
    throw new AiError("unavailable", error instanceof Error && error.name === "TimeoutError" ? "No answer in time" : "Connection failed");
  }
  if (!response.ok) throw failure(response.status, payload);
  if (payload === null) throw new AiError("unavailable", "Unreadable response");
  return object(payload);
}

async function askAnthropic(fetchImpl: FetchLike, target: AiTarget, system: string, prompt: string, signal: AbortSignal): Promise<AiReply> {
  const search = target.kind === "deepseek"
    ? { type: "deepseek_web_search", name: "deepseek_web_search" }
    : { type: "web_search_20250305", name: "web_search", max_uses: 4 };
  const messages: Json[] = [{ role: "user", content: prompt }];
  const found: string[] = [];
  let searched = false;
  /* Долгий поиск провайдер может поставить на паузу: тот же ход продолжают, отдав его ответ обратно. */
  for (let turn = 0; turn < 3; turn += 1) {
    const payload = await send(fetchImpl, `${target.baseUrl}/v1/messages`,
      { "x-api-key": target.apiKey, "anthropic-version": "2023-06-01" },
      {
        model: target.model, max_tokens: 4000, system, messages, tools: [search],
        ...(target.kind === "claude" ? { output_config: { effort: "low" } } : {}),
        ...(target.kind === "deepseek" ? { thinking: { type: "disabled" } } : {})
      }, signal);
    const content = list(payload.content);
    for (const block of content) {
      if (block.type !== "web_search_tool_result" || !Array.isArray(block.content)) continue;
      const results = list(block.content);
      if (results.some((item) => item.type === "web_search_tool_result_error")) continue;
      searched = true;
      for (const item of results) if (typeof item.url === "string") found.push(item.url);
    }
    if (payload.stop_reason === "pause_turn") {
      messages.push({ role: "assistant", content: payload.content });
      continue;
    }
    if (payload.stop_reason === "refusal") throw new AiError("unavailable", "The model refused to answer");
    /* Ответ — текст после последнего поиска; реплики «сейчас поищу» до него не нужны. */
    const lastTool = content.map((block) => String(block.type).includes("tool")).lastIndexOf(true);
    const text = content.slice(lastTool + 1).filter((block) => block.type === "text").map((block) => String(block.text ?? "")).join("").trim();
    if (!text) throw new AiError("unavailable", "Empty answer");
    return { text, searched, sources: found };
  }
  throw new AiError("unavailable", "The search did not finish");
}

async function askOpenAi(fetchImpl: FetchLike, target: AiTarget, system: string, prompt: string, signal: AbortSignal): Promise<AiReply> {
  const payload = await send(fetchImpl, `${target.baseUrl}/responses`, { authorization: `Bearer ${target.apiKey}` }, {
    model: target.model, instructions: system, input: prompt, tools: [{ type: "web_search" }], tool_choice: "required",
    ...(target.kind === "openai" ? { include: ["web_search_call.action.sources"], store: false } : {})
  }, signal);
  const output = list(payload.output);
  const searches = output.filter((item) => item.type === "web_search_call" && item.status !== "failed");
  const parts = output.filter((item) => item.type === "message").flatMap((item) => list(item.content)).filter((part) => part.type === "output_text");
  const text = parts.map((part) => String(part.text ?? "")).join("").trim();
  if (!text) throw new AiError("unavailable", "Empty answer");
  const urls = [...parts.flatMap((part) => list(part.annotations)), ...searches.flatMap((item) => list(object(item.action).sources))]
    .flatMap((item) => typeof item.url === "string" ? [item.url] : []);
  return { text, searched: searches.length > 0, sources: urls };
}

export function askProvider(fetchImpl: FetchLike, target: AiTarget, system: string, prompt: string, timeoutMs = 60_000): Promise<AiReply> {
  const signal = AbortSignal.timeout(timeoutMs);
  return (target.format === "openai" ? askOpenAi : askAnthropic)(fetchImpl, target, system, prompt, signal);
}
