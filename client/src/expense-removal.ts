import { WorkspaceApiError, changeStillQueued, submitExpenseOperation, submitExpenseOperations, undoExpenseDeletion, undoExpenseDeletions } from './workspace-api'
import type { UndoDeletion } from './workspace-api'
import type { Expense } from './types'
import type { Notify } from './ui'

/*
 * Удаление расходов с «Вернуть» — одно на «Расход» и «Историю». Удаление ложится в очередь телефона сразу, поэтому
 * «Вернуть» предлагается в тот же миг, а что отправить на сервер, решается по ответу на удаление (undoExpenseDeletion).
 * Ответ сервера уточняет только ту версию записи, которую поставило это действие: запись, которую тем временем вернули
 * или изменили, он не трогает.
 */

export type ExpenseActions = {
  userId: string
  workspaceId: string
  /** Меняет записи пространства (bootstrap.expenses). */
  update: (change: (expenses: Expense[]) => Expense[]) => void
  /** Всё, что говорит одно удаление, идёт от его имени (owner): поздний ответ о нём не стирает «Вернуть» следующего. */
  notify: Notify
  refreshPending: () => void
}

const errorText = (error: unknown, fallback: string) => error instanceof WorkspaceApiError ? error.message : fallback

const replace = (expenses: Expense[], match: (item: Expense) => boolean, next: (item: Expense) => Expense) => expenses.map((item) => match(item) ? next(item) : item)

const DELETE_CONFLICT = 'Удаление конфликтует с сервером. Откройте «Не отправлено» вверху.'
const RESTORE_CONFLICT = 'Возврат конфликтует с сервером. Откройте «Не отправлено» вверху.'

export type RemoveOptions = {
  /** Сервер отказал удалять: запись снова на месте. */
  onRefused?: () => void
  /** Нажали «Вернуть». */
  onUndo?: () => void
  /** После возврата сказать «Расход возвращён»: там, где саму запись не видно. */
  announceUndo?: boolean
}

export function removeExpense(actions: ExpenseActions, target: Expense, options: RemoveOptions = {}) {
  const { userId, workspaceId, update, notify, refreshPending } = actions
  const deletedAt = new Date().toISOString()
  const operationId = crypto.randomUUID()
  const isRemoved = (item: Expense) => item.id === target.id && item.version === target.version && item.deletedAt === deletedAt
  const owner = {}
  const say = (text: string, urgent = false) => notify(text, undefined, urgent, owner)
  let undone = false
  update((expenses) => replace(expenses, (item) => item.id === target.id, (item) => ({ ...item, deletedAt, pending: !navigator.onLine })))
  const sent = submitExpenseOperation(userId, workspaceId, 'deleteExpense', target, operationId)
  notify('Расход удалён', { label: 'Вернуть', run: () => {
    if (undone) return
    undone = true
    options.onUndo?.()
    // Запись возвращается сразу, как и удалялась; если сервер возврат не примет, об этом скажет следующее уведомление.
    if (options.announceUndo) say('Расход возвращён')
    const updatedAt = new Date().toISOString()
    const undo = undoExpenseDeletion(userId, workspaceId, sent, operationId, target, updatedAt).then((outcome) => [outcome])
    void restoreShown(actions, [target], deletedAt, updatedAt, undo, owner).then((outcomes) => {
      const outcome = outcomes?.[0]
      if (outcome && 'result' in outcome && outcome.result?.status === 'conflict') say(RESTORE_CONFLICT)
    })
  } }, false, owner)
  void sent.then((result) => {
    update((expenses) => replace(expenses, isRemoved, () => result?.expense ?? { ...target, deletedAt, version: target.version + 1, pending: true }))
    if (result?.status === 'conflict' && !undone) say(DELETE_CONFLICT)
    refreshPending()
  }, (error: unknown) => {
    const queued = changeStillQueued(error)
    update((expenses) => replace(expenses, isRemoved, (item) => queued ? { ...item, pending: true } : target))
    if (!undone) {
      if (!queued) options.onRefused?.()
      say(errorText(error, 'Не удалось удалить расход'), true)
    }
    refreshPending()
  })
}

