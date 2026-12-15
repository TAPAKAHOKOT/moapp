export function shiftDateKey(key: string, days: number) {
  const date = new Date(`${key}T12:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

export function monthDateRange(key: string, offset = 0) {
  const date = new Date(`${key}T12:00:00Z`)
  date.setUTCDate(1)
  date.setUTCMonth(date.getUTCMonth() + offset)
  const from = date.toISOString().slice(0, 10)
  date.setUTCMonth(date.getUTCMonth() + 1)
  return { from, to: shiftDateKey(date.toISOString().slice(0, 10), -1) }
}
