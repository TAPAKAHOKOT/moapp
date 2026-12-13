import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./workspace-offline', () => ({
  cacheBootstrap: vi.fn(), patchCachedBootstrap: vi.fn(async () => undefined), queueMutation: vi.fn(), queueMutations: vi.fn(), readCachedBootstrap: vi.fn(), readOutbox: vi.fn(async () => []), removeMutation: vi.fn(),
}))

import { cacheBootstrap, patchCachedBootstrap, queueMutation, queueMutations, readCachedBootstrap, readOutbox, removeMutation } from './workspace-offline'
import { acceptDeviceLink, allowWorkspaceMutations, blockWorkspaceMutations, buildExpenseOperation, createCategory, createExpense, createInvitation, deleteCategory, discardOutboxIssues, flushSettings, getAnalytics, getBootstrap, getSession, getSessionContext, prepareRecovery, previewInvitation, request, retryOutboxIssue, saveAccountSettings, saveMemberSettings, SEND_WAIT_MS, sendTimeout, setSessionContext, SETTINGS_SEND_DELAY_MS, submitExpenseOperation, submitExpenseOperations, subscribeSettledRecords, syncAllWorkspaces, syncOutbox, undoExpenseDeletion, undoExpenseDeletions, updateCategory, updateExpense } from './workspace-api'
import { queueMemberSettings, queuedAccountSettings, queuedMemberSettings } from './settings'
import type { AuthenticatedSession, Expense, Income, SyncResult, WorkspaceBootstrap, WorkspaceOutboxItem } from './types'

const session: AuthenticatedSession = {
  authenticated: true, user: { id: 'user-a', displayName: 'A', recoveryConfigured: false, recoveryGeneration: 0 }, currentSessionId: 'session-a',
  currentSessionExpiresAt: '2030-01-01T00:00:00.000Z', serverTime: '2026-01-01T00:00:00.000Z', restrictedToRecovery: false, workspaces: [], legacyWorkspaceId: null,
}
const otherSession: AuthenticatedSession = {
  ...session, user: { ...session.user, id: 'user-b', displayName: 'B' }, currentSessionId: 'session-b',
}
const expense: Expense = {
  id: 'expense-a', amountMinor: 100, currency: 'RSD', categoryId: 'products', note: null, occurredAt: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', version: 1, deletedAt: null,
}
const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
const errorResponse = (status: number, code: string) => new Response(JSON.stringify({ error: { code, message: code } }), { status, headers: { 'Content-Type': 'application/json' } })