export function removeExpenses(actions: ExpenseActions, targets: Expense[], options: { onFailed?: (ids: Set<string>) => void; onUndo?: () => void } = {}) {
  const { userId, workspaceId, update, notify, refreshPending } = actions
  const deletedAt = new Date().toISOString()
  const originals = new Map(targets.map((expense) => [expense.id, expense]))
  const isRemoved = (item: Expense) => item.deletedAt === deletedAt && originals.get(item.id)?.version === item.version
  const owner = {}
  const say = (text: string, urgent = false) => notify(text, undefined, urgent, owner)
  let undone = false
  update((expenses) => replace(expenses, (item) => originals.has(item.id), (item) => ({ ...item, deletedAt, pending: !navigator.onLine })))
  const sent = submitExpenseOperations(userId, workspaceId, 'deleteExpense', targets)
  const undo = { label: 'Вернуть', run: () => {
    if (undone) return
    undone = true
    options.onUndo?.()
    const updatedAt = new Date().toISOString()
    void restoreShown(actions, targets, deletedAt, updatedAt, undoExpenseDeletions(userId, workspaceId, sent, targets, updatedAt), owner).then((outcomes) => {
      if (!outcomes) return
      const results = outcomes.flatMap((outcome) => 'result' in outcome ? [outcome.result] : [])
      const failed = results.filter((result) => result?.status === 'error').length
      if (failed) say(`Не удалось вернуть: ${failed}`, true)
      else if (results.some((result) => result?.status === 'conflict')) say(RESTORE_CONFLICT)
    })
  } }
  notify(`Удалено расходов: ${targets.length}`, undo, false, owner)
  void sent.then((results) => {
    const failed = new Set<string>()
    const stored = new Map<string, Expense>()
    results.forEach((result, index) => {
      const target = targets[index]!
      if (result?.status === 'error') failed.add(target.id)
      else stored.set(target.id, result?.expense ?? { ...target, deletedAt, version: target.version + 1, pending: true })
    })
    update((expenses) => replace(expenses, isRemoved, (item) => failed.has(item.id) ? originals.get(item.id)! : stored.get(item.id) ?? item))
    if (failed.size && !undone) {
      options.onFailed?.(failed)
      // Удалённые остаются удалёнными, и вернуть их можно так же, как до ответа.
      notify(`Удалено: ${targets.length - failed.size}. Не удалось: ${failed.size}`, targets.length > failed.size ? undo : undefined, true, owner)
    }
    refreshPending()
  }, (error: unknown) => {
    const queued = changeStillQueued(error)
    update((expenses) => replace(expenses, isRemoved, (item) => queued ? { ...item, pending: true } : originals.get(item.id)!))
    if (!undone) {
      if (!queued) options.onFailed?.(new Set(originals.keys()))
      say(errorText(error, 'Не удалось удалить выбранные расходы'), true)
    }
    refreshPending()
  })
}

// «Вернуть»: записи встают на место сразу, а версия с сервера (или отказ) приходит, когда решится, что отправлять.
// Отказанный возврат оставляет запись удалённой; возврат, который ждёт связи, — возвращённой. null — возврат не удалось
// даже поставить в очередь, об этом уже сказано.
async function restoreShown(actions: ExpenseActions, targets: Expense[], deletedAt: string, updatedAt: string, undo: Promise<UndoDeletion[]>, owner: object): Promise<UndoDeletion[] | null> {
  const { update, notify, refreshPending } = actions
  const originals = new Map(targets.map((expense) => [expense.id, expense]))
  const isShown = (item: Expense) => originals.has(item.id) && item.updatedAt === updatedAt && !item.deletedAt
  const deleted = (original: Expense): Expense => ({ ...original, deletedAt, version: original.version + 1 })
  const revived = (original: Expense, pending: boolean): Expense => ({ ...original, deletedAt: null, version: original.version + 2, updatedAt, pending: !navigator.onLine || pending })
  update((expenses) => {
    const present = new Set(expenses.filter((item) => originals.has(item.id)).map((item) => item.id))
    // Запись могла выпасть из списка (снимок с сервера без удалённых) — возвращается всё равно.
    const missing = targets.filter((original) => !present.has(original.id)).map((original) => revived(original, true))
    return [...missing, ...replace(expenses, (item) => originals.has(item.id), (item) => revived(originals.get(item.id)!, Boolean(item.pending)))]
  })
  let outcomes: UndoDeletion[]
  try { outcomes = await undo }
  catch (error) {
    const queued = changeStillQueued(error)
    update((expenses) => replace(expenses, isShown, (item) => queued ? { ...item, pending: true } : deleted(originals.get(item.id)!)))
    notify(errorText(error, targets.length > 1 ? 'Не удалось вернуть расходы' : 'Не удалось вернуть расход'), undefined, true, owner)
    refreshPending()
    return null
  }
  const shown = new Map(targets.map((original, index) => {
    const outcome = outcomes[index]!
    if ('kept' in outcome) return [original.id, outcome.kept]
    const { restored, result } = outcome
    if (result?.status === 'error') return [original.id, deleted(original)]
    return [original.id, result?.expense ?? { ...restored, pending: result?.status !== 'applied' && result?.status !== 'unchanged' }]
  }))
  update((expenses) => replace(expenses, isShown, (item) => shown.get(item.id) ?? item))
  refreshPending()
  return outcomes
}
