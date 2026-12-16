import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./workspace-offline', () => ({
  cacheBootstrap: vi.fn(), queueMutation: vi.fn(), queueMutations: vi.fn(), readCachedBootstrap: vi.fn(), readOutbox: vi.fn(async () => []), removeMutation: vi.fn(),
}))

import { cacheBootstrap, queueMutation, queueMutations, readCachedBootstrap, readOutbox, removeMutation } from './workspace-offline'
import { acceptDeviceLink, allowWorkspaceMutations, blockWorkspaceMutations, buildExpenseOperation, createCategory, createExpense, createInvitation, deleteCategory, deleteGoal, putGoal, discardOutboxIssues, flushSettings, getAnalytics, getBootstrap, getUpdatedRates, readReport, getSession, getSessionContext, forgetPlace, prepareRecovery, previewInvitation, putPlaceAmount, request, retryOutboxIssue, saveAccountSettings, saveMemberSettings, SEND_WAIT_MS, sendTimeout, setSessionContext, SETTINGS_SEND_DELAY_MS, submitExpenseOperation, submitExpenseOperations, syncAllWorkspaces, syncOutbox, undoExpenseDeletion, undoExpenseDeletions, updateCategory, updateExpense, withLoadedPlaces, withPhonePlaces, createPlace, isServerReachable, probeServer, updatePlace } from './workspace-api'
import { queueMemberSettings, queuedAccountSettings, queuedMemberSettings } from './settings'
import type { AuthenticatedSession, Expense, SyncResult, WorkspaceBootstrap, WorkspaceOutboxItem } from './types'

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

  it('checks the workspace of a rates-only response', async () => {
    setSessionContext(session)
    const send = vi.fn().mockResolvedValueOnce(response({ workspaceId: 'other', rates: {} }))
    vi.stubGlobal('fetch', send)
    await expect(getUpdatedRates('home', new AbortController().signal)).rejects.toMatchObject({ code: 'WORKSPACE_RESPONSE_MISMATCH' })
    expect(send.mock.calls[0][0]).toMatch(/^\/api\/workspaces\/home\/bootstrap\?tz=.+&afterRates=1$/)
  })

  it.each([true, false])('shows an estimate before the update and respects a period change (%s)', async (cancel) => {
    const controller = new AbortController()
    type Report = { totalMinor: number; ratesPending?: boolean }
    let finish!: (value: Report) => void
    const updated = new Promise<Report>((resolve) => { finish = resolve })
    const load = vi.fn(async (after: boolean) => after ? updated : { totalMinor: 100, ratesPending: true })
    const show = vi.fn()
    await readReport(load, controller.signal, show)
    expect(show.mock.calls).toEqual([[{ totalMinor: 100, ratesPending: true }]])
    if (cancel) controller.abort()
    finish({ totalMinor: 120 })
    await load.mock.results[1].value
    expect(load.mock.calls).toEqual([[false], [true]])
    expect(show).toHaveBeenCalledTimes(cancel ? 1 : 2)
    if (!cancel) expect(show).toHaveBeenLastCalledWith({ totalMinor: 120 })
  })

  it('sends shared goal changes directly in the device timezone and returns the full plan history', async () => {
    setSessionContext(session)
    const goal = { plans: [{ fromMonth: '0000-01', amountMinor: 40_000_00, currency: 'RSD' }] }
    const removed = { plans: [...goal.plans, { fromMonth: '2027-02', amountMinor: null, currency: 'RSD' }] }
    const send = vi.fn().mockResolvedValueOnce(response(goal)).mockResolvedValueOnce(response(removed))
    vi.stubGlobal('fetch', send)
    const tz = 'Europe/Belgrade'
    expect(await putGoal('home', { amountMinor: 40_000_00 }, tz)).toEqual(goal)
    expect(await deleteGoal('home', tz)).toEqual(removed)
    expect(send.mock.calls[0][0]).toBe('/api/workspaces/home/goal')
    expect(send.mock.calls[0][1].method).toBe('PUT')
    expect(JSON.parse(send.mock.calls[0][1].body)).toEqual({ amountMinor: 40_000_00, tz })
    expect(send.mock.calls[1][0]).toBe('/api/workspaces/home/goal?tz=Europe%2FBelgrade')
    expect(send.mock.calls[1][1].method).toBe('DELETE')
    expect(queueMutation).not.toHaveBeenCalled()
  })

  it('sends the shared amount, individual amounts, resets and obligatory categories together without queuing', async () => {
    setSessionContext(session)
    const tz = 'Europe/Belgrade'
    const changes = { amountMinor: 45_000_00, obligatoryCategoryIds: ['rent'], months: [
      { month: '2027-03', amountMinor: 45_000_00 }, { month: '2027-06', amountMinor: null },
    ] }
    const saved = { plans: [{ fromMonth: '2027-02', amountMinor: changes.amountMinor, currency: 'RSD' }],
      months: [{ ...changes.months[0], currency: 'RSD' }], categories: [{ id: 'rent', obligatory: true }] }
    const send = vi.fn().mockResolvedValueOnce(response(saved))
    vi.stubGlobal('fetch', send)
    expect(await putGoal('home', changes, tz)).toEqual(saved)
    expect(send.mock.calls.map(([url, init]) => [url, init.method, JSON.parse(init.body)])).toEqual([
      ['/api/workspaces/home/goal', 'PUT', { ...changes, tz }],
    ])
    expect(queueMutation).not.toHaveBeenCalled()
  })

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

    await expect(getBootstrap('workspace-a')).resolves.toEqual({ data: cached, offline: true, ticket: 0 })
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

  it('ставит отметку возврата в очередь без сети и отправляет с теми же id после подключения', async () => {
    setSessionContext(session)
    const record = { ...expense, categoryId: 'builtin:debt', returnedOn: '2027-02-15', version: 2 }
    const operationId = '00000000-0000-4000-8000-000000000001'
    const send = vi.fn().mockResolvedValueOnce(response({
      workspaceId: 'home', results: [{ operationId, status: 'applied', income: record }],
    }))
    vi.stubGlobal('navigator', { onLine: false })
    vi.stubGlobal('fetch', send)
    await expect(submitExpenseOperation('user-a', 'home', 'updateIncome', record, operationId)).resolves.toBeNull()
    expect(send).not.toHaveBeenCalled()
    const queued = vi.mocked(queueMutation).mock.calls[0]![2]
    expect(queued).toMatchObject({ userId: 'user-a', workspaceId: 'home', status: 'queued', operationId,
      payload: { id: expense.id, categoryId: 'builtin:debt', returnedOn: '2027-02-15', version: 1 } })
    vi.mocked(readOutbox).mockResolvedValueOnce([queued])
    vi.stubGlobal('navigator', { onLine: true })
    await syncOutbox('user-a', 'home')
    expect(JSON.parse(send.mock.calls[0]![1].body).operations).toEqual([{ operationId, type: 'updateIncome', payload: queued.payload }])
    expect(removeMutation).toHaveBeenCalledWith('user-a', 'home', operationId)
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

    await expect(discardOutboxIssues('user-a', 'workspace-a', ['issue-b'])).resolves.toEqual({ data: bootstrap, ticket: expect.any(Number) })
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
      .mockResolvedValueOnce([issue])
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => init?.method === 'POST'
      ? response({ workspaceId: 'workspace-a', serverTime: '2026-01-02T00:00:00.000Z', results: [{ operationId: 'queued-a', status: 'applied', expense }] })
      : response(bootstrap))
    vi.stubGlobal('fetch', fetchMock)

    await expect(discardOutboxIssues('user-a', 'workspace-a')).resolves.toEqual({ data: bootstrap, ticket: expect.any(Number) })
    // Места в кэш кладёт экран вместе с тем, что он показывает (App), — запись снимка их не трогает.
    expect(cacheBootstrap).toHaveBeenCalledWith('user-a', 'workspace-a', bootstrap, { keepPlaces: true })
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
    expect(cacheBootstrap).toHaveBeenCalledWith('user-a', 'workspace-a', data, { keepPlaces: true })
  })
})

