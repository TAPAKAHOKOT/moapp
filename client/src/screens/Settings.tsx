import { countsInTotals } from '../../../server/src/shared/debts'
import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { LinkQr } from '../optional-views'
import { WorkspaceApiError as ApiError, changeWorkspaceCurrency, createCategory, createDeviceLink, createIncomeCategory, createInvitation, createTag, deleteTag, disconnectOAuth, getSession, leaveWorkspace, listInvitations, listMembers, listSessions, prepareInitialOrManualRecovery, removeMember, renameWorkspace, revokeInvitation, revokeSession, saveMemberSettings, transferOwnership, updateCategory, updateIncomeCategory, updateProfile, updateTag } from '../workspace-api'
import { clearWorkspaceOfflineData } from '../workspace-offline'
import { patchSettings } from '../settings'
import { ACCENTS, DEFAULT_APPEARANCE, TEXT_SIZES, accentInfo } from '../appearance'
import type { Appearance } from '../appearance'
import { completeRotationSafely } from '../recovery-flow'
import type { AuthenticatedSession, Category, Expense, IncomeCategory, OAuthConnection, RecordKind, RecoveryPrepareResponse, SessionState, Tag, ThemePreference, WorkspaceMod, WorkspaceSummary } from '../types'
import { PINNED_CURRENCIES, appTimeZone, lastEmoji, localDateKey, workspaceCurrency } from '../utils'
import { buildHistoryCsv } from '../history'
import { CategoryMark, ChevronIcon, ConfirmSheetContent, CurrencySheet, GlideSlot, KindSwitch, ListSheet, SettingsRow, TextSheet, Toast, copyText, tap, useConfirm, useDialog, useToast } from '../ui'
import type { SelectOption } from '../ui'
import { formatLinkLifetime, formatRelativeTime, money } from '../format'
import type { Bootstrap } from '../format'
import { TAG_COLORS, TAG_COLOR_NAMES } from '../tags'
import { categoryLayout, DEBT_CATEGORY, incomeLayout, inOrder, tagLayout } from '../screen-order'
import { BLOCK_SCREENS, SCREENS, hiddenBlockCount } from '../screen-blocks'
import type { BlockScreen } from '../screen-blocks'
import { RecoverySave } from './Access'
import { GoalSheet } from './Goal'
import { goalFor } from '../money-math'

// Ссылка приглашения или подключения: на телефоне главное действие — «Поделиться», сам URL человеку читать не нужно
// и он показывается только если ни копирование, ни системное меню недоступны.
export function AccessLinkSheet({ link, onClose, onRevoke }: { link: { title: string; url: string; expiresAt?: string; hint?: string; revoke?: () => Promise<void> }; onClose: () => void; onRevoke: (reason: unknown) => void }) {
  const dialogRef = useDialog(onClose)
  const { confirm, confirmation } = useConfirm()
  const [feedback, setFeedback] = useState('')
  const [feedbackError, setFeedbackError] = useState(false)
  const [busy, setBusy] = useState(false)
  const canShare = typeof navigator.share === 'function'
  const copy = async () => {
    try { await copyText(link.url); setFeedbackError(false); setFeedback('Ссылка скопирована') }
    catch (reason) { setFeedbackError(true); setFeedback(reason instanceof Error ? reason.message : 'Не удалось скопировать ссылку') }
  }
  const share = async () => {
    try {
      if (canShare) { await navigator.share({ title: link.title, url: link.url }); setFeedbackError(false); setFeedback('Меню «Поделиться» открыто') }
      else await copy()
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === 'AbortError') return
      setFeedbackError(true); setFeedback('Не удалось поделиться ссылкой')
    }
  }
  const revoke = async () => {
    if (!link.revoke || busy) return
    if (!await confirm({ title: 'Отозвать ссылку?', message: 'Ссылка сразу перестанет работать.', confirmLabel: 'Отозвать', danger: true })) return
    setBusy(true)
    try { await link.revoke() }
    catch (reason) { onRevoke(reason); setBusy(false) }
  }
  return <div className="sheet-backdrop" onMouseDown={onClose}><section ref={dialogRef} className="bottom-sheet access-sheet" role="dialog" aria-modal="true" aria-labelledby="access-link-title" onMouseDown={(event) => event.stopPropagation()}>
    <div className="sheet-handle"/><div className="sheet-title"><h2 id="access-link-title">{link.title}</h2><button type="button" className="icon-button" data-dialog-initial-focus onClick={onClose} aria-label="Закрыть">×</button></div>
    {link.hint && <p className="sheet-copy">{link.hint}</p>}
    <LinkQr value={link.url} size={160}/>
    {link.expiresAt && <p className="sheet-copy centered">{formatLinkLifetime(link.expiresAt)}</p>}
    {feedbackError && <code className="access-link">{link.url}</code>}
    {feedback && <p className="inline-feedback" role={feedbackError ? 'alert' : 'status'}>{feedback}</p>}
    {canShare
      ? <><button type="button" className="primary" onClick={() => void share()}>Поделиться</button><button type="button" className="sheet-cancel" onClick={() => void copy()}>Скопировать</button></>
      : <button type="button" className="primary" onClick={() => void copy()}>Скопировать</button>}
    {link.revoke && <button type="button" className="danger-link" disabled={busy} onClick={() => void revoke()}>{busy ? 'Отзываем…' : 'Отозвать'}</button>}
  </section>{confirmation}</div>
}

function connectionSummary({ canWrite, workspaceNames }: OAuthConnection) {
  const access = canWrite ? 'смотреть и менять' : 'смотреть'
  if (!workspaceNames) return access // Снимок телефона до появления выбора пространств.
  return workspaceNames.length ? `${workspaceNames.join(', ')} · ${access}` : 'нет доступных пространств'
}

export type AccessSheet = 'members' | 'devices' | 'connections' | 'workspace-name' | 'display-name' | 'currency' | 'goal' | null

