export function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export function isCurrency(value: unknown): value is string {
  if (typeof value !== "string" || !/^[A-Z]{3}$/.test(value)) return false;
  try { return Intl.supportedValuesOf("currency").includes(value); } catch { return true; }
}

export const PLACE_COINS = ["BTC", "ETH", "USDT", "USDC", "SOL"];

export function normalizePlaceCurrency(value: unknown): string | undefined {
  const code = typeof value === "string" ? value.trim().toUpperCase() : "";
  return PLACE_COINS.includes(code) || isCurrency(code) ? code : undefined;
}

export function placeScale(currency: string) {
  return PLACE_COINS.includes(currency) ? 8 : minorDigits(currency);
}

export function normalizeCurrencyCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const code = value.trim().toUpperCase();
  return isCurrency(code) ? code : undefined;
}

const TIMESTAMP = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/;
/* Поддерживаемые моменты — с 1970 по 9999 год по UTC: в этих границах сохранённый момент снова проходит проверку. */
const FIRST_MOMENT = Date.UTC(1970, 0, 1);
const LAST_MOMENT = Date.UTC(10_000, 0, 1) - 1;

/*
 * Момент времени — строго ISO 8601 в профиле RFC 3339: дата, время с секундами, `Z` или смещение. Date.parse
 * для этого не годится: «2026-11-31T10:00:00Z» он молча превращает в 1 декабря, а «0» считает 2000 годом.
 * Все, кто пишет записи (клиент, очередь карт, Bybit, выписка Т-Банка), шлют вывод toISOString.
 * Запись хранит момент по UTC, поэтому границы проверяются после перевода: «9999-12-31T23:30:00-01:00» — уже
 * 10000 год, а «0100-01-01T00:00:00+01:00» — 99-й, и такую запись нельзя было бы ни поправить, ни найти по курсору.
 */
export function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = TIMESTAMP.exec(value);
  if (!match || !isCalendarDate(match[1])) return false;
  const [hour, minute, second, offsetHour, offsetMinute] = match.slice(2).map((part) => Number(part ?? 0));
  if (hour! > 23 || minute! > 59 || second! > 59 || offsetHour! > 23 || offsetMinute! > 59) return false;
  const moment = Date.parse(value);
  return moment >= FIRST_MOMENT && moment <= LAST_MOMENT;
}

/**
 * Validates a calendar date without accepting JavaScript's overflow dates
 * (for example, 2026-02-30 becoming a date in March).
 */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year
    && parsed.getUTCMonth() === month - 1
    && parsed.getUTCDate() === day;
}

export function minorDigits(currency: string): number {
  return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
}

/*
 * Невидимые и управляющие символы в именах запрещены: ими прячут текст и подделывают одинаковые на вид имена.
 * Исключение — внутри эмодзи: соединитель U+200D склеивает 🧑‍🍳 из двух картинок, а теговые символы собирают флаги
 * вроде 🏴󠁧󠁢󠁳󠁣󠁴󠁿. Поэтому эмодзи из списка Unicode (RGI) сначала вырезаются, а проверяется остаток.
 * Флаг `v` задан строкой: литерал с ним TypeScript пропускает только для ES2024.
 */
const RGI_EMOJI = new RegExp("\\p{RGI_Emoji}", "gv");
const SINGLE_EMOJI = new RegExp("^\\p{RGI_Emoji}$", "v");
const HIDDEN_CHARACTERS = /[\p{Cc}\p{Cf}]/u;

export function hasHiddenCharacters(name: string): boolean {
  return HIDDEN_CHARACTERS.test(name.replace(RGI_EMOJI, ""));
}

/** Значок — ровно один эмодзи. Сердце с клавиатуры Mac приходит без U+FE0F и без него рисуется буквой: дописываем. */
export function normalizeEmoji(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const emoji = value.trim();
  if (SINGLE_EMOJI.test(emoji)) return emoji;
  return SINGLE_EMOJI.test(`${emoji}️`) ? `${emoji}️` : undefined;
}

/*
 * Повторённый параметр запроса Fastify собирает в массив, а маршруты ждут строку. Ответ — текст ошибки, а не имя
 * параметра: имя бывает и пустым, и проверка `if (имя)` такой повтор пропустила бы.
 */
export function repeatedQueryError(query: unknown): string | undefined {
  if (!query || typeof query !== "object") return undefined;
  const repeated = Object.entries(query).find(([, value]) => typeof value !== "string");
  return repeated ? `Query parameter "${repeated[0]}" must be given once` : undefined;
}

export function jsonError(code: string, message: string, details?: unknown) {
  return { error: { code, message, ...(details === undefined ? {} : { details }) } };
}
