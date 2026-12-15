import type { HistoryFilters } from './history'

export type Currency = {
  code: string
  name: string
  symbol: string
  decimals: number
}

export type Category = {
  id: string
  name: string
  color: string | null
  /** Значок-эмодзи, общий для пространства. В кэше до его появления поля нет. */
  emoji?: string | null
  /** Общая отметка. В старом кэше отсутствие поля означает «не отмечена». */
  obligatory?: boolean
  /** Стартовая раскладка «Расхода» для тех, кто не собирал свою (`MemberSettings.categoryOrder`). */
  placement: 'main' | 'additional'
  sortOrder: number
  createdAt: string
  updatedAt: string
  archivedAt: string | null
  version: number
}

export type Tag = {
  id: string
  name: string
  color: string | null
  sortOrder: number
  version: number
  createdAt: string
  updatedAt: string
}

export type Expense = {
  id: string
  amountMinor: number
  currency: string
  categoryId: string
  note: string | null
  tagIds?: string[]
  occurredAt: string
  createdAt: string
  updatedAt: string
  version: number
  deletedAt: string | null
  /** Set when the provider (Bybit Card, a T-Bank statement) declined or reversed the operation this expense came from. */
  voidedAt?: string | null
  voidReason?: ExpenseVoidReason | null
  /** Кто записал. У записей, сделанных до появления поля, — null; старый сервер поле не присылает. */
  createdByUserId?: string | null
  pending?: boolean
}

/** Доход: тот же контракт, что у расхода, но без тегов, частей и отмены банком. Категории — свои, отдельные от трат. */
export type Income = {
  id: string
  amountMinor: number
  currency: string
  categoryId: string
  note: string | null
  occurredAt: string
  /** Кто записал. Старый кэш поля не знает. */
  createdByUserId?: string | null
  createdAt: string
  updatedAt: string
  version: number
  deletedAt: string | null
  pending?: boolean
}

/** Категория дохода: список общий, `sortOrder` задаёт начальный порядок плиток. */
export type IncomeCategory = {
  id: string
  name: string
  color: string | null
  emoji?: string | null
  sortOrder: number
  createdAt: string
  updatedAt: string
  archivedAt: string | null
  version: number
}

/** Что записывает карточка «Расхода»: трату или поступление. */
export type RecordKind = 'expense' | 'income'

/** Часть разделённого платежа: без `note`/`tagIds` она наследует их у исходной записи. */
export type ExpenseSplitPart = {
  amountMinor: number
  /** Без категории часть остаётся в категории исходной записи. */
  categoryId?: string
  note?: string | null
  tagIds?: string[]
}

export type ExpenseVoidReason = {
  provider: 'bybit-card' | 'tbank'
  kind: 'declined' | 'reversed'
  txnId: string | null
  merchantName: string | null
  amountMinor: number
  currency: string
}

export type BybitRegion = 'global' | 'eu' | 'nl' | 'tr' | 'kz' | 'ge' | 'ae' | 'id'

/** Состояние ключа Bybit: его показывают и шторка карты, и список модов. */
export type BybitCardState = {
  connected: boolean
  region?: BybitRegion
  enabledAt?: string
  lastSyncedAt?: string | null
  status?: 'active' | 'error'
  lastError?: string | null
}

export type BybitCardStatus = BybitCardState & {
  /** Всегда true: ключ подключает любой участник. Поле осталось от времени, когда это мог только владелец. */
  canManage: boolean
  pendingCount: number
}

/** Моды, которые знает этот клиент; незнакомые моды с сервера не показываются. */
export type ModId = 'bybit-card' | 'tbank'

/** Мод из каталога пространства. Добавленный Bybit рассказывает о своём ключе. */
export type WorkspaceMod = {
  id: ModId
  added: boolean
  addedAt: string | null
  state?: BybitCardState
}

