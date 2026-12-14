import { hasHiddenCharacters, isCalendarDate } from "./validation.js";

export function normalizePlaceName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.normalize("NFKC").trim();
  const length = Array.from(normalized).length;
  return length >= 1 && length <= 80 && !hasHiddenCharacters(normalized) ? normalized : undefined;
}

/*
 * День суммы — календарный день телефона. Будущее не принимаем, но «сегодня» у человека может уже наступить, пока у
 * сервера ещё вчера: граница — день там, где он наступает раньше всего (UTC+14). Прошлые дни принимаются: так демо
 * и импорт пишут историю; в интерфейсе прошлые суммы не вносят.
 */
export function isPlaceDay(value: unknown, now = new Date()): value is string {
  return isCalendarDate(value) && value <= new Date(now.getTime() + 14 * 3_600_000).toISOString().slice(0, 10);
}
