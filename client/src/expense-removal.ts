import { WorkspaceApiError, changeStillQueued, submitExpenseOperation, submitExpenseOperations, undoExpenseDeletion, undoExpenseDeletions, undoIncomeDeletion, undoIncomeDeletions } from './workspace-api'
import type { UndoDeletion } from './workspace-api'
import type { Expense, Income, RecordKind, SyncResult } from './types'
import type { Notify } from './ui'

/*
 * Удаление расходов и доходов с «Вернуть» — одно на «Расход» и «Историю». Удаление ложится в очередь телефона сразу,
 * поэтому «Вернуть» предлагается в тот же миг, а что отправить на сервер, решается по ответу на удаление
 * (undoExpenseDeletion). Ответ сервера уточняет только ту версию записи, которую поставило это действие: запись,
 * которую тем временем вернули или изменили, он не трогает. Доход удаляется так же, только своими словами и своей
 * операцией очереди.
 */

export type ExpenseActions<T extends Expense | Income = Expense> = {
  userId: string
  workspaceId: string
  /** Что удаляется: расходы (по умолчанию) или доходы. */
  kind?: RecordKind
  /** Меняет записи пространства (bootstrap.expenses или bootstrap.incomes). */
  update: (change: (records: T[]) => T[]) => void
  /** Всё, что говорит одно удаление, идёт от его имени (owner): поздний ответ о нём не стирает «Вернуть» следующего. */
  notify: Notify
  refreshPending: () => void
}

const errorText = (error: unknown, fallback: string) => error instanceof WorkspaceApiError ? error.message : fallback

const replace = <T extends Expense | Income>(records: T[], match: (item: T) => boolean, next: (item: T) => T) => records.map((item) => match(item) ? next(item) : item)

const WORDS = {
  expense: { removed: 'Расход удалён', returned: 'Расход возвращён', removedMany: 'Удалено расходов', failed: 'Не удалось удалить расход', failedMany: 'Не удалось удалить выбранные расходы', notReturned: 'Не удалось вернуть расход', notReturnedMany: 'Не удалось вернуть расходы' },
  income: { removed: 'Доход удалён', returned: 'Доход возвращён', removedMany: 'Удалено доходов', failed: 'Не удалось удалить доход', failedMany: 'Не удалось удалить выбранные доходы', notReturned: 'Не удалось вернуть доход', notReturnedMany: 'Не удалось вернуть доходы' },
}

// Запись, какой её вернул сервер: расход или доход — по тому, что удаляется.
const storedRecord = <T extends Expense | Income>(kind: RecordKind, result: SyncResult | null | undefined) => (kind === 'income' ? result?.income : result?.expense) as T | undefined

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

export function removeExpense<T extends Expense | Income>(actions: ExpenseActions<T>, target: T, options: RemoveOptions = {}) {
  const { userId, workspaceId, kind = 'expense', update, notify, refreshPending } = actions
  const words = WORDS[kind]
  const deletedAt = new Date().toISOString()
  const operationId = crypto.randomUUID()
  const isRemoved = (item: T) => item.id === target.id && item.version === target.version && item.deletedAt === deletedAt
  const owner = {}
  const say = (text: string, urgent = false) => notify(text, undefined, urgent, owner)
  let undone = false
  update((expenses) => replace(expenses, (item) => item.id === target.id, (item) => ({ ...item, deletedAt, pending: !navigator.onLine })))
  const sent = submitExpenseOperation(userId, workspaceId, kind === 'income' ? 'deleteIncome' : 'deleteExpense', target, operationId)
  notify(words.removed, { label: 'Вернуть', run: () => {
    if (undone) return
    undone = true
    options.onUndo?.()
    // Запись возвращается сразу, как и удалялась; если сервер возврат не примет, об этом скажет следующее уведомление.
    if (options.announceUndo) say(words.returned)
    const updatedAt = new Date().toISOString()
    const undoOne = (kind === 'income'
      ? undoIncomeDeletion(userId, workspaceId, sent, operationId, target as Income, updatedAt)
      : undoExpenseDeletion(userId, workspaceId, sent, operationId, target as Expense, updatedAt)) as Promise<UndoDeletion<T>>
    const undo = undoOne.then((outcome) => [outcome])
    void restoreShown(actions, [target], deletedAt, updatedAt, undo, owner).then((outcomes) => {
      const outcome = outcomes?.[0]
      if (outcome && 'result' in outcome && outcome.result?.status === 'conflict') say(RESTORE_CONFLICT)
    })
  } }, false, owner)
  void sent.then((result) => {
    update((records) => replace(records, isRemoved, () => storedRecord<T>(kind, result) ?? { ...target, deletedAt, version: target.version + 1, pending: true }))
    if (result?.status === 'conflict' && !undone) say(DELETE_CONFLICT)
    refreshPending()
  }, (error: unknown) => {
    const queued = changeStillQueued(error)
    update((records) => replace(records, isRemoved, (item) => queued ? { ...item, pending: true } : target))
    if (!undone) {
      if (!queued) options.onRefused?.()
      say(errorText(error, words.failed), true)
    }
    refreshPending()
  })
}

