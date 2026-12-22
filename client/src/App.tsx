import { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { appTimeZone, localDateKey, localInputToIso, workspaceCurrency } from './utils'
import { WorkspaceApiError as ApiError, allowWorkspaceMutations, blockWorkspaceMutations, discardOutboxIssues, flushSettings, getBootstrap, getCardQueueStatus, getSession, getUpdatedRates, listExpenses, listMods, logoutEverywhere, logoutExpected, prepareInitialOrManualRecovery, probeServer, retryOutboxIssue, saveAccountSettings, setSessionContext, syncAllWorkspaces, withLoadedPlaces, withPhonePlaces } from './workspace-api'
import { cacheBootstrap, cachePlaces, cacheProfile, migrateLegacyOfflineData, outboxStats, readCachedProfile, waitForWorkspaceOfflineWrites } from './workspace-offline'
import { patchSettings, sameButHistoryFilters } from './settings'
import type { SettingsPatch } from './settings'
import { DEFAULT_APPEARANCE, appearanceOf, applyAppearance, readAppearanceMirror, writeAppearanceMirror } from './appearance'
import type { Appearance } from './appearance'
import { REMINDER_COMPACT_AFTER, applyMembershipLoss, beginLogout, chooseCachedWorkspace, closeCapability, createAppState, createIdentityCoordinator, createLoggedOutState, forgetKnownProfile, holdHintSeen, hydrateAppState, openLegacyClaim, readReminderMemory, rememberHoldHint, reminderSnoozed, setActiveWorkspace, settlePendingLogout, snoozeReminder, updateWorkspace, writeReminderMemory } from './app-state'
import type { AppState, ReminderMemory } from './app-state'
import { createIdentityWithProbe, createWorkspaceWithProbe } from './access-flow'
import { completeRotationSafely } from './recovery-flow'
import { monitorServiceWorkerUpdates } from './service-worker-update'
import type { AccountSettings, BybitCardStatus, CapabilityIntent, Expense, OAuthConnection, RecordKind, RecoveryPrepareResponse, SessionState, ThemePreference, WorkspaceMod } from './types'
import type { BlockScreen } from './screen-blocks'
import { ArrangeIcon, ChevronIcon, Toast, prefersReducedMotion, tap, useConfirm, useInputModality, useOnlineStatus, useToast } from './ui'
import type { Theme } from './ui'
import { pluralRu } from './format'
import type { Bootstrap } from './format'
import { EntryView } from './screens/Entry'
import { HistoryView } from './screens/History'
import { AnalyticsView } from './screens/Analytics'
import { AnalyticsSlot } from './analytics-visibility'
import { afterQuiet, analyticsIdle } from './page-idle'
import { SettingsView } from './screens/Settings'
import { CardReviewView, ModsView, PageOverlay, preloadSettingsViews } from './optional-views'
import { CapabilityScreen, CreateWorkspaceSheet, LegacyClaimFlow, RecoverySave, RestrictedRecovery, SyncIssuesSheet, WorkspaceSwitcher } from './screens/Access'

export type Tab = 'entry' | 'history' | 'analytics' | 'settings'

function systemTheme(): Theme {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

// «Как в системе» следует за телефоном и меняется вместе с ним; явный выбор фиксирует тему.
function useResolvedTheme(preference: ThemePreference): Theme {
  const [system, setSystem] = useState<Theme>(systemTheme)
  useEffect(() => {
    const media = window.matchMedia?.('(prefers-color-scheme: dark)')
    if (!media) return
    const update = () => setSystem(media.matches ? 'dark' : 'light')
    update()
    media.addEventListener?.('change', update)
    return () => media.removeEventListener?.('change', update)
  }, [])
  return preference === 'system' ? system : preference
}

const tabs:{id:Tab;label:string}[]=[{id:'entry',label:'Расход'},{id:'history',label:'История'},{id:'analytics',label:'Аналитика'},{id:'settings',label:'Настройки'}]
// Пауза без касаний, клавиш и прокрутки, после которой ставится «История».
const IDLE_MOUNT_DELAY_MS=1200

function NavIcon({ tab }: { tab: Tab }) {
  if(tab==='entry')return <svg className="nav-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 8v8M8 12h8"/></svg>
  if(tab==='history')return <svg className="nav-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 7.5V12l3 2"/></svg>
  if(tab==='analytics')return <svg className="nav-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 19V13M12 19V5M19 19V9M3.5 19h17"/></svg>
  return <svg className="nav-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h10M18 6h2M4 12h2M10 12h10M4 18h7M15 18h5"/><circle cx="16" cy="6" r="2"/><circle cx="8" cy="12" r="2"/><circle cx="13" cy="18" r="2"/></svg>
}

// Диагностика жеста на телефоне: включается адресом ?debug=swipe и запоминается, выключается ?debug=off.
// Панель пишет, куда пришло касание, что делает лента вкладок и лента карточек — то, чего не видно в эмуляции.
function readDebugFlag(): string | null {
  try {
    const wanted = new URL(window.location.href).searchParams.get('debug')
    if (wanted === 'off') localStorage.removeItem('moapp:debug')
    else if (wanted) localStorage.setItem('moapp:debug', wanted)
    return localStorage.getItem('moapp:debug')
  } catch { return null }
}

function SwipeDebug() {
  const [lines, setLines] = useState<string[]>(['debug=swipe: жду касания'])
  useEffect(() => {
    const pager = document.querySelector<HTMLElement>('.pager')
    const push = (line: string, replaceMove = false) => setLines((current) => {
      const kept = replaceMove && current.at(-1)?.startsWith('move') ? current.slice(0, -1) : current
      return [...kept.slice(-9), line]
    })
    const describe = (target: EventTarget | null) => target instanceof Element ? `${target.tagName.toLowerCase()}${target.className && typeof target.className === 'string' ? `.${target.className.split(' ').filter(Boolean).slice(0, 2).join('.')}` : ''}` : '?'
    let startX = 0, startY = 0
    const track = () => document.querySelector<HTMLElement>('.entry-track')?.style.transform || '0'
    // После отпускания — как лента доезжает до покоя: вычисленный translateX по кадрам. Если карточка «пропадает»,
    // тут будет видно, прыгает ли трансформация (или она ровная, и мигает сам компоузер Safari).
    const translateOf = (matrix: string) => { const match = /matrix(?:3d)?\(([^)]*)\)/.exec(matrix); if (!match) return matrix === 'none' ? '0' : matrix; const parts = match[1].split(',').map((part) => Number(part.trim())); return String(Math.round(parts.length === 16 ? parts[12]! : parts[4]!)) }
    let settleFrame = 0
    const sampleSettle = () => {
      const node = document.querySelector<HTMLElement>('.entry-track')
      if (!node) return
      const values: string[] = []
      const step = () => {
        values.push(translateOf(getComputedStyle(node).transform))
        if (++settleFrame < 18) { requestAnimationFrame(step); return }
        const card = document.querySelector<HTMLElement>('.entry-card:not(.aside)')
        push(`settle ${values.join(',')} card=${card ? `${getComputedStyle(card).visibility}/${getComputedStyle(card).opacity}/${Math.round(card.getBoundingClientRect().left)}` : 'нет'}`)
      }
      settleFrame = 0
      requestAnimationFrame(step)
    }
    // Что вокруг касания: заблокированные предки, состояние полосы тегов и слоя превью — то, что ломается «до перезагрузки».
    const surroundings = (target: EventTarget | null) => {
      const blocked = target instanceof Element ? target.closest('[inert], [aria-hidden="true"]') : null
      const strip = document.querySelector<HTMLElement>('.entry-lower-live .tag-strip')
      const preview = document.querySelector<HTMLElement>('.entry-lower-preview')
      return [
        blocked ? `blocked-by=${describe(blocked)}` : '',
        strip ? `strip=${strip.style.touchAction || 'css'}/${strip.scrollWidth - strip.clientWidth}px/left${Math.round(strip.scrollLeft)}` : '',
        preview ? `preview=${preview.style.opacity || '?'}` : '',
        pager?.style.overflowX ? `pager-overflow=${pager.style.overflowX}` : '',
      ].filter(Boolean).join(' ')
    }
    const viewport = () => `vv=${Math.round(window.visualViewport?.offsetLeft ?? 0)},${Math.round(window.visualViewport?.offsetTop ?? 0)} h${Math.round(window.visualViewport?.height ?? window.innerHeight)} scroll=${Math.round(window.scrollX)},${Math.round(window.scrollY)}`
    const onStart = (event: TouchEvent) => {
      const touch = event.touches[0]
      if (!touch) return
      startX = touch.clientX; startY = touch.clientY
      const action = event.target instanceof Element ? getComputedStyle(event.target).touchAction : '?'
      push(`start x${Math.round(touch.clientX)} y${Math.round(touch.clientY)} ${describe(event.target)} touch-action=${action} pager=${pager?.scrollLeft ?? '-'} fingers=${event.touches.length} ${surroundings(event.target)}`)
    }
    const onMove = (event: TouchEvent) => {
      const touch = event.touches[0]
      if (!touch) return
      push(`move dx${Math.round(touch.clientX - startX)} dy${Math.round(touch.clientY - startY)} pager=${pager?.scrollLeft ?? '-'} track=${track()}${event.defaultPrevented ? ' prevented' : ''} ${viewport()}`, true)
    }
    const onEnd = (event: TouchEvent) => { push(`${event.type} pager=${pager?.scrollLeft ?? '-'} track=${track()} ${viewport()}`); sampleSettle() }
    const onClick = (event: MouseEvent) => push(`click ${describe(event.target)}`)
    const onScroll = () => push(`pager scrolled to ${pager?.scrollLeft}`)
    const onPointerCancel = (event: PointerEvent) => push(`pointercancel ${event.pointerType} ${describe(event.target)}`)
    const onWindow = (event: Event) => push(`${event.type} ${viewport()} inner=${window.innerWidth}x${window.innerHeight}`)
    document.addEventListener('touchstart', onStart, { passive: true })
    document.addEventListener('touchmove', onMove, { passive: true })
    document.addEventListener('touchend', onEnd, { passive: true })
    document.addEventListener('touchcancel', onEnd, { passive: true })
    document.addEventListener('pointercancel', onPointerCancel, { passive: true })
    document.addEventListener('click', onClick, { passive: true, capture: true })
    pager?.addEventListener('scroll', onScroll, { passive: true })
    for (const type of ['resize', 'scroll', 'pagehide', 'pageshow', 'popstate', 'blur']) window.addEventListener(type, onWindow, { passive: true })
    window.visualViewport?.addEventListener('resize', onWindow); window.visualViewport?.addEventListener('scroll', onWindow)
    return () => {
      document.removeEventListener('touchstart', onStart); document.removeEventListener('touchmove', onMove)
      document.removeEventListener('touchend', onEnd); document.removeEventListener('touchcancel', onEnd)
      document.removeEventListener('pointercancel', onPointerCancel)
      document.removeEventListener('click', onClick, { capture: true })
      pager?.removeEventListener('scroll', onScroll)
      for (const type of ['resize', 'scroll', 'pagehide', 'pageshow', 'popstate', 'blur']) window.removeEventListener(type, onWindow)
      window.visualViewport?.removeEventListener('resize', onWindow); window.visualViewport?.removeEventListener('scroll', onWindow)
    }
  }, [])
  return <pre className="swipe-debug" aria-hidden="true">{lines.join('\n')}</pre>
}

// При масштабе Safari ширина ленты дробная. Умножение округлённого clientWidth на номер
// вкладки сдвигает её привязку на целый пиксель и больше.
function pagerWidth(node: HTMLElement) {
  return node.getBoundingClientRect().width || node.clientWidth
}

export function pagerTabsAt(scrollLeft: number, clientWidth: number, items=tabs): Tab[] {
  if (clientWidth <= 0) return ['entry']
  const position = Math.max(0, Math.min(items.length - 1, scrollLeft / clientWidth))
  const touching = [Math.floor(position), Math.ceil(position)].map((index) => items[index]!.id)
  return [...new Set<Tab>(['entry', ...touching])]
}

// Прежнее значение, пока новое отличается от него только тем, что `same` разрешает не замечать. Хранится в рефе, а не в
// состоянии: лишнего рендера нет, и при одних и тех же входных данных ответ один и тот же.
function useKeptWhile<T extends object>(value: T | null | undefined, same: (kept: T, next: T) => boolean): T | null | undefined {
  const kept = useRef(value)
  if (value !== kept.current && !(value && kept.current && same(kept.current, value))) kept.current = value
  return kept.current
}

function pagerTabsFor(tab: Tab): Tab[] {
  return tab === 'entry' ? ['entry'] : ['entry', tab]
}

export default function App({ capability = null }: { capability?: CapabilityIntent | null }) {
  useInputModality()
  const [state,setState]=useState(()=>createAppState(capability))
  const [pagerState,setPagerState]=useState<{workspaceId:string|null;tab:Tab;mounted:Tab[];analyticsEdge?:boolean}>({workspaceId:null,tab:'entry',mounted:['entry']})
  const [currentId,setCurrentId]=useState<string|null>(null)
  // Запись, открытая тапом в «Истории»: после «Сохранить» лента сама едет обратно туда, и строка этой записи на миг
  // подсвечивается (historyLight). Приложение помнит её, только пока человек на «Расходе» и на этой же записи.
  const editFromHistory=useRef<string|null>(null)
  const [historyLight,setHistoryLight]=useState<{id:string}|null>(null)
  // Карточку, с которой вернулись в «Историю», сменяет пустая, когда лента доехала: на ходу подмена была бы видна. На
  // «Расходе» после этого ждёт новый расход, а не только что сохранённая правка. Здесь — запись этой карточки, пока
  // пустую не нарисовали.
  const blankEntryAfterSlide=useRef<string|null>(null)
  // Ответ сервера на такую правку ждёт, пока лента встанет (обещание из editSaved): перерисовка всех экранов на ходу
  // дёргала бы ленту.
  const slideWaiters=useRef<(()=>void)[]>([])
  // Повторный тап по активной вкладке «Расход» на сохранённой записи — тот же переезд к пустой карточке, что и «Новый» в её углу.
  const [newExpenseRequest,setNewExpenseRequest]=useState(0)
  const [expenseRequest,setExpenseRequest]=useState(0)
  const [incomeRequest,setIncomeRequest]=useState(0)
  const [createOpen,setCreateOpen]=useState(false)
  const [switchOpen,setSwitchOpen]=useState(false)
  const [issuesOpen,setIssuesOpen]=useState(false)
  const [reviewOpen,setReviewOpen]=useState(false)
  const [modsOpen,setModsOpen]=useState(false)
  // Режим «Настройка экрана»: блоки этого экрана убираются и возвращаются прямо на нём, остальное приглушено.
  const [editingScreen,setEditingScreen]=useState<BlockScreen|null>(null)
  const editDoneRef=useRef<HTMLButtonElement>(null)
  // Моды пространства вместе с состоянием ключа Bybit: их показывают строка «Моды» в настройках и страница модов.
  const [modsRuntime,setModsRuntime]=useState<{workspaceId:string;mods:WorkspaceMod[]}|null>(null)
  // Очередь разбора общая для карт: Bybit подкладывает операции сам, выписка Т‑Банка — после загрузки файла.
  const [queueRuntime,setQueueRuntime]=useState<{workspaceId:string;pendingCount:number}|null>(null)
  const [initialRecovery,setInitialRecovery]=useState<RecoveryPrepareResponse|null>(null)
  const [error,setError]=useState('')
  const { toast: notice, notify: setNotice, dismiss: hideNotice } = useToast()
  const { confirm, confirmation } = useConfirm()
  const online=useOnlineStatus()
  // Внешний вид принадлежит аккаунту. Пока неизвестно, что в нём (сервер ещё не ответил, вход истёк, кэш старше
  // настроек в аккаунте), — копия на этом телефоне; без профиля — вид по умолчанию, тема как в системе.
  const [appearanceMirror,setAppearanceMirror]=useState<Appearance>(readAppearanceMirror)
  const accountSettings=state.session?.authenticated?state.session.settings:undefined
  const shownAppearance:Appearance=accountSettings?appearanceOf(accountSettings):state.knownUserId?appearanceMirror:DEFAULT_APPEARANCE
  // «Настройки» мемоизированы: вид отдаётся им тем же объектом, пока не сменились тема, цвет или размер текста.
  const appearance=useMemo<Appearance>(()=>({theme:shownAppearance.theme,accent:shownAppearance.accent,textSize:shownAppearance.textSize}),[shownAppearance.theme,shownAppearance.accent,shownAppearance.textSize])
  const themePreference:ThemePreference=appearance.theme
  const theme=useResolvedTheme(themePreference)
  const [debugFlag]=useState(readDebugFlag)
  const [updateWaiting,setUpdateWaiting]=useState(false)
  const [draftDirty,setDraftDirty]=useState(false)
  const [workspaceReloadEpoch,setWorkspaceReloadEpoch]=useState(0)
  // Календарь телефона. Смена пояса (переезд, настройки) и новый день замечаются при возврате в приложение и раз в
  // минуту: экраны пересчитывают дни, а после смены пояса пространство перезагружается за курсами по дням нового
  // календаря. Ключ сегодняшнего дня экраны получают отсюда: они мемоизированы и сами после полуночи не перерисуются.
  const [calendar,setCalendar]=useState(()=>{const zone=appTimeZone();return {timeZone:zone,today:localDateKey(new Date(),zone)}})
  const {timeZone,today}=calendar
  const calendarRef=useRef(calendar); calendarRef.current=calendar
  // Тот же календарь не трогает состояние: setState с тем же значением сразу после другого рендера стоил бы
  // приложению лишнего рендера. Новый объект появляется раз в день и при смене пояса. Экран, который сам что-то
  // записывает на сегодня (суммы «Денег»), сверяет календарь сразу, не дожидаясь проверки.
  const checkCalendar=useCallback(()=>{
    const zone=appTimeZone(),day=localDateKey(new Date(),zone),shown=calendarRef.current
    if(shown.timeZone!==zone||shown.today!==day)setCalendar({timeZone:zone,today:day})
  },[])
  useEffect(()=>{
    const check=checkCalendar
    document.addEventListener('visibilitychange',check);window.addEventListener('focus',check);window.addEventListener('pageshow',check)
    const timer=setInterval(check,60_000)
    return()=>{document.removeEventListener('visibilitychange',check);window.removeEventListener('focus',check);window.removeEventListener('pageshow',check);clearInterval(timer)}
  },[checkCalendar])
  const seenTimeZone=useRef(timeZone)
  useEffect(()=>{if(seenTimeZone.current===timeZone)return;seenTimeZone.current=timeZone;setWorkspaceReloadEpoch((value)=>value+1)},[timeZone])
  const stateRef=useRef(state); stateRef.current=state
  // Последнее отрисованное состояние ленты: по нему нажатие и таймер прокрутки не будят приложение, когда менять нечего.
  const pagerStateRef=useRef(pagerState); pagerStateRef.current=pagerState
  const tab=pagerState.workspaceId===state.activeWorkspaceId?pagerState.tab:'entry'
  const mountedTabs=pagerState.workspaceId===state.activeWorkspaceId?pagerState.mounted:['entry']
  useEffect(()=>{if(tab==='settings')preloadSettingsViews()},[tab])
  const navigationTabs=tabs
  const setTab=useCallback((next:Tab)=>{
    const workspaceId=stateRef.current.activeWorkspaceId
    const wanted=pagerTabsFor(next)
    // Сначала срочно меняем вкладку (лента поехала), а тяжёлые страницы монтируем в transition — нажатие не ждёт их рендера.
    // Та же вкладка оставляет прежний объект, а уже смонтированные страницы не планируют второй рендер: приложение
    // перерисовывается один раз. Если transition не будет, а пространство успело смениться, страницы монтируются сразу.
    const shown=pagerStateRef.current
    const ready=shown.workspaceId===workspaceId&&wanted.every((item)=>shown.mounted.includes(item))
    setPagerState((previous)=>previous.workspaceId!==workspaceId?{workspaceId,tab:next,mounted:ready?wanted:['entry']}:previous.tab===next&&!previous.analyticsEdge?previous:{...previous,tab:next,analyticsEdge:false})
    if(ready)return
    startTransition(()=>setPagerState((previous)=>{
      if(previous.workspaceId!==workspaceId)return {workspaceId,tab:next,mounted:wanted}
      const missing=wanted.filter((item)=>!previous.mounted.includes(item))
      return missing.length?{...previous,mounted:[...previous.mounted,...missing]}:previous
    }))
  },[])
  // Настройку экрана открывают значок в шапке, удержание любого блока и «Мои экраны» в настройках — оттуда лента
  // сначала едет к нужной вкладке. Закрывают «Готово», Escape и переход на другую вкладку или в другое пространство.
  // Кто вошёл кнопкой, один раз узнаёт, что можно и удержанием.
  const startEditing=useCallback((screen:BlockScreen,how:'hold'|'tap'='tap')=>{
    setEditingScreen(screen);setTab(screen)
    const current=stateRef.current.session
    if(!current?.authenticated||holdHintSeen(current.user.id))return
    rememberHoldHint(current.user.id)
    if(how==='tap')setNotice('Экран можно настроить и удержанием любого блока')
  },[setTab,setNotice])
  // Кнопка «Готово» исчезает вместе с настройкой, поэтому фокус возвращается на значок, которым настройку открывают.
  const stopEditing=useCallback(()=>{
    setEditingScreen(null)
    requestAnimationFrame(()=>document.querySelector<HTMLElement>('.screen-edit-open')?.focus({preventScroll:true}))
  },[])
  // Настройку закрывает переход на другую вкладку или в другое пространство. Открывают её вместе с переездом ленты к её
  // вкладке (startEditing), в одном рендере, так что чужой вкладки у открытой настройки не бывает. Без открытой
  // настройки состояние не трогаем: даже setState с тем же значением стоил бы приложению лишнего рендера.
  const editingWorkspace=useRef(state.activeWorkspaceId)
  useEffect(()=>{
    const moved=editingWorkspace.current!==state.activeWorkspaceId
    editingWorkspace.current=state.activeWorkspaceId
    if(editingScreen&&(moved||editingScreen!==tab))setEditingScreen(null)
  },[tab,editingScreen,state.activeWorkspaceId])
  useEffect(()=>{
    if(!editingScreen)return
    // Кнопка, которой вошли в настройку, исчезает вместе с обычным видом, поэтому фокус переходит на «Готово».
    const frame=requestAnimationFrame(()=>editDoneRef.current?.focus({preventScroll:true}))
    const escape=(event:KeyboardEvent)=>{if(event.key==='Escape'&&!document.querySelector('[aria-modal="true"]'))stopEditing()}
    window.addEventListener('keydown',escape)
    return()=>{cancelAnimationFrame(frame);window.removeEventListener('keydown',escape)}
  },[editingScreen,stopEditing])
  const capabilityRef=useRef(capability)
  const monitor=useRef<ReturnType<typeof monitorServiceWorkerUpdates> | undefined>(undefined)
  const coordinator=useRef<ReturnType<typeof createIdentityCoordinator> | null>(null)
  const requestAbort=useRef(new AbortController())
  const syncAbort=useRef(new AbortController())
  const sessionAbort=useRef(new AbortController())
  const refreshEpoch=useRef(0)
  const identityEpoch=useRef(0)
  const pager=useRef<HTMLElement|null>(null)
  // Подложка под активной вкладкой (floating.css) едет вместе с лентой страниц: её позиция — дробный номер страницы, поэтому
  // свайп и тап по вкладке двигают её одинаково, покадрово и без CSS-переходов (на iOS они моргают).
  const navRef=useRef<HTMLElement|null>(null)
  const navLens=useRef<HTMLSpanElement|null>(null)
  const placeNavLens=useCallback(()=>{
    const nav=navRef.current,lens=navLens.current,node=pager.current
    if(!nav||!lens||!node?.clientWidth)return
    const buttons=nav.querySelectorAll<HTMLButtonElement>('button')
    if(!buttons.length)return
    const position=Math.max(0,Math.min(buttons.length-1,node.scrollLeft/node.clientWidth))
    const index=Math.floor(position),progress=position-index
    const from=buttons[index]!,to=buttons[Math.min(buttons.length-1,index+1)]!
    // Посередине пути подложка чуть вытягивается — будто перетекает к соседней вкладке.
    const stretch=Math.sin(progress*Math.PI)*14
    lens.style.translate=`${from.offsetLeft+(to.offsetLeft-from.offsetLeft)*progress-stretch/2}px 0`
    lens.style.width=`${from.offsetWidth+(to.offsetWidth-from.offsetWidth)*progress+stretch}px`
  },[])
  const pagerWorkspace=useRef<string|null>(null)
  const pagerTimer=useRef<ReturnType<typeof setTimeout>>(undefined)
  const swipe=useRef({touching:false,pending:false,frame:0})
  const cancelPagerSettle=()=>{
    clearTimeout(pagerTimer.current)
    if(swipe.current.frame)cancelAnimationFrame(swipe.current.frame)
    swipe.current.frame=0
    swipe.current.pending=false
  }
  const draftDirtyRef=useRef(draftDirty); draftDirtyRef.current=draftDirty
  const requestEpoch=useRef<Record<string,number>>({})

  const updateState=useCallback((updater:(value:AppState)=>AppState)=>{
    setState((value)=>{const next=updater(value);stateRef.current=next;return next})
  },[])
  const commitState=useCallback((next:AppState)=>{stateRef.current=next;setState(next)},[])
  // Данные пространств из копии телефона: места на экране новее копии или такие же — они остаются (withPhonePlaces).
  const commitBuilt=useCallback((built:AppState)=>{
    const shown=stateRef.current
    const same=built.session?.authenticated&&shown.session?.authenticated&&shown.session.user.id===built.session.user.id
    commitState(same?{...built,runtimes:Object.fromEntries(Object.entries(built.runtimes).map(([id,runtime])=>[id,runtime.bootstrap?{...runtime,bootstrap:withPhonePlaces(id,shown.runtimes[id]?.bootstrap,runtime.bootstrap)}:runtime]))}:built)
  },[commitState])
  const stopNetwork=useCallback(()=>{
    requestAbort.current.abort();syncAbort.current.abort();sessionAbort.current.abort();refreshEpoch.current+=1;identityEpoch.current+=1
    requestAbort.current=new AbortController();syncAbort.current=new AbortController()
  },[])
  const buildState=useCallback(async(next:SessionState,intent:CapabilityIntent|null=capabilityRef.current)=>{
    if(next.authenticated)allowWorkspaceMutations()
    if(next.authenticated&&!next.restrictedToRecovery&&next.legacyWorkspaceId)await migrateLegacyOfflineData(next.user.id,next.legacyWorkspaceId)
    return hydrateAppState(next,intent)
  },[])
  const hydrate=useCallback(async(next:SessionState,announce=false,expectedIdentityEpoch=identityEpoch.current)=>{
    if(expectedIdentityEpoch!==identityEpoch.current){setSessionContext(stateRef.current.session);return}
    const built=await buildState(next)
    if(expectedIdentityEpoch!==identityEpoch.current){setSessionContext(stateRef.current.session);return}
    commitBuilt(built)
    if(announce&&next.authenticated)coordinator.current?.announce(next.user.id,next.currentSessionId)
  },[buildState,commitBuilt])

  const refresh=useCallback(async(reloadWorkspace=false)=>{
    if(reloadWorkspace){
      requestAbort.current.abort();syncAbort.current.abort()
      syncAbort.current=new AbortController()
    }
    sessionAbort.current.abort()
    const controller=new AbortController();sessionAbort.current=controller
    const epoch=++refreshEpoch.current
    const current=()=>!controller.signal.aborted&&refreshEpoch.current===epoch
    const settled=await settlePendingLogout(navigator.onLine,controller.signal)
    if(!current())return
    if(!settled){
      const locked=createAppState(capabilityRef.current);locked.phase=capabilityRef.current?'capability':'known-user-locked'
      commitState(locked);setError('Подключитесь к интернету, чтобы безопасно завершить выход.')
      return
    }
    try{
      setError('')
      const next=await getSession(controller.signal)
      if(!current())return
      const built=await buildState(next)
      if(!current()){setSessionContext(stateRef.current.session);return}
      commitBuilt(built)
      if(reloadWorkspace)setWorkspaceReloadEpoch((value)=>value+1)
    }
    catch{
      if(!current()){setSessionContext(stateRef.current.session);return}
      const currentState=stateRef.current;const known=currentState.knownUserId
      if(known){
        const profile=await readCachedProfile(known)
        if(!current())return
        const candidate=profile?.session
        if(candidate?.authenticated&&Date.parse(candidate.currentSessionExpiresAt)>Date.now()){
          const offline=await buildState(candidate)
          if(!current()){setSessionContext(stateRef.current.session);return}
          if(Object.values(offline.runtimes).some((runtime)=>runtime.bootstrap)){
            const activeWorkspaceId=chooseCachedWorkspace(known,candidate.workspaces,offline.runtimes)
            commitBuilt({...offline,activeWorkspaceId,runtimes:Object.fromEntries(Object.entries(offline.runtimes).map(([id,runtime])=>[id,{...runtime,offline:Boolean(runtime.bootstrap)}]))})
            return
          }
        }
        const locked=createAppState(capabilityRef.current);locked.knownUserId=known;locked.phase=capabilityRef.current?'capability':'known-user-locked';commitState(locked)
        setError('Нет связи с сервером, а сохранённых на этом телефоне данных нет.')
        return
      }
      const guest=createAppState(capabilityRef.current);guest.session=currentState.session?.authenticated?null:currentState.session;guest.phase=capabilityRef.current?'capability':'guest';commitState(guest)
      setError('Нет подключения к серверу.')
    }
  },[buildState,commitBuilt,commitState])

  useEffect(()=>{void refresh()},[refresh])
  useEffect(()=>{
    const item=createIdentityCoordinator({
      refresh,
      abortNetwork:()=>requestAbort.current.abort(),
      stopSync:()=>{syncAbort.current.abort();syncAbort.current=new AbortController()},
      onForeignIdentity:()=>{identityEpoch.current+=1;blockWorkspaceMutations();setSessionContext(null);const locked=createAppState(capabilityRef.current);locked.knownUserId=stateRef.current.knownUserId;commitState(locked)},
    })
    coordinator.current=item
    return()=>{coordinator.current=null;item.dispose()}
  },[commitState,refresh])
  useEffect(()=>{
    const item=monitorServiceWorkerUpdates({
      onWaiting:()=>setUpdateWaiting(true),
      onControllerChange:()=>void waitForWorkspaceOfflineWrites().then(()=>{if(draftDirtyRef.current){setUpdateWaiting(true);return}window.location.reload()}),
    })
    monitor.current=item;void item.checkForUpdate()
    return()=>item.dispose()
  },[])
  useEffect(()=>{document.documentElement.dataset.theme=theme},[theme])
  // Свой цвет и размер текста меняют токены до отрисовки кадра — без вспышки прежнего цвета.
  useLayoutEffect(()=>applyAppearance(document.documentElement,{accent:appearance.accent,textSize:appearance.textSize}),[appearance.accent,appearance.textSize])
  useEffect(()=>{
    if(!accountSettings)return
    writeAppearanceMirror(appearance)
    setAppearanceMirror((current)=>current.theme===appearance.theme&&current.accent===appearance.accent&&current.textSize===appearance.textSize?current:appearance)
  },[Boolean(accountSettings),appearance.theme,appearance.accent,appearance.textSize]) // eslint-disable-line react-hooks/exhaustive-deps
  // Внешний вид и устройство экранов меняются в аккаунте: сразу на экране, в кэше профиля для запуска без сети
  // и в очереди на сервер.
  const changeAccountSettings=useCallback((patch:SettingsPatch<AccountSettings>)=>{
    const current=stateRef.current.session
    if(!current?.authenticated)return
    const sameSession=(value:SessionState|null)=>value?.authenticated&&value.user.id===current.user.id&&value.currentSessionId===current.currentSessionId
    updateState((value)=>sameSession(value.session)&&value.session?.authenticated?{...value,session:{...value.session,settings:patchSettings(value.session.settings,patch)}}:value)
    void cacheProfile(current.user.id,{...current,settings:patchSettings(current.settings,patch)})
    saveAccountSettings(current.user.id,patch)
  },[updateState])
  useLayoutEffect(()=>{
    const node=pager.current
    if(!node)return
    const workspaceId=state.activeWorkspaceId
    if(pagerWorkspace.current!==workspaceId){
      pagerWorkspace.current=workspaceId
      // Путь ленты, начатый в прежнем пространстве, и всё, что ждало его конца, к новому не относятся.
      stopPagerAnimation();pagerTarget.current=null
      cancelPagerSettle();swipe.current.touching=false
      blankEntryAfterSlide.current=null
      for(const release of slideWaiters.current.splice(0))release()
      node.scrollLeft=0
      setPagerState({workspaceId,tab:'entry',mounted:['entry']})
      return
    }
    const left=Math.max(0,navigationTabs.findIndex((item)=>item.id===tab))*pagerWidth(node)
    if(Math.abs(node.scrollLeft-left)<1&&pagerAnimation.current===null)return
    // Тап по вкладке едет так же плавно, как свайп между страницами. Пока лента в пути, обработчик скролла
    // не должен переключать вкладку на промежуточную, иначе анимация развернётся обратно.
    cancelPagerSettle()
    pagerTarget.current=left
    animatePager(node,left)
  },[state.activeWorkspaceId,tab,Boolean(state.activeWorkspaceId&&state.runtimes[state.activeWorkspaceId]?.bootstrap)])
  useEffect(()=>cancelPagerSettle,[])
  // Подложка встаёт по ленте при появлении вкладок, смене пространства и повороте экрана; дальше её ведёт onPagerScroll.
  useLayoutEffect(placeNavLens,[placeNavLens,state.activeWorkspaceId,tab,Boolean(state.activeWorkspaceId&&state.runtimes[state.activeWorkspaceId]?.bootstrap)])
  useEffect(()=>{
    window.addEventListener('resize',placeNavLens)
    return ()=>window.removeEventListener('resize',placeNavLens)
  },[placeNavLens])
  const pagerTarget=useRef<number|null>(null)
  const pagerAnimation=useRef<number|null>(null)
  // Прокрутку к вкладке ведём сами через requestAnimationFrame: нативный smooth scroll в WebKit при новой команде
  // поверх незавершённой делает скачок, а при остановке между точками привязки зависает мимо страницы.
  // Прерванный путь (палец лёг на ленту, другая вкладка до первого кадра) мог не сдвинуть ленту ни разу, и scroll тогда
  // не придёт: где она встала, проверяется от остановки.
  const stopPagerAnimation=()=>{
    if(pagerAnimation.current!==null){cancelAnimationFrame(pagerAnimation.current);pagerAnimation.current=null;armPagerSettle()}
    const node=pager.current;if(node)node.style.scrollSnapType=''
  }
  const animatePager=(node:HTMLElement,left:number)=>{
    stopPagerAnimation()
    const from=node.scrollLeft,distance=left-from
    if(Math.abs(distance)<1||prefersReducedMotion()){node.scrollLeft=left;armPagerSettle();return}
    // Привязку отключаем на время анимации: иначе браузер притягивает каждый промежуточный кадр к странице.
    node.style.scrollSnapType='none'
    const duration=Math.min(320,200+Math.abs(distance)/node.clientWidth*40)
    // Время пути — по меткам кадров: первый кадр уже на шаг в пути, сколько бы он ни ждал своей очереди, и дальше лента
    // идёт ровными шагами, даже если кадр запоздал.
    let started:number|null=null
    const frame=(now:number)=>{
      started??=now-1000/60
      const progress=Math.min(1,(now-started)/duration)
      const eased=1-Math.pow(1-progress,3)
      node.scrollLeft=from+distance*eased
      if(progress<1){pagerAnimation.current=requestAnimationFrame(frame);return}
      pagerAnimation.current=null
      node.style.scrollSnapType=''
      node.scrollLeft=left
      // Последний шаг мог не сдвинуть ленту ни на пиксель, и scroll после него не придёт: место проверяется от конца пути.
      armPagerSettle()
    }
    pagerAnimation.current=requestAnimationFrame(frame)
  }

  const session=state.session
  const auth=session?.authenticated?session:null
  const settingsIdentityEpoch=identityEpoch.current
  // Ответ на действие, начатое в настройках до смены личности, отбрасывается: колбэк помнит эпоху и меняется только вместе с ней.
  const settingsSession=useCallback((next:SessionState)=>hydrate(next,false,settingsIdentityEpoch),[hydrate,settingsIdentityEpoch])
  const settingsSessionId=auth?.currentSessionId
  const updateConnections=useCallback((connections:OAuthConnection[])=>{
    const current=stateRef.current.session
    if(settingsIdentityEpoch!==identityEpoch.current||!current?.authenticated||current.currentSessionId!==settingsSessionId)return
    updateState((value)=>value.session?.authenticated&&value.session.currentSessionId===settingsSessionId
      ?{...value,session:{...value.session,connections}}:value)
    void cacheProfile(current.user.id,{...current,connections})
  },[settingsIdentityEpoch,settingsSessionId,updateState])
  const workspaceId=state.activeWorkspaceId
  const workspacesKey=auth?.workspaces.map((workspace)=>`${workspace.id}:${workspace.version}`).join('|')??''
  const mods=modsRuntime?.workspaceId===workspaceId?modsRuntime.mods:null
  const updateQueueCount=useCallback((pendingCount:number)=>{
    const id=stateRef.current.activeWorkspaceId;if(!id)return
    setQueueRuntime({workspaceId:id,pendingCount})
  },[])
  const updateMods=useCallback((next:WorkspaceMod[])=>{
    const id=stateRef.current.activeWorkspaceId;if(!id)return
    setModsRuntime({workspaceId:id,mods:next})
  },[])
  // Ответ Bybit несёт и состояние ключа, и счётчик всей очереди, поэтому он двигает и строку мода, и карточку «ждут разбора».
  const updateBybitStatus=useCallback((next:BybitCardStatus)=>{
    const id=stateRef.current.activeWorkspaceId;if(!id)return
    const { canManage: _canManage, pendingCount, ...state } = next
    setModsRuntime((current)=>current?.workspaceId===id?{workspaceId:id,mods:current.mods.map((mod)=>mod.id==='bybit-card'?{...mod,state}:mod)}:current)
    updateQueueCount(pendingCount)
  },[updateQueueCount])

  useEffect(()=>{
    if(!auth||!workspaceId||!online){setModsRuntime(null);setQueueRuntime(null);return}
    const controller=new AbortController();const id=workspaceId
    setModsRuntime((current)=>current?.workspaceId===id?current:null)
    setQueueRuntime((current)=>current?.workspaceId===id?current:null)
    void listMods(id,controller.signal).then((next)=>{
      if(controller.signal.aborted)return
      setModsRuntime({workspaceId:id,mods:next})
    }).catch(()=>{/* Mods are supplemental and must not block the workspace. */})
    void getCardQueueStatus(id,controller.signal).then(({pendingCount})=>{
      if(controller.signal.aborted)return
      setQueueRuntime({workspaceId:id,pendingCount})
    }).catch(()=>{/* The review queue is supplemental and must not block the workspace. */})
    return()=>controller.abort()
  },[auth?.currentSessionId,auth?.user.id,online,workspaceId])
  // Разбор открыт поверх истории своего пространства; смена пространства его закрывает.
  useEffect(()=>setReviewOpen(false),[workspaceId])
  useEffect(()=>setModsOpen(false),[workspaceId])
  // Настройки мемоизированы: страницу модов они открывают неизменным колбэком.
  const openMods=useCallback(()=>setModsOpen(true),[])
  // Вопрос к ИИ мог обнаружить пустой счёт или вернуть провайдера в строй: пометку мода перечитываем.
  const reloadMods=useCallback(()=>{
    const id=stateRef.current.activeWorkspaceId;if(!id)return
    void listMods(id).then((next)=>{if(stateRef.current.activeWorkspaceId===id)setModsRuntime({workspaceId:id,mods:next})}).catch(()=>{})
  },[])
  // История мемоизирована: карточка очереди отдаётся ей стабильным объектом, чтобы не перерисовывать список на каждый рендер приложения.
  const openReview=useCallback(()=>setReviewOpen(true),[])
  const reviewCount=queueRuntime?.workspaceId===workspaceId?queueRuntime.pendingCount:0
  const historyInbox=useMemo(()=>reviewCount?{count:reviewCount,onOpen:openReview}:null,[reviewCount,openReview])
  // Ссылку доступа предлагаем спокойной карточкой над историей после первого расхода, а не тремя модалками при первом запуске.
  const recoveryNeeded=Boolean(auth&&!auth.user.recoveryConfigured&&!auth.restrictedToRecovery)
  const hasExpenses=Boolean(workspaceId&&state.runtimes[workspaceId]?.bootstrap?.expenses.some((expense)=>!expense.deletedAt))
  // Настраивать «Историю» и «Аналитику» есть смысл и в пространстве, где пока записаны только доходы.
  const hasRecords=hasExpenses||Boolean(workspaceId&&state.runtimes[workspaceId]?.bootstrap?.incomes?.some((income)=>!income.deletedAt))
  // Фильтры «Истории» лежат в данных пространства, но читает их одна «История». «Расход», «Аналитика» и «Настройки»
  // получают прежний объект, пока в данных поменялись только фильтры: тап по фильтру их не перерисовывает.
  const sharedBootstrap=useKeptWhile(workspaceId?state.runtimes[workspaceId]?.bootstrap:undefined,sameButHistoryFilters)
  const openRecoverySave=useCallback(async()=>{
    try{setInitialRecovery(await prepareInitialOrManualRecovery())}
    catch(reason){setError(reason instanceof ApiError?reason.message:'Не удалось подготовить ссылку доступа')}
  },[])
  // Показы карточки считаются по одному на запуск; после пары показов она сворачивается в строку, «Позже» убирает её на неделю.
  const reminderUserId=auth?.user.id??null
  const [reminderMemory,setReminderMemory]=useState<ReminderMemory>({shows:0,snoozedUntil:null})
  useEffect(()=>{if(reminderUserId)setReminderMemory(readReminderMemory(reminderUserId))},[reminderUserId])
  const reminderEligible=recoveryNeeded&&hasExpenses&&online
  const reminderCounted=useRef<string|null>(null)
  useEffect(()=>{
    if(!reminderEligible||!reminderUserId||reminderCounted.current===reminderUserId)return
    reminderCounted.current=reminderUserId
    setReminderMemory((current)=>{if(reminderSnoozed(current))return current;const next={...current,shows:current.shows+1};writeReminderMemory(reminderUserId,next);return next})
  },[reminderEligible,reminderUserId])
  const postponeReminder=useCallback(()=>{
    if(!reminderUserId)return
    setReminderMemory((current)=>{const next=snoozeReminder(current);writeReminderMemory(reminderUserId,next);return next})
  },[reminderUserId])
  const historyReminder=useMemo(()=>reminderEligible&&!reminderSnoozed(reminderMemory)?{onSave:()=>void openRecoverySave(),onLater:postponeReminder,compact:reminderMemory.shows>REMINDER_COMPACT_AFTER}:null,[reminderEligible,reminderMemory,openRecoverySave,postponeReminder])
  // Записи старше окна первичной загрузки подтягиваются по запросу с экрана истории (и перед экспортом CSV):
  // страницами по 200 до конца, затем сливаются в bootstrap; возвращается полный список для вызывающего.
  const loadOlderExpenses=useCallback(async():Promise<Expense[]>=>{
    const id=stateRef.current.activeWorkspaceId;const session=stateRef.current.session
    const data=id?stateRef.current.runtimes[id]?.bootstrap:undefined
    if(!id||!session?.authenticated||!data)return data?.expenses??[]
    if(!data.olderExpenses||!data.expensesSince)return data.expenses
    const userId=session.user.id,sessionId=session.currentSessionId
    const to=new Date(Date.parse(localInputToIso(`${data.expensesSince}T00:00`))-1).toISOString()
    const older:Expense[]=[]
    let cursor:string|undefined
    do{const page=await listExpenses(id,{to,cursor,limit:200});older.push(...page.expenses);cursor=page.nextCursor??undefined}while(cursor)
    const merge=(expenses:Expense[])=>{const known=new Set(expenses.map((expense)=>expense.id));return [...expenses,...older.filter((expense)=>!known.has(expense.id))]}
    updateState((current)=>{
      if(!current.session?.authenticated||current.session.user.id!==userId||current.session.currentSessionId!==sessionId||!current.runtimes[id]?.bootstrap)return current
      return updateWorkspace(current,id,(runtime)=>({...runtime,bootstrap:{...runtime.bootstrap!,expenses:merge(runtime.bootstrap!.expenses),olderExpenses:0}}))
    })
    return merge(stateRef.current.runtimes[id]?.bootstrap?.expenses??data.expenses)
  },[updateState])
  const [olderBusy,setOlderBusy]=useState(false)
  const activeBootstrap=workspaceId?state.runtimes[workspaceId]?.bootstrap:undefined
  const olderCount=activeBootstrap?.olderExpenses??0
  const olderSince=activeBootstrap?.expensesSince??null
  const historyOlder=useMemo(()=>olderCount&&olderSince?{count:olderCount,since:olderSince,busy:olderBusy,load:()=>{setOlderBusy(true);loadOlderExpenses().catch((reason)=>setError(reason instanceof ApiError?reason.message:'Не удалось загрузить ранние записи')).finally(()=>setOlderBusy(false))}}:null,[olderCount,olderSince,olderBusy,loadOlderExpenses])

  // A Bybit sync or a T-Bank statement can change expenses server-side (declined operations void their expense); pull the
  // workspace again without the loading state so history and analytics reflect it immediately.
  const reloadWorkspaceData=useCallback(()=>{
    const id=stateRef.current.activeWorkspaceId;const session=stateRef.current.session
    if(!id||!session?.authenticated)return
    const userId=session.user.id,sessionId=session.currentSessionId
    void getBootstrap(id).then((value)=>{
      if(value.offline)return
      updateState((current)=>{
        if(!current.session?.authenticated||current.session.user.id!==userId||current.session.currentSessionId!==sessionId||!current.runtimes[id])return current
        const bootstrap=withLoadedPlaces(id,value.ticket,current.runtimes[id].bootstrap,value.data)
        void cachePlaces(userId,id,bootstrap)
        return updateWorkspace(current,id,(runtime)=>({...runtime,bootstrap,source:'network',offline:false}))
      })
    }).catch(()=>{/* the next regular load refreshes it */})
  },[updateState])
  const refreshWorkspaceStats=useCallback(async(userId:string,id:string)=>{
    const stats=await outboxStats(userId,id)
    updateState((value)=>{
      if(!value.session?.authenticated||value.session.user.id!==userId||!value.runtimes[id])return value
      return updateWorkspace(value,id,(runtime)=>({...runtime,outbox:stats}))
    })
  },[updateState])

  useEffect(()=>{
    if(!auth||!workspaceId)return
    requestAbort.current.abort();const controller=new AbortController();requestAbort.current=controller
    const id=workspaceId,userId=auth.user.id,sessionId=auth.currentSessionId,workspaces=auth.workspaces
    const epoch=(requestEpoch.current[id]??0)+1;requestEpoch.current[id]=epoch
    updateState((value)=>value.runtimes[id]?updateWorkspace(value,id,(runtime)=>({...runtime,status:'loading',requestEpoch:epoch})):value)
    void getBootstrap(id,controller.signal).then((value)=>{
      if(controller.signal.aborted)return
      updateState((current)=>{
        if(!current.session?.authenticated||current.session.user.id!==userId||current.session.currentSessionId!==sessionId||!current.runtimes[id]||current.runtimes[id].requestEpoch!==epoch)return current
        // Места из сети ложатся по общему порядку и вместе с экраном уходят в кэш; копия телефона (нет сети) их только
        // заполняет (workspace-api.ts).
        const shown=current.runtimes[id].bootstrap
        const bootstrap=value.offline?withPhonePlaces(id,shown,value.data):withLoadedPlaces(id,value.ticket,shown,value.data)
        if(!value.offline)void cachePlaces(userId,id,bootstrap)
        return updateWorkspace(current,id,(runtime)=>({...runtime,bootstrap,source:value.offline?'cache':'network',offline:value.offline,status:'ready'}))
      })
      void flushSettings(userId)
      void syncAllWorkspaces(userId,workspaces,id,syncAbort.current.signal,(syncedId)=>void refreshWorkspaceStats(userId,syncedId)).catch((reason)=>{
        if(reason instanceof DOMException&&reason.name==='AbortError')return
        if(reason instanceof ApiError&&(reason.status===401||reason.code==='SESSION_CONTEXT_CHANGED'))void refresh()
      })
    }).catch(async(reason)=>{
      if(reason instanceof DOMException&&reason.name==='AbortError')return
      if(reason instanceof ApiError&&reason.code==='WORKSPACE_NOT_FOUND'){
        const base=stateRef.current;const next=await applyMembershipLoss(base,id)
        if(stateRef.current.session?.authenticated&&stateRef.current.session.user.id===userId&&stateRef.current.session.currentSessionId===sessionId)commitState(next)
        return
      }
      if(reason instanceof ApiError&&(reason.status===401||reason.code==='SESSION_CONTEXT_CHANGED')){void refresh();return}
      updateState((value)=>value.runtimes[id]?updateWorkspace(value,id,(runtime)=>({...runtime,status:runtime.bootstrap?'ready':'error'})):value)
      setError(reason instanceof ApiError?reason.message:'Не удалось загрузить пространство')
    })
    return()=>controller.abort()
  },[auth?.currentSessionId,auth?.user.id,commitState,refresh,refreshWorkspaceStats,updateState,workspaceId,workspaceReloadEpoch,workspacesKey])

  // React вправе повторить функцию обновления или объединить несколько изменений. В IndexedDB
  // отправляем только принятый снимок, до следующего действия (в том числе выхода из профиля).
  const localChanges = useRef(new WeakMap<Bootstrap, { userId: string; sessionId: string }>())
  useLayoutEffect(() => {
    if (!state.session?.authenticated) return
    for (const { bootstrap } of Object.values(state.runtimes)) {
      if (!bootstrap) continue
      const owner = localChanges.current.get(bootstrap)
      if (!owner) continue
      localChanges.current.delete(bootstrap)
      if (state.session.user.id === owner.userId && state.session.currentSessionId === owner.sessionId) {
        void cacheBootstrap(owner.userId, bootstrap.workspaceId, bootstrap)
      }
    }
  }, [state.runtimes, state.session])

  const setWorkspaceData=useMemo<React.Dispatch<React.SetStateAction<Bootstrap>>>(()=>{
    const expectedWorkspaceId=workspaceId
    const expectedUserId=auth?.user.id
    const expectedSessionId=auth?.currentSessionId
    return(action)=>{
      if(!expectedWorkspaceId||!expectedUserId||!expectedSessionId)return
      updateState((value)=>{
        const runtime=value.runtimes[expectedWorkspaceId]
        if(!runtime?.bootstrap||!value.session?.authenticated||value.session.user.id!==expectedUserId||value.session.currentSessionId!==expectedSessionId||!value.session.workspaces.some((workspace)=>workspace.id===expectedWorkspaceId))return value
        const next=typeof action==='function'?(action as (previous:Bootstrap)=>Bootstrap)(runtime.bootstrap):action
        if(next===runtime.bootstrap||next.workspaceId!==expectedWorkspaceId)return value
        localChanges.current.set(next,{userId:expectedUserId,sessionId:expectedSessionId})
        return updateWorkspace(value,expectedWorkspaceId,(current)=>({...current,bootstrap:next}))
      })
    }
  },[auth?.currentSessionId,auth?.user.id,updateState,workspaceId])

  // После загрузки цен меняются только курсы того же снимка. Записи, введённые за
  // это время, остаются на месте. Новый снимок или смена пространства отменяют уточнение.
  const liveSnapshot=workspaceId && state.runtimes[workspaceId]?.source==='network'
  const pendingRates=liveSnapshot && activeBootstrap?.rates.pending ? activeBootstrap.rates : null
  useEffect(()=>{
    if(!workspaceId||!pendingRates||!online)return
    const controller=new AbortController()
    void getUpdatedRates(workspaceId,controller.signal).then((rates)=>{
      if(!controller.signal.aborted)setWorkspaceData((data)=>data.rates===pendingRates?{...data,rates}:data)
    }).catch((error)=>{
      if(controller.signal.aborted)return
      // При потере доступа перепроверяем сессию. При сбое сети остаётся оценка с датой.
      if(error instanceof ApiError&&(error.status===401||error.code==='WORKSPACE_NOT_FOUND'||error.code==='SESSION_CONTEXT_CHANGED'))void refresh()
    })
    return()=>controller.abort()
  },[workspaceId,pendingRates,online,setWorkspaceData,refresh])

  const refreshPending=useCallback(()=>{
    const current=stateRef.current
    if(!current.session?.authenticated||!current.activeWorkspaceId)return
    void refreshWorkspaceStats(current.session.user.id,current.activeWorkspaceId)
  },[refreshWorkspaceStats])

  const create=async(id:string,name:string,currency:string,displayName?:string)=>{
    setError('')
    let createdIdentity=false
    try{
      let current=stateRef.current.session
      if(!current?.authenticated){if(!displayName)return;current=await createIdentityWithProbe(displayName);allowWorkspaceMutations();createdIdentity=true}
      await createWorkspaceWithProbe(id,name,currency)
      const next=await getSession()
      if(!next.authenticated)throw new Error('Сервер не подтвердил созданное пространство')
      let built=await buildState(next,null);built=setActiveWorkspace(built,id);capabilityRef.current=null;commitState(built)
      setCreateOpen(false);setSwitchOpen(false);setCurrentId(null);setTab('entry')
      setNotice(`Пространство «${name.trim()}» создано`)
      if(createdIdentity)coordinator.current?.announce(next.user.id,next.currentSessionId)
    }catch(reason){setError(reason instanceof ApiError||reason instanceof Error?reason.message:'Не удалось создать пространство')}
  }

  const closeIntent=()=>{capabilityRef.current=null;updateState(closeCapability)}
  const finishIntent=async(next:SessionState,targetWorkspaceId?:string)=>{
    const finishedKind=capabilityRef.current?.kind
    capabilityRef.current=null
    let built=await buildState(next,null)
    if(targetWorkspaceId)built=setActiveWorkspace(built,targetWorkspaceId)
    commitState(built)
    if(next.authenticated)coordinator.current?.announce(next.user.id,next.currentSessionId)
    if(finishedKind==='recovery')setNotice('Доступ возвращён. Старая ссылка больше не работает, прежние устройства отключены. Сохраните новую.')
  }

  const resolveIdentityConflict=async(targetUserId:string|null)=>{
    if(!navigator.onLine)throw new Error('Для безопасного выхода нужно подключение к интернету')
    stopNetwork();const current=stateRef.current
    const preserveKnown=Boolean(targetUserId&&current.knownUserId===targetUserId)
    if(current.conflictingSession)await logoutExpected(current.conflictingSession.userId,current.conflictingSession.sessionId)
    if(current.session?.authenticated){
      const pending=beginLogout(current)
      const locked=createAppState(capabilityRef.current);locked.phase='capability';commitState(locked)
      await pending
      if(!await settlePendingLogout(true))throw new Error('Не удалось завершить выход')
    }else if(current.knownUserId&&!preserveKnown){
      const verifiedSession=current.session??await getSession()
      const pending=forgetKnownProfile(true,verifiedSession)
      const locked=createAppState(capabilityRef.current);locked.phase='capability';commitState(locked)
      if(!await pending)throw new Error('Не удалось удалить данные профиля')
    }
    coordinator.current?.announce(null,null)
    await hydrate(await getSession())
  }

  const logoutCurrent=async(everywhere=false)=>{
    const current=stateRef.current
    if(!current.session?.authenticated)return
    const queued=current.activeWorkspaceId?current.runtimes[current.activeWorkspaceId]?.outbox.total??0:0
    const warning=everywhere?'Все устройства выйдут из профиля, приложения потеряют доступ, а приглашения и ссылки для новых устройств перестанут работать. ':''
    if(recoveryNeeded){
      // Без сохранённой ссылки «Выйти» — это потеря профиля навсегда, а новичок читает его как «закрыть приложение»:
      // главная кнопка ведёт сохранить ключ, выход — второй, красной строкой.
      const name=current.session.workspaces.find((item)=>item.id===current.activeWorkspaceId)?.name??'пространство'
      const choice=await confirm({title:'Ссылка доступа не сохранена',message:warning+`После выхода вернуться в «${name}» можно будет только по новому приглашению. Ссылка доступа это единственный ключ.`,confirmLabel:'Сохранить ссылку',secondaryLabel:everywhere?'Всё равно выйти везде':'Всё равно выйти'})
      if(choice==='confirm'){void openRecoverySave();return}
      if(choice!=='secondary')return
    }else{
      const message=queued?`Данные приложения удалятся с этого телефона, а ${queued} ${pluralRu(queued,['неотправленное изменение пропадёт','неотправленных изменения пропадут','неотправленных изменений пропадут'])}. Вернуться можно по сохранённой ссылке доступа.`:'Данные приложения удалятся с этого телефона. Вернуться можно по сохранённой ссылке доступа.'
      if(!await confirm({title:everywhere?'Выйти везде?':'Выйти?',message:warning+message,confirmLabel:everywhere?'Выйти везде':'Выйти',danger:true}))return
    }
    if(everywhere){
      const sessionId=current.session.currentSessionId
      const sameSession=()=>stateRef.current.session?.authenticated && stateRef.current.session.currentSessionId===sessionId
      if(!sameSession())return
      try{await logoutEverywhere()}
      catch{setError('Не удалось подтвердить выход на всех устройствах. Проверьте подключение и повторите.');return}
      if(!sameSession())return
    }
    stopNetwork();const pending=beginLogout(current);capabilityRef.current=null;commitState(createLoggedOutState());coordinator.current?.announce(null,null)
    try{
      await pending
      if(online&&!await settlePendingLogout(true))throw new Error('Не удалось подтвердить выход на сервере')
      await refresh()
    }catch(reason){setError(reason instanceof Error?reason.message:'Не удалось завершить выход. Повторите после подключения к интернету.')}
  }
  // Настройки мемоизированы и получают неизменный колбэк; актуальное замыкание берётся из рефа.
  const logoutRef=useRef(logoutCurrent);logoutRef.current=logoutCurrent
  const logout=useCallback((everywhere=false)=>void logoutRef.current(everywhere),[])

  const forgetCurrent=async()=>{
    if(!await confirm({title:'Начать заново?',message:'Данные этого профиля удалятся с телефона, включая расходы, которые не успели отправиться. Если ссылка доступа сохранена, лучше открыть её.',confirmLabel:'Начать заново',danger:true}))return
    const current=stateRef.current
    if(!online||!current.session){setError('Подключитесь к интернету, чтобы начать заново.');return}
    stopNetwork()
    const pending=forgetKnownProfile(online,current.session)
    capabilityRef.current=null;commitState(createLoggedOutState());coordinator.current?.announce(null,null)
    try{
      const forgotten=await pending
      if(!forgotten){setError('Не удалось удалить данные профиля. Подключитесь к интернету и повторите.');return}
      await refresh()
    }catch(reason){setError(reason instanceof Error?reason.message:'Не удалось удалить данные профиля. Повторите попытку.')}
  }

  const logoutUnexpected=async()=>{
    const unexpected=stateRef.current.conflictingSession
    if(!unexpected)return
    await logoutExpected(unexpected.userId,unexpected.sessionId)
    await refresh()
  }

  const confirmDraftDiscard=async()=>!draftDirty||confirm({title:'Отбросить изменения?',message:'Несохранённая сумма, категория, дата и заметка будут потеряны.',confirmLabel:'Отбросить',danger:true})
  const openCreate=async()=>{if(await confirmDraftDiscard()){setSwitchOpen(false);setCreateOpen(true)}}
  const openExpense=async(id:string|null,fromHistory=false,kind?:RecordKind)=>{
    // Та же запись — форма остаётся, какой была, и несохранённая правка в ней по-прежнему несохранённая.
    if(id!==currentId){if(!await confirmDraftDiscard())return;setDraftDirty(false)}
    editFromHistory.current=fromHistory?id:null
    blankEntryAfterSlide.current=null
    setCurrentId(id)
    if(kind==='income')setIncomeRequest((value)=>value+1)
    if(kind==='expense')setExpenseRequest((value)=>value+1)
    setTab('entry')
  }
  // История мемоизирована и получает неизменные колбэки; актуальное замыкание берётся из рефа.
  const openExpenseRef=useRef(openExpense);openExpenseRef.current=openExpense
  const editExpense=useCallback((id:string)=>void openExpenseRef.current(id,true),[])
  // «Добавить первый расход» в пустой «Истории» открывает именно расход.
  const createNewExpense=useCallback(()=>void openExpenseRef.current(null,false,'expense'),[])
  const createNewIncome=useCallback(()=>void openExpenseRef.current(null,false,'income'),[])
  // Ушли с «Расхода» или перешли там к другой записи — правка уже не «из Истории», и «Сохранить» оставит на месте.
  useEffect(()=>{if(tab!=='entry'||currentId!==editFromHistory.current)editFromHistory.current=null},[tab,currentId])
  // «Сохранить» на правке, открытой из «Истории»: лента едет обратно, страница «Истории» стоит, где стояла, а строку
  // правленой записи подсвечивают. О сохранении говорит уведомление приложения — уведомление «Расхода» на чужой вкладке
  // не видно. Иначе «Расход» говорит о нём сам.
  const editSaved=useCallback((id:string)=>{
    if(editFromHistory.current!==id)return null
    editFromHistory.current=null
    blankEntryAfterSlide.current=id
    setHistoryLight({id})
    setNotice('Изменения сохранены')
    setTab('history')
    return new Promise<void>((resolve)=>{slideWaiters.current.push(resolve)})
  },[setNotice,setTab])
  // Сервер отказал правке, и она снова в форме несохранённой — пустая карточка её бы стёрла. Сама несохранённость
  // доходит сюда только через рендер «Расхода», а лента может встать раньше — или уже встать, когда пустую карточку ещё
  // не нарисовали: тогда на место возвращается та же запись.
  const editKept=useCallback((id:string)=>{if(blankEntryAfterSlide.current===id){blankEntryAfterSlide.current=null;setCurrentId(id)}},[])
  useLayoutEffect(()=>{blankEntryAfterSlide.current=null},[currentId])
  // Подготовка вкладок прерывается вводом. «Аналитика» ждёт также ответа на сохранение
  // и окончания полёта, даже когда «Расход» уже показывает чистую карточку.
  const idleWorkspaceId=state.phase==='workspace'&&sharedBootstrap?workspaceId:null
  const idle=useMemo(analyticsIdle,[workspaceId,auth?.user.id])
  const historyMounted=mountedTabs.includes('history')
  const analyticsMounted=mountedTabs.includes('analytics')
  useEffect(()=>{
    if(!idleWorkspaceId||historyMounted||draftDirty)return
    return afterQuiet(IDLE_MOUNT_DELAY_MS,()=>{
      startTransition(()=>setPagerState((previous)=>previous.workspaceId!==idleWorkspaceId||previous.mounted.includes('history')?previous:{...previous,mounted:[...previous.mounted,'history']}))
    })
  },[idleWorkspaceId,historyMounted,draftDirty])
  useEffect(()=>{
    if(!idleWorkspaceId||analyticsMounted||draftDirty)return
    return idle.schedule(()=>{
      startTransition(()=>setPagerState((previous)=>previous.workspaceId!==idleWorkspaceId||previous.mounted.includes('analytics')?previous:{...previous,mounted:[...previous.mounted,'analytics']}))
    })
  },[idleWorkspaceId,analyticsMounted,draftDirty,idle])
  const switchWorkspace=async(id:string)=>{
    if(id!==stateRef.current.activeWorkspaceId&&!await confirmDraftDiscard())return
    if(id!==stateRef.current.activeWorkspaceId){updateState((value)=>setActiveWorkspace(value,id));setCurrentId(null);setDraftDirty(false);setReviewOpen(false);setModsOpen(false);setTab('entry')}
    setSwitchOpen(false)
  }
  const retryIssue=async(operationId:string):Promise<string|null>=>{
    const current=stateRef.current
    if(!current.session?.authenticated||!current.activeWorkspaceId)throw new Error('Пространство уже закрыто')
    const userId=current.session.user.id
    const activeWorkspaceId=current.activeWorkspaceId
    const result=await retryOutboxIssue(userId,activeWorkspaceId,operationId)
    await refreshWorkspaceStats(userId,activeWorkspaceId)
    if(!result)return 'Нет связи с сервером: изменение отправится, когда связь появится.'
    if(result.status==='applied'||result.status==='unchanged'){setWorkspaceReloadEpoch((value)=>value+1);return 'Сохранено на сервере.'}
    return null
  }
  const discardIssues=async(operationIds?:string[])=>{
    const current=stateRef.current
    if(!current.session?.authenticated||!current.activeWorkspaceId)throw new Error('Пространство уже закрыто')
    const userId=current.session.user.id
    const sessionId=current.session.currentSessionId
    const activeWorkspaceId=current.activeWorkspaceId
    const {data,ticket}=await discardOutboxIssues(userId,activeWorkspaceId,operationIds)
    updateState((value)=>{
      if(!(value.session?.authenticated&&value.session.user.id===userId&&value.session.currentSessionId===sessionId&&value.activeWorkspaceId===activeWorkspaceId&&value.runtimes[activeWorkspaceId]))return value
      const bootstrap=withLoadedPlaces(activeWorkspaceId,ticket,value.runtimes[activeWorkspaceId].bootstrap,data)
      void cachePlaces(userId,activeWorkspaceId,bootstrap)
      return updateWorkspace(value,activeWorkspaceId,(runtime)=>({...runtime,bootstrap,source:'network',offline:false,status:'ready'}))
    })
    await refreshWorkspaceStats(userId,activeWorkspaceId)
    setWorkspaceReloadEpoch((value)=>value+1)
    if(operationIds)return
    setIssuesOpen(false)
    setNotice('Проблемные изменения отменены. Загружаем серверную версию.')
  }
  const activateUpdate=()=>{if(draftDirty){setError('Сначала сохраните или очистите черновик записи.');return}monitor.current?.activateWaiting()}
  const onPagerScroll=()=>{
    const node=pager.current
    placeNavLens()
    // Пока лента едет к выбранной вкладке программно, промежуточные позиции ничего не монтируют: набор уже задан в setTab.
    if(node?.clientWidth&&pagerTarget.current===null){
      const workspaceId=stateRef.current.activeWorkspaceId
      const visible=pagerTabsAt(node.scrollLeft,node.clientWidth,navigationTabs)
      // Когда все страницы, которых касается лента, уже стоят, состояние не трогаем: setState с тем же значением сразу
      // после другого рендера стоил бы приложению лишнего рендера на каждый свайп.
      const shown=pagerStateRef.current
      const analyticsEdge=shown.tab!=='analytics'&&visible.includes('analytics')
      if(shown.workspaceId!==workspaceId||Boolean(shown.analyticsEdge)!==analyticsEdge||visible.some((item)=>!shown.mounted.includes(item)))setPagerState((previous)=>{
        if(previous.workspaceId!==workspaceId)return {workspaceId,tab:'entry',mounted:visible,analyticsEdge}
        // Страницы не размонтируются, пока открыто это пространство: повторное монтирование мигает и заново грузит аналитику.
        const mounted=[...previous.mounted,...visible.filter((item)=>!previous.mounted.includes(item))]
        return {...previous,mounted,analyticsEdge}
      })
      watchSwipe(node)
    }else armPagerSettle()
  }
  // Промежуточная позиция и отскок за крайнюю страницу не дают права переключать inert.
  const snapped=(node:HTMLElement)=>{
    const width=pagerWidth(node),left=node.scrollLeft
    const index=Math.round(left/width)
    return width>0&&index>=0&&index<navigationTabs.length&&Math.abs(left-index*width)<1
  }
  const finishSwipe=()=>{
    const node=pager.current
    if(!swipe.current.pending||swipe.current.touching||pagerTarget.current!==null||pagerAnimation.current!==null||!node||!snapped(node))return
    settlePager()
  }
  const watchSwipe=(node:HTMLElement)=>{
    cancelPagerSettle()
    swipe.current.pending=true
    if(swipe.current.touching)return
    // Если привязка неточна или scrollend потерялся, после 90 мс тишины выбираем ближайшую
    // страницу. Следующий scroll и подтверждённая остановка отменяют эту проверку.
    armPagerSettle()
    if(node.onscrollend!==undefined||!snapped(node))return
    // В старом Safari ждём два кадра на одной координате. Новый scroll начинает отсчёт заново.
    const left=node.scrollLeft
    let frames=0
    const check=()=>{
      swipe.current.frame=0
      if(node.scrollLeft!==left)return
      if(++frames===2)finishSwipe()
      else swipe.current.frame=requestAnimationFrame(check)
    }
    swipe.current.frame=requestAnimationFrame(check)
  }
  const releaseSwipe=(event:React.TouchEvent<HTMLElement>)=>{
    if(event.touches.length)return
    swipe.current.touching=false
    if(!swipe.current.pending)return
    watchSwipe(event.currentTarget)
  }
  // Для программного пути остаётся таймер: scrollend может прийти на каждом шаге анимации либо не прийти вовсе.
  const settlePager=()=>{
    const node=pager.current
    if(!node?.clientWidth||pagerAnimation.current!==null)return
    // Палец прервал программную поездку до первого scroll. Не выбираем страницу под пальцем.
    if(pagerTarget.current===null&&swipe.current.touching){swipe.current.pending=true;return}
    cancelPagerSettle()
    if(pagerTarget.current!==null){
      // Safari может остановить плавную прокрутку между точками привязки, особенно при быстрых тапах по вкладкам — дожимаем без анимации.
      if(Math.abs(node.scrollLeft-pagerTarget.current)>1)node.scrollLeft=pagerTarget.current
      pagerTarget.current=null
    }
    const item=navigationTabs[Math.max(0,Math.min(navigationTabs.length-1,Math.round(node.scrollLeft/pagerWidth(node))))]
    // Лента доехала до уже выставленной вкладки (после нажатия так всегда) — повторный setTab только разбудил бы приложение.
    const shown=pagerStateRef.current
    if(item&&(shown.analyticsEdge||!(shown.workspaceId===stateRef.current.activeWorkspaceId&&shown.tab===item.id)))setTab(item.id)
    // Вернулись из правки в «Историю» — «Расход» за краем экрана встаёт на новый расход. Вернулись на ходу обратно на
    // «Расход» или сервер, пока лента ехала, отказал и правка снова в форме несохранённой — она остаётся на экране.
    if(blankEntryAfterSlide.current!==null){if(item&&item.id!=='entry'&&!draftDirtyRef.current)setCurrentId(null);else blankEntryAfterSlide.current=null}
    for(const release of slideWaiters.current.splice(0))release()
  }
  const armPagerSettle=()=>{clearTimeout(pagerTimer.current);pagerTimer.current=setTimeout(settlePager,90)}

  if(state.phase==='checking')return <div className="splash"><div className="brand-mark">m</div>{error&&<p>{error}</p>}</div>
  if(state.capability)return <CapabilityScreen intent={state.capability} session={session} knownUserId={state.knownUserId} finish={finishIntent} close={closeIntent} resolveIdentityConflict={resolveIdentityConflict}/>
  if(state.phase==='legacy-claim')return <LegacyClaimFlow hydrate={(next)=>hydrate(next,true)} cancel={()=>updateState((value)=>({...value,phase:'guest'}))}/>
  if(state.phase==='restricted-recovery'&&auth)return <RestrictedRecovery session={auth} hydrate={async(next)=>{await hydrate(next,true);setNotice('Перенос завершён. Ссылка доступа сохранена, старый PIN больше не нужен.')}}/>
  if(state.phase==='guest'||state.phase==='no-workspaces'||state.phase==='known-user-locked')return <><main className="empty-state"><div className="brand-mark">m</div><p className="eyebrow">Общие расходы</p><h1>{state.phase==='known-user-locked'?'Вход истёк':'Общий учёт трат для семьи'}</h1><p>{state.phase==='known-user-locked'?'Откройте ссылку доступа, которую сохраняли, — или начните заново.':'Каждый записывает траты со своего телефона, итог за месяц виден всем. Без регистрации и пароля.'}</p>{state.phase==='known-user-locked'?<>{state.conflictingSession&&<button type="button" className="primary" disabled={!online} onClick={()=>void logoutUnexpected().catch((reason)=>setError(reason instanceof Error?reason.message:'Не удалось выйти'))}>Выйти из другого профиля</button>}<button type="button" className={state.conflictingSession?'danger-link':'primary danger'} disabled={!online||!state.session} onClick={()=>void forgetCurrent()}>Начать заново</button>{(!online||!state.session)&&<p className="management-state" role="status">Начать заново можно, когда появится связь с сервером.</p>}</>:<><button type="button" className="primary" disabled={!online} onClick={()=>setCreateOpen(true)}>Создать пространство</button>{state.phase==='guest'&&session&&!session.authenticated&&session.legacyClaimAvailable&&<button type="button" className="sheet-cancel" onClick={()=>updateState(openLegacyClaim)}>Продолжить с существующими расходами</button>}<p className="sheet-copy">Вас пригласили? Откройте ссылку из сообщения.</p></>}{createOpen&&<CreateWorkspaceSheet existing={Boolean(auth)} onClose={()=>setCreateOpen(false)} onCreate={create}/>} {error&&<p className="form-error" role="alert">{error}</p>}</main>{confirmation}</>

  const runtime=workspaceId?state.runtimes[workspaceId]:undefined
  const bootstrap=runtime?.bootstrap
  const workspace=auth&&workspaceId?auth.workspaces.find((item)=>item.id===workspaceId):undefined
  if(!auth||!workspaceId||!workspace||!bootstrap||!sharedBootstrap)return <div className="splash"><div className="brand-mark">m</div><p role={runtime?.status==='error'?'alert':'status'}>{runtime?.status==='error'?'Не удалось открыть пространство':'Загружаем пространство…'}</p>{error&&<><p className="form-error" role="alert">{error}</p><button type="button" className="sheet-cancel" onClick={()=>void refresh(true)}>Повторить</button></>}</div>
  // Значок настройки — на экранах из блоков. Историю без записей настраивать нечего: её блоки появляются вместе с записями.
  // В аналитике есть «Деньги», которым записи не нужны, поэтому её настраивают и в пустом пространстве.
  const arrangeable=tab==='entry'||tab==='analytics'||(tab==='history'&&hasRecords)
  const stats=runtime.outbox
  const serverAvailable=online&&!runtime.offline
  const issueCount=stats.conflicts+stats.failed
  const queuedCount=Math.max(0,stats.total-issueCount)
  // Одно место для состояния связи — плашка в шапке: проблемы отправки, офлайн с очередью или идущая отправка.
  const syncPill=issueCount
    ?<button type="button" className="sync-status attention" onClick={()=>setIssuesOpen(true)} aria-label={`Не отправлено: ${issueCount}. Открыть список`}><span>Не отправлено · {issueCount}</span><i/></button>
    :!serverAvailable
      ?<button type="button" className="sync-status offline" onClick={()=>{void probeServer();setWorkspaceReloadEpoch((value)=>value+1)}} aria-label={`Нет связи с сервером${queuedCount?`, ${queuedCount} ${pluralRu(queuedCount,['изменение ждёт','изменения ждут','изменений ждут'])} отправки`:''}. Проверить связь`}><span>Офлайн{queuedCount?` · ${queuedCount} ${queuedCount===1?'ждёт':'ждут'}`:''}</span>{queuedCount?<i/>:null}</button>
      :stats.total?<div className="sync-status" role="status" aria-live="polite"><span>Отправляем · {stats.total}</span><i/></div>:null
  return <div className="app-shell" key={workspaceId} data-tab={tab}>
    <header className={`workspace-header${editingScreen?' arranging':''}`}>{editingScreen
      ?<><div className="screen-edit-title"><b>Настройка экрана</b><small>Видно только вам</small></div><button type="button" ref={editDoneRef} className="screen-edit-done" onClick={stopEditing}>Готово</button></>
      :<><button type="button" className="workspace-name-button" onClick={()=>setSwitchOpen(true)}><span>{workspace.name}</span><ChevronIcon/></button><div className="workspace-header-actions">{updateWaiting&&<button type="button" className="update-button" onClick={activateUpdate}>Обновить</button>}{syncPill}{arrangeable&&<button type="button" className="screen-edit-open" aria-label="Настроить экран" onClick={()=>{tap(4);startEditing(tab as BlockScreen)}}><ArrangeIcon/></button>}</div></>}</header>
    <main className="pager" ref={pager} onScroll={onPagerScroll} onScrollEnd={(event)=>{if(event.target===event.currentTarget)finishSwipe()}}
      onPointerDown={()=>{stopPagerAnimation();pagerTarget.current=null}}
      onTouchStartCapture={()=>{swipe.current.touching=true;stopPagerAnimation();pagerTarget.current=null}}
      onTouchEndCapture={releaseSwipe} onTouchCancelCapture={releaseSwipe}>
      <div className="page-slot" inert={tab!=='entry'} aria-hidden={tab!=='entry'}>{mountedTabs.includes('entry')&&<EntryView online={serverAvailable} userId={auth.user.id} workspaceId={workspaceId} workspace={workspace} bootstrap={sharedBootstrap} timeZone={timeZone} today={today} setBootstrap={setWorkspaceData} currentId={currentId} setCurrentId={setCurrentId} refreshPending={refreshPending} onDraftDirtyChange={setDraftDirty} onSaving={idle.holdUntil} onEditSaved={editSaved} onEditKept={editKept} onNotice={setNotice} active={tab==='entry'} newExpenseRequest={newExpenseRequest} expenseRequest={expenseRequest} incomeRequest={incomeRequest} onNewIncome={createNewIncome} blocks={auth.settings?.entryBlocks} editing={editingScreen==='entry'} onEditScreen={startEditing} onScreensChange={changeAccountSettings}/>}</div>
      <div className="page-slot" inert={tab!=='history'} aria-hidden={tab!=='history'}>{mountedTabs.includes('history')&&<HistoryView userId={auth.user.id} workspaceId={workspaceId} bootstrap={bootstrap} setBootstrap={setWorkspaceData} edit={editExpense} light={historyLight} createNew={createNewExpense} onNewIncome={createNewIncome} refreshPending={refreshPending} inbox={historyInbox} reminder={historyReminder} timeZone={timeZone} today={today} older={historyOlder} blocks={auth.settings?.historyBlocks} editing={editingScreen==='history'} onEditScreen={startEditing} onScreensChange={changeAccountSettings}/>}</div>
      <div className="page-slot" inert={tab!=='analytics'} aria-hidden={tab!=='analytics'}>{analyticsMounted&&<AnalyticsSlot paused={draftDirty} idle={idle} visible={tab==='analytics'||Boolean(pagerState.analyticsEdge)}><AnalyticsView refreshPending={refreshPending} userId={auth.user.id} workspaceId={workspaceId} bootstrap={sharedBootstrap} setBootstrap={setWorkspaceData} theme={theme} accent={appearance.accent} online={serverAvailable} timeZone={timeZone} today={today} blocks={auth.settings?.analyticsBlocks} period={auth.settings?.analyticsPeriod} range={auth.settings?.analyticsRange} editing={editingScreen==='analytics'} onEditScreen={startEditing} onScreensChange={changeAccountSettings} onNewIncome={createNewIncome} checkDay={checkCalendar}/></AnalyticsSlot>}</div>
      <div className="page-slot" inert={tab!=='settings'} aria-hidden={tab!=='settings'}>{mountedTabs.includes('settings')&&<SettingsView today={today} timeZone={timeZone} user={auth} workspace={workspace} workspaceId={workspaceId} bootstrap={sharedBootstrap} setBootstrap={setWorkspaceData} pendingCount={stats.total} refreshPending={refreshPending} onLogout={logout} appearance={appearance} onAppearanceChange={changeAccountSettings} onEditScreen={startEditing} onSession={settingsSession} onConnections={updateConnections} online={serverAvailable} mods={mods} onOpenMods={openMods} loadOlderExpenses={loadOlderExpenses}/>}</div>
    </main>
    <nav className="bottom-nav" ref={navRef} aria-label="Основная навигация"><span className="nav-lens" ref={navLens} aria-hidden="true"/>{navigationTabs.map((item)=><button type="button" key={item.id} aria-current={tab===item.id?'page':undefined} aria-label={item.id==='history'&&reviewCount?`История: ${reviewCount} операций с карты ждут разбора`:item.label} className={tab===item.id?'active':''} onClick={()=>{if(tab!==item.id)tap(4);else if(item.id==='entry'){if(currentId)setNewExpenseRequest((value)=>value+1);else setExpenseRequest((value)=>value+1)}setTab(item.id)}}><span><NavIcon tab={item.id}/>{item.id==='history'&&reviewCount>0&&<b className="nav-badge">{reviewCount>99?'99+':reviewCount}</b>}</span><small>{item.label}</small></button>)}</nav>
    {modsOpen&&<PageOverlay kind="mods" onClose={()=>setModsOpen(false)}><ModsView workspaceId={workspaceId} mods={mods} online={serverAvailable} onMods={updateMods} onBybitStatus={updateBybitStatus} onBybitSynced={reloadWorkspaceData} onStatementImported={(pendingCount)=>{updateQueueCount(pendingCount);reloadWorkspaceData()}} onOpenReview={openReview}/></PageOverlay>}
    {reviewOpen&&<PageOverlay kind="review" onClose={()=>setReviewOpen(false)}><CardReviewView bootstrap={bootstrap} workspaceId={workspaceId} categories={bootstrap.categories} currencies={bootstrap.currencies} tags={bootstrap.tags??[]} categoryOrder={bootstrap.settings?.categoryOrder} tagOrder={bootstrap.settings?.tagOrder} onTag={(tag)=>setWorkspaceData((data)=>({...data,tags:[tag,...(data.tags??[]).filter((item)=>item.id!==tag.id)]}))} online={serverAvailable} onStatus={({pendingCount})=>updateQueueCount(pendingCount)} pendingCount={reviewCount} active ai={Boolean(mods?.some((mod)=>mod.id==='ai'&&mod.added&&mod.state?.providers))} onAiAsked={reloadMods} onExpenses={(expenses)=>setWorkspaceData((data)=>({...data,expenses:[...expenses,...data.expenses.filter((item)=>!expenses.some((created)=>created.id===item.id))]}))} onExpensesUndo={(expenseIds)=>setWorkspaceData((data)=>({...data,expenses:data.expenses.filter((item)=>!expenseIds.includes(item.id))}))}/></PageOverlay>}
    {switchOpen&&<WorkspaceSwitcher items={auth.workspaces} active={workspaceId} runtimes={state.runtimes} online={serverAvailable} onSelect={(id)=>void switchWorkspace(id)} onCreate={()=>void openCreate()}/>} {createOpen&&<CreateWorkspaceSheet existing initialCurrency={workspaceCurrency(bootstrap)} onClose={()=>setCreateOpen(false)} onCreate={create}/>} {issuesOpen&&<SyncIssuesSheet userId={auth.user.id} workspaceId={workspaceId} bootstrap={bootstrap} online={serverAvailable} onClose={()=>setIssuesOpen(false)} onRetry={retryIssue} onDiscard={discardIssues}/>} {initialRecovery&&<RecoverySave key={initialRecovery.completionToken} prepared={initialRecovery} mode="initial" close={()=>setInitialRecovery(null)} complete={async()=>{
      const outcome=await completeRotationSafely({prepared:initialRecovery,targetUserId:auth.user.id})
      if(outcome.status!=='completed')throw new Error(outcome.status==='rotation-stale'?'Параллельно была сохранена другая ссылка доступа.':'Не удалось подтвердить ссылку. Повторите из настроек.')
      await hydrate(outcome.session,true)
      setNotice('Ссылка доступа сохранена')
    }}/>}
    {error && <Toast toast={{text:error,urgent:true}} onDismiss={()=>setError('')}/>}
    {notice&&<Toast toast={notice} onDismiss={hideNotice}/>} {confirmation}
    {debugFlag==='swipe'&&<SwipeDebug/>}
  </div>
}

// Экраны и утилиты живут в своих файлах; тесты и main продолжают импортировать их отсюда.
export { EntryView } from './screens/Entry'
export { HistoryView } from './screens/History'
export { AnalyticsView, fallbackAnalytics } from './screens/Analytics'
export { SettingsView, exportHistoryCsv } from './screens/Settings'
export { CapabilityScreen, CreateWorkspaceSheet, RecoverySave, WorkspaceSwitcher } from './screens/Access'
export { useToast } from './ui'
export { amountSize, formatDateRange, formatEntryDate, formatHistoryDate, formatShortDate } from './format'