describe('workspace api identity context', () => {
  beforeEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); setSessionContext(null); allowWorkspaceMutations() })

  it.each([
    [401, 'UNAUTHORIZED', 'Your session has expired', 'Сессия завершилась. Восстановите доступ и повторите действие.'],
    [429, 'TOO_MANY_REQUESTS', 'Rate limit exceeded', 'Слишком много попыток. Подождите немного и повторите.'],
    [503, 'SERVICE_UNAVAILABLE', 'Database unavailable', 'Сервер временно недоступен. Повторите позже.'],
  ])('localizes an English server error for status %s', async (status, code, message, localized) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code, message } }), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })))

    await expect(request('/api/test')).rejects.toMatchObject({ status, code, message: localized })
  })

  it('preserves an already localized server message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code: 'CUSTOM', message: 'Ссылка уже закрыта.' } }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    })))

    await expect(request('/api/test')).rejects.toMatchObject({ message: 'Ссылка уже закрыта.' })
  })

  it('hydrates the immutable expected-context snapshot from session', async () => {
    const fetchMock = vi.fn(async () => response(session)); vi.stubGlobal('fetch', fetchMock)
    await getSession()
    await request('/api/workspaces')
    const calls = fetchMock.mock.calls as unknown as Array<[RequestInfo | URL, RequestInit]>
    const headers = new Headers(calls[1]![1].headers)
    expect(headers.get('X-Moapp-Expected-User-Id')).toBe('user-a')
    expect(headers.get('X-Moapp-Expected-Session-Id')).toBe('session-a')
  })

  it('does not remember a session from a response that resolves after abort', async () => {
    let resolveResponse!: (value: Response) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { resolveResponse = resolve })))
    const controller = new AbortController()

    const pending = getSession(controller.signal)
    controller.abort()
    resolveResponse(response(session))

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(getSessionContext()).toBeNull()
  })

  it('does not lift an explicit logout fence when a late session read returns authenticated', async () => {
    setSessionContext(session)
    blockWorkspaceMutations()
    const fetchMock = vi.fn(async () => response(session))
    vi.stubGlobal('fetch', fetchMock)

    await getSession()

    expect(() => createInvitation('workspace-a')).toThrow(expect.objectContaining({ code: 'UPGRADE_REQUIRED' }))
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('suppresses context only for public access previews', async () => {
    setSessionContext(session)
    const fetchMock = vi.fn(async () => response({ kind: 'invitation', workspace: { id: 'w', name: 'W' }, expiresAt: '2030-01-01T00:00:00.000Z' }))
    vi.stubGlobal('fetch', fetchMock)
    await previewInvitation('A'.repeat(43))
    const calls = fetchMock.mock.calls as unknown as Array<[RequestInfo | URL, RequestInit]>
    const headers = new Headers(calls[0]![1].headers)
    expect(headers.get('X-Moapp-Expected-User-Id')).toBeNull()
    expect(headers.get('Content-Type')).toBe('application/json')
  })

  it('sends an explicit empty JSON object for default invitation creation', async () => {
    setSessionContext(session)
    const fetchMock = vi.fn(async () => response({ invitation: {}, url: 'https://example.test/#/join/x' })); vi.stubGlobal('fetch', fetchMock)
    await createInvitation('workspace-a')
    const calls = fetchMock.mock.calls as unknown as Array<[RequestInfo | URL, RequestInit]>
    expect(calls[0]![1].body).toBe('{}')
  })

  it('preserves canonical bare expense/category responses and category delete version', async () => {
    setSessionContext(session)
    const expense = { id: 'expense', amountMinor: 1 }
    const category = { id: 'category', name: 'Food' }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(expense)).mockResolvedValueOnce(response(expense))
      .mockResolvedValueOnce(response(category)).mockResolvedValueOnce(response(category))
      .mockResolvedValueOnce(new Response(undefined, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(createExpense('workspace', { id: 'expense', amountMinor: 1, currency: 'RSD', categoryId: 'products', note: null, occurredAt: '2026-01-01T00:00:00.000Z' })).resolves.toEqual(expense)
    await expect(updateExpense('workspace', 'expense', { version: 1 })).resolves.toEqual(expense)
    await expect(createCategory('workspace', { id: 'category', name: 'Food', color: '#fff', placement: 'main', sortOrder: 0 })).resolves.toEqual(category)
    await expect(updateCategory('workspace', 'category', { version: 1 })).resolves.toEqual(category)
    await deleteCategory('workspace', 'category', 3)
    const calls = fetchMock.mock.calls as unknown as Array<[RequestInfo | URL, RequestInit]>
    expect(calls[4]![1].body).toBe(JSON.stringify({ version: 3 }))
    expect(new Headers(calls[4]![1].headers).get('Content-Type')).toBe('application/json')
  })

  it.each([
    [401, 'UNAUTHORIZED'],
    [404, 'WORKSPACE_NOT_FOUND'],
    [409, 'SESSION_CONTEXT_CHANGED'],
    [410, 'UPGRADE_REQUIRED'],
  ])('does not mask authoritative bootstrap failure %s %s with cached data', async (status, code) => {
    setSessionContext(session)
    const cached = { workspaceId: 'workspace-a' } as WorkspaceBootstrap
    vi.mocked(readCachedBootstrap).mockResolvedValue(cached)
    vi.stubGlobal('fetch', vi.fn(async () => errorResponse(status, code)))

    await expect(getBootstrap('workspace-a')).rejects.toMatchObject({ status, code })
    expect(readCachedBootstrap).not.toHaveBeenCalled()
  })

  it('does not turn an aborted bootstrap request into cached offline data', async () => {
    setSessionContext(session)
    vi.mocked(readCachedBootstrap).mockResolvedValue({ workspaceId: 'workspace-a' } as WorkspaceBootstrap)
    const aborted = Object.assign(new Error('aborted'), { name: 'AbortError' })
    vi.stubGlobal('fetch', vi.fn(async () => { throw aborted }))

    await expect(getBootstrap('workspace-a')).rejects.toBe(aborted)
    expect(readCachedBootstrap).not.toHaveBeenCalled()
  })

  it('still uses a same-workspace bootstrap cache for a transient server failure', async () => {
    setSessionContext(session)
    const cached = { workspaceId: 'workspace-a' } as WorkspaceBootstrap
    vi.mocked(readCachedBootstrap).mockResolvedValue(cached)
    vi.stubGlobal('fetch', vi.fn(async () => errorResponse(503, 'SERVICE_UNAVAILABLE')))

    await expect(getBootstrap('workspace-a')).resolves.toEqual({ data: cached, offline: true })
    expect(readCachedBootstrap).toHaveBeenCalledWith('user-a', 'workspace-a')
  })

  it('does not cache or return a delayed bootstrap after the active identity changes', async () => {
    setSessionContext(session)
    let resolveResponse!: (value: Response) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { resolveResponse = resolve })))

    const pending = getBootstrap('workspace-a')
    setSessionContext(otherSession)
    resolveResponse(response({ workspaceId: 'workspace-a' }))

    await expect(pending).rejects.toMatchObject({ status: 409, code: 'SESSION_CONTEXT_CHANGED' })
    expect(cacheBootstrap).not.toHaveBeenCalled()
    expect(readCachedBootstrap).not.toHaveBeenCalled()
  })

  it('omits expected-context headers for guest access acceptance but includes them for a normal-session recovery action', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(session))
      .mockResolvedValueOnce(response({ recoveryUrl: 'https://example.test/#/recover/x', completionToken: 'A'.repeat(43), expiresAt: '2030-01-01T00:00:00.000Z', recoveryGeneration: 1 }))
    vi.stubGlobal('fetch', fetchMock)

    await acceptDeviceLink('A'.repeat(43), 'B'.repeat(43))
    setSessionContext(session)
    await prepareRecovery('A'.repeat(43))

    const calls = fetchMock.mock.calls as unknown as Array<[RequestInfo | URL, RequestInit]>
    const guestHeaders = new Headers(calls[0]![1].headers)
    const normalHeaders = new Headers(calls[1]![1].headers)
    expect(guestHeaders.get('X-Moapp-Expected-User-Id')).toBeNull()
    expect(guestHeaders.get('X-Moapp-Expected-Session-Id')).toBeNull()
    expect(normalHeaders.get('X-Moapp-Expected-User-Id')).toBe('user-a')
    expect(normalHeaders.get('X-Moapp-Expected-Session-Id')).toBe('session-a')
  })

  it('keeps an operation queued instead of sending it after its identity changes', async () => {
    setSessionContext(session)
    vi.mocked(queueMutation).mockImplementationOnce(async () => { setSessionContext(otherSession) })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await expect(submitExpenseOperation('user-a', 'workspace-a', 'createExpense', expense, '00000000-0000-4000-8000-000000000001')).rejects.toMatchObject({ status: 409, code: 'SESSION_CONTEXT_CHANGED' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(removeMutation).not.toHaveBeenCalled()
  })

  it('rejects a sync response that does not prove its workspace scope', async () => {
    setSessionContext(session)
    vi.stubGlobal('navigator', { onLine: true })
    const operationId = '00000000-0000-4000-8000-000000000001'
    vi.stubGlobal('fetch', vi.fn(async () => response({
      serverTime: '2026-01-03T00:00:00.000Z',
      results: [{ operationId, status: 'applied', expense }],
    })))

    await expect(submitExpenseOperation('user-a', 'workspace-a', 'createExpense', expense, operationId)).rejects.toMatchObject({
      code: 'WORKSPACE_RESPONSE_MISMATCH',
    })
    expect(removeMutation).not.toHaveBeenCalledWith('user-a', 'workspace-a', operationId)
  })

  it.each([
    ['create', 'createExpense', expense],
    ['update', 'updateExpense', { ...expense, version: 2, updatedAt: '2026-01-02T00:00:00.000Z' }],
    ['delete', 'deleteExpense', expense],
    ['restore', 'updateExpense', { ...expense, version: 3, deletedAt: null, updatedAt: '2026-01-03T00:00:00.000Z' }],
  ] as const)('rejects a permanent sync error for a single %s so the optimistic UI can roll back', async (_label, type, operationExpense) => {
    setSessionContext(session)
    vi.stubGlobal('navigator', { onLine: true })
    const operationId = '00000000-0000-4000-8000-000000000001'
    vi.stubGlobal('fetch', vi.fn(async () => response({
      workspaceId: 'workspace-a',
      serverTime: '2026-01-03T00:00:00.000Z',
      results: [{ operationId, status: 'error', error: { code: 'CATEGORY_INVALID', message: 'Category is unavailable' } }],
    })))

    await expect(submitExpenseOperation('user-a', 'workspace-a', type, operationExpense, operationId)).rejects.toMatchObject({
      code: 'CATEGORY_INVALID',
      message: 'Категория недоступна или перенесена в архив.',
    })
    expect(removeMutation).not.toHaveBeenCalledWith('user-a', 'workspace-a', operationId)
    expect(queueMutation).toHaveBeenLastCalledWith('user-a', 'workspace-a', expect.objectContaining({ operationId, status: 'failed' }))
  })

  it('returns applied and permanent-error results independently for a mixed batch', async () => {
    setSessionContext(session)
    vi.stubGlobal('navigator', { onLine: true })
    const rejected = { ...expense, id: 'expense-b', updatedAt: '2026-01-02T00:00:00.000Z' }
    vi.stubGlobal('fetch', vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { operations: Array<{ operationId: string; payload: { id: string } }> }
      const results = body.operations.map((operation) => operation.payload.id === expense.id
        ? { operationId: operation.operationId, status: 'applied', expense: { ...expense, version: 2 } }
        : { operationId: operation.operationId, status: 'error', error: { code: 'CATEGORY_INVALID', message: 'Category is unavailable' } })
      return response({ workspaceId: 'workspace-a', serverTime: '2026-01-02T00:00:00.000Z', results })
    }))

    const results = await submitExpenseOperations('user-a', 'workspace-a', 'deleteExpense', [expense, rejected])

    expect(results[0]).toMatchObject({ status: 'applied', expense: { id: expense.id, version: 2 } })
    expect(results[1]).toMatchObject({ status: 'error', error: { code: 'CATEGORY_INVALID' } })
    expect(queueMutations).toHaveBeenCalledTimes(1)
    expect(removeMutation).toHaveBeenCalledTimes(1)
    expect(queueMutation).toHaveBeenCalledWith('user-a', 'workspace-a', expect.objectContaining({ status: 'failed' }))
  })

  it('returns an authoritative applied batch result when local outbox removal fails', async () => {
    setSessionContext(session)
    vi.stubGlobal('navigator', { onLine: true })
    vi.mocked(removeMutation).mockRejectedValueOnce(new Error('IndexedDB removal failed'))
    vi.stubGlobal('fetch', vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { operations: Array<{ operationId: string }> }
      return response({
        workspaceId: 'workspace-a',
        serverTime: '2026-01-02T00:00:00.000Z',
        results: [{ operationId: body.operations[0]!.operationId, status: 'applied', expense: { ...expense, version: 2 } }],
      })
    }))

    await expect(submitExpenseOperations('user-a', 'workspace-a', 'deleteExpense', [expense])).resolves.toEqual([
      expect.objectContaining({ status: 'applied', expense: expect.objectContaining({ id: expense.id, version: 2 }) }),
    ])
    expect(removeMutation).toHaveBeenCalledTimes(1)
  })

  it('returns an authoritative rejected batch result when persisting its outbox status fails', async () => {
    setSessionContext(session)
    vi.stubGlobal('navigator', { onLine: true })
    vi.mocked(queueMutation).mockRejectedValueOnce(new Error('IndexedDB update failed'))
    vi.stubGlobal('fetch', vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { operations: Array<{ operationId: string }> }
      return response({
        workspaceId: 'workspace-a',
        serverTime: '2026-01-02T00:00:00.000Z',
        results: [{ operationId: body.operations[0]!.operationId, status: 'error', error: { code: 'CATEGORY_INVALID', message: 'Category is unavailable' } }],
      })
    }))

    await expect(submitExpenseOperations('user-a', 'workspace-a', 'deleteExpense', [expense])).resolves.toEqual([
      expect.objectContaining({ status: 'error', error: expect.objectContaining({ code: 'CATEGORY_INVALID' }) }),
    ])
    expect(queueMutation).toHaveBeenCalledWith('user-a', 'workspace-a', expect.objectContaining({ status: 'failed' }))
  })

  it.each([
    [401, 'UNAUTHORIZED'],
    [409, 'SESSION_CONTEXT_CHANGED'],
  ])('still rejects an authoritative batch failure %s %s', async (status, code) => {
    setSessionContext(session)
    vi.stubGlobal('navigator', { onLine: true })
    vi.stubGlobal('fetch', vi.fn(async () => errorResponse(status, code)))

    await expect(submitExpenseOperations('user-a', 'workspace-a', 'deleteExpense', [expense])).rejects.toMatchObject({ status, code })
  })

  it('keeps conflicted outbox entries when the authoritative bootstrap cannot be loaded', async () => {
    setSessionContext(session)
    vi.stubGlobal('navigator', { onLine: true })
    const issue = { ...buildExpenseOperation('user-a', 'workspace-a', 'updateExpense', expense, 'issue-a', '2026-01-01T00:00:00.000Z'), status: 'conflict' as const }
    vi.mocked(readOutbox).mockResolvedValueOnce([issue])
    vi.stubGlobal('fetch', vi.fn(async () => errorResponse(503, 'SERVICE_UNAVAILABLE')))

    await expect(discardOutboxIssues('user-a', 'workspace-a')).rejects.toMatchObject({ status: 503 })
    expect(removeMutation).not.toHaveBeenCalled()
    expect(cacheBootstrap).not.toHaveBeenCalled()
  })

  it('keeps conflicted outbox entries when discard is attempted offline', async () => {
    setSessionContext(session)
    const issue = { ...buildExpenseOperation('user-a', 'workspace-a', 'updateExpense', expense, 'issue-a', '2026-01-01T00:00:00.000Z'), status: 'conflict' as const }
    vi.mocked(readOutbox).mockResolvedValueOnce([issue])
    vi.stubGlobal('navigator', { onLine: false })
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline') }))

    await expect(discardOutboxIssues('user-a', 'workspace-a')).rejects.toBeInstanceOf(Error)
    expect(removeMutation).not.toHaveBeenCalled()
    expect(cacheBootstrap).not.toHaveBeenCalled()
  })

  it('discards only the selected issue when operation ids are given', async () => {
    setSessionContext(session)
    vi.stubGlobal('navigator', { onLine: true })
    const first = { ...buildExpenseOperation('user-a', 'workspace-a', 'updateExpense', expense, 'issue-a', '2026-01-01T00:00:00.000Z'), status: 'conflict' as const }
    const second = { ...buildExpenseOperation('user-a', 'workspace-a', 'deleteExpense', expense, 'issue-b', '2026-01-01T00:00:01.000Z'), status: 'failed' as const }
    const bootstrap = { workspaceId: 'workspace-a' } as WorkspaceBootstrap
    vi.mocked(readOutbox).mockResolvedValueOnce([first, second])
    vi.stubGlobal('fetch', vi.fn(async () => response(bootstrap)))

    await expect(discardOutboxIssues('user-a', 'workspace-a', ['issue-b'])).resolves.toEqual(bootstrap)
    expect(removeMutation).toHaveBeenCalledTimes(1)
    expect(removeMutation).toHaveBeenCalledWith('user-a', 'workspace-a', 'issue-b')
  })

  it('retries a conflicted update on top of the server version under a fresh operation id', async () => {
    setSessionContext(session)
    vi.stubGlobal('navigator', { onLine: true })
    const issue = { ...buildExpenseOperation('user-a', 'workspace-a', 'updateExpense', expense, 'issue-a', '2026-01-01T00:00:00.000Z'), status: 'conflict' as const, current: { ...expense, version: 7 } }
    vi.mocked(readOutbox).mockResolvedValueOnce([issue])
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { operations: { operationId: string }[] }
      return response({ workspaceId: 'workspace-a', serverTime: '2026-01-02T00:00:00.000Z', results: [{ operationId: body.operations[0]!.operationId, status: 'applied', expense }] })
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await retryOutboxIssue('user-a', 'workspace-a', 'issue-a')
    expect(result?.status).toBe('applied')
    const sent = (JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { operations: { operationId: string; type: string; payload: { version: number } }[] }).operations[0]!
    expect(sent.operationId).not.toBe('issue-a')
    expect(sent.type).toBe('updateExpense')
    expect(sent.payload.version).toBe(7)
    expect(removeMutation).toHaveBeenCalledWith('user-a', 'workspace-a', 'issue-a')
    expect(removeMutation).toHaveBeenCalledWith('user-a', 'workspace-a', sent.operationId)
  })

  it('keeps a retried change queued when the network drops', async () => {
    setSessionContext(session)
    vi.stubGlobal('navigator', { onLine: true })
    const issue = { ...buildExpenseOperation('user-a', 'workspace-a', 'createExpense', expense, 'issue-a', '2026-01-01T00:00:00.000Z'), status: 'failed' as const, errorCode: 'VALIDATION' }
    vi.mocked(readOutbox).mockResolvedValueOnce([issue])
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline') }))

    await expect(retryOutboxIssue('user-a', 'workspace-a', 'issue-a')).resolves.toBeNull()
    expect(queueMutation).toHaveBeenCalledWith('user-a', 'workspace-a', expect.objectContaining({ type: 'createExpense', status: 'queued' }))
    expect(removeMutation).toHaveBeenCalledTimes(1)
    expect(removeMutation).toHaveBeenCalledWith('user-a', 'workspace-a', 'issue-a')
  })

  it('removes only problematic entries after the authoritative bootstrap succeeds', async () => {
    setSessionContext(session)
    vi.stubGlobal('navigator', { onLine: true })
    const issue = { ...buildExpenseOperation('user-a', 'workspace-a', 'updateExpense', expense, 'issue-a', '2026-01-01T00:00:00.000Z'), status: 'conflict' as const }
    const queued = buildExpenseOperation('user-a', 'workspace-a', 'createExpense', expense, 'queued-a', '2026-01-02T00:00:00.000Z')
    const bootstrap = { workspaceId: 'workspace-a' } as WorkspaceBootstrap
    vi.mocked(readOutbox)
      .mockResolvedValueOnce([issue, queued])
      .mockResolvedValueOnce([queued])
      // Ответ на отправленное ложится в записи: перед этим проверяется, не ждёт ли запись более позднего изменения.
      .mockResolvedValueOnce([issue])
      .mockResolvedValueOnce([issue])
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => init?.method === 'POST'
      ? response({ workspaceId: 'workspace-a', serverTime: '2026-01-02T00:00:00.000Z', results: [{ operationId: 'queued-a', status: 'applied', expense }] })
      : response(bootstrap))
    vi.stubGlobal('fetch', fetchMock)

    await expect(discardOutboxIssues('user-a', 'workspace-a')).resolves.toEqual(bootstrap)
    expect(cacheBootstrap).toHaveBeenCalledWith('user-a', 'workspace-a', bootstrap)
    expect(removeMutation).toHaveBeenCalledTimes(2)
    expect(removeMutation).toHaveBeenCalledWith('user-a', 'workspace-a', 'issue-a')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it.each([
    [401, 'UNAUTHORIZED'],
    [404, 'WORKSPACE_NOT_FOUND'],
    [410, 'UPGRADE_REQUIRED'],
  ])('propagates authoritative sync failure %s %s instead of treating it as offline', async (status, code) => {
    setSessionContext(session)
    const item = buildExpenseOperation('user-a', 'workspace-a', 'createExpense', expense, '00000000-0000-4000-8000-000000000001', '2026-01-01T00:00:00.000Z')
    vi.mocked(readOutbox).mockResolvedValue([item])
    vi.stubGlobal('fetch', vi.fn(async () => errorResponse(status, code)))

    await expect(syncOutbox('user-a', 'workspace-a')).rejects.toMatchObject({ status, code })
    expect(removeMutation).not.toHaveBeenCalled()
  })

  it('keeps transient sync failures queued and stops a multi-workspace sync after a context change', async () => {
    setSessionContext(session)
    vi.stubGlobal('navigator', { onLine: true })
    vi.stubGlobal('fetch', vi.fn(async () => errorResponse(503, 'SERVICE_UNAVAILABLE')))
    await expect(submitExpenseOperation('user-a', 'workspace-a', 'createExpense', expense, '00000000-0000-4000-8000-000000000001')).resolves.toBeNull()
    expect(removeMutation).not.toHaveBeenCalled()

    vi.mocked(readOutbox).mockImplementationOnce(async () => { setSessionContext(otherSession); return [] })
    await expect(syncAllWorkspaces('user-a', [{ id: 'workspace-a', name: 'A', role: 'owner', version: 1, joinedAt: '2026-01-01T00:00:00.000Z' }], 'workspace-a')).rejects.toMatchObject({ status: 409, code: 'SESSION_CONTEXT_CHANGED' })
  })
})