describe('order of changes sent to the server', () => {
  beforeEach(() => {
    vi.unstubAllGlobals(); vi.clearAllMocks(); vi.useRealTimers()
    // Очередь телефона пуста: прошлые тесты могли оставить в ней изменения, а ход досылает их первыми.
    vi.mocked(readOutbox).mockResolvedValue([])
    setSessionContext(session); allowWorkspaceMutations(); vi.stubGlobal('navigator', { onLine: true })
  })
  afterEach(() => { for (const mock of [queueMutation, queueMutations, removeMutation, readOutbox]) vi.mocked(mock).mockReset() })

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

/*
 * Места меняются мимо очереди, поэтому снимок пространства их не ждёт. Ревью, блокер 3: снимок со вчерашними 100 RSD
 * задержался, человек сохранил 444 — карточка показала 444, а пришедший следом снимок вернул 100 и на экран, и в кэш.
 * Места любого снимка ложатся по одному порядку номеров (withLoadedPlaces), а в кэш их кладёт экран.
 */
describe('places in a workspace snapshot', () => {
  const yesterday = { placeId: 'card', day: '2026-12-12', amountMinor: 10_000, scale: 2 }
  const saved = { placeId: 'card', day: '2026-12-13', amountMinor: 44_400, scale: 2 }
  const zhenya = { placeId: 'card', day: '2026-12-13', amountMinor: 31_000, scale: 2 }
  const place = { id: 'card', name: 'Карта', currency: 'RSD', kind: 'sum', sortOrder: 0, version: 1, createdAt: '2026-12-01T00:00:00.000Z', createdByUserId: null, archivedAt: null } as const
  // Снимок, сделанный до сохранения суммы, но с новым расходом: остальное в нём не хуже экрана.
  const stale = { workspaceId: 'workspace-a', places: [place], placeAmounts: [yesterday], expenses: [expense] } as unknown as WorkspaceBootstrap
  const shown = { workspaceId: 'workspace-a', places: [place], placeAmounts: [yesterday, saved], expenses: [] } as unknown as WorkspaceBootstrap
  // Снимок с суммой второго участника.
  const fresher = { workspaceId: 'workspace-a', places: [place], placeAmounts: [yesterday, zhenya], expenses: [expense] } as unknown as WorkspaceBootstrap
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
  /**
   * Сервер, у которого снимки ждут команды теста: release(n, ответ) — n-й по счёту снимок. Правки мест отвечают change;
   * по умолчанию — сразу, записанной суммой.
   */
  const slowSnapshots = (change: (init?: RequestInit) => Promise<Response> = async () => response(saved)) => {
    const held: Array<(body: unknown) => void> = []
    vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
      if (!String(url).includes('/bootstrap')) return change(init)
      return new Promise<Response>((resolve) => { held.push((body) => resolve(body instanceof Response ? body : response(body))) })
    }))
    return { get snapshots() { return held.length }, release: (index: number, body: unknown) => held[index]!(body) }
  }
  /** Снимок, который ушёл сейчас и пришёл с ответом `body`. */
  const loadNow = async (server: ReturnType<typeof slowSnapshots>, body: unknown) => {
    const loading = getBootstrap('workspace-a')
    await settle()
    server.release(server.snapshots - 1, body)
    return loading
  }

  beforeEach(() => {
    vi.unstubAllGlobals(); vi.clearAllMocks(); vi.useRealTimers()
    setSessionContext(session); allowWorkspaceMutations(); vi.stubGlobal('navigator', { onLine: true })
    vi.mocked(cacheBootstrap).mockResolvedValue(undefined)
    vi.mocked(readOutbox).mockResolvedValue([])
  })
  afterEach(() => {
    setSessionContext(null)
    for (const mock of [cacheBootstrap, readCachedBootstrap, readOutbox, queueMutation, removeMutation]) vi.mocked(mock).mockReset()
  })

  it('is handed out once, cached keeping the places already on the phone, and its places wait behind a change that ended after it left', async () => {
    const server = slowSnapshots()
    const loading = getBootstrap('workspace-a')
    await settle()
    await putPlaceAmount('workspace-a', 'card', '2026-12-13', 44_400)
    server.release(0, stale)

    const loaded = await loading
    expect(loaded).toEqual({ data: stale, offline: false, ticket: expect.any(Number) })
    expect(server.snapshots).toBe(1)
    expect(cacheBootstrap).toHaveBeenCalledWith('user-a', 'workspace-a', stale, { keepPlaces: true })
    // На экран идут места экрана, остальное — из снимка.
    expect(withLoadedPlaces('workspace-a', loaded.ticket, shown, stale)).toEqual({ ...stale, placeAmounts: [yesterday, saved] })
  })

  // Ревью круга 4, блокер 7: снимок ждёт отправки трат, а номер берёт уже после неё — правка места, подтверждённая за
  // это время, его не задерживает: сервер ответит снимком, который её уже учёл.
  it('takes its number after the expenses it waits for, so a place change confirmed meanwhile does not hold it back', async () => {
    vi.mocked(queueMutation).mockResolvedValue(undefined)
    let answerSync = () => {}
    vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).includes('/sync')) {
        return new Promise<Response>((resolve) => {
          answerSync = () => {
            const { operations } = JSON.parse(String(init?.body)) as { operations: Array<{ operationId: string }> }
            resolve(response({ workspaceId: 'workspace-a', serverTime: '2026-12-13T10:00:00.000Z', results: operations.map(({ operationId }) => ({ operationId, status: 'applied', expense })) }))
          }
        })
      }
      return Promise.resolve(response(String(url).includes('/bootstrap') ? fresher : saved))
    }))
    const sending = submitExpenseOperation('user-a', 'workspace-a', 'createExpense', expense)
    const loading = getBootstrap('workspace-a')
    await settle()
    await putPlaceAmount('workspace-a', 'card', '2026-12-13', 44_400)
    answerSync()
    await sending

    const loaded = await loading
    expect(withLoadedPlaces('workspace-a', loaded.ticket, shown, fresher).placeAmounts).toEqual([yesterday, zhenya])
  })

  // Ревью круга 3, блокер 9: сервер отказал (400) — ничего не записано, и снимок, ушедший раньше, ложится.
  it('lands after a place change the server refused: nothing was written', async () => {
    const server = slowSnapshots(async () => errorResponse(400, 'VALIDATION_ERROR'))
    const loading = getBootstrap('workspace-a')
    await settle()
    await expect(createPlace('workspace-a', { id: 'new', name: 'Касса', currency: 'RSD', amountMinor: 100, day: '2026-12-13' })).rejects.toMatchObject({ status: 400 })
    server.release(0, fresher)
    expect(withLoadedPlaces('workspace-a', (await loading).ticket, shown, fresher).placeAmounts).toEqual([yesterday, zhenya])
  })

  it('waits behind a place change whose answer was lost — the server may have written it — and a snapshot sent after lands', async () => {
    const server = slowSnapshots(async () => { throw new TypeError('Load failed') })
    const before = getBootstrap('workspace-a')
    await settle()
    await expect(putPlaceAmount('workspace-a', 'card', '2026-12-13', 44_400)).rejects.toBeTruthy()
    server.release(0, fresher)
    const early = await before
    expect(withLoadedPlaces('workspace-a', early.ticket, shown, fresher).placeAmounts).toEqual([yesterday, saved])
    expect(withLoadedPlaces('workspace-a', (await loadNow(server, fresher)).ticket, shown, fresher).placeAmounts).toEqual([yesterday, zhenya])
    // Другое пространство правка не задерживает.
    expect(withLoadedPlaces('workspace-b', early.ticket, shown, fresher).placeAmounts).toEqual([yesterday, zhenya])
  })

  // Ревью круга 3, блокер 6, и круга 4, блокер 6: два снимка пришли в обратном порядке, и в позднем места нет. Ранний места не возвращает, но
  // и отсутствие его не хоронит: следующий снимок, где оно есть, его возвращает.
  it('keeps the later of two snapshots that came back in reverse order, and a place missing from it comes back with the next snapshot', async () => {
    const server = slowSnapshots()
    const olderLoad = getBootstrap('workspace-a')
    await settle()
    const laterLoad = getBootstrap('workspace-a')
    await settle()
    const withoutCard = { ...fresher, places: [], placeAmounts: [] } as WorkspaceBootstrap
    server.release(1, withoutCard)
    const afterLater = withLoadedPlaces('workspace-a', (await laterLoad).ticket, shown, withoutCard)
    expect(afterLater.places).toEqual([])
    server.release(0, stale)
    const afterOlder = withLoadedPlaces('workspace-a', (await olderLoad).ticket, afterLater, stale)
    expect(afterOlder).toEqual({ ...stale, places: [], placeAmounts: [] })

    expect(withLoadedPlaces('workspace-a', (await loadNow(server, fresher)).ticket, afterOlder, fresher)).toEqual(fresher)
  })

  it('does not bring back a place the server said is deleted, neither from a snapshot nor from the phone’s copy', async () => {
    const server = slowSnapshots()
    forgetPlace('workspace-a', 'card')
    expect(withLoadedPlaces('workspace-a', (await loadNow(server, fresher)).ticket, shown, fresher)).toMatchObject({ places: [], placeAmounts: [] })
    expect(withPhonePlaces('workspace-a', undefined, stale)).toMatchObject({ places: [], placeAmounts: [] })
  })

  // Ревью круга 4, блокер 4: телефон уже знает место в более новой версии (из ответа 409) — более старый снимок его
  // название не откатывает; суммы и остальное ложатся из снимка.
  it('keeps a newer version of a place the phone already knows over the one in a snapshot', async () => {
    const server = slowSnapshots()
    const renamed = { ...place, name: 'Общая', version: 2 }
    const loaded = await loadNow(server, fresher)
    expect(withLoadedPlaces('workspace-a', loaded.ticket, { ...shown, places: [renamed] }, fresher)).toEqual({ ...fresher, places: [renamed] })
  })

  it('says whether the answer to a change may land: not when a snapshot sent after the change landed first', async () => {
    let answer = (_value: Response) => {}
    const server = slowSnapshots(() => new Promise<Response>((resolve) => { answer = resolve }))
    const late = putPlaceAmount('workspace-a', 'card', '2026-12-13', 44_400)
    await settle()
    withLoadedPlaces('workspace-a', (await loadNow(server, fresher)).ticket, shown, fresher)
    answer(response(saved))
    await expect(late).resolves.toEqual({ value: saved, fresh: false })

    const onTime = putPlaceAmount('workspace-a', 'card', '2026-12-13', 44_400)
    await settle()
    answer(response(saved))
    await expect(onTime).resolves.toEqual({ value: saved, fresh: true })
  })

  // Ревью круга 4, блокер 2: ответ правки, отправленной другой сессией, никому не принадлежит — ни данных, ни сдвига
  // порядка: снимок новой сессии, ушедший раньше этого ответа, ложится.
  it('lets nothing of an answer to a change sent by an earlier session land, and holds nothing back by it', async () => {
    let answer = (_value: Response) => {}
    const server = slowSnapshots(() => new Promise<Response>((resolve) => { answer = resolve }))
    const put = putPlaceAmount('workspace-a', 'card', '2026-12-13', 44_400)
    await settle()
    setSessionContext({ ...session, currentSessionId: 'session-b' })
    const loading = getBootstrap('workspace-a')
    await settle()
    answer(response(saved))
    await expect(put).rejects.toMatchObject({ code: 'SESSION_CONTEXT_CHANGED' })
    server.release(0, fresher)
    expect(withLoadedPlaces('workspace-a', (await loading).ticket, shown, fresher).placeAmounts).toEqual([yesterday, zhenya])
  })

  // Ревью круга 4, блокер 1: шторку закрыли, пока шёл ответ. Её сигнал отменён — ответ не ложится и порядок не сдвигает.
  it('lets nothing of an answer land after its sender cancelled, and holds nothing back by it', async () => {
    let answer = (_value: Response) => {}
    const server = slowSnapshots(() => new Promise<Response>((resolve) => { answer = resolve }))
    const controller = new AbortController()
    const put = putPlaceAmount('workspace-a', 'card', '2026-12-13', 44_400, controller.signal)
    await settle()
    const loading = getBootstrap('workspace-a')
    await settle()
    controller.abort()
    // Сервер всё-таки ответил: запрос дошёл, а шторки уже нет.
    answer(response(saved))
    await expect(put).rejects.toMatchObject({ name: 'AbortError' })
    server.release(0, fresher)
    expect(withLoadedPlaces('workspace-a', (await loading).ticket, shown, fresher).placeAmounts).toEqual([yesterday, zhenya])
  })

  // Повтор создания с тем же id и другими полями: сервер ничего не записал и ответил 409 тем, что сохранено. Это ответ,
  // а не ошибка. Сохранённое ложится на экран с номером, с которым ушёл повтор (ревью круга 5, блокер 6): снимок, ушедший
  // раньше повтора, его не откатывает, а ушедший после — ложится.
  it('turns a create retry with other fields into what is saved, which lands with the ticket the retry left with', async () => {
    const current = { place: { ...place, id: 'new', name: 'Касса' }, amount: { ...zhenya, placeId: 'new' } }
    const server = slowSnapshots(async () => new Response(JSON.stringify({ error: { code: 'IDEMPOTENCY_CONFLICT', message: 'conflict', details: { current } } }), { status: 409, headers: { 'Content-Type': 'application/json' } }))
    const loading = getBootstrap('workspace-a')
    await settle()
    await expect(createPlace('workspace-a', { id: 'new', name: 'Касса 2', currency: 'RSD', amountMinor: 100, day: '2026-12-13' })).resolves.toEqual({ value: { ...current, conflict: true }, fresh: true })
    server.release(0, stale)
    expect(withLoadedPlaces('workspace-a', (await loading).ticket, shown, stale).placeAmounts).toEqual([yesterday, saved])
    expect(withLoadedPlaces('workspace-a', (await loadNow(server, fresher)).ticket, shown, fresher).placeAmounts).toEqual([yesterday, zhenya])
  })

  // Ревью круга 5, блокер 5: подтверждённая правка учитывается с номером, выданным при отправке. Её ответ нового номера
  // не берёт: снимок, ушедший после отправки, ложится, когда бы ни пришёл.
  it('counts a confirmed change with the ticket it left with: a snapshot sent after it lands though it comes after the answer', async () => {
    let answer = (_value: Response) => {}
    const server = slowSnapshots(() => new Promise<Response>((resolve) => { answer = resolve }))
    const put = putPlaceAmount('workspace-a', 'card', '2026-12-13', 44_400)
    await settle()
    const after = getBootstrap('workspace-a')
    await settle()
    answer(response(saved))
    await expect(put).resolves.toEqual({ value: saved, fresh: true })
    server.release(0, fresher)
    expect(withLoadedPlaces('workspace-a', (await after).ticket, shown, fresher).placeAmounts).toEqual([yesterday, zhenya])
  })

  it('gives a late answer no new ticket: a snapshot that left after the one that landed still lands', async () => {
    let answer = (_value: Response) => {}
    const server = slowSnapshots(() => new Promise<Response>((resolve) => { answer = resolve }))
    const put = putPlaceAmount('workspace-a', 'card', '2026-12-13', 44_400)
    await settle()
    const landed = withLoadedPlaces('workspace-a', (await loadNow(server, fresher)).ticket, shown, fresher)
    const next = getBootstrap('workspace-a')
    await settle()
    answer(response(saved))
    await expect(put).resolves.toEqual({ value: saved, fresh: false })
    const newest = { ...fresher, placeAmounts: [yesterday, { ...zhenya, amountMinor: 40_000 }] } as WorkspaceBootstrap
    server.release(1, newest)
    expect(withLoadedPlaces('workspace-a', (await next).ticket, landed, newest).placeAmounts).toEqual(newest.placeAmounts)
  })

  it('falls back to the phone’s copy as before; the copy only fills places the screen does not have yet', async () => {
    let finishReading = () => {}
    vi.mocked(readCachedBootstrap).mockImplementation(() => new Promise((resolve) => { finishReading = () => resolve(stale) }))
    const server = slowSnapshots()
    const loading = getBootstrap('workspace-a')
    await settle()
    server.release(0, errorResponse(503, 'SERVICE_UNAVAILABLE'))
    await settle()
    // Копия читается; в это время сохраняется сумма.
    expect(readCachedBootstrap).toHaveBeenCalledTimes(1)
    await putPlaceAmount('workspace-a', 'card', '2026-12-13', 44_400)
    finishReading()

    const loaded = await loading
    expect(loaded).toEqual({ data: stale, offline: true, ticket: 0 })
    expect(withPhonePlaces('workspace-a', shown, loaded.data).placeAmounts).toEqual([yesterday, saved])
    expect(withPhonePlaces('workspace-a', undefined, loaded.data)).toEqual(stale)
  })
})

