# Client API contract

This document describes the API used by `src/workspace-api.ts` and its workspace-scoped offline data model. Paths are shown with their full `/api` prefix.

## Request rules

The client sends cookies with `credentials: 'include'`. The session cookie is server-managed, `HttpOnly`, `SameSite=Strict`, and `Secure` in production; client code never reads or stores it.

`GET /api/session` hydrates the active principal. Once its response is authenticated, `setSessionContext` records `user.id` and `currentSessionId`, and the shared request function adds:

```http
X-Moapp-Expected-User-Id: <user.id>
X-Moapp-Expected-Session-Id: <currentSessionId>
```

The server returns `409 SESSION_CONTEXT_CHANGED` if these values do not exactly match the cookie. The client deliberately suppresses them for `GET /api/session` and invitation/device/recovery preview calls. Guest-capable device/recovery calls have no expected-context headers before authentication and do include them when an authenticated context has already been hydrated.

The server validates the browser-supplied `Origin` on mutations and requires it to exactly match configured `APP_ORIGIN`. The request helper adds `Content-Type: application/json` whenever a body is supplied. All `POST`, `PATCH`, and `PUT` calls use JSON, including `{}` for an empty body. Expense/category deletes also send JSON `{version}`.

The following client calls send a bodyless `DELETE`, so they do not set JSON content type: logout, revoke another session, leave a workspace, remove a member, and revoke an invitation. A successful `204` is mapped to `undefined` without attempting to parse JSON.

All API responses except health are `Cache-Control: private, no-store`. The service worker caches the application shell, not API responses. Errors are exposed as `WorkspaceApiError(status, code, message, details)` from:

```json
{"error":{"code":"SESSION_CONTEXT_CHANGED","message":"...","details":{}}}
```

## Session and identity shapes

```ts
type UserProfile = {
  id: string
  displayName: string
  recoveryConfigured: boolean
  recoveryGeneration: number
}

type WorkspaceSummary = {
  id: string
  name: string
  role: 'owner' | 'member'
  version: number
  joinedAt: string
}

type GuestSession = {
  authenticated: false
  user: null
  workspaces: []
  legacyClaimAvailable: boolean
  serverTime: string
}

type AuthenticatedSession = {
  authenticated: true
  user: UserProfile
  currentSessionId: string
  currentSessionExpiresAt: string
  serverTime: string
  restrictedToRecovery: boolean
  workspaces: WorkspaceSummary[]
  connections?: OAuthConnection[]
  legacyWorkspaceId: string | null
  settings: AccountSettings // absent in profiles cached before settings moved to the account
}

type OAuthConnection = { id: string; name: string; domain: string | null; canWrite: boolean }

type DeviceSession = {
  id: string
  label: string
  createdAt: string
  lastSeenAt: string
  expiresAt: string
  current: boolean
}
```

The current client calls:

- `GET /api/session` → `GuestSession | AuthenticatedSession`. The authenticated profile snapshot includes `connections: OAuthConnection[]`. Settings renders the row immediately for a nonempty list. Older snapshots without this field behave like an empty list.
- `POST /api/identity` with `{displayName}` → `201 AuthenticatedSession`.
- `PATCH /api/me` with `{displayName}` → `{user: UserProfile}`.
- `GET /api/me/sessions` → `{sessions: DeviceSession[], connections: OAuthConnection[]}`. Settings updates the account snapshot whenever the response includes `connections`, including an empty list. Older servers may omit this field.
- `DELETE /api/me/connections/:connectionId` → `204` after revoking that connection, including its refresh token. Settings then requests the current list again.
- `DELETE /api/me/sessions` → `204` after global sign-out, including OAuth access. Completing recovery also revokes those grants.
- `DELETE /api/me/sessions/:sessionId` → `204`; the current session must use logout.
- `DELETE /api/session` → `204` and clears the server session cookie.

There is no regular shared-PIN sign-in and no trusted-device marker. `POST /api/session` is retired; only `GET /api/session` and `DELETE /api/session` are current.

The browser stores one known user ID as an offline ownership guard, not as a credential. If the hydrated cookie belongs to another user, the client clears its request context and does not expose either profile's cached workspace data until that identity conflict is explicitly resolved.

## Workspaces and members

- `GET /api/workspaces` → `{workspaces: WorkspaceSummary[]}`.
- `POST /api/workspaces` with `{id,name}` → `{workspace}` (`201`, or `200` for a compatible retry).
- `PATCH /api/workspaces/:workspaceId` with `{name,version}` → `{workspace}`.
- `GET /api/workspaces/:workspaceId/members` → `{members: Participant[]}`.
- `DELETE /api/workspaces/:workspaceId/members/me` → `204`.
- `DELETE /api/workspaces/:workspaceId/members/:userId` → `204`.
- `POST /api/workspaces/:workspaceId/transfer-ownership` with `{userId,version}` → `{workspace}`.

`Participant` contains `userId`, `displayName`, `role`, `joinedAt`, and `isCurrentUser`. Rename, member removal, ownership transfer, and invitation management are owner-only. A nonmember receives `404 WORKSPACE_NOT_FOUND`, not a signal that distinguishes an existing private workspace from a missing one.

## Workspace bootstrap and offline scope

Every domain call puts the workspace ID in the path. `GET /api/workspaces/:workspaceId/bootstrap` returns:

```ts
type WorkspaceBootstrap = {
  workspaceId: string
  workspace: WorkspaceSummary
  expenses: Expense[]
  categories: Category[]
  tags?: Tag[]
  incomes?: Income[]                 // absent in caches written before incomes
  incomeCategories?: IncomeCategory[] // absent in caches written before incomes
  goal?: Goal // absent from caches before «Цель месяца»
  places?: Place[] // absent in caches written before «Деньги»
  placeAmounts?: PlaceAmount[]
  positions?: PlacePosition[]
  positionDays?: PositionDay[]
  placeCoins?: { code: string; name: string }[] // absent from caches before coin search
  currencies: Currency[]
  rates: { base: 'RSD'; date: string | null; quoteDates?: Record<string, string>; pending?: true; ratesToRsd: Record<string, number>; daily?: Record<string, Record<string, number>> }
  defaultAnalyticsCurrency: string
  settings: MemberSettings // absent in caches written before settings moved to the account
  serverTime: string
}
```