describe('personal settings queue', () => {
  function memoryStorage(): Storage {
    const data = new Map<string, string>()
    return {
      get length() { return data.size }, clear: () => data.clear(), getItem: (key) => data.get(key) ?? null,
      key: (index) => [...data.keys()][index] ?? null, removeItem: (key) => { data.delete(key) }, setItem: (key, value) => { data.set(key, String(value)) },
    }
  }
  const sent = (fetchMock: ReturnType<typeof vi.fn>) => (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>).map(([url, init]) => [url, init.method, JSON.parse(String(init.body))])

  beforeEach(() => {
    vi.unstubAllGlobals(); vi.clearAllMocks(); vi.useRealTimers()
    vi.stubGlobal('localStorage', memoryStorage()); vi.stubGlobal('navigator', { onLine: true })
    setSessionContext(session); allowWorkspaceMutations()
  })

  it('sends quick changes together after a short pause and forgets them once the server has them', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn(async (url: string) => response({ settings: url === '/api/me/settings' ? { theme: 'dark' } : { lastCurrency: 'EUR', analyticsCurrency: 'USD' } }))
    vi.stubGlobal('fetch', fetchMock)

    saveMemberSettings('user-a', 'workspace-a', { lastCurrency: 'EUR' })
    saveMemberSettings('user-a', 'workspace-a', { analyticsCurrency: 'USD' })
    saveAccountSettings('user-a', { theme: 'dark' })
    expect(fetchMock).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(SETTINGS_SEND_DELAY_MS)
    await flushSettings('user-a')

    expect(sent(fetchMock)).toEqual([
      ['/api/me/settings', 'PATCH', { settings: { theme: 'dark' } }],
      ['/api/workspaces/workspace-a/me/settings', 'PATCH', { settings: { lastCurrency: 'EUR', analyticsCurrency: 'USD' } }],
    ])
    expect(queuedAccountSettings('user-a')).toEqual({})
    expect(queuedMemberSettings('user-a', 'workspace-a')).toEqual({})
  })

  it('keeps changes queued while the server cannot be reached and sends them later', async () => {
    queueMemberSettings('user-a', 'workspace-a', { lastCurrency: 'EUR' })
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))
    await flushSettings('user-a')
    expect(queuedMemberSettings('user-a', 'workspace-a')).toEqual({ lastCurrency: 'EUR' })

    const fetchMock = vi.fn(async () => response({ settings: { lastCurrency: 'EUR' } }))
    vi.stubGlobal('fetch', fetchMock)
    await flushSettings('user-a')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(queuedMemberSettings('user-a', 'workspace-a')).toEqual({})
  })

  it('drops only the value the server refuses for good and still sends the rest', async () => {
    queueMemberSettings('user-a', 'workspace-a', { lastCurrency: 'XYZ', analyticsCurrency: 'USD' })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'VALIDATION', message: 'bad', details: { key: 'lastCurrency' } } }), { status: 400, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(response({ settings: { analyticsCurrency: 'USD' } }))
    vi.stubGlobal('fetch', fetchMock)

    await flushSettings('user-a')

    expect(sent(fetchMock).map(([, , body]) => body)).toEqual([{ settings: { lastCurrency: 'XYZ', analyticsCurrency: 'USD' } }, { settings: { analyticsCurrency: 'USD' } }])
    expect(queuedMemberSettings('user-a', 'workspace-a')).toEqual({})
  })

  it('forgets the queue of a workspace the person no longer belongs to, and never sends it for another profile', async () => {
    queueMemberSettings('user-a', 'workspace-gone', { lastCurrency: 'EUR' })
    setSessionContext(otherSession)
    const fetchMock = vi.fn(async () => errorResponse(404, 'WORKSPACE_NOT_FOUND'))
    vi.stubGlobal('fetch', fetchMock)
    await flushSettings('user-a')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(queuedMemberSettings('user-a', 'workspace-gone')).toEqual({ lastCurrency: 'EUR' })

    setSessionContext(session)
    await flushSettings('user-a')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(queuedMemberSettings('user-a', 'workspace-gone')).toEqual({})
  })

  it('shows queued changes on top of a fresh workspace answer and caches them that way', async () => {
    queueMemberSettings('user-a', 'workspace-a', { lastCurrency: 'EUR' })
    vi.stubGlobal('fetch', vi.fn(async () => response({ workspaceId: 'workspace-a', settings: { lastCurrency: 'RSD', analyticsCurrency: 'USD' } })))

    const { data } = await getBootstrap('workspace-a')

    expect(data.settings).toEqual({ lastCurrency: 'EUR', analyticsCurrency: 'USD' })
    expect(cacheBootstrap).toHaveBeenCalledWith('user-a', 'workspace-a', data)
  })
})