// Две группы строк — «Пространство» и «Профиль»; списки участников, устройств и подключений живут в шитах, на первом уровне только счётчик.
// `children` дописываются в «Пространство», `profileRows` — в «Профиль».
export function AccessSettings({ timeZone = appTimeZone(), today = localDateKey(new Date(), timeZone), user, workspace, bootstrap, setBootstrap, pendingCount, online, onSession, onNotice, onBusyChange, onLogoutEverywhere, onConnections, children, profileRows }: {
  user: AuthenticatedSession
  workspace: WorkspaceSummary
  bootstrap: Bootstrap
  setBootstrap: React.Dispatch<React.SetStateAction<Bootstrap>>
  pendingCount: number
  online: boolean
  onSession: (session: SessionState) => Promise<void>
  onNotice: (message: string, urgent?: boolean) => void
  onBusyChange: (busy: boolean) => void
  onLogoutEverywhere?: () => void
  onConnections?: (connections: OAuthConnection[]) => void
  children?: React.ReactNode
  today?: string
  timeZone?: string
  profileRows?: React.ReactNode
}) {
  const [members, setMembers] = useState<import('../types').Participant[]>([])
  // В первом кадре виден снимок профиля. Все обновления списка тоже проходят через него.
  const connections = user.connections ?? []
  const [devices, setDevices] = useState<import('../types').DeviceSession[]>([])
  const [invitations, setInvitations] = useState<import('../types').InvitationMetadata[]>([])
  const [link, setLink] = useState<{ title: string; url: string; expiresAt?: string; hint?: string; revoke?: () => Promise<void> } | null>(null)
  const [recovery, setRecovery] = useState<RecoveryPrepareResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [sheet, setSheet] = useState<AccessSheet>(null)
  const { confirm, confirmation, dismiss } = useConfirm()
  const owner = workspace.role === 'owner'

  // Последнее подключение могли отключить и с другого устройства, пока шторка была открыта.
  useLayoutEffect(() => {
    if (sheet === 'connections' && !connections.length) {
      dismiss()
      setSheet(null)
    }
  }, [sheet, connections.length, dismiss])

  useEffect(() => {
    onBusyChange(Boolean(busyAction))
    return () => onBusyChange(false)
  }, [busyAction, onBusyChange])

  const showError = useCallback((reason: unknown, fallback: string) => {
    onNotice(reason instanceof ApiError || reason instanceof Error ? reason.message : fallback, true)
  }, [onNotice])

  // Список подключений не зависит от загрузки участников и приглашений. Ответ на запрос,
  // начатый до отключения, не должен вернуть в профиль уже отозванный доступ.
  const sessionsRequest = useRef(0)
  const readSessions = useCallback(async (signal?: AbortSignal) => {
    const request = ++sessionsRequest.current
    const result = await listSessions(signal)
    if (!signal?.aborted && request === sessionsRequest.current && result.connections) onConnections?.(result.connections)
    return result
  }, [onConnections])

  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (!online) {
      setLoading(false)
      setLoadError('Список обновится, когда появится сеть.')
      return
    }
    setLoading(true); setLoadError('')
    try {
      const [people, sessions, links] = await Promise.all([
        listMembers(workspace.id, signal),
        readSessions(signal),
        workspace.role === 'owner' ? listInvitations(workspace.id, signal) : Promise.resolve({ invitations: [] }),
      ])
      if (signal?.aborted) return
      setMembers(people.members); setDevices(sessions.sessions); setInvitations(links.invitations)
      setLoading(false)
    } catch (reason) {
      if (signal?.aborted) return
      setLoading(false); setLoadError(reason instanceof ApiError || reason instanceof Error ? reason.message : 'Не удалось загрузить список.')
    }
  }, [online, workspace.id, workspace.role, readSessions])

  useEffect(() => {
    let controller = new AbortController()
    void refresh(controller.signal)
    // Пока вкладка была в фоне, могли измениться участники, устройства и подключения.
    const resume = () => {
      if (document.visibilityState !== 'visible') return
      controller.abort()
      controller = new AbortController()
      void refresh(controller.signal)
    }
    document.addEventListener('visibilitychange', resume)
    return () => { controller.abort(); document.removeEventListener('visibilitychange', resume) }
  }, [refresh])

  const invite = async () => {
    if (busyAction) return
    setBusyAction('invite')
    try {
      const result = await createInvitation(workspace.id)
      setLink({
        title: 'Приглашение', url: result.url, expiresAt: result.invitation.expiresAt, hint: `Отправьте ссылку человеку, которого зовёте в «${workspace.name}».`,
        revoke: async () => { await revokeInvitation(workspace.id, result.invitation.id); setLink(null); await refresh() },
      })
      await refresh()
    } catch (reason) { showError(reason, 'Не удалось создать приглашение') }
    finally { setBusyAction(null) }
  }

  const device = async () => {
    if (busyAction) return
    setBusyAction('device')
    try {
      const result = await createDeviceLink()
      setLink({ title: 'Открыть на другом устройстве', url: result.url, expiresAt: result.deviceLink.expiresAt, hint: 'Откройте ссылку или QR на другом телефоне или компьютере — там появится этот же профиль.' })
    } catch (reason) { showError(reason, 'Не удалось создать ссылку') }
    finally { setBusyAction(null) }
  }

  const rotateRecovery = async () => {
    if (busyAction) return
    if (user.user.recoveryConfigured && !await confirm({ title: 'Заменить ссылку доступа?', message: 'Старая ссылка перестанет работать, как только вы подтвердите новую. Сначала убедитесь, что сможете сохранить новую.', confirmLabel: 'Заменить', danger: true })) return
    setBusyAction('recovery')
    try { setRecovery(await prepareInitialOrManualRecovery()) }
    catch (reason) { showError(reason, 'Не удалось подготовить ссылку доступа') }
    finally { setBusyAction(null) }
  }

  const completeRotation = async (): Promise<void> => {
    if (!recovery) return
    const outcome = await completeRotationSafely({ prepared: recovery, targetUserId: user.user.id })
    if (outcome.status !== 'completed') {
      if (outcome.status === 'rotation-stale') throw new Error('Параллельно была сохранена другая ссылка. Используйте последнюю подтверждённую.')
      throw new Error('Не удалось подтвердить новую ссылку. Не удаляйте предыдущую, пока не повторите.')
    }
    await onSession(outcome.session)
    onNotice('Ссылка доступа сохранена')
  }

  const runAction = async (key: string, action: () => Promise<void>, fallback: string, success?: string) => {
    if (busyAction) return
    setBusyAction(key)
    try { await action(); if (success) onNotice(success) }
    catch (reason) { showError(reason, fallback) }
    finally { setBusyAction(null) }
  }

  const disconnect = async (connection: OAuthConnection) => {
    const domain = connection.domain ?? 'домен неизвестен'
    if (!await confirm({
      title: 'Отключить приложение?',
      message: `${connection.name} (${domain}) сразу потеряет доступ к вашим пространствам. Чтобы вернуть доступ, подключите приложение заново.`,
      confirmLabel: 'Отключить', danger: true,
    })) return
    await runAction(`oauth-${connection.id}`, async () => {
      try { await disconnectOAuth(connection.id) }
      catch (error) {
        if (!(error instanceof ApiError && error.status === 404)) throw error
      }
      // Пока было открыто подтверждение, у человека могло появиться ещё одно подключение.
      const updated = await readSessions().catch(() => undefined)
      if (!updated?.connections) throw new Error('Приложение отключено. Не удалось обновить список подключений.')
    }, 'Не удалось отключить приложение', 'Приложение отключено')
  }

  const saveWorkspaceName = async (name: string) => {
    await renameWorkspace(workspace.id, name, workspace.version)
    await onSession(await getSession())
  }
  const saveDisplayName = async (name: string) => {
    await updateProfile(name)
    await onSession(await getSession())
  }
  // Валюта пространства общая для всех: в ней начинается новый расход и считаются итоги. Меняет её владелец; валюта,
  // которую он выбирал вручную, сбрасывается, чтобы его следующая запись сразу пошла в новой.
  const currency = workspaceCurrency(bootstrap)
  const goal = goalFor(today.slice(0, 7), bootstrap, currency, today)
  // Короткий список шторки: текущая, встречавшиеся в записях и четыре ходовые — чтобы обычный выбор обходился без поиска.
  const usedCurrencies = sheet === 'currency' ? [...new Set([currency, ...bootstrap.expenses.filter((item) => !item.deletedAt).map((item) => item.currency), ...PINNED_CURRENCIES])] : []
  const saveCurrency = (code: string) => runAction('currency', async () => {
    const { workspace: saved } = await changeWorkspaceCurrency(workspace.id, code, workspace.version)
    setBootstrap((data) => ({ ...data, workspace: { ...data.workspace, ...saved }, defaultAnalyticsCurrency: saved.currency ?? code, settings: patchSettings(data.settings, { lastCurrency: null }) }))
    saveMemberSettings(user.user.id, workspace.id, { lastCurrency: null })
    await onSession(await getSession())
  }, 'Не удалось изменить валюту', `Новые расходы — в ${code}`)

  const otherDevices = devices.filter((item) => !item.current)
  const busy = Boolean(busyAction)
  const listState = loading
    ? <p className="management-state" role="status">Загружаем…</p>
    : loadError ? <p className="management-state" role="status"><span>{loadError}</span>{online && <button type="button" onClick={() => void refresh()}>Повторить</button>}</p> : null
  return <>
    <div className="settings-list" role="group" aria-labelledby="settings-space"><h2 id="settings-space">Пространство</h2><div className="settings-rows">
      <SettingsRow label="Название пространства" value={workspace.name} onClick={owner ? () => setSheet('workspace-name') : undefined} disabled={!online}/>
      <SettingsRow label="Валюта" value={currency} onClick={owner ? () => setSheet('currency') : undefined} disabled={!online}/>
      <SettingsRow label="Цель месяца" value={goal ? money(goal.amountMinor, goal.currency, bootstrap.currencies) : 'нет'} onClick={() => setSheet('goal')}/>
      <SettingsRow label="Участники" value={loading ? '…' : owner ? `${members.length} · пригласить` : String(members.length)} onClick={() => setSheet('members')}/>
      {children}
    </div></div>
    <div className="settings-list" role="group" aria-labelledby="settings-profile"><h2 id="settings-profile">Профиль</h2><div className="settings-rows">
      <SettingsRow label="Ваше имя" value={user.user.displayName} onClick={() => setSheet('display-name')} disabled={!online}/>
      <SettingsRow label="Ссылка доступа" value={busyAction === 'recovery' ? 'Готовим…' : user.user.recoveryConfigured ? 'сохранена' : 'не сохранена'} tone={user.user.recoveryConfigured ? undefined : 'warn'} onClick={() => void rotateRecovery()} disabled={!online || busy}/>
      <SettingsRow label="Другие устройства" value={loading ? '…' : otherDevices.length ? String(otherDevices.length) : 'нет'} onClick={() => setSheet('devices')}/>
      <GlideSlot className="connections-row" view={connections.length ? 'row' : null}>
        <SettingsRow label="Подключения" value={String(connections.length)} onClick={() => setSheet('connections')}/>
      </GlideSlot>
      {profileRows}
    </div></div>
    {sheet === 'workspace-name' && <TextSheet title="Название пространства" value={workspace.name} placeholder="Например, Дом или Поездка" onClose={() => setSheet(null)} onSave={saveWorkspaceName}/>}
    {sheet === 'goal' && <GoalSheet bootstrap={bootstrap} setBootstrap={setBootstrap} today={today} timeZone={timeZone} online={online} onClose={() => setSheet(null)}/>}
    {sheet === 'currency' && <CurrencySheet currencies={bootstrap.currencies} used={usedCurrencies} selected={currency} onClose={() => setSheet(null)} onSelect={(code) => { setSheet(null); if (code !== currency) void saveCurrency(code) }}/>}
    {sheet === 'display-name' && <TextSheet title="Ваше имя" value={user.user.displayName} onClose={() => setSheet(null)} onSave={saveDisplayName}/>}
    {sheet === 'members' && <ListSheet title="Участники" dismissible={!busy} onClose={() => setSheet(null)}>
      {listState}
      {members.map((member) => <div className="management-row" key={member.userId}>
        <span>{member.displayName}<small>{member.role === 'owner' ? 'Владелец' : 'Участник'}{member.isCurrentUser ? ' · это вы' : ''}</small></span>
        {owner && !member.isCurrentUser && <span>
          <button type="button" disabled={!online || busy} onClick={() => void (async () => {
            if (!await confirm({ title: 'Передать владение?', message: `${member.displayName} станет владельцем пространства, а вы — участником.`, confirmLabel: 'Передать', danger: true })) return
            await runAction(`transfer-${member.userId}`, async () => { await transferOwnership(workspace.id, member.userId, workspace.version); await onSession(await getSession()) }, 'Не удалось передать владение', 'Владение передано')
          })()}>Передать</button>
          <button type="button" disabled={!online || busy} onClick={() => void (async () => {
            if (!await confirm({ title: 'Удалить участника?', message: 'Доступ к пространству прекратится, но уже скачанные на его устройства данные стереть удалённо нельзя.', confirmLabel: 'Удалить', danger: true })) return
            await runAction(`remove-${member.userId}`, async () => { await removeMember(workspace.id, member.userId); await refresh() }, 'Не удалось удалить участника', 'Участник удалён')
          })()}>Удалить</button>
        </span>}
      </div>)}
      {owner && invitations.map((item) => <div className="management-row" key={item.id}><span>Приглашение<small>{formatLinkLifetime(item.expiresAt).replace('Ссылка действует', 'действует ещё')}</small></span><button type="button" disabled={!online || busy} onClick={() => void (async () => { if (!await confirm({ title: 'Отозвать приглашение?', message: 'Ссылка сразу перестанет работать.', confirmLabel: 'Отозвать', danger: true })) return; await runAction(`invite-${item.id}`, async () => { await revokeInvitation(workspace.id, item.id); await refresh() }, 'Не удалось отозвать приглашение', 'Приглашение отозвано') })()}>{busyAction === `invite-${item.id}` ? 'Отзываем…' : 'Отозвать'}</button></div>)}
      {owner
        ? <button type="button" className="primary sheet-action" disabled={!online || busy} onClick={() => void invite()}>{busyAction === 'invite' ? 'Создаём приглашение…' : 'Пригласить человека'}</button>
        : <button type="button" className="danger-link sheet-action" disabled={!online || busy} onClick={() => {
          const warning = pendingCount ? `Неотправленные изменения (${pendingCount}) пропадут вместе с данными пространства на этом телефоне.` : 'Пространство исчезнет с этого телефона. Вернуться в него можно только по новому приглашению.'
          void (async () => {
            if (!await confirm({ title: 'Выйти из пространства?', message: warning, confirmLabel: 'Выйти', danger: true })) return
            await runAction('leave', async () => { await leaveWorkspace(workspace.id); await clearWorkspaceOfflineData(user.user.id, workspace.id); await onSession(await getSession()) }, 'Не удалось выйти из пространства')
          })()
        }}>Выйти из пространства</button>}
    </ListSheet>}
    {sheet === 'devices' && <ListSheet title="Другие устройства" dismissible={!busy} onClose={() => setSheet(null)}>
      {listState}
      {otherDevices.map((deviceItem) => <div className="management-row" key={deviceItem.id}>
        <span>{deviceItem.label}<small>Был в сети {formatRelativeTime(deviceItem.lastSeenAt)}</small></span>
        <button type="button" disabled={!online || busy} onClick={() => void (async () => { if (!await confirm({ title: 'Отключить устройство?', message: `На устройстве «${deviceItem.label}» придётся войти заново.`, confirmLabel: 'Отключить', danger: true })) return; await runAction(`device-${deviceItem.id}`, async () => { await revokeSession(deviceItem.id); await refresh() }, 'Не удалось отключить устройство', 'Устройство отключено') })()}>{busyAction === `device-${deviceItem.id}` ? 'Отключаем…' : 'Отключить'}</button>
      </div>)}
      {!loading && !loadError && !otherDevices.length && <p className="sheet-copy">Пока этот профиль открыт только здесь.</p>}
      <button type="button" className="primary sheet-action" disabled={!online || busy} onClick={() => void device()}>{busyAction === 'device' ? 'Готовим ссылку…' : 'Открыть на другом устройстве'}</button>
      {onLogoutEverywhere && <button type="button" className="danger-link sheet-action" disabled={!online || busy} onClick={() => {
        setSheet(null)
        onLogoutEverywhere()
      }}>Выйти везде</button>}
    </ListSheet>}
    {sheet === 'connections' && <ListSheet title="Подключения" dismissible={!busy} onClose={() => setSheet(null)}>
      {connections.map((connection) => <div className="management-row" key={connection.id}>
        <span>
          <bdi>{connection.name}</bdi> · {connection.domain ?? 'домен неизвестен'}
          <small className="connection-summary">{connectionSummary(connection)}</small>
        </span>
        <button type="button" disabled={!online || busy} onClick={() => void disconnect(connection)}>{busyAction === `oauth-${connection.id}` ? 'Отключаем…' : 'Отключить'}</button>
      </div>)}
    </ListSheet>}
    {link && <AccessLinkSheet link={link} onClose={() => setLink(null)} onRevoke={(reason) => showError(reason, 'Не удалось отозвать ссылку')}/>}
    {recovery && <RecoverySave key={recovery.completionToken} prepared={recovery} mode={user.user.recoveryConfigured ? 'rotation' : 'initial'} close={() => setRecovery(null)} complete={completeRotation}/>}
    {confirmation}
  </>
}

