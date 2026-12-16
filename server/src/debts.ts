import { DEBT_CATEGORY } from "./shared/debts.js";
import { isCalendarDate } from "./validation.js";

export type LoanColumns = { category_id: string | null; returned_on: string | null };
export type RecordCategory = { categoryId: string; returnedOn?: string | null };

export function recordCategory(row: LoanColumns): RecordCategory {
  return row.category_id === null
    ? { categoryId: DEBT_CATEGORY.id, returnedOn: row.returned_on }
    : { categoryId: row.category_id };
}

export function categoryColumn(id: string) {
  return id === DEBT_CATEGORY.id ? null : id;
}

export function changeCategory(input: Partial<RecordCategory>, row: LoanColumns): RecordCategory {
  const categoryId = input.categoryId ?? row.category_id ?? DEBT_CATEGORY.id;
  // При выходе из «Займа» убираем дату. Прочие правки её сохраняют.
  const returnedOn = input.returnedOn === undefined && categoryId === DEBT_CATEGORY.id
    ? row.returned_on : input.returnedOn ?? null;
  return { categoryId, returnedOn };
}

export function validateCategory({ categoryId, returnedOn }: RecordCategory) {
  if (typeof categoryId !== "string" || !categoryId) return "categoryId is required";
  if (returnedOn != null && (categoryId !== DEBT_CATEGORY.id || !isCalendarDate(returnedOn))) {
    return "returnedOn must be a calendar date on a loan";
  }
}