export function removeExpenses<T extends Expense | Income>(actions: ExpenseActions<T>, targets: T[], options: {
  onFailed?: (ids: Set<string>) => void
  onUndo?: () => void
  /** Для смешанного выбора в истории у обеих групп одно «Вернуть». */
  onRemoved?: (undo: () => void) => void
} = {}) {
  const { userId, workspaceId, kind = 'expense', update, notify, refreshPending } = actions
  const words = WORDS[kind]
  const deletedAt = new Date().toISOString()
  const originals = new Map(targets.map((record) => [record.id, record]))
  const isRemoved = (item: T) => item.deletedAt === deletedAt && originals.get(item.id)?.version === item.version
  const owner = {}
  const say = (text: string, urgent = false) => notify(text, undefined, urgent, owner)
  let undone = false
  update((records) => replace(records, (item) => originals.has(item.id), (item) => ({ ...item, deletedAt, pending: !navigator.onLine })))
  const sent = submitExpenseOperations(userId, workspaceId, kind === 'income' ? 'deleteIncome' : 'deleteExpense', targets)
  const undo = { label: 'Вернуть', run: () => {
    if (undone) return
    undone = true
    options.onUndo?.()
    const updatedAt = new Date().toISOString()
    const undoAll = (kind === 'income'
      ? undoIncomeDeletions(userId, workspaceId, sent, targets as Income[], updatedAt)
      : undoExpenseDeletions(userId, workspaceId, sent, targets as Expense[], updatedAt)) as Promise<UndoDeletion<T>[]>
    void restoreShown(actions, targets, deletedAt, updatedAt, undoAll, owner).then((outcomes) => {
      if (!outcomes) return
      const results = outcomes.flatMap((outcome) => 'result' in outcome ? [outcome.result] : [])
      const failed = results.filter((result) => result?.status === 'error').length
      if (failed) say(`Не удалось вернуть: ${failed}`, true)
      else if (results.some((result) => result?.status === 'conflict')) say(RESTORE_CONFLICT)
    })
  } }
  if (options.onRemoved) options.onRemoved(undo.run)
  else notify(`${words.removedMany}: ${targets.length}`, undo, false, owner)
  void sent.then((results) => {
    const failed = new Set<string>()
    const stored = new Map<string, T>()
    results.forEach((result, index) => {
      const target = targets[index]!
      if (result?.status === 'error') failed.add(target.id)
      else stored.set(target.id, storedRecord<T>(kind, result) ?? { ...target, deletedAt, version: target.version + 1, pending: true })
    })
    update((records) => replace(records, isRemoved, (item) => failed.has(item.id) ? originals.get(item.id)! : stored.get(item.id) ?? item))
    if (failed.size && !undone) {
      options.onFailed?.(failed)
      // Удалённые остаются удалёнными, и вернуть их можно так же, как до ответа.
      notify(`Удалено: ${targets.length - failed.size}. Не удалось: ${failed.size}`, targets.length > failed.size ? undo : undefined, true, owner)
    }
    refreshPending()
  }, (error: unknown) => {
    const queued = changeStillQueued(error)
    update((records) => replace(records, isRemoved, (item) => queued ? { ...item, pending: true } : originals.get(item.id)!))
    if (!undone) {
      if (!queued) options.onFailed?.(new Set(originals.keys()))
      say(errorText(error, words.failedMany), true)
    }
    refreshPending()
  })
}

// «Вернуть»: записи встают на место сразу, а версия с сервера (или отказ) приходит, когда решится, что отправлять.
// Отказанный возврат оставляет запись удалённой; возврат, который ждёт связи, — возвращённой. null — возврат не удалось
// даже поставить в очередь, об этом уже сказано.
async function restoreShown<T extends Expense | Income>(actions: ExpenseActions<T>, targets: T[], deletedAt: string, updatedAt: string, undo: Promise<UndoDeletion<T>[]>, owner: object): Promise<UndoDeletion<T>[] | null> {
  const { kind = 'expense', update, notify, refreshPending } = actions
  const originals = new Map(targets.map((record) => [record.id, record]))
  const isShown = (item: T) => originals.has(item.id) && item.updatedAt === updatedAt && !item.deletedAt
  const deleted = (original: T): T => ({ ...original, deletedAt, version: original.version + 1 })
  const revived = (original: T, pending: boolean): T => ({ ...original, deletedAt: null, version: original.version + 2, updatedAt, pending: !navigator.onLine || pending })
  update((records) => {
    const present = new Set(records.filter((item) => originals.has(item.id)).map((item) => item.id))
    // Запись могла выпасть из списка (снимок с сервера без удалённых) — возвращается всё равно.
    const missing = targets.filter((original) => !present.has(original.id)).map((original) => revived(original, true))
    return [...missing, ...replace(records, (item) => originals.has(item.id), (item) => revived(originals.get(item.id)!, Boolean(item.pending)))]
  })
  let outcomes: UndoDeletion<T>[]
  try { outcomes = await undo }
  catch (error) {
    const queued = changeStillQueued(error)
    update((records) => replace(records, isShown, (item) => queued ? { ...item, pending: true } : deleted(originals.get(item.id)!)))
    notify(errorText(error, targets.length > 1 ? WORDS[kind].notReturnedMany : WORDS[kind].notReturned), undefined, true, owner)
    refreshPending()
    return null
  }
  const shown = new Map(targets.map((original, index): [string, T] => {
    const outcome = outcomes[index]!
    if ('kept' in outcome) return [original.id, outcome.kept]
    const { restored, result } = outcome
    if (result?.status === 'error') return [original.id, deleted(original)]
    return [original.id, storedRecord<T>(kind, result) ?? { ...restored, pending: result?.status !== 'applied' && result?.status !== 'unchanged' }]
  }))
  update((records) => replace(records, isShown, (item) => shown.get(item.id) ?? item))
  refreshPending()
  return outcomes
}