Bootstrap contains active expenses, both active and archived categories, and every tag. It also holds every active income (incomes are few, so they have no twelve-month window) and both active and archived income categories. The client treats a missing `tags`, `incomes` or `incomeCategories` array (older cached bootstraps) as empty; without an open income category it offers no way to write an income (see «Incomes»). `ratesToRsd` is RSD per major unit of each source currency and always contains `RSD: 1`.
The live places of the workspace and their day amounts come along too (see [Places](#places)); a missing `places`
array means there are none. `rates.daily` holds rates to RSD by calendar day: the days that have expenses or incomes and, when
there are places, today, the 1st of the month, the last 13 month ends and the day used to compare
«Деньги по месяцам» for place, position and workspace currencies. Coins and foreign stocks
add each day from the first holding within the 13-month window. Missing quotes use the last known rate or
the nearest later one before the first quote.
The latest `ratesToRsd` also provides prices for coins without a place yet.
The first response uses stored quotes. For older coin estimates the client displays the earlier of the coin
and target quote dates from `rates.quoteDates`, falling back to `rates.date`. When `rates.pending` is true,
one request with `afterRates=1` returns `{ workspaceId, rates }` after the outstanding downloads finish.
Only rates for the same live snapshot are replaced. Local edits stay in place.

The client rejects a bootstrap whose `workspaceId` differs from the requested workspace. IndexedDB bootstrap records use the compound key `(userId, workspaceId)`. Outbox records use `(userId, workspaceId, operationId)`, and their stored `userId`/`workspaceId` must match the requested storage scope. Offline fallback reads only the current authenticated user's cache for the requested workspace.

Legacy v2 cache/outbox data remains quarantined until a completed legacy claim supplies the exact `legacyWorkspaceId`; migration then moves it into the scoped v3 stores. This storage guarantee applies to bootstrap and outbox records; it does not make capability secrets or a session cookie available offline.

## Personal settings

Settings are personal and live in the account: only their owner reads or changes them, and they follow the profile to
every device and through logout. Account settings (`AccountSettings`: `theme` — `'system' | 'light' | 'dark'`, `accent` —
`'sage' | 'terracotta' | 'sand' | 'blue' | 'lilac' | 'graphite'`, `textSize` — `'normal' | 'large'`, `analyticsPeriod` —
`'week' | 'month' | 'range'`, `analyticsRange` — the person's own dates `{from, to}` (calendar dates, `from <= to`, kept
after a return to the week or month), and `entryBlocks`, `historyBlocks`, `analyticsBlocks`) arrive with `GET /api/session`; settings in one workspace (`MemberSettings`: `lastCurrency`, `analyticsCurrency`,
`historyFilters` without the search text, `categoryOrder`, `incomeCategoryOrder`, `tagOrder`) arrive with that workspace's bootstrap and never include another member's.

`categoryOrder`, `incomeCategoryOrder` and `tagOrder` are what the member sees on «Расход»: `{shown: string[], more: string[]}` — the category
tiles or the tag chips in order (at most 20), then everything behind «Ещё» in order (at most 100). An id may not appear
in both lists. Ids of removed categories and tags are allowed and skipped by the client; anything in neither list
(created later, possibly by another member) goes to the end of «Ещё». Without the key the member sees the shared starting
layout: categories with `placement: 'main'` as tiles in `sortOrder`, and the first five tags in `sortOrder`. The client
applies the member's layout wherever categories or tags are picked or listed: «Расход», card review, the tag sheet, history
rows and filters (`screen-order.ts`). It changes right on «Расход» while the screen is being arranged: a tile or a tag is
dragged, «−» takes it behind «Ещё» and «＋ Ещё» brings it back. Settings → «Категории» and «Теги» only edit what is shared.
The layout works offline like any personal setting and never touches the shared `placement`/`sortOrder` (the client no
longer calls the `order` routes).

- `PATCH /api/me/settings` with `{settings: {key: value | null}}` → `{settings: AccountSettings}`.
- `PATCH /api/workspaces/:workspaceId/me/settings` with the same body → `{settings: MemberSettings}`.

Only the keys sent change; `null` returns a key to its default. An unknown key or an impossible value is `400
VALIDATION` with `error.details.key`. Workspace settings are deleted together with the membership.

The client applies a change at once and queues it in `localStorage` under the profile (`…:pending-settings`); changes
made within 400 ms go out in one request, and a failed send waits for the next bootstrap load. Until the queue is sent
it overrides the server's answer wherever a session or bootstrap enters the app (`withAccountSettings`,
`withMemberSettings`). A value the server refuses with `400` is dropped; `404 WORKSPACE_NOT_FOUND` drops that
workspace's queue. On the first known answer after the update, values this phone kept before (`moapp:theme`,
`last-currency`, `analytics-currency`, `history-filters`) are queued once, only for keys the account does not have yet.
`moapp:theme`, `moapp:accent` and `moapp:text-size` stay as a copy of the account appearance for the first frame and are
removed on logout. The accent is applied as `data-accent` on the root (tokens in `workspace-layout.css`, chart colours in
`appearance.ts`), the text size as `data-text-size="large"`, which multiplies UI font sizes of 11–18px by 1.2.

### Screens made of blocks

`entryBlocks`, `historyBlocks` and `analyticsBlocks` are `{shown: string[], hidden: string[], small?: string[],
waiting?: string[]}`: the blocks on the screen in order, the blocks the person removed, the cards made small (half
width, two in a row; a removed card keeps its size) and the waiting blocks of `shown` (below). Each list holds at most
24 lowercase ids with dashes, `shown` and `hidden` never share an id, `small` only names ids from them and `waiting`
only ids from `shown`; an empty `small` or `waiting` is left out. The catalog lives in the client (`screen-blocks.ts`),
so the server accepts any well-formed id. An id unknown to the client is not drawn, but a save keeps it where it was,
in `shown` or in `hidden`, with its size and its mark in `waiting`; if a list would grow past 24, unknown ids give way
first. A block in neither
list — added to the app later — stands in its default place, and a new optional block waits among the removed ones. A
block that cannot be removed stays on the screen even if a layout lists it as removed. A removed block comes back to
its default place. The layout is one for all workspaces.

The server merges an incoming layout into the stored one. An id the incoming layout leaves out entirely — an older app
that does not know the block — keeps its stored state: a shown block stays right after the block it followed that is
still shown, with its mark in `waiting` and its size; a removed block stays among the removed ones in its place, with
its size. A removed block comes back only when a layout sends it in `shown` outside `waiting` (the «+» of a newer
screen); sent in `waiting` — a screen built before the block was removed on another device — it stays removed, with its
size. Everything else follows the incoming layout, and `null` still resets the whole screen. The merged layout is checked
like an incoming one before it is written: if it cannot hold every stored decision within 24 ids per list, the request
is `400 VALIDATION` and none of its keys change. A block the stored layout has in `shown` outside `waiting` — put with «+» or otherwise
decided — is never made waiting again: a screen built before that «+» still sends it in `waiting`, and its order and size
are taken while the block keeps its explicit place. A block becomes waiting only when the stored layout does not have it
at all or after `null` reset the screen. Between two explicit decisions the last save wins: a screen that put a block
with «+» before it was removed elsewhere sends it in `shown` and returns it.

A waiting block is an optional block that has nothing to show at first (`waitsFor` in the catalog: a condition on the
workspace's bootstrap and today's date). Whether it stands on the screen is decided by the workspace's data: with
something to show it stands, otherwise it waits among the removed ones. The person decides only with «+» and «−», and
then for good and in every workspace. Moving it or other blocks and making it small are remembered — its place is kept
in `shown` and the block is listed in `waiting` — but do not decide its visibility: in a workspace with nothing to show
it does not appear until the person puts it there with «+», which puts it at its remembered place. A waiting block
without a remembered place stands in its catalog place. The waiting blocks are `balance` («Итог») and `money`
(«Деньги»), both on «Аналитика». `balance` waits for the first income that is not deleted, so it stands up by itself
on every member's phone once anyone records the first income. Put there by «+» before that, it shows an empty view.
`money` waits for the first place (below).

| Screen | Blocks (default order) | Always there |
|---|---|---|
| «Расход» | `today`* and `usual`*, `keypad` and `tiles` (cannot be removed), `note`, `tags` | the amount and «Сохранить» |
| «История» | `filters`, `total`, `day-totals` (stays by the dates) | the list, reminders, card review |
| «Аналитика» (cards can be small) | `balance`*, `money`*, `trend`, `pace`*, `categories`, `top`*, `tags`, `weekdays` (month only), `calendar`*, `incomes`*, `money-months`*, `year`* | the total and the period switch |