export type { ThemePreference }

export const THEME_OPTIONS: SelectOption[] = [{ value: 'system', label: 'Как в системе' }, { value: 'light', label: 'Светлая' }, { value: 'dark', label: 'Тёмная' }]

// Строка «Внешний вид» коротко показывает выбранное: точку своего цвета и тему. Крупный текст виден и так;
// название цвета слышит экранный диктор.
export function AppearanceValue({ appearance }: { appearance: Appearance }) {
  const theme = THEME_OPTIONS.find((option) => option.value === appearance.theme)?.label
  return <><i className="accent-dot" aria-hidden="true"/><span className="sr-only">{`${accentInfo(appearance.accent).name} цвет, `}</span>{theme}</>
}

// Тема, свой цвет и размер текста — в одном шите. Выбор применяется сразу, на этом экране и на других устройствах
// человека; другие участники пространства его не видят.
export function AppearanceSheet({ appearance, onChange, onClose }: { appearance: Appearance; onChange: (patch: Partial<Appearance>) => void; onClose: () => void }) {
  const pick = (patch: Partial<Appearance>) => { tap(4); onChange(patch) }
  return <ListSheet title="Внешний вид" onClose={onClose}>
    <h3 id="appearance-theme">Тема</h3>
    <div className="segmented" role="group" aria-labelledby="appearance-theme">{THEME_OPTIONS.map((option) => <button type="button" key={option.value} className={appearance.theme === option.value ? 'selected' : undefined} aria-pressed={appearance.theme === option.value} onClick={() => pick({ theme: option.value as Appearance['theme'] })}>{option.label}</button>)}</div>
    <h3 id="appearance-accent">Цвет</h3>
    <div className="colors" role="group" aria-labelledby="appearance-accent">{ACCENTS.map((accent) => <button type="button" key={accent.id} aria-label={`Цвет: ${accent.name}`} aria-pressed={appearance.accent === accent.id} className={`accent-swatch${appearance.accent === accent.id ? ' selected' : ''}`} style={{ '--swatch': accent.light, '--swatch-dark': accent.dark } as React.CSSProperties} onClick={() => pick({ accent: accent.id })}/>)}</div>
    <h3 id="appearance-text">Размер текста</h3>
    <div className="segmented" role="group" aria-labelledby="appearance-text">{TEXT_SIZES.map((size) => <button type="button" key={size.id} className={appearance.textSize === size.id ? 'selected' : undefined} aria-pressed={appearance.textSize === size.id} onClick={() => pick({ textSize: size.id })}>{size.label}</button>)}</div>
    <p className="sheet-copy">Видно только вам — на любом вашем устройстве.</p>
    <button type="button" className="primary sheet-action" onClick={onClose}>Готово</button>
  </ListSheet>
}

