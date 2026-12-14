import { describe, expect, it } from 'vitest'
import { expectedIncomes, recurringIncomes } from './money-math'
import { currency, expenses, incomeCategories, incomes, now, record, timeZone } from './test/fixtures/february-2027'
import { fallbackBalance } from './balance'

const month = '2027-02'
const beforePay = new Date('2027-02-02T09:40:00+01:00')
const recorded = incomes.filter((item) => Date.parse(item.createdAt) <= beforePay.getTime())
const salary = { categoryId: 'salary', amountMinor: 210_000_00, currency, day: 5 }

describe('Ожидаемые доходы февраля', () => {
  it('2-го ждём зарплату, 15-го она уже записана, а повторение остаётся', () => {
    expect(expectedIncomes(month, beforePay, recorded, timeZone)).toEqual([salary])
    expect(expectedIncomes(month, now, incomes, timeZone)).toEqual([])
    expect(recurringIncomes(month, incomes, timeZone)).toEqual([salary])
    expect(incomeCategories.find((item) => item.id === salary.categoryId)?.name).toBe('Зарплата')
  })

  it('ждём и после 5-го, но только до конца месяца по местному времени', () => {
    expect(expectedIncomes(month, new Date('2027-02-07T10:00:00Z'), recorded, timeZone)).toEqual([salary])
    expect(expectedIncomes(month, new Date('2027-02-28T23:00:00Z'), recorded, timeZone)).toEqual([])
  })

  it.each(['2026-12', '2027-01'])('пропуск в %s прерывает повторение', (missing) => {
    const gap = recorded.map((item) => item.occurredAt.startsWith(missing) ? { ...item, deletedAt: now.toISOString() } : item)
    expect(expectedIncomes(month, beforePay, gap, timeZone)).toEqual([])
  })

  it('считает источники отдельно, берёт последнее поступление, ограничивает 31-е концом февраля', () => {
    const other = { ...record('2027-01-31', 'freelance', 400), currency: 'EUR' }
    const two = [other, ...recorded, record('2026-12-02', 'freelance', 500)]
    expect(expectedIncomes(month, now, two, timeZone)).toEqual([{ categoryId: 'freelance', amountMinor: 400_00, currency: 'EUR', day: 28 }, salary])
    expect(expectedIncomes(month, now, [...two, record('2027-02-02', 'freelance', 2)], timeZone)).toEqual([salary])
  })

  it('часть зарплаты или запись будущим числом заменяет ожидание, удалённая — нет', () => {
    const partial = record('2027-02-01', 'salary', 1)
    expect(expectedIncomes(month, beforePay, [...recorded, partial], timeZone)).toEqual([])
    expect(expectedIncomes(month, beforePay, incomes, timeZone)).toEqual([])
    expect(expectedIncomes(month, beforePay, [...recorded, { ...partial, deletedAt: beforePay.toISOString() }], timeZone)).toEqual([salary])
  })

  it('в записанном итоге января и февраля сходятся суммы примера', () => {
    const source = { incomes, expenses, incomeCategories, currencies: [], rates: { base: 'RSD' as const, date: '2027-02-15', ratesToRsd: { RSD: 1 } } }
    const balance = fallbackBalance(source, currency, { from: '2027-02-01', to: '2027-02-15', seriesFrom: '2026-02-01' }, timeZone)
    expect(balance.months.at(-2)).toMatchObject({ incomeMinor: 245_000_00, expenseMinor: 224_000_00 })
    expect(balance.incomeMinor - balance.expenseMinor).toBe(81_300_00)
    expect(balance.months.slice(0, -1).reduce((sum, item) => sum + item.incomeMinor - item.expenseMinor, 0)).toBe(421_000_00)
  })
})
