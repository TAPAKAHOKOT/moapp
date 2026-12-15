import type { Category, Expense, Income, IncomeCategory } from '../../types'
import { monthDateRange } from '../../utils'

// Сквозной пример из docs/goals-wallets/00-architecture.md. Суммы на входе в динарах, записи — в парах.
export const timeZone = 'Europe/Belgrade'
export const now = new Date('2027-02-15T09:40:00+01:00')
export const currency = 'RSD'
const start = '2026-02-01T09:00:00.000Z'
export const categories: Category[] = [
  { id: 'rent', name: 'Аренда', obligatory: true },
  { id: 'utilities', name: 'Коммуналка', obligatory: true },
  { id: 'phone', name: 'Связь', obligatory: true },
  { id: 'products', name: 'Продукты', obligatory: false },
].map((item, sortOrder) => ({
  ...item, placement: 'main', color: null, sortOrder, createdAt: start, updatedAt: start, archivedAt: null, version: 1,
}))

export const incomeCategories: IncomeCategory[] = ['Зарплата', 'Подработка'].map((name, sortOrder) => ({
  id: sortOrder ? 'freelance' : 'salary', name, color: null, sortOrder, createdAt: start, updatedAt: start, archivedAt: null, version: 1,
}))

export function record(date: string, categoryId: string, amount: number): Income {
  const occurredAt = `${date}T09:00:00.000Z`
  return { id: `${categoryId}-${date}`, categoryId, amountMinor: amount * 100, currency, occurredAt, createdAt: occurredAt, updatedAt: occurredAt, version: 1, note: null, deletedAt: null }
}

export const incomes: Income[] = []
export const expenses: Expense[] = []
const saved = [38, 41, 47, 30, 55, 12, 43, 46, 52, -8, 44, 21]
for (let index = 0; index <= saved.length; index++) {
  const month = monthDateRange('2026-02-01', index).from.slice(0, 7)
  incomes.push(record(`${month}-05`, 'salary', 210_000))
  expenses.push(record(`${month}-01`, 'rent', 50_000), record(`${month}-02`, 'utilities', 12_000), record(`${month}-03`, 'phone', 6_700))
  if (month === '2027-01') {
    incomes.push(record('2027-01-20', 'freelance', 35_000))
    // С 5 января по 1 февраля включительно — 140 000.
    expenses.push(record('2027-01-04', 'products', 18_300), record('2027-01-05', 'products', 137_000))
  } else if (month === '2027-02') {
    expenses.push(record('2027-02-01', 'products', 3_000), record('2027-02-07', 'products', 27_400), record('2027-02-14', 'products', 29_600))
  } else {
    expenses.push(record(`${month}-10`, 'products', 210_000 - 68_700 - saved[index]! * 1000))
  }
}

// Вариант для переменных счетов. Коммуналка за ноябрь, декабрь и январь — 12 000, 12 600 и 12 301.
// За февраль ещё не платили. До первой траты оценка равна 12 350,50.
export const variableUtilities = [
  ...expenses.filter((item) => item.categoryId !== 'utilities' || !item.occurredAt.startsWith('2027-02')),
  record('2026-12-04', 'utilities', 600), record('2027-01-04', 'utilities', 301),
]

export const goal = {
  plans: [{ fromMonth: '0000-01', amountMinor: 40_000_00, currency }],
  months: [
    { month: '2027-03', amountMinor: 60_000_00, currency },
    { month: '2027-06', amountMinor: 20_000_00, currency },
  ],
}

// «Деньги» до и после ввода цен 15 февраля. Штуки и цены — в точности как в bootstrap.
export const broker = {
  id: 'broker', name: 'Брокер', kind: 'shares' as const, currency, sortOrder: 3,
  createdAt: start, createdByUserId: null, archivedAt: null, version: 1,
}
export const brokerCash = [{ placeId: broker.id, day: '2027-02-12', amountMinor: 0, scale: 2 }]
export const positions = ['Акция A', 'Акция B', 'Фонд C'].map((name, index) => ({
  id: ['a', 'b', 'c'][index], placeId: broker.id, name, currency: 'RUB', sortOrder: index, version: 1,
  createdDay: '2027-02-12', createdAt: '2027-02-12T08:00:00.000Z', archivedAt: null, archivedDay: null,
}))
export const oldPrices = [
  { positionId: 'a', day: '2027-02-12', sharesE6: 100_000_000, priceE4: 18_020_000 },
  { positionId: 'b', day: '2027-02-12', sharesE6: 40_000_000, priceE4: 24_300_000 },
  { positionId: 'c', day: '2027-02-12', sharesE6: 1_900_000_000, priceE4: 270_000 },
]
export const newPrices = oldPrices.map((entry, index) => ({
  ...entry, day: '2027-02-15', priceE4: [18_400_000, 24_100_000, 271_000][index],
}))
