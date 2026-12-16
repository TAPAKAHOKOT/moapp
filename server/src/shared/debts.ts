// Служебный ключ общий для раскладок, API и ChatGPT. В SQLite у займа
// category_id пустой, чтобы внешние ключи обычных категорий продолжали работать.
export const DEBT_CATEGORY = { id: 'builtin:debt', name: 'Займ', emoji: '⇄', color: null } as const

// Отметка возврата не превращает займ в трату или доход.
export function countsInTotals<T extends { categoryId?: string | null }>(item: T): item is T & { categoryId?: string } {
  return item.categoryId !== null && item.categoryId !== DEBT_CATEGORY.id
}