\* Optional blocks, off until the person adds them. `today` shows what was spent today in the totals currency; `usual`
offers up to four expenses repeated at least three times in the last 90 days (same category, amount, currency and tags),
and a tap fills them into the form. `pace` projects the period at the current pace next to the whole previous period,
`top` lists the five biggest expenses of the period under the current focus, and `calendar` tints each day of the
period by its share of the busiest day. `balance` («Итог») is the waiting block described above: what came in, what went
out and what is left (see «Incomes»). `money` («Деньги») is about today rather than the period: where the money lies
(see [Places](#places)); its small view is the total in short and the growth since the 1st. It is a waiting block: it
has something to show once the workspace has a place that is not deleted, and then, for whoever has not decided about
it, stands first or, when `balance` stands, right after it; «+» on its dashed slot puts the empty card, and «−»
removes it while the places stay.

`money-months` («Деньги по месяцам») is opt-in. The phone uses the cached amounts, positions and rates of live
wallets in the workspace currency. From the first amount it plots up to 12 closed month ends and the current
«Деньги» total, independently of the selected period. The line needs two closed months. The change starts
on the same day a year ago (February 28 for February 29) or on the first amount day if later.

Without the `filters` block the saved history filters do not apply (they return with the block). Without the `categories` or
`tags` card the analytics focus on a category or tag does not apply.

A screen is arranged right on it, in the «Настройка экрана» mode. It opens from the «Настроить экран» icon in the header,
by holding a block for half a second (the tiles or the note and tags on «Расход», the blocks above the history list or a
day header, any analytics card), and from Settings → «Мои экраны», which picks a screen («История» waits for the first
expense or income; «Аналитика» does not wait: «Деньги» need no records). The header becomes «Настройка экрана · Готово» and the parts that always stay are dimmed and
inert. A standing block gets a frame with «−» in its left corner if it can be removed and ≡ in its right corner if it
can move; removed blocks wait as dashed «+ name» that brings them back to their place. On «Расход» the keypad folds into
a plate while the tiles and tags are laid out in place; analytics cards fold into plates with a size switch. A small
card stands in half the width, two in a row, and shows only the main thing (a sparkline, the top three shares, the
weekday bars); a small «Категории» or «Теги» card has no legend, so its focus does not apply. Each tap is saved at once;
«Готово», Escape or another tab leaves the mode.

On «Расход» the blocks stand in the person's order. The note and the tags share one row when they are next to each other.
The swipe preview covers the screen from the first block that differs between expenses (tiles, note, tags) down to
«Сохранить», so with the default order the layout is the one from before blocks.

## Expense routes and synchronization

```ts
type Expense = {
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
}
```

`tagIds` lists workspace tag ids attached to the expense (the server always sends it; the client tolerates its absence in old caches). Create, update and sync payloads include `tagIds`; the server rejects unknown ids with `400 TAG_INVALID`. `amountMinor` is a positive safe integer in the currency's minor units, `currency` is ISO 4217, and `note` is nullable with a server maximum of 500 characters.

- `GET /api/workspaces/:workspaceId/expenses?...` → `{expenses: Expense[], nextCursor: string | null}`. Supported filters are `from`, `to`, `categoryId`, `tagId`, `currency`, `cursor`, `limit`, and `includeDeleted`; the server caps `limit` at 200. The current `listExpenses` wrapper declares only `{expenses}` and does not expose `nextCursor` in its static return type.
- `GET /api/workspaces/:workspaceId/expenses/:expenseId` → `Expense`.
- `POST /api/workspaces/:workspaceId/expenses` with complete expense input → `201 Expense`, or `200 Expense` for a compatible ID retry.
- `PATCH /api/workspaces/:workspaceId/expenses/:expenseId` with changed fields and `version` → `Expense`.
- `DELETE /api/workspaces/:workspaceId/expenses/:expenseId` with `{version}` → `204` and soft-deletes the expense.
- `POST /api/workspaces/:workspaceId/expenses/:expenseId/split` with `{version,parts}` → `{expenses: Expense[]}`.

One payment can cover several categories, so `splitExpense` divides a saved expense into two to ten parts:

```ts
type ExpenseSplitPart = { amountMinor: number; categoryId?: string; note?: string | null; tagIds?: string[] }
```

The wrapper sends amounts only, so every part keeps the category, note and tags of the expense; what a part
actually was is changed afterwards on the record itself. The parts must add up exactly to the current amount
(`400 SPLIT_MISMATCH` otherwise). The first part rewrites the expense that was split — same id, version
incremented — and the rest become new expenses with its currency, day and provider origin; the response lists
them in the order they were sent, so the caller replaces the original and appends the new ones. A stale
`version` returns `409 VERSION_CONFLICT`, a declined (voided) expense `400 EXPENSE_VOIDED`. Splitting is
online-only: it is a server-side operation and never enters the offline outbox, so the UI offers it only for a
saved, already synchronized expense that is not being edited. Undoing a split is composed from the ordinary
routes: delete the new parts and update the first one back to the original amount.

The offline write path uses `POST /api/workspaces/:workspaceId/sync` with at most 200 operations:

```ts
type SyncOperation = {
  operationId: string
  type: 'createExpense' | 'updateExpense' | 'deleteExpense' | 'createIncome' | 'updateIncome' | 'deleteIncome'
  payload: Record<string, unknown>
}

type SyncResult = {
  operationId: string
  status: 'applied' | 'unchanged' | 'conflict' | 'error'
  expense?: Expense
  income?: Income // income operations answer with `income` instead of `expense`
  current?: Expense | Income
  error?: { code: string; message: string }
  replayed?: boolean
}
```

The canonical response is `{workspaceId,results,serverTime}`. The server stores replay results by `(workspaceId, operationId)`. The client persists an operation before its first attempt and retains the same operation ID after an abort or lost response. Applied/unchanged results leave the outbox. A conflict stays in the outbox with status `conflict` and the server's `current` record: an `Expense`, or an `Income` for an income operation. An error result stays with status `failed`, its `error` and `errorCode`, on every path: the sync of the queue, a batch submission and the single-operation submission, which also throws `WorkspaceApiError(422, code)` to its caller. Conflicts and failures leave the outbox only through `retryOutboxIssue`, `discardOutboxIssues` or `forgetOutboxIssue` (a deletion the person took back with «Вернуть»). Sync is performed separately per workspace. The current helper rejects a mismatching response `workspaceId`, although its compatibility typing still permits that field to be omitted; the implemented server always includes it.

`syncAllWorkspaces(userId, workspaces, activeWorkspaceId, signal?, onProgress?)` sends the queue of the active workspace
first, then of every other workspace; `onProgress(workspaceId)` lets the app refresh its outbox counts. The app takes the
bootstrap of the active workspace before it sends the queue, and the answers to the queue change only the outbox:
records on the screen and in the cached bootstrap take their server versions with the next bootstrap. A record written
offline may therefore leave the author's list after connecting until the next load, while the other members already see
it. A change the screen sent itself (`submitExpenseOperation` and friends) refines its record on the screen from its own
answer: `result.expense`, or `result.income` for an income operation.

## Incomes

Incomes are a ledger of their own next to expenses: their own list in the bootstrap, their own categories and routes.
They meet expenses only in «Итог» (`GET /analytics/balance`). The client model is the server one:

```ts
type Income = {
  id: string
  amountMinor: number
  currency: string
  categoryId: string // an income category, never a spending one
  note: string | null
  occurredAt: string
  createdByUserId?: string | null // absent in old caches
  createdAt: string
  updatedAt: string
  version: number
  deletedAt: string | null
  pending?: boolean // client-only: the change still waits in the outbox
}
```

An income is an expense without tags, splitting, provider origin or voiding. The server routes are
`GET/POST /api/workspaces/:workspaceId/incomes`, `GET/PATCH/DELETE /api/workspaces/:workspaceId/incomes/:id` with the same
rules as the expense routes (see `server/API_CONTRACT.md`); a spending category, an unknown one or a hidden income
category returns `400 CATEGORY_INVALID`.

The client writes incomes only through the shared outbox, the same path as expenses: `buildExpenseOperation`,
`submitExpenseOperation` and `submitExpenseOperations` accept `createIncome`, `updateIncome` and `deleteIncome` with an
`Income`. Income payloads are the expense payloads without `tagIds`. They take their place in the same ordered send turn
of the workspace, so an income saved offline goes out with the rest of the queue when the connection comes back and
takes its server version on the screen the same way as an expense (see the sync section above).

Saving is the expense flow. At the tap `submitExpenseOperation` puts the operation into the outbox and, online, sends it
in the workspace's turn; the form is ready for the next record at once. A new income joins `bootstrap.incomes` when the
card's flight ends (the card flies away without a save notice), at once with reduced motion; an edit joins at once. The
screen takes the answer of its own send only once the record is in the list: `result.income` replaces the record, no
answer (offline, a lost answer) marks it `pending`, and a refusal takes a new income out again (back into the blank card
if nothing was typed there since) or returns an edit to its previous version with the change back in the form. For an
edit opened from «История» the answer, and the `pending` mark of a change that still waits in the outbox, land once the
pager has slid back there. A refusal of the edit does not wait for that return: it is handled at once, so the record is
back at its previous version and the change is back in the form right away. What the queue sends in the background
afterwards follows the expense rule of the sync section: its answers change only the outbox. A record marked `pending`
keeps the mark until the next bootstrap, also when the queue has delivered it meanwhile; one the server refused stays on
the author's phone until then, while the refusal waits in «Не отправлено». The same holds when the connection comes back
while the card is still flying: the send at the tap found no network, and the queue sends the income in the background
before it joins the list.

Deleting goes through `expense-removal.ts` (`removeExpense`/`removeExpenses` with `kind: 'income'`), which says
«Доход удалён · Вернуть» at the tap. «Вернуть» is `undoIncomeDeletion` (one record) or `undoIncomeDeletions` (several):
the same queued turn as `undoExpenseDeletion(s)`, sending `updateIncome` on top of the version the deletion answers
with. `describeOutboxIssue` and «Не отправлено» describe income operations in income words.

On «Расход» the blank card carries the «Расход · Доход» switch (a radio group) while at least one income category is
open; a saved record shows «Сохранённый доход»/«Сохранённый расход» instead, and the card feed pages through records of
the shown kind. The switch keeps the typed amount, currency and note and drops the chosen category, and so does a
draft that comes back on a blank card of the other kind: a category is chosen again, since the starter lists of both
kinds share the id `other`. A draft that comes back on a blank card of its own kind keeps its category, as in `main`,
also one hidden meanwhile: it is selected again once the category is back. The save checks the category: a record is
saved with an open category of its kind or with the one it already has (the server keeps a hidden one on its record), so
while the draft's category is hidden the button asks to choose a category. Saving an income keeps the card in income mode.
A past income proposes the same local time one month earlier, using the initial day of the series or the last day
of a shorter month. Today's income leaves the date at «Сейчас». Switching to expenses resets the date.
Leaving the screen or ten idle minutes returns an empty income card to expenses and «Сейчас», preserving any
started draft. An automatically proposed date alone is not a draft. A new income starts in the currency of the last income and does not change the remembered expense
currency (`lastCurrency`). Only an untouched blank card follows the currency of its kind: a currency picked by hand on
the blank card stays through the switch even when nothing else is typed. A change of the workspace currency drops that
choice on a blank expense card, as in `main`: an untouched card takes the new currency, one with a typed amount keeps
its own. Without a personal `incomeCategoryOrder`, tiles follow the shared starting order: all of them if four fit, otherwise the first
three and «Ещё N». In income mode «Как обычно» offers the last amount and currency of each open category
from the first record, independently of expense blocks. «Сегодня» is hidden.
`expectedIncomes` computes expectations locally from the last two completed months. Any record in that category in
the current month, including a future one, replaces the expectation. No record is created.

«История» shows the «Расходы · Доходы» switch above the filters once the workspace has an open income category
or an income. The selected kind lasts while the app is open. Both lists share the period in `historyFilters`.
Income category, currency and search filters belong only to that list and stay on the phone. Income rows carry «+» and the income colour. Without the `filters`
block the list shows expenses.

«Итог» (`balance`) asks `getBalance(workspaceId, {from,to,seriesFrom}, currency)`, which waits up to 5 s for the
workspace's earlier sends like `getAnalytics`. The client requests the month containing the analytics end date,
capped at today for periods spanning today, including custom dates. The bars cover six months including that month.
Selecting a month shows its income, spending and remainder over the chart in the analytics currency.
Selecting it again, pressing Escape or tapping elsewhere closes the overlay. Offline, or while the outbox of the
workspace holds an operation the server has not confirmed yet (status `queued`), the card shows the same sums computed
on the phone (`fallbackBalance` in `balance.ts`) and does not ask the server. It reads the outbox itself and hears of
every change to it (`subscribeOutbox` in `workspace-offline.ts`) instead of the outbox counts the app refreshes from
answers, so a slow send does not let the server total without the new record through; refusals waiting in «Не
отправлено» and the `pending` marks of records do not hold it back. A failed read of the outbox is not an empty outbox:
the outbox stays unknown, the card shows the phone's count and reads it again after a second, then less often (at most
every 30 s). An exception when touching `indexedDB` itself (a `SecurityError`, say) is such a failed read too and does
not bring the app down. Only without IndexedDB at all there is no outbox to wait for. Every change of the outbox drops
the server answers taken before it: once the outbox is empty the card asks the server again even when the records and
the snapshot are the same, for example after «Сохранить мою версию» was accepted while the bootstrap with it is still on
its way. Coming back to the foreground the card reads the outbox again. A card taken off the screen in the screen
settings does not follow the outbox: what it read and the server answers it took stop counting, and when it is put back
it reads the outbox first and only then asks the server. A change another tab of the app makes is not heard, only seen
at that reread or with the next bootstrap. Where the phone has no count of its own (a period older than the expenses on
the phone, a count without some day rate) it says «Посчитаем, когда записи уйдут на сервер» («Ждёт отправки» on the
small card). The phone converts a record only by the rate of its day from the bootstrap's `rates.daily`, never by the
latest `ratesToRsd`: every currency there has its own latest date, which may lie after the record's day. A record
without its day rate is left out and its currency goes to `missingCurrencies`. Online such an incomplete count is not
shown, the server counts; offline it is shown with «Не все суммы удалось перевести в GBP», naming the analytics currency
(the small card says «Посчитано не всё»). An answer the server did not give within 15 s reads «Не удалось посчитать итог
за этот период» with «Повторить». «Осталось» and its share of the income come from the whole `incomeMinor −
expenseMinor`, divided once before formatting: 1 000,04 − 499,54 RSD reads 501, not 500. A month where more went out
than came in reads «Осталось −8 000 RSD» with «в минус» in the warning colour (`--pending`). The analytics total stays expense-only.

«Доходы» (`incomes`) is optional even after the first income. When visible it adds `sources=6` to the same
`GET /analytics/balance` request (also when «Итог» is hidden). The parameter is part of the cache key.
`to` selects the month by the same rules as «Итог». The response adds `complete` (all records available) and
`sourcesByMonth`, six entries in chronological order including empty months. Each entry has `month` (YYYY-MM)
and `sources` with `categoryId`, `amountMinor` in the analytics currency, `lastDay` in the phone calendar and
`missingRate: true` if a rate was unavailable. Names and colours come from the bootstrap income categories.
Offline, while sending changes, or without a complete series, `incomeSourcesByMonth` in `money-math.ts` uses
all incomes on the phone and the same rate conversion as «Итог». Only recorded incomes through `to` count.
The average covers months with income and rounds to the nearest hundred. Tapping an empty card opens income entry.

«Отложено за год» (`year`) is optional. It requests `GET /analytics/balance` only when shown.
Both `from` and `seriesFrom` start twelve months before the current month on the phone, on day one.
`to` is the last day of the previous month. This window stays fixed when the analytics period changes.
The card uses the same phone calculation and queue rules as «Итог». It sums income minus spending
only for months with recorded income. The average rounds to the nearest hundred. Each month uses
its own goal or the shared plan in effect then. The score covers only displayed months with a goal.

«Обязательные и остальные» (`split`) is optional. It uses the month of «Итог» and the same local calculation
as «Неделя до цели», including unsent changes. The chart includes today.
Only when the phone lacks history or rates for a closed month does it add `split=1` to `GET /analytics/balance`.
The cache key includes the option. The response adds `split` with `incomeMinor` for the month through `to`,
`ratesToRsd` on `to` for goal conversion and `expenses` grouped by `categoryId` and `date` (day in the selected
month, month in the preceding year). Each `amountMinor` and `incomeMinor` is in the analytics currency, or null
if a rate is missing. The phone applies its category flags and goal. Offline it shows the available facts
and omits the allowance when the history for an average is incomplete.

## Income categories

```ts
type IncomeCategory = {
  id: string
  name: string
  color: string | null
  emoji?: string | null
  sortOrder: number // the order is shared by the workspace
  createdAt: string
  updatedAt: string
  archivedAt: string | null
  version: number
}
```

- `listIncomeCategories(workspaceId)` → `GET /api/workspaces/:workspaceId/income-categories?includeArchived=true` → `{categories}`.
- `createIncomeCategory(workspaceId, {id,name,color,emoji})` → `POST /income-categories` → `IncomeCategory`; the server puts it at the end, or brings back a hidden category with that name (`200` with another id).
- `updateIncomeCategory(workspaceId, id, {name?,color?,emoji?,archivedAt?,version})` → `PATCH /income-categories/:id` → `IncomeCategory`; an ISO `archivedAt` hides it, `null` brings it back. The wrapper never sends `sortOrder`, and Settings send only the fields the person changed: tile order is a personal setting. The editor counts the changed fields against the category it was opened with, whose `version` goes with them, never against a snapshot that came meanwhile: a late one cannot drop a typed name, a fresh one cannot add the old colour or icon over another member's change (the server answers `409 VERSION_CONFLICT` to the old version). «Вернуть» sends `{archivedAt:null,version}`.
- `reorderIncomeCategories(workspaceId, ids)` → `PUT /income-categories/order` with every open income category once → `{categories}`. Kept for compatibility. No screen calls this route.

Income category changes are online requests, like spending categories. A name already used by an open income category
returns `409 DUPLICATE` with `error.details.current`. Settings → «Категории» lists them at the bottom under «Доходы»,
in personal order and keeps hidden ones under «Скрытые доходы» with «Вернуть». New categories share a single editor with a «Расход · Доход» switch. The income group is
not shown for a cached bootstrap without income categories.

## Categories

The server wire category shape is:

```ts
type Category = {
  id: string
  name: string
  color: string | null
  emoji: string | null
  placement: 'main' | 'additional'
  obligatory: boolean
  sortOrder: number
  archivedAt: string | null
  version: number
  createdAt: string
  updatedAt: string
}
```

The client model matches this response shape. UI-created categories start with a color, while older or imported categories may legitimately have `color: null`.
`emoji` is one emoji shared by the workspace, like the name and colour; a text-style heart without U+FE0F gets it added.
`placement` and `sortOrder` are the starting layout of «Расход» for members without their own `categoryOrder`.

Names of categories, tags, workspaces and profiles are NFKC-normalized. They may contain any emoji from the Unicode list,
joined ones such as 🧑‍🍳 and tag flags included; invisible and control characters outside an emoji are refused.

- `GET /api/workspaces/:workspaceId/categories?includeArchived=false` → `{categories}`.
- `POST /api/workspaces/:workspaceId/categories` with `{id?,name,placement,sortOrder?,color?,emoji?}` → `201 Category`, or `200 Category` for a compatible UUID retry.
- `PATCH /api/workspaces/:workspaceId/categories/:categoryId` with changed fields plus `version` → `Category`; `archived` or an ISO/null `archivedAt` archives or restores it.
- `DELETE /api/workspaces/:workspaceId/categories/:categoryId` with `{version}` → `204` and archives it.
- `PUT /api/workspaces/:workspaceId/categories/order` with `{ids}` → `{categories}`.

The client reads a missing `obligatory` in an old cache as false. Category POST and PATCH omit it.
Archived categories keep their flags on restoration, including restoration by name.

Category mutations are online requests. A stale category or expense version returns `409 VERSION_CONFLICT`; `error.details.current` contains the canonical current object. Incompatible create retries return `409 IDEMPOTENCY_CONFLICT`.

## Monthly goal

```ts
type Goal = {
  plans: { fromMonth: string, amountMinor: number | null, currency: string }[]
  months?: { month: string, amountMinor: number, currency: string }[]
}
```

The goal is shared. Missing data in older caches means no plans or no overrides. A month uses its own
amount if present, otherwise the last plan starting on or before it. A null plan means the goal is off.
Any member can make changes online. All calls return the full `Goal` ordered by month. Replace the cached goal on success. Changes
do not go through the outbox. The other member sees them on the next bootstrap.

- `PUT /api/workspaces/:workspaceId/goal` accepts `{amountMinor?, months?: [{month, amountMinor: number | null}], obligatoryCategoryIds?: string[], tz}`.
  The server saves the entire draft in one transaction. Omitted fields and unlisted months stay unchanged.
  - The top-level `amountMinor` sets the shared plan. The first plan starts at `0000-01`. Later changes
    start in the current month in the device time zone (`tz`) and leave earlier months intact.
  - Each `months` entry targets a distinct `YYYY-MM`. A number sets an override even when it equals the
    shared amount. A null `amountMinor` clears the override and restores the shared amount.
  - `obligatoryCategoryIds` replaces the entire active selection, even without a goal. An empty array clears it.
    Duplicate ids or ids outside this workspace's active spending categories reject the whole draft with
    `400 VALIDATION`. Only changed categories advance their version. When this field is supplied, the response
    includes `categories` alongside `plans` and `months`, including archived rows as in bootstrap.
    Deleting the goal leaves the saved selection intact.
  - All amounts must be positive safe integers in minor units representing whole units of the workspace
    currency. An empty draft (no shared amount, month entries or category selection), invalid amounts, malformed or duplicate
    months, or month changes without an existing or supplied plan return `400 VALIDATION`.
  - Setting or clearing an override for a past month returns `409 GOAL_MONTH_CLOSED` with the affected
    `YYYY-MM` in `error.details.month`. No part of the draft is saved.
    Drop only that month from the draft and let the member save the remaining changes.
- `DELETE /api/workspaces/:workspaceId/goal?tz=…` removes the goal and overrides from this month onwards.

Compare in the currency of «Итог» using `rates.daily` for the month end or today for open months.
Bootstrap includes the goal currencies and these dates for the twelve closed months on the phone.
If conversion is unavailable, display the original amount and leave the month unmarked.

## Places

«Деньги» shows where the money lies: cards, cash, wallets, a broker. Each place has a name and a currency.
Members update balances or positions by hand. Expenses never change them.

```ts
type Place = { id: string; name: string; currency: string; kind: 'sum' | 'shares'; sortOrder: number; version: number; createdAt: string; createdByUserId: string | null; archivedAt: string | null }
type PlaceAmount = {
  placeId: string
  day: string
  amountMinor: number
  scale: number // minor digits
  coinBase?: { day: string; rate: number | null; added: boolean }
}
```

- `POST /api/workspaces/:workspaceId/places` sends `{id,name,currency,amountMinor?,day,kind?,positions?}`.
  Fiat and coin balances use the default `kind: "sum"` and require `amountMinor`. For stocks the client sends
  `kind: "shares"` and the workspace currency, omitting `amountMinor`. The server derives the place currency from
  the workspace and follows subsequent workspace currency changes. It ignores a supplied fiat currency and amount
  for stocks even on retries and returns a zero `PlaceAmount` with the day and scale. Drafts stay local until «Добавить».
  - Only `"shares"` accepts `positions`, an optional ordered array of `{id,name,currency,shares,price}`. Each entry has
    a distinct UUID, a name of 1–80 characters, a fiat currency and non-negative quantities and prices with up to
    6 and 4 decimal places respectively. An empty array and an omitted array are equivalent.
  - One request creates the place, first amount and initial positions with prices on the same phone day. The response is
    `201 {place,amount}` for `"sum"` or `201 {place,amount,positions,positionDays}` for `"shares"`. The client applies
    the returned records together. Position and price records use the [bootstrap types below](#positions).
  - An invalid kind, a coin with `"shares"`, positions on a sum place, an invalid list or entry, a nested
    `workspaceId` or a repeated position ID in the list returns `400 VALIDATION`. Nothing is created.
  - The open sheet keeps its place and position UUIDs. A repeated amount keeps the day of the original attempt.
    Retrying the same request, including the ordered, normalized positions, returns `200` with current data
    in the same shape, even if another member has since edited a price.
  - Reusing a place UUID with different fields or retrying a deleted place returns `409 IDEMPOTENCY_CONFLICT`
    with the saved state in `details.current`. For a live place the sheet opens the saved positions and carries
    over edits to the name and, for sum places, a compatible amount. A position UUID already taken in this workspace on a
    new place returns `409 IDEMPOTENCY_CONFLICT` without `details.current`. Neither conflict writes any data.
- `PUT /api/workspaces/:workspaceId/places/:placeId` saves a shares wallet in one transaction.
  The body is `{day, name?, version?, positions}`. The phone sends today's calendar date. A wallet rename
  includes the wallet version. The array contains only changes, with at most one entry per UUID.
  - `{id, name, currency, shares, price}` adds a position under the same rules as creation. A matching retry
    with the same id and day is harmless. A conflicting id returns `409 IDEMPOTENCY_CONFLICT`.
  - `{id, shares, price}` replaces that day's quantity and price. Include `name` and `version` to rename
    the position, or send just `{id, name, version}` to rename without writing a price. Only linking a security can change the currency.
  - `{id, removed: true}` archives a position from that day, preserving earlier days. Omitted positions stay intact.
  - Success returns `200 {place, positions, positionDays}` for this wallet in bootstrap format.
    Invalid changes return `400 VALIDATION`, an absent or archived wallet returns `404 NOT_FOUND`.
    A conflicting rename returns `409 VERSION_CONFLICT` with the wallet in `details.current` or the position
    in `details.position`. Any failure rolls back the entire save.
- `PATCH /api/workspaces/:workspaceId/places/:placeId` sends `{version,name?,sortOrder?}` and returns the updated
  `Place`. Sending `kind` or `currency` returns `400 VALIDATION`. A stale version returns `409 VERSION_CONFLICT`
  with the current place in `details.current`.
- `DELETE /api/workspaces/:workspaceId/places/:placeId` with `{}` → `200 Place` (archived); repeating it is harmless.
- `PUT /api/workspaces/:workspaceId/places/:placeId/amounts/:day` with `{amountMinor}` → `PlaceAmount`; the last one who
  saved wins, the same day is replaced. The client skips this request for shares. A nonzero amount for shares
  returns `400 VALIDATION`.

Places change only online, like categories: without a connection the card and the sheets show the cached data and the
buttons that change something are disabled. After a change the other device sees it with its next bootstrap (when the app
comes back to the foreground).

On day `d`, the card uses the last `PlaceAmount` with `day <= d` for a sum place and only the value of positions
held that day for a shares place. The total is
the sum of the latest amounts in the workspace currency at today's rate; a place without a rate stays in its own currency
and out of the total («без GBP: нет курса»). «▲ с 1-го» compares the same places now and on the 1st (amounts and rates of
the 1st); a place that had no amount on the 1st is left out of it. The place sheet compares a new amount with the last one
before today and lists the latest five amounts newest first («Раньше»).

`amountMinor` is a non-negative safe integer in JSON, including in bootstrap. For coin places the maximum is
1,000,000,000,000,000 minor units (10,000,000 coins, inclusive). Both POST and PUT return `400 VALIDATION`
above this limit. Fiat places retain the full safe integer range.

For the single coin amount before the 13-month window, bootstrap includes `coinBase`. Its `day` is the last
quantity change up to that amount, `rate` is the cached price on that day in the workspace currency (null if
unavailable), and `added` says whether the returned amount was the first one. This keeps the comparison date
independent of the chart window.

Only the place currency sheet offers coins. It pins BTC, ETH, USDT, USDC and SOL under «Крипта» with Russian
labels. «Другая валюта…» searches both fiat and `placeCoins` by code and name, including the Russian labels.
The server refreshes the Frankfurter list every 24 hours on demand. Until the first successful download it
offers the five pinned coins and those in active places in this workspace. Older caches know only the pins.
A coin removed by the source cannot be selected for a new place, even if pinned. Its existing places remain
editable at the stored scale and use the last available quotes. The shared `currencies` array stays fiat-only.

Coin places store eight decimal places and show
the code after the quantity, omitting trailing fractional zeros. Their update date never gets a warning. The chart
uses each day's quantity at that day's price in the workspace currency. The price change compares the same quantity
today and on the last day the quantity changed, starting with the first amount.

### Positions

A fiat place created with `kind: 'shares'` keeps that kind even when its last position is removed. Its value
then falls to zero. Bootstrap and the phone cache keep positions of live places
(including archived positions) and 13 months of days plus the last earlier day per position. Older caches
treat missing arrays as empty. There are no offline writes.

```ts
type PlacePosition = {
  id: string
  placeId: string
  name: string
  currency: string // current ISO 4217 price currency
  moex: { secid: string; board: string; lost: boolean } | null
  sortOrder: number
  version: number
  createdAt: string
  createdDay: string
  archivedAt: string | null
  archivedDay: string | null
}
type PositionDay = { positionId: string; day: string; sharesE6: number; priceE4: number; currency: string; priceDay?: string }
```

Paths below are relative to `/api/workspaces/:workspaceId`. Quantity and price are decimal strings in
requests (up to 6 and 4 decimal places) and scaled integers in responses. All new positions require
a fiat `currency`. A missing, invalid or coin code returns `400 VALIDATION`, as does
sending `currency` to PATCH a position or PUT a day. The picker defaults to the last position’s currency
in that wallet or the workspace currency for the first position. While editing inline, a new position's
currency remains editable until the wallet is saved. Removal can be undone locally. «Добавить» sends one
POST for a new wallet. «Сохранить» sends one PUT for an existing wallet and keeps the draft on failure.

- `POST /places/:placeId/positions` with `{id,name,currency,shares,price,day}` → `201 {position,day}`.
  Reusing an id with the same fields returns 200. Different fields return 409.
- `PATCH /positions/:positionId` with `{version,name}` → updated position or 409 with `details.current`.
- `PUT /positions/:positionId/days/:day` with `{shares,price}` → saved day, replacing any entry for that day.
- `DELETE /positions/:positionId` with `{tz}` → archived position. A repeat returns the same position.

The expanded position editor calls workspace routes on the same server. Older caches treat missing
`moex` as null. The price caption uses `priceDay` (falling back to `day`), including offline.

- `GET /moex/search?q=…` returns `{securities: [{secid,board,shortname,isin}]}` after two characters
  and a 300 ms pause. The list contains up to 20 traded shares or funds.
- Opening a saved link sends `POST /positions/:positionId/moex` with `{refresh:true,tz}` and receives
  `{position,day}`. Lost securities keep their latest price until replaced or unlinked.
- Selecting a security previews `{priceE4,priceDay,currency}` via `GET /moex/quote?secid=…&board=…`.
  Selection and unlinking stay in the wallet draft until save. Closing without saving discards both.
- The wallet POST/PUT includes `moex: {secid,board}` for new linked rows. Existing rows send
  `{id,shares,moex:{secid,board}}` to link or `{id,shares,price,moex:null}` to unlink in the wallet PUT.
  Linking uses the server quote and its currency (`SUR` becomes `RUB`). Earlier days keep their currency.
- A linked position accepts quantity edits without a price. Both PUT paths reject a different price
  (`MOEX_PRICE`). Show the server's error for `MOEX_LOST` and `MOEX_UNAVAILABLE`.

For each day from creation through the day before removal, use the latest quantity and price on or before
that day. Use the price currency recorded for that day, falling back to the position currency in old caches.
Skip price comparisons across currencies. Group integer products at scale 10 by
currency, convert at that day's rates and round the sum once to workspace minor units, ties away from zero.
Show only the workspace total on the card. If a required rate is missing, omit the wallet from the total
and show the missing currency. The price change uses the quantities on the last price date before today
times each price difference, converted at today's rates. New purchases and exchange rate changes do not
contribute to this figure.

## Tags

Tags are short workspace-level labels that can be attached to any expense regardless of its category. An expense carries at most 20 tags.

```ts
type Tag = {
  id: string
  name: string
  color: string | null
  sortOrder: number
  version: number
  createdAt: string
  updatedAt: string
}
```

- `GET /api/workspaces/:workspaceId/tags` returns `{tags}` ordered by name.
- `POST /api/workspaces/:workspaceId/tags` accepts `{id?,name,color?}` and returns a `Tag` with `201`; `color` is `#RRGGBB` or `null`, and the new tag is appended to the end of the order. Names are NFKC-normalized, trimmed, collapse inner whitespace, and are 1-30 characters. A compatible UUID retry returns `200`; a different name for an existing id returns `409 IDEMPOTENCY_CONFLICT`. A name that already exists (case-insensitive, including Cyrillic) returns `409 DUPLICATE` with the existing tag in `error.details.current`.
- `PATCH /api/workspaces/:workspaceId/tags/:id` accepts any of `name`, `color`, `sortOrder` plus required `version` and returns the updated `Tag`.
- `PUT /api/workspaces/:workspaceId/tags/order` with `{ids}` returns `{tags}`; the unique array must list every tag of the workspace exactly once and becomes the display order (`sortOrder`).
- `DELETE /api/workspaces/:workspaceId/tags/:id` requires JSON `{version}` and returns `204`. Deletion is hard: the tag is detached from every expense, the expenses themselves stay.

A stale tag version returns `409 VERSION_CONFLICT` with `error.details.current`.

Tag mutations are online requests. Creating a tag whose name already exists returns `409 DUPLICATE` with the existing tag in `error.details.current`; the client reuses that tag instead of failing.

## Mods

Integrations are mods. `listMods` returns the whole catalog as `WorkspaceMod[]`
(`{id,added,addedAt,state?}`); an added `bybit-card` carries its key state. Mods this
client does not know are dropped from the list. `addMod` and `removeMod` are
online-only and return the new catalog; any member may call them. Settings shows one
«Моды» row (how many are added, or «нужно обновить» when the Bybit key fails), and it
opens the mods page over the tabs. The page lists the added mods, opens each mod's
sheet, and offers the rest from «Каталог модов»; a newly added mod opens its sheet
right away. «Убрать мод» asks first: the Bybit key is forgotten, while unreviewed
operations stay in review and recorded expenses stay in history. The mod's own calls
answer `409 MOD_NOT_ADDED` once another member has removed it.

## Card review queue

Review items from Bybit and from T-Bank statements share one queue
(`/integrations/card-queue`): `getCardQueueStatus` feeds the history inbox count,
and the list, classify, split, unsplit, ignore and guarded undo calls
(`listCardTransactions` … `undoCardTransaction`) work for either `source`. Classify sends `{categoryId,comment,tagIds}` so the review flow can tag the created expense. These mutations are online-only.
Review items remain outside `Expense[]` and analytics until
classification returns normal expenses and adds them to the workspace bootstrap.
Undo supplies every returned expense id/version as `{expenses}`, removes those
unchanged classified expenses from the bootstrap, and restores its provider
transaction to review.

A payment that covered several categories is split before it is classified:
`splitCardTransaction` sends `{amounts}` and gets back the parts, which replace
the payment in the queue as ordinary rows — each carries `splitIndex`/`splitCount`, is
classified on the same card as any other operation, and can be put back together with
`unsplitCardTransaction` until one of the parts is recorded (`409 SPLIT_IN_USE`).

## Bybit Card integration

The client exposes connection and manual sync calls; any member may insert the key.
The key state arrives with `listMods`, and every connect or sync response updates it
together with the review count. The connection UI displays `enabledAt`: transactions
before that instant are never imported.

## T-Bank statement

`uploadTbankStatement` sends the CSV text read on the device (UTF-8, or Windows-1251
for old Tinkoff files) together with the device time zone, and gets back
`{imported,known,skipped,pendingCount}`. The mod's sheet reports what changed and
offers «Разобрать» when new spending arrived.

## Analytics and rates

`GET /api/workspaces/:workspaceId/analytics?from=YYYY-MM-DD&to=YYYY-MM-DD&currency=RSD&categoryId=` returns:

```ts
type AnalyticsData = {
  currency: string
  from: string
  to: string
  totalMinor: number
  expenseCount: number
  convertedCount: number
  rateDate: string | null
  ratesPending?: true
  missingCurrencies: string[]
  daily: { date: string; amountMinor: number; count: number }[]
  categories: { categoryId: string; name: string; color: string | null; amountMinor: number; count: number }[]
  weekdays: { weekday: number; amountMinor: number; count: number }[]
  calendar: { date: string; amountMinor: number; count: number }[]
}
```

The current wrapper supplies `from`, `to`, and `currency`; `categoryId` is optional. `missingCurrencies` identifies expenses omitted from converted totals, and `rateDate` is nullable. Date filters use the `Europe/Belgrade` calendar while expense instants remain ISO UTC.

Both analytics routes use cached quotes immediately. Reports that need no conversion skip the source.
`rateDate` is the oldest quote used for conversion and is optional on balance reports. If `ratesPending`
is true, the client shows the estimate, repeats that query once with `afterRates=1` and caches only the
settled report. Changing the period cancels the follow-up.

The server also exposes normal-session-only global rate routes:

- `GET /api/rates/status`
- `POST /api/rates/refresh` (JSON mutation; send `{}`)
- `GET /api/rates/convert?amount=&from=&to=&date=`

They require expected-context headers but no workspace membership. `src/workspace-api.ts` currently has no dedicated wrapper functions for these three routes; rate data used by the current client arrives through bootstrap and analytics.

## Invitations

- `GET /api/workspaces/:workspaceId/invitations` → `{invitations: InvitationMetadata[]}` for active invitations only. Metadata contains `id`, `workspaceId`, `expiresAt`, and `createdAt`, never the secret URL.
- `POST /api/workspaces/:workspaceId/invitations` with `{ttlHours?}` → `201 {invitation,url}`.
- `DELETE /api/workspaces/:workspaceId/invitations/:invitationId` → `204` with no body.
- `POST /api/access/invitations/preview` with `{token}` → `{kind:'invitation',workspace:{id,name},expiresAt,invitedBy?}`; `invitedBy` is the creator's current display name and is omitted when the creator cannot be resolved.
- `POST /api/access/invitations/accept` with `{token}` → `{workspace}` and requires a normal session.

Invitation management is owner-only. Accepting while already a member returns `409 ALREADY_MEMBER`.

Revoking a session also invalidates device links created by or accepted into it and its active unconsumed invitations. Removing a member invalidates invitations that member created for that workspace; transferring ownership invalidates all active unconsumed invitations for the workspace.

## Device links

- `POST /api/me/device-links` with `{}` → `201 {deviceLink:{id,expiresAt},url}`.
- `POST /api/access/device-links/preview` with `{token}` → `{kind:'device',targetUserId,displayName,expiresAt}`.
- `POST /api/access/device-links/accept` with `{token,attemptToken}` → `AuthenticatedSession` and a new cookie.

`attemptToken` is a stable caller-generated 32-byte base64url value. It must be reused after a lost response: a consumed link with the same attempt token can return a fresh `AuthenticatedSession` while its accepted session/link remains valid; a different attempt receives `410 LINK_INVALID`. Accept can run without an existing session. An already hydrated session first needs matching expected-context headers and then must match the target identity. Failures are `409 SESSION_CONTEXT_CHANGED`, `409 IDENTITY_CONFLICT`, or `409 ALREADY_CONNECTED` as applicable.

## Recovery

- `POST /api/me/recovery/rotation/prepare` with `{}` → `{recoveryUrl,completionToken,expiresAt,nextGeneration}`.
- `POST /api/me/recovery/rotation/complete` with `{completionToken}` → `AuthenticatedSession`.
- `POST /api/access/recovery/preview` with `{token}` → `{kind:'recovery',targetUserId,displayName}`.
- `POST /api/access/recovery/prepare` with `{token}` → `{recoveryUrl,completionToken,expiresAt,nextGeneration}`.
- `POST /api/access/recovery/complete` with `{completionToken}` → `AuthenticatedSession` and a new cookie.

Recovery rotation is two-phase. The replacement URL is not active at `prepare`; the user must save it in an appropriate secret store before calling `complete`. The client keeps the URL and completion token only in transient state, not application storage. External recovery completion rotates the recovery secret and revokes old sessions, active device links targeting the user, and active unconsumed invitations created by the user. A concurrent generation change returns `409 ROTATION_STALE`; stale expected headers return `409 SESSION_CONTEXT_CHANGED`; a correctly contextualized different identity returns `409 IDENTITY_CONFLICT`.

## Capability-fragment secrecy

Invitation, device, and recovery URLs use `#/join/<secret>`, `#/device/<secret>`, and `#/recover/<secret>`. Because the token is a URL fragment, it is not sent in the initial HTTP request or Referer. Before application/service-worker startup, the client extracts a valid fragment into memory and immediately replaces browser history with `/`. It does not put capability tokens in IndexedDB or local storage.

The raw token is sent only in a JSON body to the corresponding `/api/access/...` endpoint. Preview does not consume it. Invalid, expired, consumed, or revoked tokens return `410 LINK_INVALID` without revealing the condition, except for the same-attempt device retry described above. Capability URLs, raw tokens, `attemptToken`, and `completionToken` must never be logged or stored by the application. The recovery URL is deliberately copied or saved by the user outside application storage before completion.

## One-time legacy claim and retired clients

`POST /api/legacy-claim` with `{pin,displayName,attemptToken}` is a one-time migration bridge, not normal authentication. `attemptToken` is a stable caller-generated 32-byte base64url value. Success returns an `AuthenticatedSession` with `restrictedToRecovery: true`, `workspaces: []`, and `legacyWorkspaceId`. The restricted session must complete `/api/me/recovery/rotation/prepare` and `/complete`; the completion response is a normal session and exposes the user's workspaces.

`legacyClaimAvailable` on `GuestSession` controls whether a claim can currently start. Wrong PIN returns `401 INVALID_PIN`, a competing claim returns `409 CLAIM_IN_PROGRESS`, and a closed claim returns `410 UPGRADE_REQUIRED`.

Old PIN methods (`POST /api/session`, `POST /api/auth/login`, `GET /api/auth/session`, `POST /api/auth/logout`) and old unscoped domain routes (`/api/bootstrap`, `/api/expenses`, `/api/categories`, `/api/analytics`, `/api/sync`, including their former item/order methods) return `410 UPGRADE_REQUIRED`. Current client calls must not fall back to those retired routes.

## Error handling

- `400 VALIDATION` or `400 REQUEST_ERROR`: invalid query, path, or JSON body.
- `401 UNAUTHORIZED`: no normal session, or a restricted session attempted a normal-only route.
- `403 FORBIDDEN`: exact-Origin failure or insufficient owner permission.
- `404 WORKSPACE_NOT_FOUND`: missing workspace or missing membership, intentionally indistinguishable.
- `404 NOT_FOUND`: missing object inside an accessible workspace.
- `409 SESSION_CONTEXT_CHANGED`: another profile/session replaced the hydrated context; rehydrate before doing more work.
- `409 VERSION_CONFLICT`: optimistic concurrency failure; use `details.current` when supplied.
- `409 IDEMPOTENCY_CONFLICT`: a client ID was reused with different input.
- `409 IDENTITY_CONFLICT`: an access capability belongs to a different profile.
- Other flow-specific `409` codes include `ALREADY_AUTHENTICATED`, `ALREADY_MEMBER`, `ALREADY_CONNECTED`, `OWNER_CANNOT_LEAVE`, `USE_LOGOUT`, `CLAIM_IN_PROGRESS`, `ROTATION_STALE`, and category-name `DUPLICATE`.
- `415 REQUEST_ERROR`: a bodyful mutation did not use JSON content type.
- `410 LINK_INVALID`: invalid/expired/consumed/revoked capability.
- `410 UPGRADE_REQUIRED`: retired client method or unavailable legacy claim.
- `429 RATE_LIMITED`: honor `Retry-After`.

## Займы

Категория `builtin:debt` в POST/PATCH расходов и доходов, sync и разборе
карточной операции означает отдельный займ. Расход — дали, доход — взяли.
У каждого займа свой id и версия исходной записи. Заметка необязательна.

Поле `returnedOn` у займа содержит местную календарную дату возврата
`YYYY-MM-DD` или `null`. Чтобы поставить или снять отметку, передайте
в PATCH либо sync версию записи и дату либо `null`. Пропущенное поле
сохраняется. Выбор обычной категории убирает отметку и включает запись
в траты или доходы. Возврат не создаёт запись.

Bootstrap включает и старые займы вне окна трат. В списках записей
поддерживается фильтр `categoryId=builtin:debt`. Займы с любой отметкой
не входят в суммы расходов, доходов, кошельков и в график денег по месяцам.