/** Операция с карты в очереди разбора: пришла от Bybit сама или из загруженной выписки Т‑Банка. */
export type CardTransaction = {
  id: string
  source: 'bybit-card' | 'tbank'
  txnId: string | null
  orderNo: string | null
  type: 'purchase' | 'atm'
  amountMinor: number
  currency: string
  merchantName: string | null
  merchantCountry: string | null
  merchantCity: string | null
  mccCode: string | null
  merchantCategory: string | null
  occurredAt: string
  reviewStatus: 'pending' | 'classified' | 'ignored' | 'split'
  expenseId: string | null
  /** Часть разделённого платежа: её номер и общее число частей. У целой операции — null. */
  splitIndex?: number | null
  splitCount?: number | null
  /** false while the bank still holds the authorization; the amount may change when it settles */
  settled: boolean
}

/** Итог загрузки выписки: сколько трат встало в разбор и сколько уже было загружено раньше. */
export type TbankStatementResult = {
  imported: number
  known: number
  /** Строки, которые не удалось прочитать: без даты, суммы или валюты. */
  skipped: number
  pendingCount: number
}

export type RateSnapshot = {
  /** Даты котировок для оценки на сегодня. У каждой монеты и валюты своя дата. */
  quoteDates?: Record<string, string>
  pending?: boolean
  base: 'RSD'
  date: string | null
  ratesToRsd: Record<string, number>
  /** Rates to RSD on record days, today, the 1st, month ends and the comparison day for places, plus daily coin and foreign stock history. */
  daily?: Record<string, Record<string, number>>
}

export type SyncResult = {
  operationId: string
  status: 'applied' | 'unchanged' | 'conflict' | 'error'
  expense?: Expense
  income?: Income
  current?: Expense | Income
  error?: { code: string; message: string }
  replayed?: boolean
}

export type AnalyticsData = {
  ratesPending?: boolean
  currency: string
  from: string
  to: string
  totalMinor: number
  expenseCount: number
  convertedCount: number
  rateDate: string | null
  missingCurrencies: string[]
  daily: { date: string; amountMinor: number; count: number }[]
  categories: { categoryId: string; name: string; color: string | null; amountMinor: number; count: number }[]
  /** Доли тегов; запись с несколькими тегами делится между ними поровну. `tagId: null` — записи без тегов. Старый сервер поле не присылает. */
  tags?: { tagId: string | null; name: string | null; color: string | null; amountMinor: number; count: number }[]
  weekdays: { weekday: number; amountMinor: number; count: number }[]
  calendar: { date: string; amountMinor: number; count: number }[]
}

export type IncomeSource = { categoryId: string; amountMinor: number; lastDay: number; missingRate?: boolean }
export type IncomeMonth = { month: string; sources: IncomeSource[] }

export type BalanceSplit = {
  /** По дням выбранного месяца и по месяцам предшествующего года. null — не хватило курса. */
  expenses: { categoryId: string; date: string; amountMinor: number | null }[]
  incomeMinor: number | null
  ratesToRsd: Record<string, number>
}

/** Пришло и ушло за период и по месяцам ряда (`seriesFrom`…`to`), в одной валюте по курсу дня каждой записи. */
export type BalanceData = {
  ratesPending?: boolean
  rateDate?: string
  currency: string
  timeZone: string
  from: string
  to: string
  seriesFrom: string
  incomeMinor: number
  incomeCount: number
  expenseMinor: number
  expenseCount: number
  missingCurrencies: string[]
  months: { month: string; incomeMinor: number; expenseMinor: number }[]
  sourcesByMonth?: IncomeMonth[]
  split?: BalanceSplit
  complete?: boolean
  incomeCategories: { categoryId: string; name: string; color: string | null; emoji?: string | null; amountMinor: number; count: number }[]
}

export type UserProfile = {
  id: string
  displayName: string
  recoveryConfigured: boolean
  recoveryGeneration: number
}

export type WorkspaceSummary = {
  id: string
  name: string
  /** ISO 4217 code a new expense starts in and totals default to. Absent in caches written before it existed. */
  currency?: string
  role: 'owner' | 'member'
  version: number
  joinedAt: string
}

