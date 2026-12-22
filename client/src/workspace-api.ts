import { placeData, withoutPlace } from './places'
import { cacheBootstrap, queueMutation, queueMutations, readCachedBootstrap, readOutbox, removeMutation } from './workspace-offline'
import { appTimeZone } from './utils'
import { dropMemberSettings, queueAccountSettings, queueMemberSettings, queuedAccountSettings, queuedMemberSettings, settleAccountSettings, settleMemberSettings, withMemberSettings, workspacesWithQueuedSettings } from './settings'
import type { SettingsPatch } from './settings'
import type {
  AccountSettings, AnalyticsData, AuthenticatedSession, BalanceData, BybitCardStatus, BybitRegion, CardTransaction, Category, DeviceLinkMetadata, DeviceLinkPreview, DeviceSession, OAuthConnection, Expense, InvitationMetadata,
  InvitationPreview, MemberSettings, Participant, MoexPaper, Place, PlaceAmount, PlaceData, PlacePosition, PositionDay, RecoveryPrepareResponse, RecoveryPreview, SessionState, SyncResult, UserProfile, WorkspaceBootstrap,
  Tag, AiFormat, AiKind, AiSettings, MerchantLookup, ExpenseSplitPart, Goal, Income, IncomeCategory, RecordKind, TbankStatementResult, WorkspaceMod, WorkspaceOutboxItem, WorkspaceSummary,
} from './types'

type ErrorEnvelope = { error?: { code?: string; message?: string; details?: unknown }; message?: string }
type ExpectedContext = Pick<AuthenticatedSession, 'user' | 'currentSessionId'>
type RequestOptions = RequestInit & { signal?: AbortSignal; suppressExpectedContext?: boolean }

let context: ExpectedContext | null = null
let mutationsBlocked = false

const SERVER_ERROR_MESSAGES: Record<string, string> = {
  ALREADY_AUTHENTICATED: 'В этом браузере уже открыт другой профиль.',
  ALREADY_CONNECTED: 'Это устройство уже подключено.',
  ALREADY_MEMBER: 'Этот профиль уже добавлен в пространство.',
  CATEGORY_INVALID: 'Категория недоступна или перенесена в архив.',
  CLAIM_IN_PROGRESS: 'Перенос уже выполняется в другой вкладке.',
  DUPLICATE: 'Такая запись уже существует.',
  FORBIDDEN: 'Для этого действия не хватает прав.',
  IDEMPOTENCY_CONFLICT: 'Это изменение уже было отправлено с другими данными.',
  IDENTITY_CONFLICT: 'Ссылка относится к другому профилю.',
  INVALID_CURRENCY: 'Такой валюты нет в списке.',
  INVALID_DISPLAY_NAME: 'Проверьте имя: оно не должно быть пустым или слишком длинным.',
  INVALID_PIN: 'PIN не подошёл.',
  INVALID_WORKSPACE_NAME: 'Проверьте название пространства.',
  LINK_INVALID: 'Ссылка недействительна или больше не действует.',
  MOD_NOT_ADDED: 'Этот мод уже убрали из пространства. Добавьте его снова в «Модах».',
  MOD_NOT_FOUND: 'Такого мода нет. Обновите приложение.',
  NOT_FOUND: 'Запрошенные данные не найдены.',
  OWNER_CANNOT_LEAVE: 'Сначала передайте владение пространством другому участнику.',
  RATES_UNAVAILABLE: 'Курсы валют временно недоступны.',
  RATE_MISSING: 'Для одной из валют пока нет курса.',
  ROTATION_STALE: 'Параллельно уже была сохранена другая ссылка восстановления.',
  RATE_LIMITED: 'Слишком много попыток. Подождите немного и повторите.',
  SESSION_CONTEXT_CHANGED: 'Активная сессия изменилась. Обновите данные и повторите действие.',
  UNAUTHORIZED: 'Сессия завершилась. Восстановите доступ и повторите действие.',
  UPGRADE_REQUIRED: 'Нужно обновить приложение.',
  USE_LOGOUT: 'Для текущего устройства используйте кнопку выхода.',
  VALIDATION: 'Проверьте заполненные данные.',
  VERSION_CONFLICT: 'Данные на сервере уже изменились. Обновите экран и повторите действие.',
  UNDO_CONFLICT: 'Созданный расход уже изменился, поэтому отменить его из разбора нельзя.',
  SPLIT_MISMATCH: 'Сумма частей должна совпадать с суммой платежа.',
  SPLIT_IN_USE: 'Одна из частей уже записана в историю. Сначала отмените её.',
  ALREADY_SPLIT: 'Это уже часть разделённого платежа.',
  EXPENSE_VOIDED: 'Платёж не прошёл, поэтому разделить его нельзя. Сначала «Учитывать всё равно».',
  BYBIT_KEY_NOT_READ_ONLY: 'Создайте для Moapp отдельный read-only API-ключ Bybit.',
  BYBIT_CARD_PERMISSION_MISSING: 'У API-ключа не включено разрешение Bybit Card.',
  BYBIT_RATE_LIMITED: 'Bybit временно ограничил частоту запросов. Подождите немного и повторите.',
  BYBIT_REJECTED: 'Bybit отклонил запрос. Проверьте ключ, регион и ограничения по IP.',
  BYBIT_UNAVAILABLE: 'Bybit сейчас недоступен. Повторите синхронизацию позже.',
  TBANK_STATEMENT_INVALID: 'Это не выписка Т‑Банка. Выгрузите операции на tbank.ru в формате CSV.',
  AI_NO_MONEY: 'На счёте провайдера нет денег.',
  AI_KEY_REJECTED: 'Провайдер не принял ключ.',
  AI_NO_SEARCH: 'Эта модель ответила без поиска в интернете, поэтому её подключить нельзя.',
  AI_PROVIDER_BROKEN: 'Провайдер не знает такую модель или адрес.',
  AI_PROVIDER_FAILED: 'Провайдер не ответил на запрос.',
  AI_URL_NOT_ALLOWED: 'Нужен внешний адрес, начинающийся с https://.',
  AI_KEY_REQUIRED: 'Чтобы сменить адрес, введите ключ заново.',
  AI_NO_PROVIDER: 'Добавьте провайдера в моде «Разбор с ИИ».',
  AI_NO_MERCHANT: 'У этой операции нет названия продавца.',
  AI_LIMIT: 'Больше провайдеров добавить нельзя.',
  WORKSPACE_NOT_FOUND: 'Пространство не найдено или доступ к нему закрыт.',
}

function localizeServerError(status: number, code: string, message: string) {
  if (/[А-Яа-яЁё]/.test(message)) return message
  return SERVER_ERROR_MESSAGES[code] ?? (status >= 500 ? 'Сервер временно недоступен. Повторите позже.' : status === 429 ? 'Слишком много попыток. Подождите немного и повторите.' : 'Не удалось выполнить запрос.')
}

export class WorkspaceApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) { super(message) }
}

export const isSessionContextChanged = (error: unknown): error is WorkspaceApiError => error instanceof WorkspaceApiError && error.status === 409 && error.code === 'SESSION_CONTEXT_CHANGED'
export const isWorkspaceNotFound = (error: unknown): error is WorkspaceApiError => error instanceof WorkspaceApiError && error.status === 404 && error.code === 'WORKSPACE_NOT_FOUND'
export const isObjectNotFound = (error: unknown): error is WorkspaceApiError => error instanceof WorkspaceApiError && error.status === 404 && error.code === 'NOT_FOUND'
export const isLinkInvalid = (error: unknown): error is WorkspaceApiError => error instanceof WorkspaceApiError && error.status === 410 && error.code === 'LINK_INVALID'
export const isRateLimited = (error: unknown): error is WorkspaceApiError => error instanceof WorkspaceApiError && error.status === 429

export function setSessionContext(session: SessionState | null): void {
  const next = session?.authenticated ? { user: session.user, currentSessionId: session.currentSessionId } : null
  // Выход или другой человек — данные мест с нуля (порядок загрузок и удалённые места ниже).
  if (!next || next.user.id !== context?.user.id) { placesLanded.clear(); gonePlaces.clear() }
  context = next
}
export const getSessionContext = () => context
export const blockWorkspaceMutations = () => { mutationsBlocked = true }
export const allowWorkspaceMutations = () => { mutationsBlocked = false }

function rememberSession<T extends SessionState>(session: T): T {
  setSessionContext(session)
  if (session.authenticated) allowWorkspaceMutations()
  return session
}
function assertMutationsAllowed() { if (mutationsBlocked) throw new WorkspaceApiError(410, 'UPGRADE_REQUIRED', 'Нужно обновить приложение') }
function workspacePath(workspaceId: string, suffix = '') { return `/api/workspaces/${encodeURIComponent(workspaceId)}${suffix}` }

function sessionContextChanged(): WorkspaceApiError {
  return new WorkspaceApiError(409, 'SESSION_CONTEXT_CHANGED', 'Активная сессия изменилась во время запроса')
}

function sameContext(left: ExpectedContext | null, right: ExpectedContext | null): boolean {
  return left?.user.id === right?.user.id && left?.currentSessionId === right?.currentSessionId
}

function assertCurrentContext(snapshot: ExpectedContext | null): void {
  if (!sameContext(snapshot, context)) throw sessionContextChanged()
}

