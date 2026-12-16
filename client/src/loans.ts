import { DEBT_CATEGORY } from '../../server/src/shared/debts'
import type { Expense, WorkspaceBootstrap } from './types'

export function isLoan(record: Expense) {
  return record.categoryId === DEBT_CATEGORY.id && !record.deletedAt && !record.voidedAt
}

export type Loan = { key: string; record: Expense; borrowed: boolean }

export function loansOf({ expenses, incomes = [] }: Pick<WorkspaceBootstrap, 'expenses' | 'incomes'>) {
  const open: Loan[] = []
  const returned: Loan[] = []
  const lent = new Map<string, number>()
  const borrowed = new Map<string, number>()
  // Идентификатор уникален внутри вида записи. Суммы разных сторон не пересекаются.
  function collect(records: Expense[], taken: boolean) {
    const group = taken ? borrowed : lent
    for (const record of records) {
      if (!isLoan(record)) continue
      const loan = { key: (taken ? 'income:' : 'expense:') + record.id, borrowed: taken, record }
      if (record.returnedOn) returned.push(loan)
      else {
        open.push(loan)
        group.set(record.currency, (group.get(record.currency) ?? 0) + record.amountMinor)
      }
    }
  }
  collect(expenses, false)
  collect(incomes, true)
  const newest = (a: Loan, b: Loan) => b.record.occurredAt.localeCompare(a.record.occurredAt)
    || b.record.createdAt.localeCompare(a.record.createdAt) || a.key.localeCompare(b.key)
  return { open: open.sort(newest), returned: returned.sort(newest), lent, borrowed }
}