export type ThemePreference = 'system' | 'light' | 'dark'
/** Свой цвет интерфейса; шалфейный — исходный. Палитры — в appearance.ts и workspace-layout.css. */
export type Accent = 'sage' | 'terracotta' | 'sand' | 'blue' | 'lilac' | 'graphite'
export type TextSize = 'normal' | 'large'

/** `range` — свои даты человека, они лежат в `analyticsRange`. */
export type AnalyticsPeriod = 'week' | 'month' | 'range'

/** Свои даты аналитики: с какого и по какой день включительно. */
export type AnalyticsRange = { from: string; to: string }

/**
 * Блоки экрана: `shown` — что стоит на экране, по порядку, `hidden` — что человек убрал, `small` — какие карточки он
 * сделал маленькими, `waiting` — ждущие блоки из `shown`: они стоят на экране, только когда в пространстве есть что
 * показать, а `shown` хранит лишь их место. Блок, которого нет ни в одном списке (появился в приложении позже), встаёт
 * на своё место, а новый необязательный ждёт среди убранных. Каталог блоков — screen-blocks.ts.
 */
export type BlockLayout = { shown: string[]; hidden: string[]; small?: string[]; waiting?: string[] }

/** Личные настройки, общие для всех пространств человека. Хранятся в аккаунте, видит их только он сам. */
export type AccountSettings = {
  theme?: ThemePreference
  accent?: Accent
  textSize?: TextSize
  /** Неделя, месяц или свои даты в аналитике — что человек смотрел последним. */
  analyticsPeriod?: AnalyticsPeriod
  /** Свои даты помнятся и после возврата к неделе: «Даты» открывают их снова. */
  analyticsRange?: AnalyticsRange
  entryBlocks?: BlockLayout
  historyBlocks?: BlockLayout
  analyticsBlocks?: BlockLayout
}

/**
 * Что человек видит на «Расходе»: `shown` — плитки категорий или теги в ряду по порядку, `more` — остальное за «Ещё»,
 * тоже по порядку. Удалённые id пропускаются, а неупомянутое встаёт в конец «Ещё».
 */
export type ScreenOrder = { shown: string[]; more: string[] }

/** Свои настройки человека в одном пространстве. Фильтры истории — без строки поиска. */
export type MemberSettings = {
  lastCurrency?: string
  analyticsCurrency?: string
  historyFilters?: HistoryFilters
  categoryOrder?: ScreenOrder
  incomeCategoryOrder?: ScreenOrder
  tagOrder?: ScreenOrder
}

export type AuthenticatedSession = {
  authenticated: true
  user: UserProfile
  currentSessionId: string
  currentSessionExpiresAt: string
  serverTime: string
  restrictedToRecovery: boolean
  workspaces: WorkspaceSummary[]
  legacyWorkspaceId: string | null
  /** Absent in profiles cached before settings moved to the account: then what the account holds is unknown. */
  settings?: AccountSettings
}

export type GuestSession = {
  authenticated: false
  user: null
  workspaces: []
  legacyClaimAvailable: boolean
  serverTime: string
}

export type SessionState = AuthenticatedSession | GuestSession

export type Participant = {
  userId: string
  displayName: string
  role: 'owner' | 'member'
  joinedAt: string
  isCurrentUser: boolean
}

export type DeviceSession = {
  id: string
  label: string
  createdAt: string
  lastSeenAt: string
  expiresAt: string
  current: boolean
}

export type InvitationMetadata = {
  id: string
  workspaceId: string
  expiresAt: string
  createdAt: string
}

export type InvitationPreview = {
  kind: 'invitation'
  workspace: Pick<WorkspaceSummary, 'id' | 'name'>
  expiresAt: string
  /** Display name of the person who created the link; absent when the creator cannot be resolved. */
  invitedBy?: string
}

export type DeviceLinkMetadata = { id: string; expiresAt: string }
export type DeviceLinkPreview = { kind: 'device'; targetUserId: string; displayName: string; expiresAt: string }
export type RecoveryPreview = { kind: 'recovery'; targetUserId: string; displayName: string }
export type RecoveryPrepareResponse = { recoveryUrl: string; completionToken: string; expiresAt: string; nextGeneration: number }

