export type Goal = {
  plans: { fromMonth: string; amountMinor: number | null; currency: string }[]
  /** В кэше до «По месяцам» есть только общая сумма. */
  months?: { month: string; amountMinor: number; currency: string }[]
}

export function leftFor({ incomeMinor, expenseMinor }: { incomeMinor: number; expenseMinor: number }) {
  return incomeMinor - expenseMinor
}

export function goalEntry(goal: Goal | undefined, month: string, sharedOnly = false) {
  const own = !sharedOnly && goal?.months?.find((item) => item.month === month)
  if (own) return own
  let plan
  for (const row of goal?.plans ?? []) {
    if (row.fromMonth <= month && (!plan || row.fromMonth > plan.fromMonth)) plan = row
  }
  return plan
}