// Экспорт CSV живёт в настройках: это действие раз в квартал, а не при каждом просмотре истории.
export function exportHistoryCsv(bootstrap: Bootstrap) {
  const expenses = bootstrap.expenses.filter((item) => countsInTotals(item) && !item.deletedAt).sort((left, right) => right.occurredAt.localeCompare(left.occurredAt))
  const blob = new Blob(['﻿', buildHistoryCsv(expenses, bootstrap.categories, bootstrap.currencies, bootstrap.tags ?? [])], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `moapp-history-${localDateKey(new Date())}.csv`
  link.hidden = true
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
  return expenses.length
}

export type SettingsSheet = 'categories' | 'tags' | 'appearance' | 'screens' | null

// Настройки — плоский список в три группы: «что это за пространство», «кто я и как у меня выглядит приложение»
// (это живёт в аккаунте и едет на любое устройство), «что на этом телефоне». Без сегментов и вложенных заголовков:
// строка = одно понятие, всё, что требует экрана, открывается шитом.
// Вкладка живёт, пока открыто пространство, поэтому мемоизирована: перерисовывается от своих данных и колбэков
// (родитель отдаёт их стабильными), а не от каждого рендера приложения.
export const SettingsView = memo(function SettingsView({ timeZone = appTimeZone(), today = localDateKey(new Date(), timeZone), user, workspace, workspaceId, bootstrap, setBootstrap, pendingCount, refreshPending, onLogout, appearance=DEFAULT_APPEARANCE, onAppearanceChange=()=>{}, onEditScreen=()=>{}, onSession, onConnections, online, mods=null, onOpenMods=()=>{}, loadOlderExpenses }: { today?:string;timeZone?:string;user: AuthenticatedSession; workspace:WorkspaceSummary; workspaceId:string; bootstrap:Bootstrap; setBootstrap:React.Dispatch<React.SetStateAction<Bootstrap>>; pendingCount:number; refreshPending:()=>void;onLogout:(everywhere?:boolean)=>void;appearance?:Appearance;onAppearanceChange?:(patch:Partial<Appearance>)=>void;onEditScreen?:(screen:BlockScreen)=>void;onSession:(session:SessionState)=>Promise<void>;onConnections?:(connections:OAuthConnection[])=>void;online:boolean;mods?:WorkspaceMod[]|null;onOpenMods?:()=>void;loadOlderExpenses?:()=>Promise<Expense[]> }) {
  const [sheet,setSheet]=useState<SettingsSheet>(null)
  const [categoryKind,setCategoryKind]=useState<RecordKind>('expense')
  const [accessBusy,setAccessBusy]=useState(false)
  const {toast:notice,notify:setNotice,dismiss:hideNotice}=useToast()
  const accessNotice=useCallback((message:string,urgent=false)=>setNotice(message,undefined,urgent),[setNotice])
  const save=async(category:Category)=>{
    const previous=bootstrap.categories.find((item)=>item.id===category.id)
    const matchesOptimistic=(item:Category)=>item.version===category.version&&item.updatedAt===category.updatedAt&&item.name===category.name&&item.color===category.color&&item.emoji===category.emoji&&item.placement===category.placement&&item.sortOrder===category.sortOrder&&item.archivedAt===category.archivedAt
    setBootstrap((b)=>({...b,categories:[category,...b.categories.filter((x)=>x.id!==category.id)]}))
    try{
      const saved=previous?await updateCategory(workspaceId,category.id,category):await createCategory(workspaceId,category)
      // Сервер мог вернуть скрытую категорию с тем же именем вместо новой: в состоянии она уже есть, поэтому
      // оптимистичную строку убираем, а старую заменяем возвращённой.
      const restored=!previous&&saved.id!==category.id
      setBootstrap((b)=>{
        const optimistic=b.categories.find((x)=>x.id===category.id)
        if(optimistic&&!matchesOptimistic(optimistic))return b
        return{...b,categories:[saved,...b.categories.filter((x)=>x.id!==category.id&&x.id!==saved.id)]}
      })
      setNotice(category.archivedAt?'Категория скрыта'
        :restored?`Категория «${saved.name}» вернулась вместе со старыми расходами`
        :previous?.archivedAt?`Категория «${saved.name}» вернулась`
        :'Категория сохранена')
    }catch(error){
      setBootstrap((b)=>{
        const optimistic=b.categories.find((x)=>x.id===category.id)
        if(!optimistic||!matchesOptimistic(optimistic))return b
        return{...b,categories:previous?b.categories.map((x)=>x.id===category.id?previous:x):b.categories.filter((x)=>x.id!==category.id)}
      })
      const occupied=error instanceof ApiError&&error.code==='DUPLICATE'?(error.details as {current?:Category}|undefined)?.current:undefined
      return occupied?`Категория «${occupied.name}» уже есть`
        :error instanceof ApiError?error.message:'Не удалось сохранить категорию'
    }finally{refreshPending()}
  }
  const incomeCategories=bootstrap.incomeCategories??NO_INCOME_CATEGORIES
  const activeIncome=inOrder(incomeLayout(incomeCategories,bootstrap.settings?.incomeCategoryOrder))
  const hiddenIncome=incomeCategories.filter((x)=>x.archivedAt).sort((a,b)=>a.name.localeCompare(b.name,'ru'))
  // Правка категории дохода шлёт поля, которые в ней поменяли (changedIncomeFields); новая категория — без них.
  const saveIncomeCategory=async(category:IncomeCategory,changes?:IncomeCategoryChanges)=>{
    const previous=incomeCategories.find((item)=>item.id===category.id)
    const matchesOptimistic=(item:IncomeCategory)=>item.version===category.version&&item.updatedAt===category.updatedAt&&item.name===category.name&&item.color===category.color&&item.emoji===category.emoji&&item.sortOrder===category.sortOrder&&item.archivedAt===category.archivedAt
    setBootstrap((b)=>({...b,incomeCategories:[category,...(b.incomeCategories??[]).filter((x)=>x.id!==category.id)]}))
    try{
      const saved=changes?await updateIncomeCategory(workspaceId,category.id,{...changes,version:category.version}):await createIncomeCategory(workspaceId,category)
      // Как у трат: вместо новой сервер мог вернуть скрытую категорию с тем же именем.
      const restored=!changes&&saved.id!==category.id
      setBootstrap((b)=>{
        const list=b.incomeCategories??[]
        const optimistic=list.find((x)=>x.id===category.id)
        if(optimistic&&!matchesOptimistic(optimistic))return b
        return{...b,incomeCategories:[saved,...list.filter((x)=>x.id!==category.id&&x.id!==saved.id)]}
      })
      setNotice(category.archivedAt?'Категория скрыта'
        :restored?`Категория «${saved.name}» вернулась вместе со старыми доходами`
        :previous?.archivedAt?`Категория «${saved.name}» вернулась`
        :'Категория сохранена')
    }catch(error){
      setBootstrap((b)=>{
        const list=b.incomeCategories??[]
        const optimistic=list.find((x)=>x.id===category.id)
        if(!optimistic||!matchesOptimistic(optimistic))return b
        return{...b,incomeCategories:previous?list.map((x)=>x.id===category.id?previous:x):list.filter((x)=>x.id!==category.id)}
      })
      const occupied=error instanceof ApiError&&error.code==='DUPLICATE'?(error.details as {current?:IncomeCategory}|undefined)?.current:undefined
      return occupied?`Категория «${occupied.name}» уже есть среди доходов`
        :error instanceof ApiError?error.message:'Не удалось сохранить категорию'
    }
  }
  const blankIncomeCategory=():IncomeCategory=>{const now=new Date().toISOString();return{id:crypto.randomUUID(),name:'',color:TAG_COLORS[0]!,emoji:null,sortOrder:activeIncome.reduce((max,item)=>Math.max(max,item.sortOrder+1),0),createdAt:now,updatedAt:now,archivedAt:null,version:1}}
  // Скрытые видны только здесь: имя за ними остаётся занятым, поэтому вернуть их нужно уметь без повторного создания.
  const hiddenCategories=bootstrap.categories.filter((x)=>x.archivedAt).sort((a,b)=>a.name.localeCompare(b.name,'ru'))
  // Здесь правится общее: название, значок и цвет. Какие категории стоят плитками и какие теги в ряду, каждый
  // раскладывает сам, прямо на «Расходе»; списки идут в его порядке.
  const activeCategories=inOrder(categoryLayout(bootstrap.categories,bootstrap.settings?.categoryOrder))
  const { expenseDebtHidden, incomeDebtHidden } = bootstrap.settings ?? {}
  const debtHidden = Boolean(categoryKind === 'income' ? incomeDebtHidden : expenseDebtHidden)
  const toggleDebt = () => {
    const hidden = debtHidden ? null : true
    const patch = categoryKind === 'income' ? { incomeDebtHidden: hidden } : { expenseDebtHidden: hidden }
    setBootstrap((data) => ({ ...data, settings: patchSettings(data.settings, patch) }))
    saveMemberSettings(user.user.id, workspaceId, patch)
  }
  const activeCount=activeCategories.length + Number(!expenseDebtHidden) + Number(!incomeDebtHidden)
  const incomeTab=categoryKind==='income'
  const visible=incomeTab?activeIncome:activeCategories
  const hidden:(Category|IncomeCategory)[]=incomeTab?hiddenIncome:hiddenCategories
  const tags=bootstrap.tags??[]
  const orderedTags=inOrder(tagLayout(tags,bootstrap.settings?.tagOrder))
  const saveTag=async(editingTag:Tag|null,name:string,color:string|null)=>{
    try{
      const saved=editingTag?await updateTag(workspaceId,editingTag.id,{name,color,version:editingTag.version}):await createTag(workspaceId,{name,color})
      setBootstrap((b)=>({...b,tags:[saved,...(b.tags??[]).filter((x)=>x.id!==saved.id)]}))
      setNotice(editingTag?'Тег сохранён':'Тег создан')
    }catch(error){
      return error instanceof ApiError?error.code==='DUPLICATE'?'Тег с таким названием уже есть':error.message:'Не удалось сохранить тег'
    }finally{refreshPending()}
  }
  const removeTag=async(tag:Tag)=>{
    try{
      await deleteTag(workspaceId,tag.id,tag.version)
      setBootstrap((b)=>({...b,tags:(b.tags??[]).filter((x)=>x.id!==tag.id),expenses:b.expenses.map((x)=>x.tagIds?.includes(tag.id)?{...x,tagIds:x.tagIds.filter((id)=>id!==tag.id)}:x)}))
      setNotice('Тег удалён')
    }catch(error){return error instanceof ApiError?error.message:'Не удалось удалить тег'}
  }
  // Моды — одной строкой: сколько добавлено, а если перестал работать ключ Bybit или провайдер ИИ — об этом, чтобы не искать внутри.
  const addedMods=mods?.filter((mod)=>mod.added)??[]
  const modsNeedAttention=addedMods.some((mod)=>mod.state?.status==='error')
  const modsValue=mods===null?(online?'…':'нужна сеть'):modsNeedAttention?(addedMods.some((mod)=>mod.id!=='ai'&&mod.state?.status==='error')?'нужно обновить':'проверьте ИИ'):addedMods.length?String(addedMods.length):'нет'
  // Как значок настройки в шапке: историю и аналитику можно раскладывать и тогда, когда записаны только доходы.
  const hasRecords=bootstrap.expenses.some((expense)=>!expense.deletedAt)||(bootstrap.incomes??[]).some((income)=>!income.deletedAt)
  const screens=BLOCK_SCREENS.map((screen)=>{
    // «Деньгам» записи не нужны. Историю можно настроить только после первой записи.
    const waiting=screen==='history'&&!hasRecords
    return {screen,waiting,hidden:waiting?0:hiddenBlockCount(screen,user.settings,bootstrap,today)}
  })
  const countLabel=(count:number)=>count?`можно добавить ${count}`:'всё на месте'
  return <section className="page settings-page">
    <AccessSettings today={today} timeZone={timeZone} user={user} workspace={workspace} bootstrap={bootstrap} setBootstrap={setBootstrap} pendingCount={pendingCount} online={online} onSession={onSession} onConnections={onConnections} onNotice={accessNotice} onBusyChange={setAccessBusy} onLogoutEverywhere={()=>onLogout(true)}
      profileRows={<>
        <SettingsRow label="Внешний вид" value={<AppearanceValue appearance={appearance}/>} onClick={()=>setSheet('appearance')}/>
        <SettingsRow label="Мои экраны" value={countLabel(screens.reduce((sum,row)=>sum+row.hidden,0))} onClick={()=>setSheet('screens')}/>
      </>}>
      <SettingsRow label="Категории" value={String(activeCount+activeIncome.length)} onClick={()=>setSheet('categories')}/>
      <SettingsRow label="Теги" value={tags.length?String(tags.length):'нет'} onClick={()=>setSheet('tags')}/>
      <SettingsRow label="Моды" value={modsValue} tone={modsNeedAttention?'warn':undefined} onClick={onOpenMods}/>
    </AccessSettings>
    <div className="settings-list" role="group" aria-labelledby="settings-device"><h2 id="settings-device">Этот телефон</h2><div className="settings-rows">
      <SettingsRow label="Экспорт в CSV" onClick={()=>{void (async()=>{
        // В файл идёт вся история: записи старше окна первичной загрузки сначала подтягиваются с сервера.
        try{const expenses=bootstrap.olderExpenses&&loadOlderExpenses?await loadOlderExpenses():bootstrap.expenses;setNotice(`Экспортировано расходов: ${exportHistoryCsv({...bootstrap,expenses})}`)}
        catch(reason){setNotice(reason instanceof ApiError?reason.message:'Не удалось подготовить файл экспорта',undefined,true)}
      })()}}/>
      <SettingsRow label="Выйти" tone="danger" disabled={accessBusy} onClick={onLogout}/>
    </div></div>
    <div className="settings-list" role="group" aria-labelledby="settings-contact"><h2 id="settings-contact">Связь с разработчиком</h2><div className="settings-rows">
      <a className="settings-row" href="https://t.me/tapakahokot" target="_blank" rel="noopener noreferrer" onClick={()=>tap(4)}><span>Telegram</span><span className="settings-row-value"><span>@tapakahokot</span><ChevronIcon/></span></a>
    </div><p className="settings-caption">Если что-то не работает или есть идея — напишите, прочитаю.</p></div>
    {(sheet==='categories'||sheet==='tags')&&<CatalogSheet
      kind={sheet==='tags'?'tag':categoryKind} items={sheet==='tags'?orderedTags:visible}
      hidden={sheet==='tags'?[]:hidden} online={online} workspaceName={workspace.name}
      debtHidden={debtHidden} onToggleDebt={toggleDebt}
      onKind={setCategoryKind} onDeleteTag={removeTag} onClose={()=>setSheet(null)}
      blank={()=>sheet==='tags'?null:incomeTab?blankIncomeCategory():blankSpendingCategory()}
      onSave={(item,fields,adding)=>{
        if(!item||!('archivedAt' in item))return saveTag(item,fields.name,fields.color)
        return 'placement' in item?save({...item,...fields})
          :saveIncomeCategory({...item,...fields},adding?undefined:changedIncomeFields(fields,item))
      }}/>}
    {sheet==='appearance'&&<AppearanceSheet appearance={appearance} onChange={onAppearanceChange} onClose={()=>setSheet(null)}/>}
    {sheet==='screens'&&<ListSheet title="Мои экраны" onClose={()=>setSheet(null)}>
      <div className="settings-rows">{screens.map(({screen,waiting,hidden})=>{
        return <SettingsRow key={screen} label={SCREENS[screen].title} value={waiting?'после первой записи':countLabel(hidden)} disabled={waiting} onClick={()=>{setSheet(null);onEditScreen(screen)}}/>
      })}</div>
      <p className="sheet-copy">Экран откроется в режиме настройки: «−» убирает блок, пунктир возвращает. Видно только вам — на любом вашем устройстве.</p>
    </ListSheet>}
    {notice&&<Toast toast={notice} onDismiss={hideNotice}/>}
  </section>
})

const NO_INCOME_CATEGORIES: IncomeCategory[] = []

type IncomeCategoryChanges = Partial<Pick<IncomeCategory, 'name' | 'color' | 'emoji' | 'archivedAt'>>

/*
 * Что человек поменял в редакторе категории дохода — по сравнению с категорией, с которой редактор открыли: её версия
 * и уходит на сервер вместе с правкой. Снимок, пришедший тем временем (запоздавший или свежий), правку не меняет: не
 * отнимает у неё набранное название и не добавляет к ней прежние цвет и значок вместо чужих новых.
 */
function changedIncomeFields(category: EditableCategory, opened: IncomeCategory): IncomeCategoryChanges {
  return Object.fromEntries((['name', 'color', 'emoji', 'archivedAt'] as const).filter((field) => (category[field] ?? null) !== (opened[field] ?? null)).map((field) => [field, category[field] ?? null]))
}

// Частые значки трат — в одно касание; любой другой эмодзи вводится в поле за ними.
export const EMOJI_CHOICES = ['🛒', '🍽️', '☕', '🏠', '🚕', '💊', '🎬', '👕', '🎁', '✈️']
// То же для доходов: работа, подработка, проценты, подарки.
export const INCOME_EMOJI_CHOICES = ['💼', '💻', '💰', '🏦', '📈', '🎁', '🤝', '🏠', '🪙', '💳']

type EditableCategory = Pick<Category, 'name' | 'color' | 'emoji' | 'archivedAt'>

const blankSpendingCategory = (): Category => { const now = new Date().toISOString(); return { id: crypto.randomUUID(), name: '', color: TAG_COLORS[0]!, emoji: null, placement: 'additional', sortOrder: 999, createdAt: now, updatedAt: now, archivedAt: null, version: 1 } }

type CatalogItem = Category | IncomeCategory | Tag
type CatalogEdit = { item: CatalogItem | null; adding: boolean; fields: EditableCategory }
type WriteResult = Promise<string | undefined>

function CatalogSheet({ kind, items, hidden, debtHidden, onToggleDebt, online, workspaceName, blank, onKind, onClose, onSave, onDeleteTag }: {
  kind: RecordKind | 'tag'; items: CatalogItem[]; hidden: (Category | IncomeCategory)[]
  debtHidden: boolean; onToggleDebt: () => void
  online: boolean; workspaceName: string; blank: () => Category | IncomeCategory | null
  onKind: (kind: RecordKind) => void; onClose: () => void
  onSave: (item: CatalogItem | null, fields: EditableCategory, adding: boolean) => WriteResult
  onDeleteTag: (tag: Tag) => WriteResult
}) {
  const tags = kind === 'tag'
  const income = kind === 'income'
  const [edit, setEdit] = useState<CatalogEdit | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [questionHeight, setQuestionHeight] = useState<number | null>(null)
  const asking = questionHeight !== null
  const titleId = useId(), errorId = useId()
  const input = useRef<HTMLInputElement>(null)
  const lock = busy || !online
  const close = () => {
    if (busy) return
    if (asking) setQuestionHeight(null)
    else if (edit) { setEdit(null); setError('') }
    else onClose()
  }
  const dialog = useDialog(close, !busy, asking)
  useEffect(() => { if (!online) setQuestionHeight(null) }, [online])

  // Храним снимок на момент открытия, в том числе версию и id новой категории.
  const open = (item: CatalogItem | null, adding = false) => {
    setError('')
    setEdit({ item, adding, fields: {
      name: item?.name ?? '', color: item ? item.color : TAG_COLORS[0]!,
      emoji: item && 'emoji' in item ? item.emoji ?? null : null, archivedAt: null,
    } })
  }
  const active = edit?.adding ? 'new' : edit?.item?.id
  useLayoutEffect(() => {
    if (active && !asking) input.current?.focus({ preventScroll: true })
  }, [active, asking])

  async function write(send: () => WriteResult) {
    if (lock) return
    setBusy(true)
    setError('')
    try {
      const problem = await send()
      if (problem) setError(problem)
      else setEdit(null)
    } finally { setBusy(false) }
  }

  const submit = (remove = false) => {
    if (!edit || lock) return
    const { item, fields, adding } = edit
    if (remove && item && !('archivedAt' in item)) return void write(() => onDeleteTag(item))
    const name = fields.name.trim()
    if (!remove && !name) {
      setError(tags ? 'Введите название тега.' : 'Введите название категории.')
      input.current?.focus()
      return
    }
    const next = remove && item ? { ...fields, name: name || item.name, archivedAt: new Date().toISOString() } : { ...fields, name }
    void write(() => onSave(item, next, adding))
  }
  const confirm = tags
    ? { title: 'Удалить тег?', message: 'Он исчезнет со всех расходов, сами расходы останутся.', confirmLabel: 'Удалить' }
    : { title: 'Скрыть категорию?', message: `Она пропадёт из выбора, но останется у старых ${income ? 'доходов' : 'расходов'}. Вернуть её можно в списке категорий.`, confirmLabel: 'Скрыть' }
  const addLabel = tags ? 'Новый тег' : 'Новая категория'
  const editor = edit && <div className="editor catalog-editor" role="group"
    aria-label={edit.adding ? addLabel : tags ? 'Изменить тег' : income ? 'Категория дохода' : 'Категория'}>
    <label>Название<input ref={input} maxLength={tags ? 30 : 40} value={edit.fields.name} disabled={lock}
      aria-invalid={!!error} aria-describedby={errorId} onChange={(event) => {
        setError('')
        setEdit({ ...edit, fields: { ...edit.fields, name: event.target.value } })
      }}/></label>
    <CatalogChoices kind={kind} fields={edit.fields} disabled={lock} onChange={(change) => {
      setError('')
      setEdit({ ...edit, fields: { ...edit.fields, ...change } })
    }}/>
    {!tags && <p className="sheet-copy">Название, значок и цвет общие для всех в «{workspaceName}». Плитки на «Расходе» каждый раскладывает себе сам.</p>}
    {!edit.adding && <button type="button" className="danger-link" disabled={lock} onClick={() => setQuestionHeight(dialog.current!.offsetHeight)}>{confirm.confirmLabel}</button>}
  </div>
  const message = error || (!online ? tags ? 'Без сети теги не меняются' : 'Без сети категории не меняются' : '')
  // При оптимистичном добавлении не рисуем рядом с редактором копию новой строки.
  const visible = edit?.adding ? items.filter((row) => row.id !== edit.item?.id) : items
  const missing = edit?.item && !edit.adding && !items.some((row) => row.id === edit.item?.id)
  return <div className="sheet-backdrop" onMouseDown={close}>
    <form ref={dialog as React.Ref<HTMLFormElement>} role={asking ? 'alertdialog' : 'dialog'} aria-modal="true"
      className={asking ? 'bottom-sheet confirm-sheet catalog-confirm' : `bottom-sheet tall list-sheet catalog-sheet${tags ? ' catalog-tags' : ''}`}
      style={questionHeight === null ? undefined : { height: questionHeight }}
      aria-labelledby={asking ? 'confirm-title' : titleId} aria-describedby={asking ? 'confirm-message' : undefined}
      onMouseDown={(event) => event.stopPropagation()} noValidate
      onSubmit={(event) => { event.preventDefault(); if (!asking) submit() }}>
      {asking ? <ConfirmSheetContent options={{ ...confirm, danger: true }} onResult={(answer) => {
        setQuestionHeight(null)
        if (answer === 'confirm') submit(true)
      }}/> : <>
        <div className="sheet-handle"/>
        <div className="sheet-title"><h2 id={titleId}>{tags ? 'Теги' : 'Категории'}</h2>
          <button type="button" className="icon-button" aria-label="Закрыть" disabled={busy} onClick={close}>×</button>
        </div>
        {!tags && <KindSwitch categories value={kind} onChange={busy ? undefined : (next) => {
          setEdit(null); setError(''); onKind(next)
        }}/>}
        <div key={kind} className="sheet-body category-scroll catalog-list">
          <div className="drag-list category-list">
            {visible.map((item) => {
              const expanded = !edit?.adding && item.id === active
              return <GlideSlot key={item.id} className="catalog-row" view={expanded ? 'edit' : 'row'}>
                <div className="drag-row">
                  {'archivedAt' in item ? <CategoryMark category={item}/> : <i style={{ background: item.color ?? '#a9afa5' }}/>}
                  <button type="button" className="category-name" aria-expanded={expanded} disabled={lock}
                    onClick={() => expanded ? close() : open(item)}>{item.name}</button>
                </div>
                {expanded && editor}
              </GlideSlot>
            })}
            {missing && <div className="catalog-row">{editor}</div>}
            {(tags || edit?.adding) && <GlideSlot className="catalog-row" view={edit?.adding ? 'new' : null} appear>{editor}</GlideSlot>}
          </div>
          {!tags && debtHidden && !visible.length && !edit && <p className="sheet-copy">Категорий пока нет.</p>}
          {/* У тегов высота шторки зависит от списка. Подпись остаётся на месте, меняется только высота строки. */}
          {tags && <p className="sheet-copy">{items.length ? 'Название и цвет общие для всех.' : 'Тегов пока нет. Тег — короткая пометка, например «отпуск».'}</p>}
          {hidden.length > 0 && <><h3>Скрытые</h3>
            {hidden.map((category) => <div className="management-row hidden-category" key={category.id}>
              <CategoryMark category={category}/>
              <span>{category.name}<small>остаётся у старых {income ? 'доходов' : 'расходов'}</small></span>
              <button type="button" disabled={lock || !!edit} onClick={() => void write(() => onSave(category, { ...category, archivedAt: null }, false))}>Вернуть</button>
            </div>)}</>}
          {!tags && <div className="management-row debt-category">
            <CategoryMark category={DEBT_CATEGORY}/>
            <span>{DEBT_CATEGORY.name}<small>не идёт в аналитику</small></span>
            <button type="button" disabled={lock || !!edit} onClick={onToggleDebt}
              aria-label={debtHidden ? 'Вернуть «Займ»' : 'Скрыть «Займ»'}>{debtHidden ? 'Вернуть' : 'Скрыть'}</button>
          </div>}
        </div>
        <div id={errorId} className="catalog-error" role={message ? 'alert' : undefined}>{message}</div>
        {edit ? <button key="save" className="primary" disabled={lock}>{busy ? 'Сохраняем…' : 'Сохранить'}</button>
          : <button type="button" className="primary" disabled={lock} onClick={() => open(blank(), true)}>{addLabel}</button>}
      </>}
    </form>
  </div>
}

function CatalogChoices({ kind, fields, disabled, onChange }: {
  kind: RecordKind | 'tag'; fields: EditableCategory; disabled: boolean; onChange: (change: Partial<EditableCategory>) => void
}) {
  const choices = kind === 'income' ? INCOME_EMOJI_CHOICES : EMOJI_CHOICES
  const custom = fields.emoji && !choices.includes(fields.emoji) ? fields.emoji : ''
  return <>
    {kind !== 'tag' && <fieldset disabled={disabled}><legend>Значок</legend><div className="emoji-choices">
      {choices.map((emoji) => <button type="button" key={emoji} aria-label={`Значок ${emoji}`} aria-pressed={fields.emoji === emoji}
        className={fields.emoji === emoji ? 'selected' : ''} onClick={() => onChange({ emoji })}>{emoji}</button>)}
      <input className={`emoji-input${custom ? ' selected' : ''}`} aria-label="Свой значок: любой эмодзи" placeholder="🙂"
        value={custom} onChange={(event) => {
          const emoji = lastEmoji(event.target.value)
          if (emoji || !event.target.value) onChange({ emoji: emoji || null })
        }}/>
      <button type="button" aria-label="Без значка" aria-pressed={!fields.emoji} className={`colors-none${fields.emoji ? '' : ' selected'}`} onClick={() => onChange({ emoji: null })}>—</button>
    </div></fieldset>}
    <fieldset disabled={disabled}><legend>Цвет</legend><div className="colors">
      {TAG_COLORS.map((color, index) => <button aria-label={`Цвет: ${TAG_COLOR_NAMES[index] ?? color}`} aria-pressed={fields.color === color}
        type="button" key={color} className={fields.color === color ? 'selected' : ''} style={{ background: color }} onClick={() => onChange({ color })}/>)}
      {kind === 'tag' && <button type="button" aria-label="Без цвета" aria-pressed={fields.color === null}
        className={`colors-none${fields.color === null ? ' selected' : ''}`} onClick={() => onChange({ color: null })}>—</button>}
    </div></fieldset>
  </>
}