/** Место «Денег»: карта, наличные, кошелёк, брокер. Одна валюта и одна сумма на день; общее для пространства. */
export type Place = {
  id: string
  name: string
  currency: string
  kind: 'sum' | 'shares'
  sortOrder: number
  version: number
  createdAt: string
  createdByUserId: string | null
  archivedAt: string | null
}

export type MoexPaper = { secid: string; board: string }
export type PlacePosition = {
  moex?: (MoexPaper & { lost: boolean }) | null
  id: string
  placeId: string
  name: string
  currency: string
  sortOrder: number
  version: number
  createdAt: string
  createdDay: string
  archivedAt: string | null
  archivedDay: string | null
}

export type PositionDay = {
  currency?: string
  priceDay?: string
  positionId: string
  day: string
  sharesE6: number
  priceE4: number
}

/** Сумма места на день телефона (у кошелька с акциями — ноль). `scale` — число знаков после запятой у `amountMinor`. */
export type PlaceAmount = {
  placeId: string
  day: string
  amountMinor: number
  scale: number
  /** Только у суммы до окна. Цена монеты в валюте пространства в день изменения количества. */
  coinBase?: { day: string; rate: number | null; added: boolean }
}

export type Goal = {
  plans: { fromMonth: string; amountMinor: number | null; currency: string }[]
  /** В кэше до «По месяцам» есть только общая сумма. */
  months?: { month: string; amountMinor: number; currency: string }[]
}

export type WorkspaceBootstrap = {
  workspaceId: string
  workspace: WorkspaceSummary
  /** The last twelve months of expenses; earlier ones are counted in `olderExpenses` and loaded on demand. */
  expenses: Expense[]
  /** First calendar day (client zone) covered by `expenses`. */
  expensesSince?: string
  /** Non-deleted expenses before `expensesSince` that are not included. */
  olderExpenses?: number
  /** The calendar the server used for days and daily rates. */
  timeZone?: string
  categories: Category[]
  tags?: Tag[]
  /** Все доходы пространства: их немного, окна, как у расходов, нет. Кэш до появления доходов поля не знает. */
  incomes?: Income[]
  incomeCategories?: IncomeCategory[]
  /** Нет в кэше до появления цели. */
  goal?: Goal
  /** Живые места «Денег». В кэше до их появления поля нет — значит, мест нет. */
  places?: Place[]
  /** Суммы мест за 13 месяцев и последняя сумма каждого места до них. */
  placeAmounts?: PlaceAmount[]
  /** Включая убранные акции для прошлых дней. В старом кэше полей нет. */
  positions?: PlacePosition[]
  positionDays?: PositionDay[]
  /** Монеты для создания мест. В старом кэше есть только пять встроенных. */
  placeCoins?: Pick<Currency, 'code' | 'name'>[]
  currencies: Currency[]
  rates: RateSnapshot
  defaultAnalyticsCurrency: string
  /** This person's own settings in the workspace. Absent in caches written before settings moved to the account. */
  settings?: MemberSettings
  serverTime: string
}

export type PlaceData = Pick<WorkspaceBootstrap, 'places' | 'placeAmounts' | 'positions' | 'positionDays'>

export type WorkspaceOutboxItem = {
  userId: string
  workspaceId: string
  operationId: string
  type: 'createExpense' | 'updateExpense' | 'deleteExpense' | 'createIncome' | 'updateIncome' | 'deleteIncome'
  payload: Record<string, unknown>
  createdAt: string
  status?: 'queued' | 'conflict' | 'failed'
  error?: string
  errorCode?: string
  current?: Expense | Income
}

export type OutboxStats = { total: number; conflicts: number; failed: number }

export type WorkspaceRuntime = {
  workspaceId: string
  bootstrap: WorkspaceBootstrap | null
  source: 'cache' | 'network' | null
  status: 'idle' | 'loading' | 'ready' | 'error'
  offline: boolean
  outbox: OutboxStats
  requestEpoch: number
}

export type CapabilityIntent =
  | { kind: 'invite'; token: string }
  | { kind: 'device'; token: string }
  | { kind: 'recovery'; token: string }