describe('order of changes sent to the server', () => {
  beforeEach(() => {
    vi.unstubAllGlobals(); vi.clearAllMocks(); vi.useRealTimers()
    // Очередь телефона пуста: прошлые тесты могли оставить в ней изменения, а ход досылает их первыми.
    vi.mocked(readOutbox).mockResolvedValue([])
    setSessionContext(session); allowWorkspaceMutations(); vi.stubGlobal('navigator', { onLine: true })
  })
  afterEach(() => { for (const mock of [queueMutation, queueMutations, removeMutation, readOutbox, cacheBootstrap, readCachedBootstrap, patchCachedBootstrap]) vi.mocked(mock).mockReset() })

  // Очередь телефона в памяти: что в неё положили, то из неё и читается.
  const memoryOutbox = () => {
    const items = new Map<string, WorkspaceOutboxItem>()
    vi.mocked(queueMutation).mockImplementation(async (_userId, _workspaceId, item) => { items.set(item.operationId, item) })
    vi.mocked(queueMutations).mockImplementation(async (_userId, _workspaceId, list) => { for (const item of list) items.set(item.operationId, item) })
    vi.mocked(removeMutation).mockImplementation(async (_userId, _workspaceId, operationId) => { items.delete(operationId) })
    vi.mocked(readOutbox).mockImplementation(async () => [...items.values()])
    return items
  }
  type SentOperation = { operationId: string; type: WorkspaceOutboxItem['type']; payload: { version?: number } }
  const sent = (init?: RequestInit) => (JSON.parse(String(init?.body)) as { operations: SentOperation[] }).operations
  // Сервер, который отвечает на каждую операцию по правилу answer; версию, как настоящий, поднимает на единицу.
  const server = (answer: (operation: SentOperation) => Partial<SyncResult>) => vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const workspaceId = decodeURIComponent(/\/workspaces\/([^/]+)\//.exec(String(url))![1])
    return response({ workspaceId, serverTime: '2026-01-02T00:00:00.000Z', results: sent(init).map((operation) => ({ operationId: operation.operationId, status: 'applied', ...answer(operation) })) })
  })
  const bumped = (operation: SentOperation): Partial<SyncResult> => ({
    expense: { ...expense, version: (operation.payload.version ?? 0) + 1, deletedAt: operation.type === 'deleteExpense' ? '2026-01-02T00:00:00.000Z' : null },
  })

  // Отвечает «применено» на каждую операцию из тела запроса, от имени пространства из адреса.
  const applied = (url: RequestInfo | URL, init?: RequestInit) => {
    const workspaceId = decodeURIComponent(/\/workspaces\/([^/]+)\//.exec(String(url))![1])
    const body = JSON.parse(String(init?.body)) as { operations: Array<{ operationId: string }> }
    return response({ workspaceId, serverTime: '2026-01-02T00:00:00.000Z', results: body.operations.map(({ operationId }) => ({ operationId, status: 'applied', expense })) })
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

  it('sends the second change of a workspace only after the first one is answered, but saves both on the phone at once', async () => {
    const outbox = memoryOutbox()
    const answers: Array<() => void> = []
    const fetchMock = vi.fn((url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((resolve) => { answers.push(() => resolve(applied(url, init))) }))
    vi.stubGlobal('fetch', fetchMock)

    const removal = submitExpenseOperation('user-a', 'workspace-a', 'deleteExpense', expense)
    const restore = submitExpenseOperation('user-a', 'workspace-a', 'updateExpense', { ...expense, version: 3 })
    await settle()
    expect(queueMutation).toHaveBeenCalledTimes(2)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).operations[0].type).toBe('deleteExpense')

    // Второе изменение уже лежит в очереди телефона, но первый ход его не берёт: у него свой ход.
    expect(sent(fetchMock.mock.calls[0][1])).toHaveLength(1)
    answers[0]()
    await expect(removal).resolves.toMatchObject({ status: 'applied' })
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    expect(sent(fetchMock.mock.calls[1][1]).map(({ type }) => type)).toEqual(['updateExpense'])
    answers[1]()
    await expect(restore).resolves.toMatchObject({ status: 'applied' })
    expect(outbox.size).toBe(0)
  })

  it('sends a change left in the phone queue by a lost connection first, in one request with the new one', async () => {
    const outbox = memoryOutbox()
    const stuck = buildExpenseOperation('user-a', 'workspace-a', 'deleteExpense', expense, 'stuck-delete', '2026-01-01T00:00:00.000Z')
    outbox.set(stuck.operationId, stuck)
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => applied(url, init))
    vi.stubGlobal('fetch', fetchMock)

    await expect(submitExpenseOperation('user-a', 'workspace-a', 'updateExpense', { ...expense, version: 3 }, 'restore')).resolves.toMatchObject({ status: 'applied' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(sent(fetchMock.mock.calls[0][1]).map(({ operationId }) => operationId)).toEqual(['stuck-delete', 'restore'])
    expect(outbox.size).toBe(0)
  })

  it('lets the next change go when the previous one fails', async () => {
    const fetchMock = vi.fn()
      .mockImplementationOnce(async () => { throw new TypeError('Load failed') })
      .mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => applied(url, init))
    vi.stubGlobal('fetch', fetchMock)

    const lost = submitExpenseOperation('user-a', 'workspace-a', 'createExpense', expense)
    const next = submitExpenseOperation('user-a', 'workspace-a', 'updateExpense', { ...expense, version: 2 })

    await expect(lost).resolves.toBeNull()
    await expect(next).resolves.toMatchObject({ status: 'applied' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not hold one workspace behind another', async () => {
    const fetchMock = vi.fn((url: RequestInfo | URL, init?: RequestInit) => String(url).includes('workspace-hung')
      ? new Promise<Response>(() => {})
      : Promise.resolve(applied(url, init)))
    vi.stubGlobal('fetch', fetchMock)

    void submitExpenseOperation('user-a', 'workspace-hung', 'createExpense', expense)
    await expect(submitExpenseOperation('user-a', 'workspace-b', 'createExpense', expense)).resolves.toMatchObject({ status: 'applied' })
  })

  it('asks for analytics and the workspace snapshot only after a change made before them has reached the server', async () => {
    let answerSync = () => {}
    const fetchMock = vi.fn((url: RequestInfo | URL, init?: RequestInit) => String(url).includes('/sync')
      ? new Promise<Response>((resolve) => { answerSync = () => resolve(applied(url, init)) })
      : Promise.resolve(response({ workspaceId: 'workspace-a' })))
    vi.stubGlobal('fetch', fetchMock)

    const save = submitExpenseOperation('user-a', 'workspace-a', 'createExpense', expense)
    const analytics = getAnalytics('workspace-a', '2026-01-01', '2026-01-31', 'RSD')
    const bootstrap = getBootstrap('workspace-a')
    await settle()
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([expect.stringContaining('/sync')])

    answerSync()
    await save
    await Promise.all([analytics, bootstrap])
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([expect.stringContaining('/sync'), expect.stringContaining('/analytics?'), expect.stringContaining('/bootstrap?')])
  })

  it('asks for analytics right away when nothing is being sent', async () => {
    const fetchMock = vi.fn(async () => response({}))
    vi.stubGlobal('fetch', fetchMock)
    await getAnalytics('workspace-a', '2026-01-01', '2026-01-31', 'RSD')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('stops waiting for a send that hangs: analytics goes after a short wait, the next change once that send is cut off', async () => {
    vi.useFakeTimers()
    // Зависший запрос, как fetch в браузере, кончается только отменой.
    const hang = (init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')))
    })
    let syncs = 0
    const fetchMock = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
      if (!String(url).includes('/sync')) return Promise.resolve(response({}))
      syncs += 1
      return syncs === 1 ? hang(init) : Promise.resolve(applied(url, init))
    })
    vi.stubGlobal('fetch', fetchMock)
    const outbox = memoryOutbox()
    const urls = () => fetchMock.mock.calls.map(([url]) => String(url))

    const lost = submitExpenseOperation('user-a', 'workspace-slow', 'createExpense', expense)
    const next = submitExpenseOperation('user-a', 'workspace-slow', 'updateExpense', { ...expense, version: 2 })
    const analytics = getAnalytics('workspace-slow', '2026-01-01', '2026-01-31', 'RSD')
    await vi.advanceTimersByTimeAsync(SEND_WAIT_MS - 100)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(200)
    await analytics
    expect(urls()).toEqual([expect.stringContaining('/sync'), expect.stringContaining('/analytics?')])

    // Следующее изменение не обгоняет зависшее: оно уходит, когда то оборвано по времени и осталось в очереди телефона.
    await vi.advanceTimersByTimeAsync(sendTimeout(1) - SEND_WAIT_MS - 200)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(200)
    await expect(lost).resolves.toBeNull()
    await expect(next).resolves.toMatchObject({ status: 'applied' })
    expect(urls()).toEqual([expect.stringContaining('/sync'), expect.stringContaining('/analytics?'), expect.stringContaining('/sync')])
    // Оборванное изменение осталось в очереди и ушло первым, вместе со следующим.
    expect(sent(fetchMock.mock.calls[2][1]).map(({ type }) => type)).toEqual(['createExpense', 'updateExpense'])
    expect(outbox.size).toBe(0)
  })

  describe('«Вернуть» after a deletion', () => {
    const returnedAt = '2026-01-02T00:00:01.000Z'

    it('brings the expense back on top of the version the deletion made', async () => {
      const outbox = memoryOutbox()
      const fetchMock = server(bumped)
      vi.stubGlobal('fetch', fetchMock)
      const original = { ...expense, version: 4 }

      const deletion = submitExpenseOperation('user-a', 'workspace-a', 'deleteExpense', original, 'delete-1')
      await expect(undoExpenseDeletion('user-a', 'workspace-a', deletion, 'delete-1', original, returnedAt)).resolves.toMatchObject({
        restored: { id: expense.id, version: 6, deletedAt: null, updatedAt: returnedAt }, result: { status: 'applied', expense: { version: 6, deletedAt: null } },
      })
      expect(fetchMock.mock.calls.map(([, init]) => sent(init).map(({ type, payload }) => [type, payload.version]))).toEqual([[['deleteExpense', 4]], [['updateExpense', 5]]])
      expect(outbox.size).toBe(0)
    })

    it('keeps the server version when the deletion lost to a change from another phone, and forgets that deletion', async () => {
      const outbox = memoryOutbox()
      const current = { ...expense, version: 7, note: 'с другого телефона' }
      const fetchMock = server(() => ({ status: 'conflict', current, error: { code: 'VERSION_CONFLICT', message: 'conflict' } }))
      vi.stubGlobal('fetch', fetchMock)

      const deletion = submitExpenseOperation('user-a', 'workspace-a', 'deleteExpense', expense, 'delete-2')
      await expect(undoExpenseDeletion('user-a', 'workspace-a', deletion, 'delete-2', expense, returnedAt)).resolves.toEqual({ kept: current })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(outbox.size).toBe(0)
    })

    it('has nothing to bring back when the server refused the deletion', async () => {
      const outbox = memoryOutbox()
      const fetchMock = server(() => ({ status: 'error', error: { code: 'VALIDATION_ERROR', message: 'Нельзя' } }))
      vi.stubGlobal('fetch', fetchMock)

      const deletion = submitExpenseOperation('user-a', 'workspace-a', 'deleteExpense', expense, 'delete-3')
      deletion.catch(() => {})
      await expect(undoExpenseDeletion('user-a', 'workspace-a', deletion, 'delete-3', expense, returnedAt)).resolves.toEqual({ kept: expense })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(outbox.size).toBe(0)
    })

    it('queues the return behind a deletion that has not reached the server, and both go in order later', async () => {
      const outbox = memoryOutbox()
      vi.stubGlobal('navigator', { onLine: false })
      const offline = vi.fn()
      vi.stubGlobal('fetch', offline)

      const deletion = submitExpenseOperation('user-a', 'workspace-a', 'deleteExpense', expense, 'delete-4')
      await expect(undoExpenseDeletion('user-a', 'workspace-a', deletion, 'delete-4', expense, returnedAt)).resolves.toMatchObject({
        restored: { version: 3, deletedAt: null, pending: true }, result: null,
      })
      expect(offline).not.toHaveBeenCalled()
      expect([...outbox.values()].map(({ type, payload }) => [type, payload.version])).toEqual([['deleteExpense', 1], ['updateExpense', 2]])

      vi.stubGlobal('navigator', { onLine: true })
      const fetchMock = server(bumped)
      vi.stubGlobal('fetch', fetchMock)
      await syncOutbox('user-a', 'workspace-a')
      expect(sent(fetchMock.mock.calls[0][1]).map(({ type }) => type)).toEqual(['deleteExpense', 'updateExpense'])
      expect(outbox.size).toBe(0)
    })

    // Сервер с правилами версий настоящего: изменение ложится, только если его база — текущая версия записи.
    const versionedServer = (initial: Expense) => {
      const rows = new Map([[initial.id, { ...initial }]])
      const order: string[] = []
      let held = true
      const waiting: Array<() => void> = []
      const handle = (operation: SentOperation & { payload: { id: string; version?: number; amountMinor?: number } }): Partial<SyncResult> & { operationId: string } => {
        const row = rows.get(operation.payload.id)!
        if (row.version !== operation.payload.version) {
          order.push(`${operation.type}@${operation.payload.version}:conflict`)
          return { operationId: operation.operationId, status: 'conflict', current: { ...row }, error: { code: 'VERSION_CONFLICT', message: 'conflict' } }
        }
        const next = operation.type === 'deleteExpense'
          ? { ...row, version: row.version + 1, deletedAt: '2026-01-02T00:00:00.000Z' }
          : { ...row, amountMinor: operation.payload.amountMinor ?? row.amountMinor, version: row.version + 1, deletedAt: null }
        rows.set(row.id, next)
        order.push(`${operation.type}@${operation.payload.version}:applied`)
        return { operationId: operation.operationId, status: 'applied', expense: { ...next } }
      }
      const fetchMock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
        const answer = () => response({ workspaceId: 'workspace-a', serverTime: '2026-01-02T00:00:00.000Z', results: (sent(init) as Parameters<typeof handle>[0][]).map(handle) })
        return held ? new Promise<Response>((resolve) => waiting.push(() => resolve(answer()))) : Promise.resolve(answer())
      })
      const release = () => { held = false; for (const answer of waiting.splice(0)) answer() }
      return { rows, order, fetchMock, release }
    }

    it('keeps «Вернуть» on the phone from the tap, so it is not lost if the app closes while the deletion waits for an answer', async () => {
      const outbox = memoryOutbox()
      vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})))

      // Своё пространство: зависший ход держал бы очередь соседних тестов.
      const deletion = submitExpenseOperation('user-a', 'workspace-closed', 'deleteExpense', expense, 'delete-5')
      void undoExpenseDeletion('user-a', 'workspace-closed', deletion, 'delete-5', expense, returnedAt)
      await settle()
      // Приложение закрыли здесь: при следующем запуске очередь уйдёт как есть — удаление, а за ним возврат.
      expect([...outbox.values()].map(({ type, payload }) => [type, payload.version])).toEqual([['deleteExpense', 1], ['updateExpense', 2]])
    })

    it('sends an edit made after «Вернуть» behind the return, so the server keeps the edit', async () => {
      const outbox = memoryOutbox()
      const remote = versionedServer(expense)
      vi.stubGlobal('fetch', remote.fetchMock)

      const deletion = submitExpenseOperation('user-a', 'workspace-a', 'deleteExpense', expense, 'delete-6')
      const undo = undoExpenseDeletion('user-a', 'workspace-a', deletion, 'delete-6', expense, returnedAt)
      await settle()
      // На экране запись вернулась версией 3; её правят и сохраняют, пока удаление ещё ждёт ответа.
      const edit = submitExpenseOperation('user-a', 'workspace-a', 'updateExpense', { ...expense, amountMinor: 999, version: 4 })
      await settle()
      remote.release()

      await expect(undo).resolves.toMatchObject({ restored: { version: 3 }, result: { status: 'applied' } })
      await expect(edit).resolves.toMatchObject({ status: 'applied' })
      expect(remote.order).toEqual(['deleteExpense@1:applied', 'updateExpense@2:applied', 'updateExpense@3:applied'])
      expect(remote.rows.get(expense.id)).toMatchObject({ amountMinor: 999, version: 4, deletedAt: null })
      expect(outbox.size).toBe(0)
    })

    it('sends a second deletion made after «Вернуть» behind the return', async () => {
      const outbox = memoryOutbox()
      const remote = versionedServer(expense)
      vi.stubGlobal('fetch', remote.fetchMock)

      const deletion = submitExpenseOperation('user-a', 'workspace-a', 'deleteExpense', expense, 'delete-7')
      const undo = undoExpenseDeletion('user-a', 'workspace-a', deletion, 'delete-7', expense, returnedAt)
      await settle()
      const again = submitExpenseOperation('user-a', 'workspace-a', 'deleteExpense', { ...expense, version: 3, updatedAt: returnedAt }, 'delete-8')
      await settle()
      remote.release()

      await undo
      await expect(again).resolves.toMatchObject({ status: 'applied' })
      expect(remote.order).toEqual(['deleteExpense@1:applied', 'updateExpense@2:applied', 'deleteExpense@3:applied'])
      expect(remote.rows.get(expense.id)?.deletedAt).not.toBeNull()
      expect(outbox.size).toBe(0)
    })

    it('puts the return on top of the version the server answered for the deletion', async () => {
      const outbox = memoryOutbox()
      const fetchMock = server((operation) => operation.type === 'deleteExpense'
        ? { status: 'unchanged', expense: { ...expense, version: 5, deletedAt: '2026-01-02T00:00:00.000Z' } }
        : bumped(operation))
      vi.stubGlobal('fetch', fetchMock)

      const deletion = submitExpenseOperation('user-a', 'workspace-a', 'deleteExpense', expense, 'delete-9')
      await expect(undoExpenseDeletion('user-a', 'workspace-a', deletion, 'delete-9', expense, returnedAt)).resolves.toMatchObject({
        restored: { version: 6, deletedAt: null }, result: { status: 'applied' },
      })
      expect(fetchMock.mock.calls.map(([, init]) => sent(init).map(({ type, payload }) => [type, payload.version]))).toEqual([[['deleteExpense', 1]], [['updateExpense', 5]]])
      expect(outbox.size).toBe(0)
    })

    it('decides each record of a group deletion by its own answer and sends the returns together', async () => {
      const outbox = memoryOutbox()
      const other = { ...expense, id: 'expense-b', version: 2 }
      const current = { ...other, version: 5 }
      const fetchMock = server((operation) => operation.type === 'deleteExpense' && operation.payload.version === 2
        ? { status: 'conflict', current, error: { code: 'VERSION_CONFLICT', message: 'conflict' } }
        : bumped(operation))
      vi.stubGlobal('fetch', fetchMock)

      const deletion = submitExpenseOperations('user-a', 'workspace-a', 'deleteExpense', [expense, other])
      const outcomes = await undoExpenseDeletions('user-a', 'workspace-a', deletion, [expense, other], returnedAt)
      expect(outcomes).toMatchObject([{ restored: { id: expense.id, version: 3, deletedAt: null }, result: { status: 'applied' } }, { kept: current }])
      expect(fetchMock.mock.calls.map(([, init]) => sent(init).map(({ type, payload }) => [type, payload.version]))).toEqual([[['deleteExpense', 1], ['deleteExpense', 2]], [['updateExpense', 2]]])
      expect(outbox.size).toBe(0)
    })
  })

  describe('records written without the network', () => {
    const workspace = { id: 'workspace-a', name: 'A', role: 'owner' as const, version: 1, joinedAt: '2026-01-01T00:00:00.000Z' }
    const income: Income = { id: 'income-a', amountMinor: 5_00, currency: 'RSD', categoryId: 'salary', note: null, occurredAt: '2026-01-03T09:00:00.000Z', createdAt: '2026-01-03T09:00:00.000Z', updatedAt: '2026-01-03T09:00:00.000Z', version: 1, deletedAt: null }
    // Снимок пространства на телефоне: что в него положили, то из него и читается.
    const memoryCache = (initial: WorkspaceBootstrap) => {
      const cache = { data: initial }
      vi.mocked(cacheBootstrap).mockImplementation(async (_userId, _workspaceId, data) => { cache.data = data })
      vi.mocked(readCachedBootstrap).mockImplementation(async () => cache.data)
      vi.mocked(patchCachedBootstrap).mockImplementation(async (_userId, _workspaceId, patch) => { cache.data = patch(cache.data) })
      return cache
    }
    const shown = (records: Array<Expense | Income> | undefined) => (records ?? []).map((item) => [item.id, item.amountMinor, item.deletedAt, item.pending])
    // Что слышит экран: слово сервера о записях после каждой отправки.
    const hearing = () => {
      const heard: Array<{ expenses: Array<[string, number | null]>; incomes: Array<[string, number | null]> }> = []
      const stop = subscribeSettledRecords((settled) => heard.push({
        expenses: [...settled.expenses].map(([id, stored]) => [id, stored?.amountMinor ?? null]),
        incomes: [...settled.incomes].map(([id, stored]) => [id, stored?.amountMinor ?? null]),
      }))
      return { heard, stop }
    }

    it('keeps an expense and an income written offline in the list and the cache after connecting, then takes their server versions', async () => {
      const outbox = memoryOutbox()
      const old = { ...expense, id: 'expense-old' }
      const lunch: Expense = { ...expense, id: 'expense-offline', amountMinor: 450_00, occurredAt: '2026-01-03T12:00:00.000Z', pending: true }
      const pay: Income = { ...income, pending: true }
      const cache = memoryCache({ workspaceId: 'workspace-a', expenses: [lunch, old], incomes: [pay] } as WorkspaceBootstrap)
      vi.stubGlobal('navigator', { onLine: false })
      await expect(submitExpenseOperation('user-a', 'workspace-a', 'createExpense', lunch)).resolves.toBeNull()
      await expect(submitExpenseOperation('user-a', 'workspace-a', 'createIncome', pay)).resolves.toBeNull()
      expect(outbox.size).toBe(2)

      // Сервер узнаёт о записях, только когда очередь ушла.
      const server = { expenses: [old] as Expense[], incomes: [] as Income[] }
      vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        if (String(url).includes('/bootstrap')) return response({ workspaceId: 'workspace-a', expenses: server.expenses, incomes: server.incomes })
        return response({ workspaceId: 'workspace-a', serverTime: '2026-01-03T13:00:00.000Z', results: sent(init).map((operation) => {
          if (operation.type === 'createIncome') { const stored = { ...income, createdByUserId: 'user-a' }; server.incomes = [stored, ...server.incomes]; return { operationId: operation.operationId, status: 'applied', income: stored } }
          const stored = { ...lunch, pending: undefined, createdByUserId: 'user-a' }; server.expenses = [stored, ...server.expenses]
          return { operationId: operation.operationId, status: 'applied', expense: stored }
        }) })
      }))
      vi.stubGlobal('navigator', { onLine: true })

      // Связь вернулась: снимок приходит раньше, чем уходит очередь, — записи остаются у автора, ждущими.
      const first = await getBootstrap('workspace-a')
      expect(shown(first.data.expenses)).toEqual([['expense-offline', 450_00, null, true], ['expense-old', 100, null, undefined]])
      expect(shown(first.data.incomes)).toEqual([['income-a', 5_00, null, true]])
      expect(cache.data).toBe(first.data)

      // Ответы на отправку ложатся в записи сразу — и в кэш, и на экран: снимок заново не берётся.
      const { heard, stop } = hearing()
      const synced: string[] = []
      await syncAllWorkspaces('user-a', [workspace], 'workspace-a', undefined, (id) => synced.push(id))
      stop()
      expect(synced).toEqual(['workspace-a'])
      expect(outbox.size).toBe(0)
      expect(heard).toEqual([{ expenses: [['expense-offline', 450_00]], incomes: [['income-a', 5_00]] }])
      expect(shown(cache.data.expenses)).toEqual([['expense-offline', 450_00, null, undefined], ['expense-old', 100, null, undefined]])
      expect(shown(cache.data.incomes)).toEqual([['income-a', 5_00, null, undefined]])
      expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/bootstrap'))).toHaveLength(1)
    })

    it('puts the server version on the screen and in the cache after a conflict of the whole batch, keeping its own in «Не отправлено»', async () => {
      const outbox = memoryOutbox()
      const mine: Income = { ...income, amountMinor: 1_005_00, version: 2, pending: true }
      const cache = memoryCache({ workspaceId: 'workspace-a', expenses: [] as Expense[], incomes: [mine] } as WorkspaceBootstrap)
      outbox.set('edit', buildExpenseOperation('user-a', 'workspace-a', 'updateIncome', mine, 'edit', '2026-01-03T10:00:00.000Z'))
      const theirs: Income = { ...income, amountMinor: 200_00, note: 'от Жени', version: 2 }
      vi.stubGlobal('fetch', server(() => ({ status: 'conflict', error: { code: 'VERSION_CONFLICT', message: 'Income was changed' }, current: theirs })))
      const { heard, stop } = hearing()

      await syncAllWorkspaces('user-a', [workspace], 'workspace-a')
      stop()
      expect(heard).toEqual([{ expenses: [], incomes: [['income-a', 200_00]] }])
      expect(cache.data.incomes).toEqual([theirs])
      expect([...outbox.values()].map((item) => [item.operationId, item.status, item.payload.amountMinor])).toEqual([['edit', 'conflict', 1_005_00]])
    })

    it('reads the queue again when the server answers while the snapshot reads it, so a refused change does not stay on top', async () => {
      const outbox = memoryOutbox()
      const mine: Income = { ...income, amountMinor: 1_005_00, version: 2, pending: true }
      const theirs: Income = { ...income, amountMinor: 200_00, note: 'от Жени', version: 2 }
      const cache = memoryCache({ workspaceId: 'workspace-a', expenses: [] as Expense[], incomes: [mine] } as WorkspaceBootstrap)
      outbox.set('edit', buildExpenseOperation('user-a', 'workspace-a', 'updateIncome', mine, 'edit', '2026-01-03T10:00:00.000Z'))
      vi.stubGlobal('navigator', { onLine: true })
      const sync = server(() => ({ status: 'conflict', error: { code: 'VERSION_CONFLICT', message: 'Income was changed' }, current: theirs }))
      vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => String(url).includes('/bootstrap')
        ? response({ workspaceId: 'workspace-a', expenses: [], incomes: [theirs] })
        : sync(url, init)))
      // Очередь и записи телефона для снимка прочитаны, пока правка ещё ждала, а отданы, когда сервер уже отказал ей.
      let releaseRead = () => {}
      const live = vi.mocked(readCachedBootstrap).getMockImplementation()!
      vi.mocked(readCachedBootstrap).mockImplementationOnce(async (...args) => {
        const early = await live(...args)
        await new Promise<void>((resolve) => { releaseRead = resolve })
        return early
      })

      const snapshot = getBootstrap('workspace-a')
      await settle()
      await syncAllWorkspaces('user-a', [workspace], 'workspace-a')
      releaseRead()
      const { data } = await snapshot
      expect(data.incomes).toEqual([theirs])
      expect(cache.data.incomes).toEqual([theirs])
      expect([...outbox.values()].map((item) => [item.operationId, item.status])).toEqual([['edit', 'conflict']])
    })

    it('waits for a change the phone starts while the snapshot is on its way, so the snapshot does not take it off the screen', async () => {
      const outbox = memoryOutbox()
      const stored: Income = { ...income, id: 'income-late', amountMinor: 9_00, createdByUserId: 'user-a' }
      const mine: Income = { ...stored, pending: true }
      const cache = memoryCache({ workspaceId: 'workspace-a', expenses: [] as Expense[], incomes: [] as Income[] } as WorkspaceBootstrap)
      vi.stubGlobal('navigator', { onLine: true })
      vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => String(url).includes('/bootstrap')
        ? response({ workspaceId: 'workspace-a', expenses: [], incomes: [] })
        : response({ workspaceId: 'workspace-a', serverTime: '2026-01-03T13:00:00.000Z', results: sent(init).map((operation) => ({ operationId: operation.operationId, status: 'applied', income: stored })) })))
      // Снимок прочитал очередь телефона до того, как экран сохранил доход, а отдал её уже после.
      let releaseRead = () => {}
      const live = vi.mocked(readOutbox).getMockImplementation()!
      vi.mocked(readOutbox).mockImplementationOnce(async (...args) => {
        const early = await live(...args)
        await new Promise<void>((resolve) => { releaseRead = resolve })
        return early
      })

      const snapshot = getBootstrap('workspace-a')
      await settle()
      // Экран: доход на экране и в кэше, его отправка началась.
      await cacheBootstrap('user-a', 'workspace-a', { ...cache.data, incomes: [mine] })
      const sending = submitExpenseOperation('user-a', 'workspace-a', 'createIncome', mine)
      releaseRead()
      const { data } = await snapshot
      expect(await sending).toMatchObject({ status: 'applied' })
      expect(shown(data.incomes)).toEqual([['income-late', 9_00, null, undefined]])
      expect(shown(cache.data.incomes)).toEqual([['income-late', 9_00, null, undefined]])
      expect(outbox.size).toBe(0)
    })

    it('takes back a refused change: a new record goes away, an edited one is read from the server, a missing one goes away', async () => {
      const outbox = memoryOutbox()
      const fresh: Income = { ...income, id: 'income-new', pending: true }
      const edited: Income = { ...income, id: 'income-edited', amountMinor: 9_00, version: 2, pending: true }
      const lost: Expense = { ...expense, id: 'expense-lost', amountMinor: 3_00, version: 2, pending: true }
      const cache = memoryCache({ workspaceId: 'workspace-a', expenses: [lost], incomes: [fresh, edited] } as WorkspaceBootstrap)
      outbox.set('create', buildExpenseOperation('user-a', 'workspace-a', 'createIncome', fresh, 'create', '2026-01-03T10:00:00.000Z'))
      outbox.set('edit', buildExpenseOperation('user-a', 'workspace-a', 'updateIncome', edited, 'edit', '2026-01-03T10:01:00.000Z'))
      outbox.set('lost', buildExpenseOperation('user-a', 'workspace-a', 'updateExpense', lost, 'lost', '2026-01-03T10:02:00.000Z'))
      const kept: Income = { ...income, id: 'income-edited', amountMinor: 4_00, version: 1 }
      const sync = server((operation) => operation.operationId === 'lost'
        ? { status: 'error', error: { code: 'NOT_FOUND', message: 'Expense not found' } }
        : { status: 'error', error: { code: 'CATEGORY_INVALID', message: 'Income category not found or archived' } })
      vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => String(url).endsWith('/incomes/income-edited') ? response(kept) : sync(url, init)))
      const { heard, stop } = hearing()

      await syncAllWorkspaces('user-a', [workspace], 'workspace-a')
      stop()
      expect(heard).toEqual([{ expenses: [['expense-lost', null]], incomes: [['income-new', null], ['income-edited', 4_00]] }])
      expect([cache.data.expenses, cache.data.incomes]).toEqual([[], [kept]])
      expect([...outbox.values()].map((item) => [item.operationId, item.status])).toEqual([['create', 'failed'], ['edit', 'failed'], ['lost', 'failed']])
    })

    it('leaves a refused edit as it is when the server cannot be asked for the record', async () => {
      const outbox = memoryOutbox()
      const edited: Income = { ...income, amountMinor: 9_00, version: 2, pending: true }
      const cache = memoryCache({ workspaceId: 'workspace-a', expenses: [] as Expense[], incomes: [edited] } as WorkspaceBootstrap)
      outbox.set('edit', buildExpenseOperation('user-a', 'workspace-a', 'updateIncome', edited, 'edit', '2026-01-03T10:01:00.000Z'))
      const sync = server(() => ({ status: 'error', error: { code: 'CATEGORY_INVALID', message: 'Income category not found or archived' } }))
      vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        if (String(url).includes('/incomes/')) throw new TypeError('Failed to fetch')
        return sync(url, init)
      }))

      await syncAllWorkspaces('user-a', [workspace], 'workspace-a')
      expect(cache.data.incomes).toEqual([edited])
      expect([...outbox.values()].map((item) => item.status)).toEqual(['failed'])
    })

    it('does not touch a record whose later change is still waiting, and leaves the refusal of a change sent from a screen to that screen', async () => {
      const outbox = memoryOutbox()
      const first: Income = { ...income, amountMinor: 6_00, version: 2, pending: true }
      const second: Income = { ...income, amountMinor: 7_00, version: 3, pending: true }
      const cache = memoryCache({ workspaceId: 'workspace-a', expenses: [] as Expense[], incomes: [second] } as WorkspaceBootstrap)
      outbox.set('first', buildExpenseOperation('user-a', 'workspace-a', 'updateIncome', first, 'first', '2026-01-03T10:00:00.000Z'))
      vi.stubGlobal('navigator', { onLine: true })
      let answerFirst = () => {}
      const sync = server((operation) => operation.operationId === 'first' ? { income: { ...first, pending: undefined } } : { status: 'error', error: { code: 'CATEGORY_INVALID', message: 'Income category not found or archived' } })
      vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL, init?: RequestInit) => sent(init).some((operation) => operation.operationId === 'first') && !sent(init).some((operation) => operation.operationId !== 'first')
        ? new Promise<Response>((resolve) => { answerFirst = () => resolve(sync(url, init)) })
        : sync(url, init)))
      const { heard, stop } = hearing()

      // Первая правка уходит из очереди; вторая сделана, пока та в пути, и ждёт своего хода.
      const background = syncAllWorkspaces('user-a', [workspace], 'workspace-a')
      await settle()
      const saved = submitExpenseOperation('user-a', 'workspace-a', 'updateIncome', second, 'second')
      answerFirst()
      await background
      expect(heard).toEqual([])
      expect(cache.data.incomes).toEqual([second])

      // Вторую сервер отклонил: её вернёт экран, который её отправил, — общее устройство запись не трогает.
      await expect(saved).rejects.toMatchObject({ status: 422, code: 'CATEGORY_INVALID' })
      stop()
      expect(heard).toEqual([])
      expect(cache.data.incomes).toEqual([second])
    })

    it('builds the snapshot even when an operation in the queue is damaged', async () => {
      const outbox = memoryOutbox()
      const waiting: Income = { ...income, amountMinor: 8_00, version: 2, pending: true }
      memoryCache({ workspaceId: 'workspace-a', expenses: [] as Expense[], incomes: [waiting] } as WorkspaceBootstrap)
      outbox.set('broken', { userId: 'user-a', workspaceId: 'workspace-a', operationId: 'broken', type: 'createIncome', payload: null as unknown as Record<string, unknown>, createdAt: '2026-01-03T09:00:00.000Z', status: 'queued' })
      outbox.set('number', { userId: 'user-a', workspaceId: 'workspace-a', operationId: 'number', type: 'updateIncome', payload: { id: 7 }, createdAt: '2026-01-03T09:01:00.000Z', status: 'queued' })
      outbox.set('edit', buildExpenseOperation('user-a', 'workspace-a', 'updateIncome', waiting, 'edit', '2026-01-03T09:02:00.000Z'))
      const theirs: Income = { ...income, id: 'income-b', amountMinor: 400_00 }
      vi.stubGlobal('fetch', vi.fn(async () => response({ workspaceId: 'workspace-a', expenses: [], incomes: [theirs, { ...income }] })))

      const { data, offline } = await getBootstrap('workspace-a')
      expect(offline).toBe(false)
      expect(shown(data.incomes)).toEqual([['income-b', 400_00, null, undefined], ['income-a', 8_00, null, true]])
    })

    it('does not let a late snapshot undo records the server confirmed while it was on its way', async () => {
      memoryOutbox()
      const kept: Expense = { ...expense, id: 'expense-kept', amountMinor: 1_00 }
      const changed: Expense = { ...expense, id: 'expense-changed', amountMinor: 2_00 }
      const removed: Expense = { ...expense, id: 'expense-removed', amountMinor: 3_00 }
      memoryCache({ workspaceId: 'workspace-a', expenses: [kept, changed, removed], incomes: [] as Income[] } as WorkspaceBootstrap)
      vi.stubGlobal('navigator', { onLine: true })
      let answerSnapshot = () => {}
      // Снимок собран до трёх изменений, а приходит после них.
      const late = response({ workspaceId: 'workspace-a', expenses: [kept, changed, removed], incomes: [] })
      const lunch: Income = { ...income, id: 'income-lunch', amountMinor: 9_00 }
      const sync = server((operation) => operation.type === 'createIncome' ? { income: lunch }
        : operation.type === 'updateExpense' ? { expense: { ...changed, amountMinor: 20_00, version: 2 } }
          : { expense: { ...removed, version: 2, deletedAt: '2026-01-03T12:00:00.000Z' } })
      vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL, init?: RequestInit) => String(url).includes('/bootstrap')
        ? new Promise<Response>((resolve) => { answerSnapshot = () => resolve(late) })
        : sync(url, init)))

      const snapshot = getBootstrap('workspace-a')
      await settle()
      await submitExpenseOperation('user-a', 'workspace-a', 'createIncome', lunch)
      await submitExpenseOperation('user-a', 'workspace-a', 'updateExpense', { ...changed, amountMinor: 20_00, version: 2 })
      await submitExpenseOperation('user-a', 'workspace-a', 'deleteExpense', removed)
      answerSnapshot()

      const { data } = await snapshot
      expect(shown(data.incomes)).toEqual([['income-lunch', 9_00, null, undefined]])
      expect(shown(data.expenses)).toEqual([['expense-kept', 1_00, null, undefined], ['expense-changed', 20_00, null, undefined]])
    })

    it('keeps queued edits and deletions over a fresh snapshot, but not the changes the server refused', async () => {
      const outbox = memoryOutbox()
      const edited = { ...expense, id: 'expense-edited', amountMinor: 999_00, version: 2, pending: true }
      const removed = { ...expense, id: 'expense-removed', version: 2, deletedAt: '2026-01-03T10:00:00.000Z', pending: true }
      const refused = { ...expense, id: 'expense-refused', amountMinor: 1, version: 2 }
      const earned = { ...income, amountMinor: 7_00, version: 2, pending: true }
      memoryCache({ workspaceId: 'workspace-a', expenses: [edited, removed, refused], incomes: [earned] } as WorkspaceBootstrap)
      const queued = (operationId: string, type: WorkspaceOutboxItem['type'], record: Expense | Income, status?: WorkspaceOutboxItem['status']) => {
        outbox.set(operationId, { ...buildExpenseOperation('user-a', 'workspace-a', type, record, operationId, '2026-01-03T10:00:00.000Z'), ...(status ? { status } : {}) })
      }
      queued('edit', 'updateExpense', edited)
      queued('remove', 'deleteExpense', { ...removed, version: 1 })
      queued('refused', 'updateExpense', refused, 'conflict')
      queued('earn', 'updateIncome', earned)
      vi.stubGlobal('fetch', vi.fn(async () => response({
        workspaceId: 'workspace-a',
        expenses: [{ ...expense, id: 'expense-new' }, { ...edited, amountMinor: 100, version: 1, pending: undefined }, { ...removed, version: 1, deletedAt: null, pending: undefined }, { ...refused, amountMinor: 300_00, version: 3 }],
        incomes: [{ ...income }],
      })))

      const { data } = await getBootstrap('workspace-a')
      expect(shown(data.expenses)).toEqual([
        ['expense-new', 100, null, undefined],
        ['expense-edited', 999_00, null, true],
        ['expense-removed', 100, '2026-01-03T10:00:00.000Z', true],
        // Отказанная правка ждёт в «Не отправлено», а в списке — версия сервера.
        ['expense-refused', 300_00, null, undefined],
      ])
      expect(shown(data.incomes)).toEqual([['income-a', 7_00, null, true]])
    })
  })

  it('drops a waiting analytics request when the screen no longer needs it', async () => {
    const fetchMock = vi.fn((url: RequestInfo | URL) => String(url).includes('/sync') ? new Promise<Response>(() => {}) : Promise.resolve(response({})))
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()

    void submitExpenseOperation('user-a', 'workspace-abort', 'createExpense', expense)
    const analytics = getAnalytics('workspace-abort', '2026-01-01', '2026-01-31', 'RSD', {}, controller.signal)
    await settle()
    controller.abort()

    await expect(analytics).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