// Ревью круга 5, замечание 10: связь с сервером — признак нынешней сессии. Запрос, отправленный прежней сессией, своим
// обрывом новую сессию офлайн не делает, а своим ответом — онлайн.
describe('server reachability', () => {
  beforeEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); setSessionContext(session); allowWorkspaceMutations() })
  afterEach(() => setSessionContext(null))

  it('is not changed by a request an earlier session sent', async () => {
    let fail = () => {}
    vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL) => String(url).includes('/api/health')
      ? Promise.resolve(response({ ok: true }))
      : new Promise<Response>((_resolve, reject) => { fail = () => reject(new TypeError('Load failed')) })))
    await probeServer()
    const rename = updatePlace('workspace-a', 'card', { name: 'Новая', version: 1 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    setSessionContext({ ...session, currentSessionId: 'session-b' })
    fail()
    await expect(rename).rejects.toMatchObject({ code: 'SESSION_CONTEXT_CHANGED' })
    expect(isServerReachable()).toBe(true)

    // Запрос нынешней сессии по-прежнему говорит о связи.
    const own = updatePlace('workspace-a', 'card', { name: 'Новая', version: 1 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    fail()
    await expect(own).rejects.toThrow('Load failed')
    expect(isServerReachable()).toBe(false)
    await probeServer()
  })
})