function captureMutationContext(userId: string): ExpectedContext {
  if (!context || context.user.id !== userId) throw sessionContextChanged()
  return context
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

// navigator.onLine alone is unreliable (iOS reports "online" without connectivity), so the last transport
// outcome is tracked too: any completed response marks the server reachable, a failed fetch marks it lost.
let serverReachable = true
const reachabilityListeners = new Set<(reachable: boolean) => void>()
function setServerReachable(next: boolean) {
  if (serverReachable === next) return
  serverReachable = next
  for (const listener of reachabilityListeners) listener(next)
}
export const isServerReachable = () => serverReachable
export function subscribeServerReachability(listener: (reachable: boolean) => void): () => void {
  reachabilityListeners.add(listener)
  return () => { reachabilityListeners.delete(listener) }
}
/** Cheap connectivity check that never touches the session context. */
export async function probeServer(signal?: AbortSignal): Promise<boolean> {
  try { await fetch('/api/health', { signal, cache: 'no-store', credentials: 'omit' }); setServerReachable(true); return true }
  catch (error) { if (!isAbortError(error)) setServerReachable(false); return false }
}

function isAuthoritativeWorkspaceError(error: unknown): boolean {
  return error instanceof WorkspaceApiError && (
    error.status === 401 || error.status === 409 ||
    (error.status === 404 && error.code === 'WORKSPACE_NOT_FOUND') ||
    (error.status === 410 && error.code === 'UPGRADE_REQUIRED')
  )
}

export async function request<T>(url: string, options: RequestOptions = {}): Promise<T> {
  const { suppressExpectedContext = false, headers: suppliedHeaders, ...init } = options
  const headers = new Headers(suppliedHeaders)
  if (init.body !== undefined && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  if (!suppressExpectedContext && context) {
    headers.set('X-Moapp-Expected-User-Id', context.user.id)
    headers.set('X-Moapp-Expected-Session-Id', context.currentSessionId)
  }
  // Reachability belongs to the current session: an answer or a transport failure of a request sent by an earlier
  // session (the person or the session changed while it was on its way) says nothing about the network of this one.
  const sender = context
  const reachable = (next: boolean) => { if (sameContext(sender, context)) setServerReachable(next) }
  let response: Response
  try { response = await fetch(url, { ...init, headers, credentials: 'include' }) }
  catch (error) {
    // Only a transport failure means the server is unreachable; an aborted request says nothing about the network.
    if (!isAbortError(error)) reachable(false)
    throw error
  }
  reachable(true)
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as ErrorEnvelope
    const code = body.error?.code ?? 'REQUEST_ERROR'
    const message = body.error?.message ?? body.message ?? 'Не удалось выполнить запрос'
    throw new WorkspaceApiError(response.status, code, localizeServerError(response.status, code, message), body.error?.details)
  }
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

// Identity/session. GET /session deliberately does not send stale-tab headers.
export async function getSession(signal?: AbortSignal): Promise<SessionState> {
  const session = await request<SessionState>('/api/session', { signal, suppressExpectedContext: true })
  // A mocked/custom fetch may resolve even after abort. Never let that late
  // response restore the API identity context after an explicit logout.
  if (signal?.aborted) throw new DOMException('The operation was aborted', 'AbortError')
  // Merely observing a cookie is not enough to lift an explicit logout fence.
  // The App does that only after its transition epoch accepts this response.
  setSessionContext(session)
  return session
}
export async function logout(signal?: AbortSignal): Promise<void> { await request<void>('/api/session', { method: 'DELETE', signal }) }
/** Used only for the persisted offline-logout marker before normal hydration. */
export async function logoutExpected(userId: string, sessionId: string, signal?: AbortSignal): Promise<void> {
  await request<void>('/api/session', { method: 'DELETE', signal, suppressExpectedContext: true, headers: {
    'X-Moapp-Expected-User-Id': userId, 'X-Moapp-Expected-Session-Id': sessionId,
  } })
}
export async function createIdentity(displayName: string, signal?: AbortSignal): Promise<AuthenticatedSession> {
  return rememberSession(await request<AuthenticatedSession>('/api/identity', { method: 'POST', body: JSON.stringify({ displayName }), signal }))
}
export function updateProfile(displayName: string, signal?: AbortSignal) { assertMutationsAllowed(); return request<{ user: UserProfile }>('/api/me', { method: 'PATCH', body: JSON.stringify({ displayName }), signal }) }
export function listSessions(signal?: AbortSignal) { return request<{ sessions: DeviceSession[]; connections?: OAuthConnection[] }>('/api/me/sessions', { signal }) }
export async function disconnectOAuth(id: string) {
  assertMutationsAllowed()
  return request<void>(`/api/me/connections/${encodeURIComponent(id)}`, { method: 'DELETE' })
}
export async function logoutEverywhere() {
  assertMutationsAllowed()
  return request<void>('/api/me/sessions', { method: 'DELETE' })
}
export function updateAccountSettings(settings: SettingsPatch<AccountSettings>, signal?: AbortSignal) { assertMutationsAllowed(); return request<{ settings: AccountSettings }>('/api/me/settings', { method: 'PATCH', body: JSON.stringify({ settings }), signal }) }
export function updateMemberSettings(workspaceId: string, settings: SettingsPatch<MemberSettings>, signal?: AbortSignal) { assertMutationsAllowed(); return request<{ settings: MemberSettings }>(workspacePath(workspaceId, '/me/settings'), { method: 'PATCH', body: JSON.stringify({ settings }), signal }) }
export async function revokeSession(sessionId: string, signal?: AbortSignal): Promise<void> { assertMutationsAllowed(); return request<void>(`/api/me/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE', signal }) }

// Workspaces and membership.
export function listWorkspaces(signal?: AbortSignal) { return request<{ workspaces: WorkspaceSummary[] }>('/api/workspaces', { signal }) }
export function createWorkspace(id: string, name: string, currency: string, signal?: AbortSignal) { assertMutationsAllowed(); return request<{ workspace: WorkspaceSummary }>('/api/workspaces', { method: 'POST', body: JSON.stringify({ id, name, currency }), signal }) }
export function renameWorkspace(workspaceId: string, name: string, version: number, signal?: AbortSignal) { assertMutationsAllowed(); return request<{ workspace: WorkspaceSummary }>(workspacePath(workspaceId), { method: 'PATCH', body: JSON.stringify({ name, version }), signal }) }
export function changeWorkspaceCurrency(workspaceId: string, currency: string, version: number, signal?: AbortSignal) { assertMutationsAllowed(); return request<{ workspace: WorkspaceSummary }>(workspacePath(workspaceId), { method: 'PATCH', body: JSON.stringify({ currency, version }), signal }) }
export function listMembers(workspaceId: string, signal?: AbortSignal) { return request<{ members: Participant[] }>(workspacePath(workspaceId, '/members'), { signal }) }
export async function removeMember(workspaceId: string, userId: string, signal?: AbortSignal): Promise<void> { assertMutationsAllowed(); return request<void>(workspacePath(workspaceId, `/members/${encodeURIComponent(userId)}`), { method: 'DELETE', signal }) }
export async function leaveWorkspace(workspaceId: string, signal?: AbortSignal): Promise<void> { assertMutationsAllowed(); return request<void>(workspacePath(workspaceId, '/members/me'), { method: 'DELETE', signal }) }
export function transferOwnership(workspaceId: string, userId: string, version: number, signal?: AbortSignal) { assertMutationsAllowed(); return request<{ workspace: WorkspaceSummary }>(workspacePath(workspaceId, '/transfer-ownership'), { method: 'POST', body: JSON.stringify({ userId, version }), signal }) }

// Invitations and capability previews deliberately suppress identity headers.
export function listInvitations(workspaceId: string, signal?: AbortSignal) { return request<{ invitations: InvitationMetadata[] }>(workspacePath(workspaceId, '/invitations'), { signal }) }
export function createInvitation(workspaceId: string, ttlHours?: number, signal?: AbortSignal) {
  assertMutationsAllowed()
  const body = ttlHours === undefined ? {} : { ttlHours }
  return request<{ invitation: InvitationMetadata; url: string }>(workspacePath(workspaceId, '/invitations'), { method: 'POST', body: JSON.stringify(body), signal })
}
export async function revokeInvitation(workspaceId: string, invitationId: string, signal?: AbortSignal): Promise<void> { assertMutationsAllowed(); return request<void>(workspacePath(workspaceId, `/invitations/${encodeURIComponent(invitationId)}`), { method: 'DELETE', signal }) }
export function previewInvitation(token: string, signal?: AbortSignal) { return request<InvitationPreview>('/api/access/invitations/preview', { method: 'POST', body: JSON.stringify({ token }), signal, suppressExpectedContext: true }) }
export function acceptInvitation(token: string, signal?: AbortSignal) { assertMutationsAllowed(); return request<{ workspace: WorkspaceSummary }>('/api/access/invitations/accept', { method: 'POST', body: JSON.stringify({ token }), signal }) }

export function createDeviceLink(signal?: AbortSignal) { assertMutationsAllowed(); return request<{ deviceLink: DeviceLinkMetadata; url: string }>('/api/me/device-links', { method: 'POST', body: JSON.stringify({}), signal }) }
export function previewDeviceLink(token: string, signal?: AbortSignal) { return request<DeviceLinkPreview>('/api/access/device-links/preview', { method: 'POST', body: JSON.stringify({ token }), signal, suppressExpectedContext: true }) }
export async function acceptDeviceLink(token: string, attemptToken: string, signal?: AbortSignal): Promise<AuthenticatedSession> {
  const session = await request<AuthenticatedSession>('/api/access/device-links/accept', { method: 'POST', body: JSON.stringify({ token, attemptToken }), signal })
  return rememberSession(session)
}

export function prepareInitialOrManualRecovery(signal?: AbortSignal) { assertMutationsAllowed(); return request<RecoveryPrepareResponse>('/api/me/recovery/rotation/prepare', { method: 'POST', body: JSON.stringify({}), signal }) }
export async function completeInitialOrManualRecovery(completionToken: string, signal?: AbortSignal): Promise<AuthenticatedSession> {
  return rememberSession(await request<AuthenticatedSession>('/api/me/recovery/rotation/complete', { method: 'POST', body: JSON.stringify({ completionToken }), signal }))
}
export function previewRecovery(token: string, signal?: AbortSignal) { return request<RecoveryPreview>('/api/access/recovery/preview', { method: 'POST', body: JSON.stringify({ token }), signal, suppressExpectedContext: true }) }
export function prepareRecovery(token: string, signal?: AbortSignal) { return request<RecoveryPrepareResponse>('/api/access/recovery/prepare', { method: 'POST', body: JSON.stringify({ token }), signal }) }
export async function completeRecovery(completionToken: string, signal?: AbortSignal): Promise<AuthenticatedSession> {
  return rememberSession(await request<AuthenticatedSession>('/api/access/recovery/complete', { method: 'POST', body: JSON.stringify({ completionToken }), signal }))
}
export async function legacyClaim(pin: string, displayName: string, attemptToken: string, signal?: AbortSignal): Promise<AuthenticatedSession> {
  return rememberSession(await request<AuthenticatedSession>('/api/legacy-claim', { method: 'POST', body: JSON.stringify({ pin, displayName, attemptToken }), signal }))
}

// Tenant-scoped domain API.  Workspace ID is deliberately the first argument.
/*
 * Места «Денег» меняются мимо очереди (createPlace, updatePlace, deletePlace, putPlaceAmount) и приходят с загрузками
 * пространства. Порядок у них один — номера.
 *
 * Номер берётся прямо перед сетевым запросом: у загрузки — после ожидания очереди трат (getBootstrap), у правки — при
 * отправке. Данные ложатся на экран (а оттуда — в кэш телефона), только если после их номера не легло ничего новее:
 * места загрузки — в withLoadedPlaces, ответы на создание и сумму — по `fresh` из directChange. Ответ сервера с его
 * данными — подтверждённая правка, а у повтора создания и 409 с сохранённым местом — ложится с номером, выданным при
 * отправке: загрузки, ушедшие до отправки, после него не ложатся, а ушедшие после — ложатся, когда бы ни пришёл ответ.
 * Поздний ответ нового номера не получает. Исход неизвестен (транспортная ошибка, 5xx, потерянный ответ) — сервер мог
 * записать в любой момент до конца запроса: устаревают загрузки, ушедшие до его конца. Отказ 4xx ничего не записал и
 * ничего не сдвигает.
 *
 * Название — по версии: более новая известная версия места не откатывается более старой загрузкой. Удалённым место
 * считается только по слову сервера — свой успешный DELETE или 404 (forgetPlace); отсутствие в загрузке место не
 * «хоронит», и следующая загрузка, где оно есть, его вернёт.
 *
 * Правка принадлежит человеку и сессии, с которыми ушла, и тому, кто её отправил (signal): сменились или отменили —
 * её ответ ничего не трогает, ни номеров, ни данных. Две вкладки с общим кэшем друг друга не видят — принятое
 * ограничение.
 */
let placeClock = 0
const placesLanded = new Map<string, number>()
const gonePlaces = new Map<string, Set<string>>()
const placesTicket = () => ++placeClock
/** Легли данные с номером `ticket`: всё, что ушло раньше, им уже не перекрыть. */
function placesLandedAt(workspaceId: string, ticket: number) { placesLanded.set(workspaceId, Math.max(ticket, placesLanded.get(workspaceId) ?? 0)) }
/** Исход правки неизвестен: она могла записаться до самого конца запроса — номер на этот момент. */
function placesChanged(workspaceId: string) { placesLandedAt(workspaceId, ++placeClock) }
// Отказ 4xx — сервер ничего не записал. Транспортная ошибка или 5xx — мог записать.
const refused = (error: unknown) => error instanceof WorkspaceApiError && error.status >= 400 && error.status < 500
/** Ответ правки места: `fresh` — после отправки не легло ничего новее, и ответ может лечь на экран. */
export type PlaceAnswer<T> = { value: T; fresh: boolean }
async function directChange<T>(workspaceId: string, signal: AbortSignal | undefined, send: () => Promise<T>): Promise<PlaceAnswer<T>> {
  const snapshot = context
  const ticket = placesTicket()
  // Человек или сессия сменились, отправивший отменил — ответ уже не свой: ничего не трогаем.
  const own = () => {
    assertCurrentContext(snapshot)
    if (signal?.aborted) throw new DOMException('The operation was aborted', 'AbortError')
  }
  let value: T
  try {
    value = await send()
  } catch (error) {
    own()
    if (!refused(error)) placesChanged(workspaceId)
    throw error
  }
  own()
  const fresh = ticket >= (placesLanded.get(workspaceId) ?? 0)
  placesLandedAt(workspaceId, ticket)
  return { value, fresh }
}
/** Та же сессия, что `snapshot` (getSessionContext() в начале действия): человек и сессия не сменились. */
export const isSameSession = (snapshot: ExpectedContext | null) => sameContext(snapshot, context)
/** Сервер сказал, что место удалено: телефон его больше не покажет, сколько бы старых данных о нём ни пришло. */
export function forgetPlace(workspaceId: string, placeId: string) {
  const gone = gonePlaces.get(workspaceId) ?? new Set<string>()
  gone.add(placeId)
  gonePlaces.set(workspaceId, gone)
}
export const isPlaceGone = (workspaceId: string, placeId: string) => gonePlaces.get(workspaceId)?.has(placeId) ?? false
function withoutGone<T extends PlaceData>(workspaceId: string, data: T): T {
  const gone = gonePlaces.get(workspaceId)
  if (!gone?.size || (!(data.places ?? []).some((place) => gone.has(place.id)) && !(data.placeAmounts ?? []).some((amount) => gone.has(amount.placeId)))) return data
  for (const id of gone) data = { ...data, ...withoutPlace(data, id) }
  return data
}
/** Места загрузки, но место, которое телефон уже знает в более новой версии, остаётся своим. */
function keepNewerVersions(current: PlaceData['places'], incoming: PlaceData['places']) {
  const known = new Map((current ?? []).map((place) => [place.id, place]))
  if (!incoming || !incoming.some((place) => (known.get(place.id)?.version ?? 0) > place.version)) return incoming
  return incoming.map((place) => ((known.get(place.id)?.version ?? 0) > place.version ? known.get(place.id)! : place))
}
/**
 * Места загрузки с номером `ticket` поверх нынешних `current`. После её номера легло что-то новее — остаются нынешние
 * места, остальное берётся из загрузки как обычно.
 */
export function withLoadedPlaces<T extends PlaceData>(workspaceId: string, ticket: number, current: PlaceData | null | undefined, incoming: T): T {
  const landed = placesLanded.get(workspaceId) ?? 0
  if (current && ticket < landed) return withoutGone(workspaceId, { ...incoming, ...placeData(current) })
  placesLandedAt(workspaceId, ticket)
  return withoutGone(workspaceId, { ...incoming, places: keepNewerVersions(current?.places, incoming.places) })
}
/**
 * Данные из копии телефона (запуск, нет сети). Копия идёт за экраном и новее его не бывает: места на экране остаются,
 * копия их только заполняет, если на экране их ещё нет.
 */
export function withPhonePlaces<T extends PlaceData>(workspaceId: string, current: PlaceData | null | undefined, incoming: T): T {
  return withoutGone(workspaceId, current?.places ? { ...incoming, ...placeData(current) } : incoming)
}

/** `ticket` — номер мест этой загрузки (withLoadedPlaces); у копии телефона (offline) он не нужен. */
export async function getBootstrap(workspaceId: string, signal?: AbortSignal): Promise<{ data: WorkspaceBootstrap; offline: boolean; ticket: number }> {
  const snapshot = context
  try {
    // Снимок без изменения, которое ещё в пути, вытеснил бы его из списка до следующей загрузки.
    const sending = afterSends(workspaceId, signal)
    if (sending) await sending
    // Номер — прямо перед запросом: всё, что ушло раньше, сервер уже учтёт.
    const ticket = placesTicket()
    // Курсы по дням и «сегодня» сервер считает по календарю телефона.
    const answer = await request<WorkspaceBootstrap>(workspacePath(workspaceId, `/bootstrap?tz=${encodeURIComponent(appTimeZone())}`), { signal })
    assertCurrentContext(snapshot)
    if (answer.workspaceId !== workspaceId) throw new WorkspaceApiError(409, 'WORKSPACE_RESPONSE_MISMATCH', 'Ответ сервера относится к другому пространству')
    // Неотправленные изменения настроек перекрывают ответ сервера, пока не уйдут.
    const data = snapshot ? withMemberSettings(snapshot.user.id, answer) : answer
    if (snapshot) {
      // Места в кэш кладёт тот, кто кладёт их на экран (withLoadedPlaces в App): кэш идёт за экраном в одном порядке.
      await cacheBootstrap(snapshot.user.id, workspaceId, data, { keepPlaces: true })
      assertCurrentContext(snapshot)
    }
    return { data, offline: false, ticket }
  } catch (error) {
    // These responses are authoritative access changes, not offline failures.
    // Falling back to a cached bootstrap here would keep a removed workspace
    // visible or let a stale tab render data for the wrong session.
    if (isAbortError(error) || isAuthoritativeWorkspaceError(error)) throw error
    const cached = snapshot ? await readCachedBootstrap(snapshot.user.id, workspaceId) : undefined
    assertCurrentContext(snapshot)
    if (snapshot && cached?.workspaceId === workspaceId) return { data: withMemberSettings(snapshot.user.id, cached), offline: true, ticket: 0 }
    throw error
  }
}
// Уточнение не загружает пространство заново и не пишет старые записи поверх новых.
export async function getUpdatedRates(workspaceId: string, signal: AbortSignal) {
  const snapshot = context
  const result = await request<Pick<WorkspaceBootstrap, 'workspaceId' | 'rates'>>(
    workspacePath(workspaceId, `/bootstrap?tz=${encodeURIComponent(appTimeZone())}&afterRates=1`), { signal })
  assertCurrentContext(snapshot)
  if (result.workspaceId !== workspaceId) throw new WorkspaceApiError(409, 'WORKSPACE_RESPONSE_MISMATCH', 'Ответ сервера относится к другому пространству')
  return result.rates
}

// Страница записей новее → старше; `to` — ISO-момент включительно, `cursor` — nextCursor прошлой страницы.
export function listExpenses(workspaceId: string, options: { to?: string; cursor?: string; limit?: number } = {}, signal?: AbortSignal) {
  const query = new URLSearchParams()
  if (options.to) query.set('to', options.to)
  if (options.cursor) query.set('cursor', options.cursor)
  if (options.limit) query.set('limit', String(options.limit))
  const suffix = query.size ? `?${query}` : ''
  return request<{ expenses: Expense[]; nextCursor: string | null }>(workspacePath(workspaceId, `/expenses${suffix}`), { signal })
}
export function getExpense(workspaceId: string, expenseId: string, signal?: AbortSignal) { return request<Expense>(workspacePath(workspaceId, `/expenses/${encodeURIComponent(expenseId)}`), { signal }) }
export function createExpense(workspaceId: string, expense: Omit<Expense, 'createdAt' | 'updatedAt' | 'version' | 'deletedAt' | 'pending'>, signal?: AbortSignal) { assertMutationsAllowed(); return request<Expense>(workspacePath(workspaceId, '/expenses'), { method: 'POST', body: JSON.stringify(expense), signal }) }
export function updateExpense(workspaceId: string, expenseId: string, update: Partial<Expense> & Pick<Expense, 'version'>, signal?: AbortSignal) { assertMutationsAllowed(); return request<Expense>(workspacePath(workspaceId, `/expenses/${encodeURIComponent(expenseId)}`), { method: 'PATCH', body: JSON.stringify(update), signal }) }
export function includeExpense(workspaceId: string, expenseId: string, version: number, signal?: AbortSignal) { assertMutationsAllowed(); return request<Expense>(workspacePath(workspaceId, `/expenses/${encodeURIComponent(expenseId)}/include`), { method: 'POST', body: JSON.stringify({ version }), signal }) }
export async function deleteExpense(workspaceId: string, expenseId: string, version: number, signal?: AbortSignal): Promise<void> { assertMutationsAllowed(); return request<void>(workspacePath(workspaceId, `/expenses/${encodeURIComponent(expenseId)}`), { method: 'DELETE', body: JSON.stringify({ version }), signal }) }
/** Одна запись расходится на части: первая остаётся тем же расходом, остальные становятся новыми и наследуют её категорию. */
export function splitExpense(workspaceId: string, expenseId: string, version: number, amounts: number[], signal?: AbortSignal) {
  assertMutationsAllowed()
  const parts: ExpenseSplitPart[] = amounts.map((amountMinor) => ({ amountMinor }))
  return request<{ expenses: Expense[] }>(workspacePath(workspaceId, `/expenses/${encodeURIComponent(expenseId)}/split`), { method: 'POST', body: JSON.stringify({ version, parts }), signal })
}

export type GoalChanges = {
  amountMinor?: number
  months?: { month: string; amountMinor: number | null }[]
  obligatoryCategoryIds?: string[]
}

// Прямые записи не повторяем сами: сервер мог уже принять изменение. Время включает
// чтение JSON. Сигнал шторки остаётся отдельным, чтобы после таймаута можно было повторить.
export const DIRECT_SAVE_MS = 8_000
export const saveTimeout = () => new WorkspaceApiError(0, 'SAVE_TIMEOUT', 'Нет ответа от сервера. Попробуйте ещё раз.')

async function directRequest<T>(url: string, options: RequestOptions, waitMs = DIRECT_SAVE_MS): Promise<T> {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  if (options.signal?.aborted) throw new DOMException('The operation was aborted', 'AbortError')
  options.signal?.addEventListener('abort', cancel)
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { reject(saveTimeout()); controller.abort() }, waitMs)
  })
  try {
    return await Promise.race([request<T>(url, { ...options, signal: controller.signal }), limit])
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', cancel)
  }
}

export function putGoal(workspaceId: string, changes: GoalChanges, tz = appTimeZone()) {
  assertMutationsAllowed()
  return directRequest<Goal & { categories?: Category[] }>(workspacePath(workspaceId, '/goal'), { method: 'PUT', body: JSON.stringify({ ...changes, tz }) })
}

export function deleteGoal(workspaceId: string, tz = appTimeZone()) {
  assertMutationsAllowed()
  return directRequest<Goal>(workspacePath(workspaceId, `/goal?tz=${encodeURIComponent(tz)}`), { method: 'DELETE' })
}

export function listCategories(workspaceId: string, signal?: AbortSignal) { return request<{ categories: Category[] }>(workspacePath(workspaceId, '/categories'), { signal }) }
export function createCategory(workspaceId: string, category: Omit<Category, 'obligatory' | 'version' | 'createdAt' | 'updatedAt' | 'archivedAt'>, signal?: AbortSignal) {
  assertMutationsAllowed()
  const { id, name, placement, sortOrder, color, emoji } = category
  return request<Category>(workspacePath(workspaceId, '/categories'), { method: 'POST', body: JSON.stringify({ id, name, placement, sortOrder, color, emoji: emoji ?? null }), signal })
}
export function updateCategory(workspaceId: string, categoryId: string, update: Partial<Omit<Category, 'obligatory'>> & Pick<Category, 'version'>, signal?: AbortSignal) {
  assertMutationsAllowed()
  const { name, placement, sortOrder, color, emoji, archivedAt, version } = update
  return request<Category>(workspacePath(workspaceId, `/categories/${encodeURIComponent(categoryId)}`), { method: 'PATCH', body: JSON.stringify({ name, placement, sortOrder, color, emoji, archivedAt, version }), signal })
}
export async function deleteCategory(workspaceId: string, categoryId: string, version: number, signal?: AbortSignal): Promise<void> { assertMutationsAllowed(); return request<void>(workspacePath(workspaceId, `/categories/${encodeURIComponent(categoryId)}`), { method: 'DELETE', body: JSON.stringify({ version }), signal }) }
export function listTags(workspaceId: string, signal?: AbortSignal) { return request<{ tags: Tag[] }>(workspacePath(workspaceId, '/tags'), { signal }) }
export function createTag(workspaceId: string, input: { name: string; color?: string | null; id?: string }, signal?: AbortSignal) { assertMutationsAllowed(); return request<Tag>(workspacePath(workspaceId, '/tags'), { method: 'POST', body: JSON.stringify({ id: input.id ?? crypto.randomUUID(), name: input.name, color: input.color ?? null }), signal }) }
export function updateTag(workspaceId: string, tagId: string, update: { name?: string; color?: string | null; sortOrder?: number; version: number }, signal?: AbortSignal) { assertMutationsAllowed(); return request<Tag>(workspacePath(workspaceId, `/tags/${encodeURIComponent(tagId)}`), { method: 'PATCH', body: JSON.stringify(update), signal }) }
export async function deleteTag(workspaceId: string, tagId: string, version: number, signal?: AbortSignal): Promise<void> { assertMutationsAllowed(); return request<void>(workspacePath(workspaceId, `/tags/${encodeURIComponent(tagId)}`), { method: 'DELETE', body: JSON.stringify({ version }), signal }) }
/*
 * Места «Денег» меняются только при сети, как категории: offline-операций у них нет. Место создаётся сразу с первой
 * суммой; сумма дня — последний сохранивший побеждает; удаление — архив, повтор безвреден.
 */
const placePath = (workspaceId: string, placeId = '', suffix = '') => workspacePath(workspaceId, `/places${placeId ? `/${encodeURIComponent(placeId)}` : ''}${suffix}`)
/**
 * Сохранённое место с последней суммой. `conflict` — повтор с тем же id и другими полями: сервер ничего не записал и
 * ответил 409 тем, что сохранено (у удалённого места есть archivedAt). Сохранённое ложится так же, как ответ на
 * создание: с номером отправки.
 */
type PriceInput = { shares: string; price: string }
export type NewPosition = PriceInput & { id: string; name: string; currency: string; moex?: MoexPaper }

export type MoexMatch = MoexPaper & { shortname: string; isin: string | null }
export type SavedPosition = { position: PlacePosition; day: PositionDay }

export function searchMoex(workspaceId: string, query: string, signal: AbortSignal) {
  return directRequest<{ securities: MoexMatch[] }>(workspacePath(workspaceId, `/moex/search?q=${encodeURIComponent(query)}`), { signal })
}

export function previewMoex(workspaceId: string, paper: MoexPaper, signal: AbortSignal) {
  const query = new URLSearchParams(paper)
  return directRequest<{ priceE4: number; priceDay: string; currency: string }>(workspacePath(workspaceId, `/moex/quote?${query}`), { signal })
}

export function refreshMoex(workspaceId: string, id: string, signal: AbortSignal) {
  assertMutationsAllowed()
  const url = workspacePath(workspaceId, `/positions/${encodeURIComponent(id)}/moex`)
  return directChange(workspaceId, signal, () => directRequest<SavedPosition>(url, {
    method: 'POST', body: JSON.stringify({ refresh: true, tz: appTimeZone() }), signal,
  })).then((answer) => answer.value)
}
type SavedPlace = { place: Place; amount: PlaceAmount | null } & Pick<PlaceData, 'positions' | 'positionDays'>
export type CreatedPlace = SavedPlace & { conflict: boolean }
type NewPlace = { id: string; name: string; currency: string; day: string } & (
  | { kind?: 'sum'; amountMinor: number; positions?: never }
  | { kind: 'shares'; positions?: NewPosition[]; amountMinor?: never }
)
export function createPlace(workspaceId: string, input: NewPlace, signal?: AbortSignal): Promise<PlaceAnswer<CreatedPlace>> {
  assertMutationsAllowed()
  const { id, name, currency, amountMinor, day, kind, positions } = input
  return directChange(workspaceId, signal, async () => {
    try {
      return { ...await directRequest<SavedPlace>(placePath(workspaceId), { method: 'POST', body: JSON.stringify({ id, name, currency, amountMinor, day, kind, positions }), signal }), conflict: false }
    } catch (error) {
      const current = error instanceof WorkspaceApiError && error.code === 'IDEMPOTENCY_CONFLICT' ? (error.details as { current?: SavedPlace } | undefined)?.current : undefined
      if (current) return { ...current, conflict: true }
      throw error
    }
  })
}
// Название сверяет версия, удалённое место сервер не возвращает: этим ответам `fresh` не нужен.
export function updatePlace(workspaceId: string, placeId: string, update: { name?: string; sortOrder?: number; version: number }, signal?: AbortSignal): Promise<Place> {
  assertMutationsAllowed()
  return directChange(workspaceId, signal, () => directRequest<Place>(placePath(workspaceId, placeId), { method: 'PATCH', body: JSON.stringify(update), signal })).then((answer) => answer.value)
}
export function deletePlace(workspaceId: string, placeId: string, signal?: AbortSignal): Promise<Place> {
  assertMutationsAllowed()
  return directChange(workspaceId, signal, () => directRequest<Place>(placePath(workspaceId, placeId), { method: 'DELETE', body: JSON.stringify({}), signal })).then((answer) => answer.value)
}
export function putPlaceAmount(workspaceId: string, placeId: string, day: string, amountMinor: number, signal?: AbortSignal, waitMs?: number): Promise<PlaceAnswer<PlaceAmount>> {
  assertMutationsAllowed()
  return directChange(workspaceId, signal, () => directRequest<PlaceAmount>(placePath(workspaceId, placeId, `/amounts/${encodeURIComponent(day)}`), { method: 'PUT', body: JSON.stringify({ amountMinor }), signal }, waitMs))
}
// Новую строку отличает валюта. В правке moex: null снимает привязку.
export type PositionChange = NewPosition | { id: string; removed: true }
  | ({ id: string; name?: string; version?: number; moex?: MoexPaper | null } & Partial<PriceInput>)
export type SavedStocks = { place: Place; positions: PlacePosition[]; positionDays: PositionDay[] }

export function saveStocks(workspaceId: string, placeId: string,
  input: { day: string; name?: string; version?: number; positions: PositionChange[] }, signal?: AbortSignal) {
  assertMutationsAllowed()
  return directChange(workspaceId, signal, () => directRequest<SavedStocks>(placePath(workspaceId, placeId), {
    method: 'PUT', body: JSON.stringify(input), signal,
  }))
}

// Первый ответ сразу виден. Если пересчёт ещё идёт, уточняем один раз, без опроса по таймеру.
// Неудача уточнения оставляет на экране уже полученный расчёт.
export async function readReport<T extends { ratesPending?: boolean }>(
  load: (afterRates: boolean) => Promise<T>, signal: AbortSignal, show: (data: T) => void,
) {
  const data = await load(false)
  if (signal.aborted) return
  show(data)
  if (data.ratesPending) void load(true).then((updated) => {
    if (!signal.aborted) show(updated)
  }).catch(() => {})
}

// Аналитику сервер считает по тому, что уже получил, поэтому запрос ждёт, пока уйдут изменения, сделанные до него.
export async function getAnalytics(workspaceId: string, from: string, to: string, currency: string, filter: { categoryId?: string; tagId?: string } = {}, signal?: AbortSignal, afterRates = false) {
  const query = new URLSearchParams({ from, to, currency, tz: appTimeZone() }); if (filter.categoryId) query.set('categoryId', filter.categoryId); if (filter.tagId) query.set('tagId', filter.tagId)
  if (afterRates) query.set('afterRates', '1')
  const sending = afterSends(workspaceId, signal)
  if (sending) await sending
  return request<AnalyticsData>(workspacePath(workspaceId, `/analytics?${query}`), { signal })
}
/** Пришло и ушло за период `from`…`to` и по месяцам с `seriesFrom`: дни считаются по календарю телефона. Как и
 *  аналитика, запрос ждёт, пока уйдут изменения, сделанные до него. */
export async function getBalance(workspaceId: string, period: { from: string; to: string; seriesFrom: string; sources?: 6; withSplit?: boolean }, currency: string, signal?: AbortSignal, afterRates = false) {
  const query = new URLSearchParams({ from: period.from, to: period.to, seriesFrom: period.seriesFrom, currency, tz: appTimeZone() })
  if (period.sources) query.set('sources', String(period.sources))
  if (period.withSplit) query.set('split', '1')
  if (afterRates) query.set('afterRates', '1')
  const sending = afterSends(workspaceId, signal)
  if (sending) await sending
  return request<BalanceData>(workspacePath(workspaceId, `/analytics/balance?${query}`), { signal })
}

/* Категории доходов: свой список, отдельный от трат, с общим порядком. Скрытая категория остаётся у старых записей. */
export function listIncomeCategories(workspaceId: string, signal?: AbortSignal) { return request<{ categories: IncomeCategory[] }>(workspacePath(workspaceId, '/income-categories?includeArchived=true'), { signal }) }
export function createIncomeCategory(workspaceId: string, category: Pick<IncomeCategory, 'id' | 'name' | 'color'> & { emoji?: string | null }, signal?: AbortSignal) {
  assertMutationsAllowed()
  const { id, name, color, emoji } = category
  return request<IncomeCategory>(workspacePath(workspaceId, '/income-categories'), { method: 'POST', body: JSON.stringify({ id, name, color, emoji: emoji ?? null }), signal })
}
/** Правка категории дохода: уходят только переданные поля. Места в ней нет — порядок меняет только перестановка
 *  (`reorderIncomeCategories`): место из правки записало бы на сервер перестановку, которую он не принял. */
export function updateIncomeCategory(workspaceId: string, categoryId: string, update: Partial<Pick<IncomeCategory, 'name' | 'color' | 'emoji' | 'archivedAt'>> & Pick<IncomeCategory, 'version'>, signal?: AbortSignal) {
  assertMutationsAllowed()
  const { name, color, emoji, archivedAt, version } = update
  return request<IncomeCategory>(workspacePath(workspaceId, `/income-categories/${encodeURIComponent(categoryId)}`), { method: 'PATCH', body: JSON.stringify({ name, color, emoji, archivedAt, version }), signal })
}
/** Новый порядок всех видимых категорий доходов, общий для пространства. */
export function reorderIncomeCategories(workspaceId: string, ids: string[], signal?: AbortSignal) {
  assertMutationsAllowed()
  return request<{ categories: IncomeCategory[] }>(workspacePath(workspaceId, '/income-categories/order'), { method: 'PUT', body: JSON.stringify({ ids }), signal })
}

/*
 * Моды пространства: каталог целиком, у добавленных — их состояние. Добавить и убрать мод может любой участник;
 * убранный мод оставляет неразобранные операции в очереди. Незнакомые этому клиенту моды не показываются.
 */
const KNOWN_MODS: readonly string[] = ['bybit-card', 'tbank', 'ai'] satisfies readonly WorkspaceMod['id'][]
const knownMods = (result: { mods: Array<{ id: string }> }) => result.mods.filter((mod): mod is WorkspaceMod => KNOWN_MODS.includes(mod.id))
const modPath = (workspaceId: string, modId: WorkspaceMod['id']) => workspacePath(workspaceId, `/mods/${encodeURIComponent(modId)}`)
export async function listMods(workspaceId: string, signal?: AbortSignal): Promise<WorkspaceMod[]> {
  return knownMods(await request<{ mods: Array<{ id: string }> }>(workspacePath(workspaceId, '/mods'), { signal }))
}
export async function addMod(workspaceId: string, modId: WorkspaceMod['id'], signal?: AbortSignal): Promise<WorkspaceMod[]> {
  assertMutationsAllowed()
  return knownMods(await request<{ mods: Array<{ id: string }> }>(modPath(workspaceId, modId), { method: 'PUT', body: JSON.stringify({}), signal }))
}
export async function removeMod(workspaceId: string, modId: WorkspaceMod['id'], signal?: AbortSignal): Promise<WorkspaceMod[]> {
  assertMutationsAllowed()
  return knownMods(await request<{ mods: Array<{ id: string }> }>(modPath(workspaceId, modId), { method: 'DELETE', body: JSON.stringify({}), signal }))
}

const aiPath = (workspaceId: string, suffix = '') => workspacePath(workspaceId, `/integrations/ai${suffix}`)
const aiProviderPath = (workspaceId: string, id: string, suffix = '') => aiPath(workspaceId, `/providers/${encodeURIComponent(id)}${suffix}`)
type AiDraft = { model?: string; format?: AiFormat; baseUrl?: string; apiKey?: string; enabled?: boolean }
export const getAiSettings = (workspaceId: string, signal?: AbortSignal) => request<AiSettings>(aiPath(workspaceId), { signal })
export async function addAiProvider(workspaceId: string, draft: AiDraft & { kind: AiKind; apiKey: string }): Promise<AiSettings> {
  assertMutationsAllowed()
  return request<AiSettings>(aiPath(workspaceId, '/providers'), { method: 'POST', body: JSON.stringify(draft) })
}
export async function updateAiProvider(workspaceId: string, id: string, draft: AiDraft): Promise<AiSettings> {
  assertMutationsAllowed()
  return request<AiSettings>(aiProviderPath(workspaceId, id), { method: 'PATCH', body: JSON.stringify(draft) })
}
export async function checkAiProvider(workspaceId: string, id: string): Promise<AiSettings> {
  assertMutationsAllowed()
  return request<AiSettings>(aiProviderPath(workspaceId, id, '/check'), { method: 'POST', body: JSON.stringify({}) })
}
export async function moveAiProvider(workspaceId: string, id: string, direction: 'up' | 'down'): Promise<AiSettings> {
  assertMutationsAllowed()
  return request<AiSettings>(aiProviderPath(workspaceId, id, '/move'), { method: 'POST', body: JSON.stringify({ direction }) })
}
export async function removeAiProvider(workspaceId: string, id: string): Promise<AiSettings> {
  assertMutationsAllowed()
  return request<AiSettings>(aiProviderPath(workspaceId, id), { method: 'DELETE', body: JSON.stringify({}) })
}
export async function lookupMerchant(workspaceId: string, transactionId: string, refresh: boolean, signal?: AbortSignal): Promise<MerchantLookup> {
  assertMutationsAllowed()
  return request<MerchantLookup>(aiPath(workspaceId, '/lookup'), { method: 'POST', body: JSON.stringify({ transactionId, refresh }), signal })
}

const bybitCardPath = (workspaceId: string, suffix = '') => workspacePath(workspaceId, `/integrations/bybit-card${suffix}`)
export function connectBybitCard(workspaceId: string, apiKey: string, apiSecret: string, region: BybitRegion, signal?: AbortSignal) {
  assertMutationsAllowed()
  return request<BybitCardStatus>(bybitCardPath(workspaceId), { method: 'POST', body: JSON.stringify({ apiKey, apiSecret, region }), signal })
}
export function syncBybitCard(workspaceId: string, signal?: AbortSignal) {
  assertMutationsAllowed()
  return request<BybitCardStatus & { imported: number; throttled?: boolean }>(bybitCardPath(workspaceId, '/sync'), { method: 'POST', body: JSON.stringify({}), signal })
}
/* Очередь разбора общая для всех карт: операции Bybit и строки выписки Т‑Банка разбираются одинаково. */
const cardQueuePath = (workspaceId: string, suffix = '') => workspacePath(workspaceId, `/integrations/card-queue${suffix}`)
export function getCardQueueStatus(workspaceId: string, signal?: AbortSignal) {
  return request<{ pendingCount: number }>(cardQueuePath(workspaceId), { signal })
}
export function listCardTransactions(workspaceId: string, signal?: AbortSignal) {
  return request<{ transactions: CardTransaction[]; pendingCount: number }>(cardQueuePath(workspaceId, '/transactions?limit=200'), { signal })
}
export function classifyCardTransaction(workspaceId: string, transactionId: string, categoryId: string, comment: string, tagIds: string[] = [], signal?: AbortSignal) {
  assertMutationsAllowed()
  return request<{ transaction: CardTransaction; expense: Expense; expenses: Expense[]; pendingCount: number }>(cardQueuePath(workspaceId, `/transactions/${encodeURIComponent(transactionId)}/classify`), { method: 'POST', body: JSON.stringify({ categoryId, comment, tagIds }), signal })
}
/** Платёж распадается на части: каждая встаёт в очередь отдельной строкой со своей суммой. */
export function splitCardTransaction(workspaceId: string, transactionId: string, amounts: number[], signal?: AbortSignal) {
  assertMutationsAllowed()
  return request<{ transactions: CardTransaction[]; pendingCount: number }>(cardQueuePath(workspaceId, `/transactions/${encodeURIComponent(transactionId)}/split`), { method: 'POST', body: JSON.stringify({ amounts }), signal })
}
/**
 * Собрать части обратно в один платёж. Пока ни одна не записана — просто собирает; записанные части
 * сервер не сносит молча, а возвращает 409 SPLIT_IN_USE со списком: повтор с их расходами и версиями удаляет записи.
 */
export function unsplitCardTransaction(workspaceId: string, transactionId: string, expenses: Array<{ id: string; version: number }> = [], signal?: AbortSignal) {
  assertMutationsAllowed()
  return request<{ transaction: CardTransaction; removedTransactionIds: string[]; undoneExpenseIds: string[]; pendingCount: number }>(cardQueuePath(workspaceId, `/transactions/${encodeURIComponent(transactionId)}/unsplit`), { method: 'POST', body: JSON.stringify({ expenses }), signal })
}

export type RecordedSplitPart = { id: string; splitIndex: number; splitCount: number; amountMinor: number; currency: string; expenses: Expense[] }
/** Части разделённого платежа, которые уже лежат в истории: их перечисляет отказ «Собрать части». */
export function recordedSplitParts(error: unknown): RecordedSplitPart[] {
  if (!(error instanceof WorkspaceApiError) || error.code !== 'SPLIT_IN_USE') return []
  const recorded = (error.details as { recorded?: unknown } | undefined)?.recorded
  return Array.isArray(recorded) ? recorded as RecordedSplitPart[] : []
}
export function ignoreCardTransaction(workspaceId: string, transactionId: string, signal?: AbortSignal) {
  assertMutationsAllowed()
  return request<{ pendingCount: number }>(cardQueuePath(workspaceId, `/transactions/${encodeURIComponent(transactionId)}/ignore`), { method: 'POST', body: JSON.stringify({}), signal })
}
export function undoCardTransaction(workspaceId: string, transactionId: string, expenses?: Pick<Expense, 'id'|'version'>[], signal?: AbortSignal) {
  assertMutationsAllowed()
  const body = expenses?.length ? { expenses: expenses.map((expense) => ({ id: expense.id, version: expense.version })) } : {}
  return request<{ transaction: CardTransaction; undoneExpenseId: string|null; undoneExpenseIds: string[]; pendingCount: number }>(cardQueuePath(workspaceId, `/transactions/${encodeURIComponent(transactionId)}/undo`), { method: 'POST', body: JSON.stringify(body), signal })
}

/** Выписка Т‑Банка в CSV: время в файле читается по поясу этого устройства — с него же обычно и выгружали. */
export function uploadTbankStatement(workspaceId: string, csv: string, signal?: AbortSignal) {
  assertMutationsAllowed()
  return request<TbankStatementResult>(workspacePath(workspaceId, '/integrations/tbank/statement'), { method: 'POST', body: JSON.stringify({ csv, timeZone: appTimeZone() }), signal })
}

export const isIncomeOperation = (type: WorkspaceOutboxItem['type']) => type === 'createIncome' || type === 'updateIncome' || type === 'deleteIncome'
const isCreateOperation = (type: WorkspaceOutboxItem['type']) => type === 'createExpense' || type === 'createIncome'
const isUpdateOperation = (type: WorkspaceOutboxItem['type']) => type === 'updateExpense' || type === 'updateIncome'

/** Операция очереди для расхода или дохода: у дохода нет тегов, остальное устроено одинаково. */
export function buildExpenseOperation(userId: string, workspaceId: string, type: WorkspaceOutboxItem['type'], record: Expense | Income, operationId: string, createdAt: string): WorkspaceOutboxItem {
  const fields = { ...(record.returnedOn !== undefined && { returnedOn: record.returnedOn }),
    id: record.id, amountMinor: record.amountMinor, currency: record.currency, categoryId: record.categoryId, note: record.note, occurredAt: record.occurredAt }
  const common = isIncomeOperation(type) ? fields : { ...fields, tagIds: (record as Expense).tagIds ?? [] }
  const payload = isCreateOperation(type) ? common : isUpdateOperation(type) ? { ...common, version: Math.max(1, record.version - 1) } : { id: record.id, version: record.version }
  return { userId, workspaceId, operationId, type, payload, createdAt, status: 'queued' }
}

/*
 * Изменения одного пространства уходят на сервер по очереди, в том порядке, в каком их сделали: «Вернуть», нажатое до
 * ответа на удаление, и вторая правка той же записи не обгоняют первую. Место в очереди занимается в момент вызова, а
 * запись в очередь телефона (IndexedDB) ничего не ждёт — изменение сохранено на телефоне сразу. Ход начинается, когда
 * закончился предыдущий, и первым делом досылает то, что осталось в очереди телефона после обрыва связи: оно сделано
 * раньше. Запросы того, что считает сервер (аналитика, снимок пространства), ждут хвост этой очереди: иначе они
 * обгоняют только что сделанное изменение, и сумма на миг откатывается к старой.
 */
const sendTails = new Map<string, Promise<void>>()

// Изменения, чей ход ещё впереди: их отправит свой ход, а не чужой и не общая отправка очереди.
const claimed = new Set<string>()

// Ответа на отправку ждут не дольше этого: на iPhone запрос бывает и висит без ответа при живой сети. Оборванная
// отправка — то же, что обрыв связи: изменение остаётся в очереди телефона под тем же operationId, повтор безопасен.
export const SEND_TIMEOUT_MS = 15000

// Сервер принимает за раз не больше стольких изменений.
const SYNC_BATCH_LIMIT = 200

// На каждое изменение в запросе ждут ещё столько: пачка после поездки (две сотни изменений туда и полные записи обратно)
// на медленном роуминге идёт десятки секунд, и обрывай её как зависшую — она не ушла бы никогда.
const SEND_TIMEOUT_PER_ITEM_MS = 150

export const sendTimeout = (count: number) => SEND_TIMEOUT_MS + Math.min(count, SYNC_BATCH_LIMIT) * SEND_TIMEOUT_PER_ITEM_MS

// Страховка: ход, который сам так и не закончился, через столько отпускает следующий. Отправка внутри хода
// обрывается раньше, поэтому в жизни изменения уходят строго по порядку.
const TURN_LIMIT_MS = sendTimeout(SYNC_BATCH_LIMIT) + 5000

// Чтение не ждёт отправку дольше этого и спрашивает сервер как есть.
export const SEND_WAIT_MS = 5000

function waitAtMost(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new DOMException('The operation was aborted.', 'AbortError')) }
    const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); resolve() }
    const timer = setTimeout(finish, SEND_WAIT_MS)
    if (signal?.aborted) { abort(); return }
    signal?.addEventListener('abort', abort, { once: true })
    void previous.then(finish)
  })
}

function inSendTurn<T>(workspaceId: string, work: (ready: Promise<void>) => Promise<T>): Promise<T> {
  const ready = sendTails.get(workspaceId) ?? Promise.resolve()
  let done = () => {}
  const finished = new Promise<void>((resolve) => { done = resolve })
  const tail = ready.then(() => new Promise<void>((resolve) => {
    const guard = setTimeout(resolve, TURN_LIMIT_MS)
    void finished.then(() => { clearTimeout(guard); resolve() })
  }))
  sendTails.set(workspaceId, tail)
  void tail.then(() => { if (sendTails.get(workspaceId) === tail) sendTails.delete(workspaceId) })
  return work(ready).finally(done)
}

/** Nothing to wait for when no change of the workspace is on its way, so the caller asks the server at once. */
function afterSends(workspaceId: string, signal?: AbortSignal): Promise<void> | undefined {
  const tail = sendTails.get(workspaceId)
  return tail && waitAtMost(tail, signal)
}

async function sendOperations(workspaceId: string, items: WorkspaceOutboxItem[], signal?: AbortSignal): Promise<{ results: SyncResult[]; serverTime: string; workspaceId: string }> {
  assertMutationsAllowed()
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; controller.abort() }, sendTimeout(items.length))
  const forward = () => controller.abort()
  if (signal?.aborted) controller.abort()
  else signal?.addEventListener('abort', forward, { once: true })
  try {
    const response = await request<{ results: SyncResult[]; serverTime: string; workspaceId: string }>(workspacePath(workspaceId, '/sync'), { method: 'POST', body: JSON.stringify({ operations: items.map(({ operationId, type, payload }) => ({ operationId, type, payload })) }), signal: controller.signal })
    if (response.workspaceId !== workspaceId) throw new WorkspaceApiError(409, 'WORKSPACE_RESPONSE_MISMATCH', 'Ответ синхронизации относится к другому пространству')
    return response
  } catch (error) {
    // Оборванная по времени отправка — обрыв связи, а не отмена: вызывающие оставят изменения в очереди.
    if (timedOut && isAbortError(error)) { setServerReachable(false); throw new TypeError('Сервер не ответил вовремя') }
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', forward)
  }
}

function recordSyncResult(userId: string, workspaceId: string, item: WorkspaceOutboxItem, result: SyncResult | undefined): Promise<void> {
  if (!result) return Promise.resolve()
  if (result.status === 'applied' || result.status === 'unchanged') return removeMutation(userId, workspaceId, item.operationId)
  return queueMutation(userId, workspaceId, { ...item, status: result.status === 'conflict' ? 'conflict' : 'failed', error: result.error?.message, errorCode: result.error?.code, current: result.current })
}

// Ход отправляет одним запросом то, что осталось в очереди телефона от прошлых ходов (обрыв связи, прошлый запуск), и
// свои изменения — по времени создания: сервер применяет их по порядку. Иначе «Вернуть» ушло бы раньше удаления,
// застрявшего после обрыва, а правка — раньше самого расхода. Ответ записывается в очередь для всех отправленных.
async function sendWithBacklog(userId: string, workspaceId: string, own: WorkspaceOutboxItem[], snapshot: ExpectedContext, signal?: AbortSignal): Promise<Map<string, SyncResult>> {
  const ownIds = new Set(own.map((item) => item.operationId))
  const backlog = (await readOutbox(userId, workspaceId)).filter((item) => (!item.status || item.status === 'queued') && !ownIds.has(item.operationId) && !claimed.has(item.operationId))
  assertCurrentContext(snapshot)
  const items = [...backlog, ...own].sort((left, right) => left.createdAt.localeCompare(right.createdAt)).slice(0, SYNC_BATCH_LIMIT)
  const response = await sendOperations(workspaceId, items, signal)
  assertCurrentContext(snapshot)
  const results = new Map(response.results.map((result) => [result.operationId, result]))
  // A successful server response is authoritative. Failed local cleanup leaves
  // the original stable operationId in the outbox, so a later sync can safely
  // retry it without rolling the already-applied UI action back.
  await Promise.allSettled(items.map((item) => recordSyncResult(userId, workspaceId, item, results.get(item.operationId))))
  assertCurrentContext(snapshot)
  return results
}

function claimedTurn<T>(operationIds: readonly string[], workspaceId: string, work: (ready: Promise<void>) => Promise<T>): Promise<T> {
  for (const id of operationIds) claimed.add(id)
  return inSendTurn(workspaceId, work).finally(() => { for (const id of operationIds) claimed.delete(id) })
}

export function submitExpenseOperation(userId: string, workspaceId: string, type: WorkspaceOutboxItem['type'], expense: Expense | Income, operationId: string = crypto.randomUUID(), signal?: AbortSignal): Promise<SyncResult | null> {
  return claimedTurn([operationId], workspaceId, (ready) => submitExpenseOperationInTurn(userId, workspaceId, type, expense, operationId, ready, signal))
}

async function submitExpenseOperationInTurn(userId: string, workspaceId: string, type: WorkspaceOutboxItem['type'], expense: Expense | Income, operationId: string, ready: Promise<void>, signal?: AbortSignal): Promise<SyncResult | null> {
  const snapshot = captureMutationContext(userId)
  const item = buildExpenseOperation(userId, workspaceId, type, expense, operationId, new Date().toISOString())
  await queueMutation(userId, workspaceId, item)
  assertCurrentContext(snapshot)
  if (typeof navigator !== 'undefined' && !navigator.onLine) return null
  await ready
  assertCurrentContext(snapshot)
  let result: SyncResult | undefined
  try { result = (await sendWithBacklog(userId, workspaceId, [item], snapshot, signal)).get(item.operationId) }
  catch (error) {
    // Abort and lost responses are deliberately indistinguishable to the
    // outbox: retaining the stable operationId is the only safe retry policy.
    if (isAbortError(error) || isAuthoritativeWorkspaceError(error)) throw error
    return null
  }
  if (result?.status === 'error') {
    const code = result.error?.code ?? 'SYNC_ERROR'
    throw new WorkspaceApiError(422, code, localizeServerError(422, code, result.error?.message ?? 'Не удалось применить изменение'))
  }
  return result ?? null
}

/** Batch convenience for UI actions; every item remains independently scoped and retryable. */
export function submitExpenseOperations(userId: string, workspaceId: string, type: WorkspaceOutboxItem['type'], expenses: Array<Expense | Income>, signal?: AbortSignal): Promise<(SyncResult | null)[]> {
  const createdAt = new Date().toISOString()
  const items = expenses.map((expense) => buildExpenseOperation(userId, workspaceId, type, expense, crypto.randomUUID(), createdAt))
  return claimedTurn(items.map((item) => item.operationId), workspaceId, (ready) => submitExpenseOperationsInTurn(userId, workspaceId, items, ready, signal))
}

async function submitExpenseOperationsInTurn(userId: string, workspaceId: string, items: WorkspaceOutboxItem[], ready: Promise<void>, signal?: AbortSignal): Promise<(SyncResult | null)[]> {
  const snapshot = captureMutationContext(userId)
  await queueMutations(userId, workspaceId, items)
  assertCurrentContext(snapshot)
  if (typeof navigator !== 'undefined' && !navigator.onLine) return items.map(() => null)
  await ready
  assertCurrentContext(snapshot)
  let results: Map<string, SyncResult>
  try { results = await sendWithBacklog(userId, workspaceId, items, snapshot, signal) }
  catch (error) {
    if (isAbortError(error) || isAuthoritativeWorkspaceError(error)) throw error
    return items.map(() => null)
  }
  return items.map((item) => results.get(item.operationId) ?? null)
}

/** Убирает из «Не отправлено» изменение, которое человек отменил сам: удаление, на которое он нажал «Вернуть». */
export async function forgetOutboxIssue(userId: string, workspaceId: string, operationId: string): Promise<void> {
  const snapshot = captureMutationContext(userId)
  const issue = (await readOutbox(userId, workspaceId)).find((item) => item.operationId === operationId && isOutboxIssue(item))
  assertCurrentContext(snapshot)
  if (issue) await removeMutation(userId, workspaceId, operationId)
}

/** Ошибка отправки, после которой изменение всё равно лежит в очереди телефона и уйдёт позже: вход, смена сессии,
 *  обновление приложения. Отказ сервера (422) и сбой самого телефона до записи в очередь — окончательные: изменения
 *  не было, экран возвращает всё как было. */
export const changeStillQueued = (error: unknown) => error instanceof WorkspaceApiError && error.status !== 422

/** Чем кончилось «Вернуть»: возврат ушёл на сервер (или ждёт связи в очереди) либо сервер запись так и не удалил. */
export type UndoDeletion<T extends Expense | Income = Expense> = { restored: T; result: SyncResult | null } | { kept: T }

/**
 * «Вернуть» — такое же изменение, как остальные: место в очереди отправки и запись в очереди телефона оно получает в
 * момент нажатия, правкой поверх версии, которую сделает удаление. Поэтому возврат не пропадёт, если приложение закроют,
 * пока удаление ждёт ответа, а правка или повторное удаление, сделанные после «Вернуть», уйдут за ним, а не раньше.
 * Ход возврата начинается, когда у удаления есть ответ. Сервер удалил — возврат уходит (версию, если сервер ответил
 * другой, берёт из ответа). Не удалил, потому что запись тем временем изменили с другого телефона или отказал, —
 * возвращать на сервере нечего: возврат и несостоявшееся удаление убираются из очереди, на экране остаётся запись в
 * версии сервера. Ответа нет (обрыв связи, удаление ждёт в очереди) — возврат ждёт за ним и уйдёт следом.
 */
export function undoExpenseDeletion(userId: string, workspaceId: string, deletion: Promise<SyncResult | null>, deleteOperationId: string, original: Expense, updatedAt: string): Promise<UndoDeletion> {
  return undoOneDeletion(userId, workspaceId, deletion, deleteOperationId, original, updatedAt, 'expense')
}

/** «Вернуть» для дохода — тот же ход, только возврат уходит операцией дохода (updateIncome). */
export function undoIncomeDeletion(userId: string, workspaceId: string, deletion: Promise<SyncResult | null>, deleteOperationId: string, original: Income, updatedAt: string): Promise<UndoDeletion<Income>> {
  return undoOneDeletion(userId, workspaceId, deletion, deleteOperationId, original, updatedAt, 'income')
}

function undoOneDeletion<T extends Expense | Income>(userId: string, workspaceId: string, deletion: Promise<SyncResult | null>, deleteOperationId: string, original: T, updatedAt: string, kind: RecordKind): Promise<UndoDeletion<T>> {
  return undoDeletions(userId, workspaceId, deletion.then((answer) => [answer]), [deleteOperationId], [original], updatedAt, kind).then(([outcome]) => {
    // Отказ вернуть одну запись — ошибка, как у любого изменения: экран скажет, почему запись снова удалена.
    if (outcome && 'result' in outcome && outcome.result?.status === 'error') {
      const code = outcome.result.error?.code ?? 'SYNC_ERROR'
      throw new WorkspaceApiError(422, code, localizeServerError(422, code, outcome.result.error?.message ?? 'Не удалось применить изменение'))
    }
    return outcome!
  })
}

/** То же для удаления нескольких записей разом: каждая решается по своему ответу, возвраты уходят одной пачкой. */
export function undoExpenseDeletions(userId: string, workspaceId: string, deletion: Promise<(SyncResult | null)[]>, originals: Expense[], updatedAt: string): Promise<UndoDeletion[]> {
  return undoDeletions(userId, workspaceId, deletion, [], originals, updatedAt, 'expense')
}

/** То же для нескольких доходов. */
export function undoIncomeDeletions(userId: string, workspaceId: string, deletion: Promise<(SyncResult | null)[]>, originals: Income[], updatedAt: string): Promise<UndoDeletion<Income>[]> {
  return undoDeletions(userId, workspaceId, deletion, [], originals, updatedAt, 'income')
}

const revivedAfter = <T extends Expense | Income>(original: T, deletedVersion: number, updatedAt: string): T => ({ ...original, deletedAt: null, version: deletedVersion + 1, updatedAt })

function undoDeletions<T extends Expense | Income>(userId: string, workspaceId: string, deletion: Promise<(SyncResult | null)[]>, deleteOperationIds: readonly string[], originals: T[], updatedAt: string, kind: RecordKind): Promise<UndoDeletion<T>[]> {
  const createdAt = new Date().toISOString()
  const update = kind === 'income' ? 'updateIncome' : 'updateExpense'
  // Пока ответа нет, возврат ложится поверх версии, которую удаление сделает на сервере.
  const items = originals.map((original) => buildExpenseOperation(userId, workspaceId, update, revivedAfter(original, original.version + 1, updatedAt), crypto.randomUUID(), createdAt))
  // Отказ удаления разбирает ход возврата; если ход оборвётся раньше, он не должен всплыть необработанным.
  deletion.catch(() => {})
  return claimedTurn(items.map((item) => item.operationId), workspaceId, (ready) => undoDeletionsInTurn(userId, workspaceId, deletion, deleteOperationIds, originals, items, updatedAt, kind, ready))
}

async function undoDeletionsInTurn<T extends Expense | Income>(userId: string, workspaceId: string, deletion: Promise<(SyncResult | null)[]>, deleteOperationIds: readonly string[], originals: T[], provisional: WorkspaceOutboxItem[], updatedAt: string, kind: RecordKind, ready: Promise<void>): Promise<UndoDeletion<T>[]> {
  const snapshot = captureMutationContext(userId)
  await queueMutations(userId, workspaceId, provisional)
  assertCurrentContext(snapshot)
  const drop = (item: WorkspaceOutboxItem) => removeMutation(userId, workspaceId, item.operationId).catch(() => {})
  let answers: (SyncResult | null)[]
  try { answers = await deletion }
  catch (error) {
    if (!changeStillQueued(error)) {
      // Удаление не состоялось (отказ сервера или сбой до очереди): записи на сервере не тронуты, возвращать нечего.
      await Promise.all([...provisional.map(drop), ...deleteOperationIds.map((id) => forgetOutboxIssue(userId, workspaceId, id).catch(() => {}))])
      return originals.map((original) => ({ kept: original }))
    }
    answers = originals.map(() => null)
  }
  assertCurrentContext(snapshot)
  const offline = typeof navigator !== 'undefined' && !navigator.onLine
  const plans = await Promise.all(originals.map(async (original, index): Promise<UndoDeletion<T> | { item: WorkspaceOutboxItem; restored: T }> => {
    const answer = answers[index] ?? null
    const item = provisional[index]!
    if (answer && answer.status !== 'applied' && answer.status !== 'unchanged') {
      await Promise.all([drop(item), forgetOutboxIssue(userId, workspaceId, answer.operationId).catch(() => {})])
      return { kept: answer.status === 'conflict' ? (answer.current as T | undefined) ?? original : original }
    }
    const deletedVersion = (kind === 'income' ? answer?.income : answer?.expense)?.version ?? original.version + 1
    const restored = revivedAfter(original, deletedVersion, updatedAt)
    if (deletedVersion === original.version + 1) return { item, restored }
    // Сервер ответил другой версией удалённой записи — возврат ложится поверх неё, под тем же operationId.
    const rebased = buildExpenseOperation(userId, workspaceId, item.type, restored, item.operationId, item.createdAt)
    await queueMutation(userId, workspaceId, rebased)
    return { item: rebased, restored }
  }))
  assertCurrentContext(snapshot)
  const own = plans.flatMap((plan) => 'item' in plan ? [plan.item] : [])
  let results = new Map<string, SyncResult>()
  if (own.length && !offline) {
    await ready
    assertCurrentContext(snapshot)
    try { results = await sendWithBacklog(userId, workspaceId, own, snapshot) }
    catch (error) {
      // Ответ потерян — возвраты остались в очереди телефона под своими operationId и уйдут со следующей отправкой.
      if (isAbortError(error) || isAuthoritativeWorkspaceError(error)) throw error
    }
  }
  return plans.map((plan) => 'item' in plan ? { restored: { ...plan.restored, pending: offline }, result: results.get(plan.item.operationId) ?? null } : plan)
}

export function describeOutboxIssue(item: Pick<WorkspaceOutboxItem, 'status' | 'error' | 'errorCode'> & { type?: WorkspaceOutboxItem['type'] }): string {
  const income = item.type !== undefined && isIncomeOperation(item.type)
  if (item.status === 'conflict') return item.errorCode === 'IDEMPOTENCY_CONFLICT'
    ? income ? 'Такой доход уже есть на сервере с другими данными.' : 'Такой расход уже есть на сервере с другими данными.'
    : income ? 'Этот доход уже изменили с другого устройства.' : 'Этот расход уже изменили с другого устройства.'
  if (income && item.errorCode === 'CATEGORY_INVALID') return 'Категория дохода недоступна или скрыта.'
  return localizeServerError(422, item.errorCode ?? '', item.error ?? '')
}

const isOutboxIssue = (item: WorkspaceOutboxItem) => item.status === 'conflict' || item.status === 'failed'

/** Re-sends a rejected change. A conflict is resent on top of the server's current version, so the local change wins. */
export function retryOutboxIssue(userId: string, workspaceId: string, operationId: string): Promise<SyncResult | null> {
  // The server remembers the rejected operationId with its verdict, so the retry needs a fresh id.
  const fresh = crypto.randomUUID()
  return claimedTurn([fresh], workspaceId, (ready) => retryOutboxIssueInTurn(userId, workspaceId, operationId, fresh, ready))
}

async function retryOutboxIssueInTurn(userId: string, workspaceId: string, operationId: string, fresh: string, ready: Promise<void>): Promise<SyncResult | null> {
  const snapshot = captureMutationContext(userId)
  const issue = (await readOutbox(userId, workspaceId)).find((item) => item.operationId === operationId && isOutboxIssue(item))
  assertCurrentContext(snapshot)
  if (!issue) throw new WorkspaceApiError(404, 'NOT_FOUND', 'Это изменение уже обработано')
  const current = issue.current
  const type = issue.type === 'createExpense' && current ? 'updateExpense' : issue.type === 'createIncome' && current ? 'updateIncome' : issue.type
  const payload = isCreateOperation(type) ? { ...issue.payload } : { ...issue.payload, version: current ? current.version : issue.payload.version }
  const item: WorkspaceOutboxItem = { userId, workspaceId, operationId: fresh, type, payload, createdAt: new Date().toISOString(), status: 'queued' }
  await queueMutation(userId, workspaceId, item)
  await removeMutation(userId, workspaceId, issue.operationId)
  assertCurrentContext(snapshot)
  if (typeof navigator !== 'undefined' && !navigator.onLine) return null
  await ready
  assertCurrentContext(snapshot)
  try { return (await sendWithBacklog(userId, workspaceId, [item], snapshot)).get(item.operationId) ?? null }
  catch (error) {
    // A lost response leaves the item queued under its stable id; the next sync retries it safely.
    if (isAbortError(error) || isAuthoritativeWorkspaceError(error)) throw error
    return null
  }
}

/** Drops rejected local changes (all of them, or only the given operation ids) and returns the authoritative snapshot. */
export async function discardOutboxIssues(userId: string, workspaceId: string, operationIds?: readonly string[]): Promise<{ data: WorkspaceBootstrap; ticket: number }> {
  const snapshot = captureMutationContext(userId)
  const selected = (item: WorkspaceOutboxItem) => isOutboxIssue(item) && (!operationIds || operationIds.includes(item.operationId))
  let items = await readOutbox(userId, workspaceId)
  const queued = items.filter((item) => !item.status || item.status === 'queued').sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  if (queued.length) {
    await syncOutboxWithContext(userId, workspaceId, snapshot)
    assertCurrentContext(snapshot)
    items = await readOutbox(userId, workspaceId)
    if (items.some((item) => !item.status || item.status === 'queued')) throw new WorkspaceApiError(503, 'SYNC_PENDING', 'Сначала дождитесь отправки остальных изменений')
  }
  // Do not use getBootstrap's offline fallback here. Once an issue is removed,
  // only an authoritative snapshot can safely replace its optimistic value.
  const ticket = placesTicket()
  const answer = await request<WorkspaceBootstrap>(workspacePath(workspaceId, '/bootstrap'))
  assertCurrentContext(snapshot)
  if (answer.workspaceId !== workspaceId) throw new WorkspaceApiError(409, 'WORKSPACE_RESPONSE_MISMATCH', 'Ответ сервера относится к другому пространству')
  const data = withMemberSettings(userId, answer)
  // Места — как у getBootstrap: в кэш их кладёт App вместе с экраном.
  await cacheBootstrap(userId, workspaceId, data, { keepPlaces: true })
  assertCurrentContext(snapshot)
  await Promise.all(items.filter(selected).map((item) => removeMutation(userId, workspaceId, item.operationId)))
  assertCurrentContext(snapshot)
  return { data, ticket }
}

export async function syncOutbox(userId: string, workspaceId: string, signal?: AbortSignal, onProgress?: () => void): Promise<void> {
  await syncOutboxWithContext(userId, workspaceId, captureMutationContext(userId), signal, onProgress)
}

function syncOutboxWithContext(userId: string, workspaceId: string, expectedContext: ExpectedContext, signal?: AbortSignal, onProgress?: () => void): Promise<void> {
  return inSendTurn(workspaceId, async (ready) => {
    await ready
    await sendQueuedOutbox(userId, workspaceId, expectedContext, signal, onProgress)
  })
}

async function sendQueuedOutbox(userId: string, workspaceId: string, expectedContext: ExpectedContext, signal?: AbortSignal, onProgress?: () => void): Promise<void> {
  // Изменения, чей ход ещё впереди, уйдут своим ходом — он стоит в очереди после этого.
  const items = (await readOutbox(userId, workspaceId)).filter((item) => (!item.status || item.status === 'queued') && !claimed.has(item.operationId)).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(0, SYNC_BATCH_LIMIT)
  assertCurrentContext(expectedContext)
  if (!items.length) return
  let response: { results: SyncResult[]; serverTime: string; workspaceId: string }
  try {
    response = await sendOperations(workspaceId, items, signal)
    assertCurrentContext(expectedContext)
  } catch (error) {
    if (isAbortError(error) || isAuthoritativeWorkspaceError(error)) throw error
    return
  }
  for (const result of response.results) {
    assertCurrentContext(expectedContext)
    const item = items.find((candidate) => candidate.operationId === result.operationId)
    if (!item) continue
    if (result.status === 'applied' || result.status === 'unchanged') await removeMutation(userId, workspaceId, item.operationId)
    else await queueMutation(userId, workspaceId, { ...item, status: result.status === 'conflict' ? 'conflict' : 'failed', error: result.error?.message, errorCode: result.error?.code, current: result.current })
    onProgress?.()
  }
}

/** Active workspace first, then every other workspace with queued operations. */
export async function syncAllWorkspaces(userId: string, workspaces: readonly WorkspaceSummary[], activeWorkspaceId: string | null, signal?: AbortSignal, onProgress?: (workspaceId: string) => void): Promise<void> {
  const snapshot = captureMutationContext(userId)
  const ordered = [...workspaces].sort((a, b) => Number(b.id === activeWorkspaceId) - Number(a.id === activeWorkspaceId))
  for (const workspace of ordered) {
    assertCurrentContext(snapshot)
    await syncOutboxWithContext(userId, workspace.id, snapshot, signal)
    assertCurrentContext(snapshot)
    onProgress?.(workspace.id)
  }
}

/*
 * Личные настройки: изменение сразу ложится в очередь на этом телефоне (settings.ts), а сюда приходит отправка.
 * Несколько быстрых изменений уходят одним запросом. Нет сети, сменилась сессия, сервер недоступен — очередь ждёт
 * следующей отправки; значение, которое сервер не примет никогда (400), из очереди убирается, чтобы не повторять его вечно.
 */
export const SETTINGS_SEND_DELAY_MS = 400
let settingsTimer: ReturnType<typeof setTimeout> | undefined
const settingsSends = new Map<string, Promise<void>>()

export function saveAccountSettings(userId: string, patch: SettingsPatch<AccountSettings>): void {
  queueAccountSettings(userId, patch)
  scheduleSettingsSend(userId)
}

export function saveMemberSettings(userId: string, workspaceId: string, patch: SettingsPatch<MemberSettings>): void {
  queueMemberSettings(userId, workspaceId, patch)
  scheduleSettingsSend(userId)
}

function scheduleSettingsSend(userId: string): void {
  clearTimeout(settingsTimer)
  settingsTimer = setTimeout(() => { void flushSettings(userId) }, SETTINGS_SEND_DELAY_MS)
}

/** Отправляет всё, что лежит в очереди настроек человека. Отправки идут по одной и никогда не бросают ошибку. */
export function flushSettings(userId: string): Promise<void> {
  const next = (settingsSends.get(userId) ?? Promise.resolve()).then(() => sendQueuedSettings(userId)).catch(() => { /* очередь дождётся следующей отправки */ })
  settingsSends.set(userId, next)
  void next.then(() => { if (settingsSends.get(userId) === next) settingsSends.delete(userId) })
  return next
}

async function sendQueuedSettings(userId: string): Promise<void> {
  if (mutationsBlocked || context?.user.id !== userId) return
  if (typeof navigator !== 'undefined' && !navigator.onLine) return
  const snapshot = context
  const accountSent = await sendSettingsScope(snapshot, () => queuedAccountSettings(userId), updateAccountSettings, (sent) => settleAccountSettings(userId, sent))
  if (!accountSent) return
  for (const workspaceId of workspacesWithQueuedSettings(userId)) {
    const sent = await sendSettingsScope(snapshot, () => queuedMemberSettings(userId, workspaceId), (settings) => updateMemberSettings(workspaceId, settings), (patch) => settleMemberSettings(userId, workspaceId, patch), () => dropMemberSettings(userId, workspaceId))
    if (!sent) return
  }
}

/* Возвращает false, когда отправлять дальше бессмысленно: нет сети, сменилась сессия, сервер отвечает ошибкой. */
async function sendSettingsScope<T>(snapshot: ExpectedContext, read: () => SettingsPatch<T>, send: (settings: SettingsPatch<T>) => Promise<unknown>, settle: (sent: SettingsPatch<T>) => void, forget?: () => void): Promise<boolean> {
  // Каждый отвергнутый ключ убирается по одному, поэтому попыток не больше, чем ключей в очереди.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const queued = read()
    if (!Object.keys(queued).length) return true
    try {
      await send(queued)
      assertCurrentContext(snapshot)
      settle(queued)
      return true
    } catch (error) {
      if (forget && isWorkspaceNotFound(error)) { forget(); return true }
      if (!(error instanceof WorkspaceApiError) || error.status !== 400) return false
      const key = (error.details as { key?: unknown } | undefined)?.key
      settle(typeof key === 'string' && key in queued ? { [key]: queued[key as keyof T] } as SettingsPatch<T> : queued)
    }
  }
  return false
}
