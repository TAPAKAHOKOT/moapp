# Moapp API contract

This document describes the implemented account/workspace API. Normal application endpoints are under `/api`; OAuth discovery/authorization and MCP use the dedicated public paths described below.

## Transport, sessions, and errors

`GET /api/health` is the public liveness/database check and is the only API response without the explicit private no-store policy. Every other `/api/*` response sends `Cache-Control: private, no-store`; session hydration and capability previews are also callable without a session as described below.

Normal authentication uses a signed, `HttpOnly`, `SameSite=Strict`, `Path=/` cookie. Its name is `__Host-moapp_session` when secure cookies are enabled and `moapp_session` otherwise; production cookies are `Secure`. Only a SHA-256 hash of the random session token is stored in SQLite.

After `GET /api/session` returns an authenticated session, clients must send both of these headers on normal-session and restricted-session protected requests:

```http
X-Moapp-Expected-User-Id: <user.id>
X-Moapp-Expected-Session-Id: <currentSessionId>
```

They must exactly match the current cookie principal. Missing or mismatched values return `409 SESSION_CONTEXT_CHANGED` before protected data is read. `GET /api/session`, guest identity creation, and capability preview requests intentionally do not require these headers. Guest-capable device/recovery requests do not require them for a guest, but do require them when a valid normal cookie is present. A valid restricted legacy-claim session also needs them for its allowed recovery requests, claim retry, and logout.

Unless a route is explicitly described as public, guest-capable, or restricted-session-capable, it requires a normal session and both expected-context headers. A `/api/workspaces/:workspaceId/...` route additionally requires membership in that workspace.

Every current mutation requires `Origin` to exactly equal configured `APP_ORIGIN`; otherwise it returns `403 FORBIDDEN`. All current `POST`, `PATCH`, and `PUT` requests, plus the expense/category `DELETE` requests, are JSON mutations and require `Content-Type: application/json`. Capability previews are included even though they do not consume the link. Use `{}` for an empty JSON body. These mutations are explicitly bodyless and reject a body:

- `DELETE /api/session`
- `DELETE /api/me/sessions/:sessionId`
- `DELETE /api/me/sessions`
- `DELETE /api/me/connections/:connectionId`
- `DELETE /api/workspaces/:workspaceId/members/me`
- `DELETE /api/workspaces/:workspaceId/members/:userId`
- `DELETE /api/workspaces/:workspaceId/invitations/:invitationId`

A successful bodyless response is `204` with no JSON. Errors use one envelope:

```json
{"error":{"code":"VERSION_CONFLICT","message":"Expense was changed","details":{"current":{}}}}
```

Validation errors are normally `400`; missing JSON content type is `415`. Protected-route authentication failures are `401`; the one-time claim also uses `401 INVALID_PIN`. `403 FORBIDDEN` covers exact-Origin rejection and insufficient owner permission. A missing workspace membership is deliberately indistinguishable from a missing workspace: `404 WORKSPACE_NOT_FOUND`. A missing object inside an accessible workspace is `404 NOT_FOUND`.

Amounts are positive safe integers in currency minor units. Currency codes are ISO 4217. Timestamps are ISO 8601 instants in the RFC 3339 profile: `YYYY-MM-DDTHH:MM:SS`, optional fraction, then `Z` or `±HH:MM`, with a real calendar date and time (`2026-11-31T10:00:00Z`, `24:00`, a missing zone or `"0"` are `400 VALIDATION`, and in `/sync` an error of that operation only); a record's `occurredAt` is stored in UTC and, once converted to UTC, must lie between `1970-01-01T00:00:00.000Z` and `9999-12-31T23:59:59.999Z` inclusive: the range is checked after the conversion, so `1970-01-01T00:30:00+01:00`, still 1969 in UTC, is `400 VALIDATION` like any other impossible moment (the moment of a list cursor is checked the same way). Analytics filters use `YYYY-MM-DD` calendar dates in `Europe/Belgrade`. Repeating a query parameter on the list and analytics routes (`GET /expenses`, `GET /incomes`, `GET /analytics`, `GET /analytics/balance`) is `400 VALIDATION`. Client-created workspace, expense, sync-operation, and optional category IDs are UUIDs. Versioned mutations use integer optimistic-concurrency versions.

`GET /api/health` returns `{status:'ok'|'degraded',database,time}`.

## OAuth 2.1 and MCP

Moapp exposes a stateless, JSON-response Streamable HTTP MCP endpoint at
`POST /mcp`. `GET` and `DELETE /mcp` return `405` because the implementation
does not keep MCP sessions or server-initiated streams. Every MCP request
requires `Authorization: Bearer <access token>`.
Missing or invalid credentials return `401` with a `WWW-Authenticate` challenge
pointing to protected-resource metadata. Insufficient scope returns HTTP
`403` with `error="insufficient_scope"`, the required scope and resource
metadata in that header before any tool in the request runs.

Discovery endpoints:

- `GET /.well-known/oauth-protected-resource` (also available with `/mcp` appended);
- `GET /.well-known/oauth-authorization-server`;
- `POST /oauth/register` for public-client dynamic registration;
- `GET|POST /oauth/authorize` for consent through the existing normal Moapp session;
- `POST /oauth/token` for `authorization_code` and rotating `refresh_token` grants;
- `POST /oauth/revoke` for access- or refresh-token revocation.

The flow requires S256 PKCE, the exact resource `${APP_ORIGIN}/mcp`, an exact
registered redirect URI and a supported scope if requested. Both metadata
documents advertise `history:read`, `moapp:read` and `moapp:write`. Regardless of
the requested subset (including none), the user chooses `moapp:read` (default)
or `moapp:read moapp:write` on the form. The token response reports that
choice in `scope`. A refresh accepts an omitted scope or any subset of the
grant, independent of order and duplicates. It preserves the original grant,
including for legacy tokens. Any extra scope returns `invalid_scope`. Access tokens expire after
one hour. Refresh tokens expire after 30 days and rotate on every use. Authorization codes are single-use and expire after five minutes. Only
SHA-256 hashes of codes and tokens are stored in SQLite. OAuth endpoints return
`Cache-Control: no-store`.

Registration is open to any client meeting the redirect checks. Consent shows
the selected callback host below the self-reported client name. Hosts outside
`chatgpt.com`, `openai.com` and their subdomains trigger a warning.

The authorization page does not introduce another identity provider. It uses
the signed `SameSite=Strict` Moapp cookie but intentionally does not require
the API expected-context headers, since it is a browser redirect rather than
an API client request. The first cross-site navigation may not carry the strict
cookie; the page provides a same-origin continuation before consent. Consent
submissions use a ten-minute HMAC-signed CSRF token bound to the active session,
OAuth client, redirect URI, resource, state, and PKCE challenge. A present
foreign `Origin` is rejected; a missing or opaque `Origin` is accepted only
with that valid form token for compatibility with sandboxed OAuth windows.

`tools/list` publishes strict input schemas, `securitySchemes` (also in
`_meta`) and annotations. New connections can discover both read and write
tools. Each call requires its own scope.

- Legacy `history:read` lists and permits only the original `list_workspaces`
  and `get_expense_history` with their original fields and filters. Unknown
  fields are stripped for legacy calls and the original output schemas apply.
- `moapp:read` includes those tools, text search, local calendar dates,
  `get_income_history`, `list_income_sources`, `list_categories`, `list_tags`,
  `list_wallets` (including positions), `search_moex`, `get_goals`,
  `get_analytics`, `convert_currency` and `list_card_queue`. History pages
  use inclusive `from` and `to`, a limit up to 200 and an opaque `nextCursor`
  passed back as `cursor`. Deleted entries are excluded. Voided expenses
  require an explicit `includeVoided` on a new connection.
- `moapp:write` permits creating, editing and deleting expenses, payments,
  income categories, spending categories, tags, wallets and positions,
  recording wallet values, linking and unlinking MOEX, setting obligatory
  spending categories, changing goals and classifying or skipping pending
  card transactions. Destructive operations carry `destructiveHint`.

Call `list_workspaces` first. Every other tool requires a live membership in
`workspaceId`. Foreign and missing workspaces give the same error. The tools
expose no membership management, credentials, integration settings, CSV
upload, session management or personal settings. Changes go through the
same workspace routes as in the app, including `/sync` for expenses and
incomes. The server supplies the OAuth user internally. HTTP headers cannot
supply this identity. Only explicitly allowed method and route combinations
accept it. Internal rate limits are keyed by OAuth user.

In `get_analytics`, `balance.balanceMinor` is the full period difference.
`balance.savingsByMonth` and `balance.savedMinor` include only months with
income, even if an individual payment rounds to zero. The complete monthly
cash flows in `balance.months` have `savedMinor: null` when no income was recorded.
`moneyByMonth` waits for quotes and returns `series: null` with `missingRates`
if valuation is incomplete.

Supply amounts as decimal strings in the record's currency. Responses pair
`amountMinor` with `amount` and retain record versions. Dates use `YYYY-MM-DD`
and optional IANA `tz` (default `Europe/Belgrade`). A supplied transaction
date maps to local noon. Reuse the optional creation UUID `id` on retry.
Write tools return the saved object. Tool errors set `isError` and can include
the current record for a version conflict.

## Session response

`GET /api/session` is the session hydration endpoint and never needs expected-context headers. It returns one of:

```ts
type GuestSession = {
  authenticated: false
  user: null
  workspaces: []
  legacyClaimAvailable: boolean
  serverTime: string
}

type AuthenticatedSession = {
  authenticated: true
  user: {
    id: string
    displayName: string
    recoveryConfigured: boolean
    recoveryGeneration: number
  }
  currentSessionId: string
  currentSessionExpiresAt: string
  serverTime: string
  restrictedToRecovery: boolean
  workspaces: WorkspaceSummary[]
  connections: OAuthConnection[]
  legacyWorkspaceId: string | null
}
```

A normal session includes the person’s live OAuth connections in the same format as `GET /api/me/sessions`. A restricted legacy-claim session has `restrictedToRecovery: true`, `workspaces: []` and `connections: []`. It may use only session hydration/logout, retry the legacy claim, and the initial recovery rotation endpoints described below. A normal session may slide its expiry during hydration or protected requests.

## Identity and sessions

- `POST /api/identity` with `{displayName}` creates a new profile and normal session. It returns `AuthenticatedSession` with `201`. A browser with a valid session gets `409 ALREADY_AUTHENTICATED`.
- `PATCH /api/me` with `{displayName}` returns `{user}`.
- `GET /api/me/sessions` returns `{sessions: DeviceSession[], connections: OAuthConnection[]}`. Active device sessions have `id`, `label`, `createdAt`, `lastSeenAt`, `expiresAt`, and `current`. Each live OAuth grant has a stable opaque `id`, client `name`, callback `domain` and `canWrite`. An older grant with multiple possible hosts has `domain: null`. Rotating a pair preserves its connection ID and domain.
- `DELETE /api/me/connections/:connectionId` immediately revokes the profile's matching access and refresh tokens and returns `204`. Unknown or foreign connections return `404`.
- `DELETE /api/me/sessions` signs out all devices, clears the cookie, revokes all OAuth grants, cancels outstanding authorization codes and invalidates device links and unconsumed invitations for this profile. It returns `204`.
- `DELETE /api/me/sessions/:sessionId` returns `204`. It only revokes another session owned by the current user; the current session returns `409 USE_LOGOUT`. Revocation also invalidates device links created by or accepted into that session and its active unconsumed invitations.
- `DELETE /api/session` returns `204`, revokes a valid current session, clears the cookie, and applies the same access-link revocation. With no valid cookie it is idempotent and still returns `204`.

There is no ordinary shared-PIN login. `POST /api/session` is a retired method and returns `410 UPGRADE_REQUIRED`; the same path remains valid for `GET` hydration and `DELETE` logout.

## Workspaces and members

```ts
type WorkspaceSummary = {
  id: string
  name: string
  /** ISO 4217. A new expense starts in it and totals default to it unless the person picks another. */
  currency: string
  role: 'owner' | 'member'
  version: number
  joinedAt: string
}

type Participant = {
  userId: string
  displayName: string
  role: 'owner' | 'member'
  joinedAt: string
  isCurrentUser: boolean
}
```

- `GET /api/workspaces` returns `{workspaces: WorkspaceSummary[]}`.
- `POST /api/workspaces` with `{id,name,currency?}` returns `{workspace}` with `201`. `currency` is an ISO 4217 code (case-insensitive) and defaults to the server's `DEFAULT_ANALYTICS_CURRENCY`; an unknown code returns `400 INVALID_CURRENCY`. A compatible retry returns `200`; reuse of the ID with different data returns `409 IDEMPOTENCY_CONFLICT`.
- `PATCH /api/workspaces/:workspaceId` with `{name?,currency?,version}` returns `{workspace}`; at least one of `name` or `currency` is required. It is owner-only; a stale version returns `409 VERSION_CONFLICT`.
- `GET /api/workspaces/:workspaceId/members` returns `{members: Participant[]}`.
- `DELETE /api/workspaces/:workspaceId/members/me` returns `204`. The owner must transfer ownership first and otherwise receives `409 OWNER_CANNOT_LEAVE`.
- `DELETE /api/workspaces/:workspaceId/members/:userId` returns `204` and is owner-only. The owner cannot remove themself. Removing a member revokes that user's active unconsumed invitations for the workspace.
- `POST /api/workspaces/:workspaceId/transfer-ownership` with `{userId,version}` returns `{workspace}`. The target must already be a member; a successful transfer revokes all active unconsumed invitations for that workspace.

Owner-only actions return `403 FORBIDDEN` to a member. Membership/owner mutations recheck the relevant membership or ownership inside their transaction.

## Workspace bootstrap

`GET /api/workspaces/:workspaceId/bootstrap?tz=` returns all archived and active categories, all tags, the active expenses of the last twelve months, all archived and active income categories, every active income (incomes are few, so they have no twelve-month window), currency metadata, the latest RSD rate snapshot with day rates, the member's settings in this workspace, and the current workspace summary:

```ts
type WorkspaceBootstrap = {
  workspaceId: string
  workspace: WorkspaceSummary
  categories: Category[]
  tags: Tag[]
  expenses: Expense[]        // active expenses from expensesSince on, by the calendar of tz
  expensesSince: string      // YYYY-MM-DD: the first day of the month twelve months back
  olderExpenses: number      // active expenses before expensesSince; GET /expenses?to= fetches them
  incomeCategories: IncomeCategory[]
  incomes: Income[]          // every active income
  currencies: { code: string; name: string; symbol: string; decimals: number }[]
  placeCoins: { code: string; name: string }[]
  rates: {
    base: 'RSD'
    date: string | null
    quoteDates: Record<string, string>
    pending?: true
    ratesToRsd: Record<string, number>
    daily: Record<string, Record<string, number>> // YYYY-MM-DD → RSD per major unit of each currency
  }
  timeZone: string           // the zone of tz, or Europe/Belgrade when tz is missing or unknown
  defaultAnalyticsCurrency: string
  settings: MemberSettings   // the member's own settings in this workspace (see client/API_CONTRACT.md)
  serverTime: string
}
```

`PATCH /api/workspaces/:workspaceId/me/settings` accepts `settings.incomeCategoryOrder` for the member's income tiles,
independently of expense tiles (`categoryOrder`). Both use `{shown: string[], more: string[]}` with at most 20 and 100
ids respectively, without overlap. Send `null` to restore the starting layout. Bootstrap returns only this member's
settings. Changing the layout leaves the shared income categories and their `sortOrder` intact.

`ratesToRsd` is the number of RSD per major unit of the source currency and always contains `RSD: 1`. `defaultAnalyticsCurrency` equals `workspace.currency`; the field keeps its historical name so cached bootstraps stay readable. The day rates (`rates.daily`, by the calendar of `timeZone`) are given for the days that have an income or an expense of the loaded window; days of older expenses fetched later are not in it. These records use stored rates. Only a workspace with a live coin place can trigger a rate download during bootstrap. Each day carries RSD, EUR and USD, the workspace currency, the analytics currency of the member asking (`settings.analyticsCurrency`) and the record currencies of the loaded window, so the offline totals match the server's in that analytics currency, including one nobody records in. Other currencies are not in `daily`, to keep bootstrap small: a currency picked as the analytics currency offline has no day rates until the next bootstrap, and the client has to treat its totals as incomplete or take the server's. A day is listed only when an RSD rate is stored (on that day, before it or, before the first one, after it), and inside a day a currency appears only when its own rate is stored (EUR, the base, always does); with an empty rate cache `daily` is `{}`. A client that does not know incomes ignores `incomeCategories` and `incomes`.

The bootstrap also carries the places of «Деньги» (see [Places](#places)): `places` lists the live places of the workspace
(archived ones are left out) in `sortOrder`, and `placeAmounts` holds their day amounts from the first day of the month
12 months back (the same 13-month window as expenses, in the `?tz=` calendar) plus, for every place, its last amount
before that window, so a place nobody updated for years still has a sum on every day on screen. When the workspace has
places, `rates.daily` also covers today, the 1st of the current month, the last 13 month ends and the comparison
day for «Деньги по месяцам» in the `?tz=` calendar. The comparison uses the same day a year ago (February 28
for February 29) or the first amount of any live place if later. The rates include place currencies,
position currencies and the workspace currency. Foreign positions add every day from the first
holding in the 13-month window, using stored rates. For each coin in use, daily rates start with its first amount,
limited to the same 13 calendar months plus the month end immediately before them.
Bootstrap checks for missing quotes even inside ranges already covered for fiat, using the same
Frankfurter request queue, retry interval and nearest-rate fallback as analytics. The latest rates include all stored
coins for a preview before creating a place. The fiat catalogue stays unchanged.

Bootstrap returns stored rates immediately. `rates.quoteDates[code]` gives the original quote date for today's
estimate, with `rates.date` as the default for preview coins. If `rates.pending` is true, one follow-up
`GET /api/workspaces/:workspaceId/bootstrap?tz=…&afterRates=1` waits for the outstanding price downloads,
rechecks membership and returns only `{ workspaceId, rates }`. It starts no downloads.

`placeCoins` lists the coins allowed for new places. Bootstrap and coin creation share one in-memory catalogue
per server. The first request and the first request after 24 hours fetch `/v2/currencies` from Frankfurter,
taking the code and name of entries with `type` equal to `crypto`. Concurrent requests share the download.
Bootstrap starts it in the background and returns the latest available list without waiting for the catalogue.
Subsequent bootstraps use the refreshed list. Creating a coin place waits for a pending download.
A failed refresh keeps the last successful list and counts towards the 24 hours. Before the first successful
response, or on a v1 mirror, the list consists of BTC, ETH, USDT, USDC, SOL and the active coin places of
the requested workspace. Codes stand in for missing names. Delisted coins leave the catalogue. Existing
places keep their eight decimals, can still be updated and use cached rates when no newer quotes arrive.

```ts
type WorkspaceBootstrap = {
  // …
  goal: Goal
  places: Place[]
  placeAmounts: PlaceAmount[]
  positions: PlacePosition[]
  positionDays: PositionDay[]
  rates: { base: 'RSD'; date: string | null; quoteDates: Record<string, string>; pending?: true; ratesToRsd: Record<string, number>; daily: Record<string, Record<string, number>> }
}
```

## Expenses

```ts
type Expense = {
  id: string
  amountMinor: number
  currency: string
  categoryId: string
  occurredAt: string
  note: string | null
  tagIds: string[]
  createdByUserId: string | null
  version: number
  createdAt: string
  updatedAt: string
  deletedAt: string | null
}
```

`createdByUserId` is the member whose request created the expense (the route's session, never a body field); expenses written before the server started recording authors have `null`. `tagIds` is always present and sorted. Create and update accept an optional `tagIds` array (unique, at most 20, every id must belong to the workspace); an unknown id returns `400 TAG_INVALID`. Omitting `tagIds` on `PATCH` keeps the current tags, sending `[]` clears them. The idempotent `POST` retry compares `tagIds` only when the retry includes them.

- `GET /api/workspaces/:workspaceId/expenses?from=&to=&categoryId=&tagId=&currency=&cursor=&limit=50&includeDeleted=false` returns `{expenses,nextCursor}`. `limit` is capped at 200 and `nextCursor` is `string | null`.
- `GET /api/workspaces/:workspaceId/expenses/:id` returns one `Expense`.
- `POST /api/workspaces/:workspaceId/expenses` accepts complete `{id,amountMinor,currency,categoryId,occurredAt,note?,tagIds?}` and returns an `Expense` with `201`. A compatible ID retry returns the existing expense with `200`; incompatible reuse returns `409 IDEMPOTENCY_CONFLICT` with `details.current`.
- `PATCH /api/workspaces/:workspaceId/expenses/:id` accepts changed fields plus required `version` and returns the updated `Expense`. An omitted field keeps its value; `null` is accepted only for `note`, and `null` in `amountMinor`, `currency`, `categoryId` or `occurredAt` is `400 VALIDATION` that changes nothing (`updateExpense` in `/sync` answers the same error for that operation). A `PATCH` of a deleted expense brings it back: the client's undo after a delete sends the whole record.
- `DELETE /api/workspaces/:workspaceId/expenses/:id` requires JSON `{version}` and returns `204`; deletion is soft.
- `POST /api/workspaces/:workspaceId/expenses/:id/split` accepts `{version,parts}` and returns `{expenses}`.

One payment can cover several categories, so an expense can be split into parts:

```ts
type ExpenseSplitPart = { amountMinor: number; categoryId?: string; note?: string | null; tagIds?: string[] }
```

Splitting only decides amounts: a part that omits `categoryId`, `note` or `tagIds` inherits them from the
expense, and what each part actually was is changed afterwards on the expense itself. Two to ten parts are
allowed and their amounts must add up exactly to the current amount of the expense; anything else returns
`400 SPLIT_MISMATCH`. The first part rewrites the expense that was split (its id and version survive, the
version increments), the remaining parts become new expenses with the same currency, `occurredAt` and
provider origin. The response lists the parts in the order they were sent. The whole split is one
transaction: a rejected part leaves the original expense untouched. A stale `version` returns
`409 VERSION_CONFLICT`, a deleted expense `404 NOT_FOUND`, and an expense marked declined by the provider
`400 EXPENSE_VOIDED` — count it again first, then split it.

Notes are trimmed, nullable, and at most 500 characters. Creating or updating against an absent/archived category returns `400 CATEGORY_INVALID`. A stale expense version returns `409 VERSION_CONFLICT` with the current expense in `error.details.current`.

## Categories

```ts
type Category = {
  id: string
  name: string
  placement: 'main' | 'additional'
  obligatory: boolean
  sortOrder: number
  color: string | null
  version: number
  createdAt: string
  updatedAt: string
  archivedAt: string | null
}
```

- `GET /api/workspaces/:workspaceId/categories?includeArchived=false` returns `{categories}`. Only the literal value `true` includes archived categories.
- `POST /api/workspaces/:workspaceId/categories` accepts `{id?,name,placement,sortOrder?,color?}` and returns a `Category` with `201`. A compatible UUID retry returns `200`; incompatible reuse returns `409 IDEMPOTENCY_CONFLICT`.
- `PATCH /api/workspaces/:workspaceId/categories/:id` accepts changed fields plus required `version`; `archived` may archive/restore the category, and `archivedAt` accepts an ISO timestamp or `null`. It returns the updated `Category`.
- `DELETE /api/workspaces/:workspaceId/categories/:id` requires JSON `{version}` and returns `204`; it archives rather than removes history.
- `PUT /api/workspaces/:workspaceId/categories/order` with `{ids}` returns `{categories}`. The unique array must contain every active category or every active category in one placement group.

`obligatory` defaults to false. Category POST and PATCH ignore this field. Archiving preserves the flag,
including across changes to the active selection and restoration by name.

A stale category version returns `409 VERSION_CONFLICT` with `error.details.current`.

## Incomes

Incomes are a separate ledger next to expenses: their own table, their own category list and their own routes. They meet expenses only in `GET /analytics/balance`. An income has the expense contract without tags, splitting, provider origin or voiding:

```ts
type Income = {
  id: string
  amountMinor: number
  currency: string
  categoryId: string
  occurredAt: string
  note: string | null
  createdByUserId: string | null
  version: number
  createdAt: string
  updatedAt: string
  deletedAt: string | null
}
```

- `GET /api/workspaces/:workspaceId/incomes?from=&to=&categoryId=&currency=&cursor=&limit=50&includeDeleted=false` returns `{incomes,nextCursor}`.
- `GET /api/workspaces/:workspaceId/incomes/:id` returns one `Income`.
- `POST /api/workspaces/:workspaceId/incomes` accepts complete `{id,amountMinor,currency,categoryId,occurredAt,note?}` and returns an `Income` with `201`; a compatible ID retry returns `200`, incompatible reuse `409 IDEMPOTENCY_CONFLICT`.
- `PATCH /api/workspaces/:workspaceId/incomes/:id` accepts changed fields plus required `version`. An omitted field keeps its value; `null` is accepted only for `note`, and `null` in `amountMinor`, `currency`, `categoryId` or `occurredAt` is `400 VALIDATION` that changes nothing. A `PATCH` of a deleted income brings it back (the client's undo after a delete sends the whole record).
- `DELETE /api/workspaces/:workspaceId/incomes/:id` requires JSON `{version}` and returns `204`; deletion is soft.

`categoryId` must name an active income category of the workspace; a spending category, an unknown id or an archived income category returns `400 CATEGORY_INVALID` (an income may keep the archived category it already has). The author is the session member.

## Income categories

```ts
type IncomeCategory = {
  id: string
  name: string
  sortOrder: number
  color: string | null
  emoji: string | null
  version: number
  createdAt: string
  updatedAt: string
  archivedAt: string | null
}
```

Every workspace starts with «Зарплата», «Подработка», «Кэшбэк и проценты», «Подарки» and «Другое» (ids `salary`, `side-job`, `cashback`, `gifts`, `other`). Names are unique inside the income list only (case-insensitive, including Cyrillic), so a spending category and an income category may share a name.

- `GET /api/workspaces/:workspaceId/income-categories?includeArchived=false` returns `{categories}` ordered by `sortOrder`.
- `POST /api/workspaces/:workspaceId/income-categories` accepts `{id?,name,sortOrder?,color?,emoji?}`; without `sortOrder` the category goes to the end. It returns `201`, or `200` for a compatible retry or when the name belongs to a hidden category, which comes back under its own id. A name of an active category returns `409 DUPLICATE` with `error.details.current`. So a retry of a request that brought a hidden category back (the first answer was lost) gets `409 DUPLICATE` with the restored category in `error.details.current`, exactly as spending categories do; a compatible retry is only a retry of a request that created a category under the sent `id`.
- `PATCH /api/workspaces/:workspaceId/income-categories/:id` accepts `name`, `sortOrder`, `color`, `emoji`, `archived` or `archivedAt` plus required `version`.
- `DELETE /api/workspaces/:workspaceId/income-categories/:id` requires JSON `{version}`, archives the category and returns `204`.
- `PUT /api/workspaces/:workspaceId/income-categories/order` with `{ids}` (every active income category once) returns `{categories}`.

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

## Monthly goal

```ts
type Goal = {
  plans: { fromMonth: string, amountMinor: number | null, currency: string }[]
  months: { month: string, amountMinor: number, currency: string }[]
}
```

Any member may change the shared goal. All routes return the full `Goal` in ascending month order, as does
`bootstrap.goal`. The last save wins. No version is required.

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
- `DELETE /api/workspaces/:workspaceId/goal?tz=…` ends the current goal with a null amount from this month
  and deletes current and future overrides atomically. Repeating it is harmless. Previous marks remain available.

Bootstrap includes daily rates for past goal currencies, today and the last days of the preceding twelve
months. Those dates are also included before the first goal if the member has income and uses a different
analytics currency. The usual rate lookup applies even on days without records.

## Places

Places are where the money of «Деньги» lies: a card, cash, a wallet, a broker. Each place has a name and a currency.
Members update balances or positions by hand. Expenses never change them. Places belong to the workspace: any member adds,
renames, updates and deletes them. They change only online, like categories (there are no offline operations).

```ts
type Place = {
  id: string
  name: string
  currency: string // ISO 4217 fiat or a coin from placeCoins at creation
  kind: 'sum' | 'shares'
  sortOrder: number
  version: number
  createdAt: string
  createdByUserId: string | null // null once that user is gone
  archivedAt: string | null
}

type PlaceAmount = {
  placeId: string
  day: string // YYYY-MM-DD, the calendar day of the phone
  amountMinor: number // >= 0
  scale: number // 8 for coins, the expense scale for fiat
  coinBase?: { day: string; rate: number | null; added: boolean } // only for a coin amount before the bootstrap window
}
```

`amountMinor` is a non-negative safe integer in JSON, including in bootstrap. For coin places the maximum is
1,000,000,000,000,000 minor units (10,000,000 coins, inclusive). Both POST and PUT return `400 VALIDATION`
above this limit. Fiat places retain the full safe integer range.

For the single coin amount before the 13-month window, bootstrap includes `coinBase`. Its `day` is the last
quantity change up to that amount, `rate` is the cached price on that day in the workspace currency (null if
unavailable), and `added` says whether the returned amount was the first one. This keeps the comparison date
independent of the chart window.

On day `d`, a sum place uses the last `PlaceAmount` with `day <= d`. A shares place uses only its positions on that day.
There is no amount before the first `PlaceAmount` entry.
A `day` is a calendar date that is not later than the date in UTC+14 (where a day starts first); past days are
accepted, so a demo or an import can write history. Names are NFKC-normalized, trimmed, 1-80 characters, without
invisible characters; two places may share a name.

- `POST /api/workspaces/:workspaceId/places` accepts `{id?,name,currency?,amountMinor?,day?,tz?,kind?,positions?}`.
  The default `kind` is `"sum"` for fiat or coins and requires `currency` and `amountMinor`.
  A shares place takes its currency and scale from the workspace, including after a workspace currency change.
  The optional top-level fiat currency is ignored for shares. A coin or invalid code returns `400 VALIDATION`.
  For `"shares"` the server ignores any supplied `amountMinor`, including on retries, and stores zero for the
  initial `PlaceAmount` to record the day and currency scale. An empty shares place is worth zero.
  The server appends the place to the list and writes the first amount, positions and prices in one transaction.
  All entries use `day`, or today in `tz` (the default time zone if omitted).
  - Only `"shares"` accepts `positions`, an ordered array of `{id,name,currency,shares,price}`. Omitting it is equivalent to
    sending `[]`. Each position requires a distinct UUID and follows the name rules above and the decimal limits
    in [Positions](#positions). The workspace comes from the route.
  - Success returns `201 {place,amount}` for `"sum"` or `201 {place,amount,positions,positionDays}` for `"shares"`.
    The arrays contain this place's `PlacePosition` and `PositionDay` records in bootstrap format.
  - `400 VALIDATION` covers an unknown kind, shares in a coin currency, a position list on a sum place,
    a non-array list, an invalid entry, a nested `workspaceId` or duplicate position IDs. No partial write occurs.
  - Repeating the same place UUID, name, currency (sum only), kind, amount (zero for shares), `day` (or `tz` if no day) and ordered,
    normalized positions returns `200` with the current place, latest amount and, for shares, current positions and
    days. Equivalent decimals such as `500` and `"500.00"` match. A retry never duplicates or rewrites positions.
  - Different creation fields for the same place UUID or a retry after deletion return `409 IDEMPOTENCY_CONFLICT`.
    `details.current` has the response shape for the saved kind. A new place that uses a position UUID already
    taken in this workspace gets the same error without `details.current`. Nothing is written in either case.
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
- `PATCH /api/workspaces/:workspaceId/places/:placeId` accepts `{version,name?,sortOrder?}` and returns the updated
  `Place`. Supplying `currency` or `kind` returns `400 VALIDATION`, even if unchanged. A stale `version` returns
  `409 VERSION_CONFLICT` with the current place in `details.current`.
- `DELETE /api/workspaces/:workspaceId/places/:placeId` with a JSON body (`{}`) archives the place and returns the
  `Place` with `200`. Repeating it is harmless: an already deleted place answers `200` with the same archived place.
  Its amounts stay in the database.
- `PUT /api/workspaces/:workspaceId/places/:placeId/amounts/:day` with `{amountMinor}` writes the amount of that day and
  returns the `PlaceAmount`. A second save on the same day replaces the first. A nonzero amount for a shares
  place returns `400 VALIDATION`.

An unknown or deleted place returns `404 NOT_FOUND` from `PATCH` and `PUT`, an unknown one from `DELETE`.

### Positions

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

Any member can write while online. Paths below are relative to `/api/workspaces/:workspaceId`.
Both creation routes require a fiat `currency` per position. A missing code, invalid code or coin returns
`400 VALIDATION`. Sending `currency` on a position PATCH or a day PUT also returns `400 VALIDATION`.
Send `shares` and `price` in units and major currency units as non-negative decimals (numbers or decimal
strings, up to 6 and 4 places respectively). Returned values are safe integers scaled by 10⁶ and 10⁴.

- `POST /places/:placeId/positions` takes `{id?,name,currency,shares,price,day?,tz?}` for a shares place and creates
  the position and first day atomically. It returns `201 {position,day}`. Dates and retries follow place
  creation, including `200` with the latest day on a match and `409 IDEMPOTENCY_CONFLICT` otherwise.
- `PATCH /positions/:positionId` takes `{version,name?,sortOrder?}` and returns the updated position.
  A stale version returns `409 VERSION_CONFLICT` with the current position in `details.current`.
- `PUT /positions/:positionId/days/:day` takes `{shares,price}` and returns the saved `PositionDay`.
  The date cannot precede creation. Saving twice on the same day replaces that day.
- `DELETE /positions/:positionId` takes `{tz?}` and returns the archived position, including on repeat.
  `archivedDay` is today in that time zone, independent of the UTC timestamp.

Bootstrap includes archived positions for live places. Each position contributes from `createdDay` inclusive
to `archivedDay` exclusive, regardless of current place kind. The days cover the same 13 months as cash
plus the last earlier record for each position.

### MOEX prices

Any member may use these workspace routes. Mutations require the usual origin and JSON checks.

- `GET /moex/search?q=…` returns `{securities: [{secid,board,shortname,isin}]}` for 2–80 characters,
  up to 20 traded shares and funds on TQBR, TQTF or TQIF. Search results are cached for 10 minutes.
- `GET /moex/quote?secid=…&board=…` returns `{priceE4,priceDay,currency}` without writing a day.
- `POST /positions/:positionId/moex` with `{secid,board,tz?}` links the security and writes the
  server quote with the latest quantity. With `{refresh:true}` it updates the existing link on open.
  A missing security sets `lost` and keeps the last price. Quotes are cached for 15 minutes.
- `DELETE /positions/:positionId/moex` with `{}` clears the link. Both mutations return `{position,day}`.
- New rows in `POST /places` and `PUT /places/:placeId` accept `moex: {secid,board}`. For existing rows
  the wallet PUT accepts `{id,shares,moex:{secid,board}}` to link or `{id,shares,price,moex:null}` to unlink.
  The server obtains the quote before the transaction and commits the link, currency and day together.
  The security determines the currency (`SUR` becomes `RUB`). Earlier days keep their own currencies.
- Both PUT paths accept just `shares` for linked rows and reject a different price with `400 MOEX_PRICE`.
  An unavailable security returns `409 MOEX_LOST`, a failed ISS request `502 MOEX_UNAVAILABLE`.

`priceDay` records the trading date even for a later link or quantity change. Live prices require
positive `NUMTRADES` or `VALTODAY` for the Moscow session. Otherwise the server uses `PREVPRICE`
and `PREVDATE`. Refresh never writes a day later than the device calendar date.

The server checks closing prices at 03:05 Moscow time, catching up before 06:00 on restart.
A daily marker in `app_meta` prevents repeated runs. The board listing identifies missing or untraded
securities. The latest history row through yesterday supplies the trading date and legal close
(falling back to close). A later position day is left intact. Empty history alone never marks a
security as lost. Only the server contacts ISS.

## Offline synchronization

`POST /api/workspaces/:workspaceId/sync` accepts at most 200 operations and applies the batch in one transaction:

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
  income?: Income
  current?: Expense | Income
  error?: { code: string; message: string }
  replayed?: boolean
}
```

The response is exactly `{workspaceId,results,serverTime}`. Replay identity is `(workspaceId, operationId)`: a retry in the same workspace returns the stored result with `replayed: true` and never reapplies the mutation. Conflict results include the current expense or income when available. Income operations take the same payloads as the income routes and answer with `income` instead of `expense`. Membership is rechecked as the first read inside the batch transaction.

## Mods

Integrations are mods that a workspace adds on purpose. The catalog is fixed in the
server (`bybit-card`, `tbank`); `workspace_mods` remembers which ones a workspace has.
The workspace is shared: any member may add or remove a mod and use it.

- `GET /api/workspaces/:workspaceId/mods` returns `{mods:[{id,added,addedAt,state?}]}` in catalog order; `addedAt` is `null` for a mod that is not added. An added mod may describe itself in `state`: `bybit-card` returns its key state `{connected,region?,enabledAt?,lastSyncedAt?,status?,lastError?}` and never the credentials.
- `PUT /api/workspaces/:workspaceId/mods/:modId` requires `{}` and adds the mod; adding it again keeps the first `addedAt`. `DELETE` with `{}` removes it, and removing it again is not an error. Both return the same `{mods}` list; an unknown id is `404 MOD_NOT_FOUND`.
- Removing `bybit-card` forgets its key. Removing a mod never touches the review queue: its unreviewed operations stay until people classify or dismiss them, and a returning `tbank` mod still recognises statement rows uploaded before.
- A mod's own routes answer `409 MOD_NOT_ADDED` while it is not added: connecting a Bybit key and uploading a T-Bank statement. The review queue always works.
- When a member leaves or is removed, a Bybit key that this member inserted is forgotten; its operations stay in review.

## Card review queue

Operations from every card source wait in one workspace-scoped review queue and
are reviewed the same way; each item carries `source` (`"bybit-card"` or `"tbank"`).
Operations outlive the mod or the key that brought them.

- `GET /api/workspaces/:workspaceId/integrations/card-queue` returns `{pendingCount}` for the whole queue.
- `GET /api/workspaces/:workspaceId/integrations/card-queue/transactions?limit=` returns oldest-first pending transactions, capped at 200.
- `POST .../transactions/:transactionId/classify` accepts `{categoryId,comment,tagIds?}` and atomically creates one expense carrying those tags. The response is `{transaction,expense,expenses,pendingCount}`. Compatible retries return the linked expenses.
- `POST .../transactions/:transactionId/split` accepts `{amounts}` — two to ten positive minor-unit amounts adding up to the operation (`400 SPLIT_MISMATCH` otherwise). The operation becomes `review_status:"split"` and leaves review; in its place come that many ordinary pending rows carrying its merchant, date and metadata, each with its own amount, `splitIndex` (1-based) and `splitCount`. The response is `{transactions,pendingCount}`. A part cannot be split again (`409 ALREADY_SPLIT`), and only a pending operation can be split (`409 ALREADY_REVIEWED`).
- `POST .../transactions/:transactionId/unsplit` requires `{}` and puts a split payment back together; it accepts the id of any part or of the payment itself. The parts are deleted and the payment returns to review with its full amount. While one of the parts is already classified it returns `409 SPLIT_IN_USE`: undo that part first. The response is `{transaction,removedTransactionIds,pendingCount}`.
- `POST .../transactions/:transactionId/ignore` requires `{}` and removes the item from review without creating an expense.
- `POST .../transactions/:transactionId/undo` returns an ignored item to review. For a classified item it accepts `{expenses:[{id,version}]}` (or `{expenseId,expenseVersion}` for a single one) and soft-deletes the linked expenses only if the list covers every one of them at its current version; otherwise it returns `409 UNDO_CONFLICT`. A split operation is undone whole or not at all. The response carries `undoneExpenseIds` and, for one part, `undoneExpenseId`.

The same transaction routes still answer under the former
`/integrations/bybit-card/transactions` prefix for clients cached before the queue
became shared.

## Bybit Card integration

The `bybit-card` mod is workspace-scoped. Any member can connect, replace, or
remove credentials, and every member may read and classify the shared review
queue. Credentials are accepted only for a read-only Bybit API key with the
`BitCard` permission and are encrypted before storage.

- `GET /api/workspaces/:workspaceId/integrations/bybit-card` returns connection state, `enabledAt`, last sync state, `canManage` (always `true`; kept for older clients), and `pendingCount` of the whole review queue.
- `POST /api/workspaces/:workspaceId/integrations/bybit-card` accepts `{apiKey,apiSecret,region}` while the mod is added (`409 MOD_NOT_ADDED` otherwise, before the key is checked). A successful replacement resets `enabledAt` to the current server instant; the previous key's operations stay in review without a connection.
- `DELETE /api/workspaces/:workspaceId/integrations/bybit-card` requires `{}` and forgets the key. Classified expenses and unreviewed operations remain.
- `POST /api/workspaces/:workspaceId/integrations/bybit-card/sync` requires `{}` and polls cleared card transactions.
Bybit operations are reviewed through the shared card review queue above.

Both the provider query and the storage transaction enforce
`occurredAt >= enabledAt`. Subsequent polls overlap recent time to absorb delayed
clearing but never move that boundary backwards. The provider is queried with
`type=SIDE_QUERY_AUTH` in the JSON body (the only value the live API accepts),
paged at 100 records with a one-second pause between pages. Settled payments
(`tradeStatus=1`) and open authorizations (`tradeStatus=0`) with `status=1` enter
review; each transaction carries `settled`. Open authorizations are refreshed on
every poll (the window always reaches back to the oldest one) until they settle,
which may change the amount, or are declined/reversed, which removes a still
pending item from review and leaves already classified expenses untouched.
An open authorization that was split before it settled can end up with parts that no
longer add up: while none of them is classified the split is simply undone and the
payment returns to review with the amount that was actually charged.
Declined records are never imported. The imported amount is what was actually
paid (`paidAmount`/`paidCurrency`, e.g. RSD), falling back to the card-currency
total. `type` is `atm` for side 13 or MCC 6011.

When Bybit declines or reverses an operation whose expense was already created,
nothing is deleted: every expense that operation produced — including the expenses of
all of its parts when it was split — gets `voidedAt` and a `voidReason` describing the whole operation
(`{provider:"bybit-card"|"tbank",kind:"declined"|"reversed",txnId,merchantName,amountMinor,currency}`),
its version increments, and it is excluded from analytics, history totals and
default MCP history while staying visible in the expense list.
`POST /api/workspaces/:workspaceId/expenses/:id/include` with `{version}` clears
that mark ("count it anyway"); `409 VERSION_CONFLICT` applies as for other
expense mutations. Deleting the expense works as usual.

## T-Bank statement import

T-Bank has no API for personal cards, so the person exports operations as CSV on
tbank.ru and uploads the file. Any workspace member may upload while the `tbank`
mod is added (`409 MOD_NOT_ADDED` otherwise).

- `POST /api/workspaces/:workspaceId/integrations/tbank/statement` accepts `{csv,timeZone}` (up to 8 MB). The response is `{imported,known,skipped,pendingCount}`: new spending put into review, rows recognised from earlier uploads, and rows without a readable date, amount or currency or whose moment, read in `timeZone` and converted to UTC, falls outside the supported years (1970–9999). A file without the date, amount, currency and status columns returns `422 TBANK_STATEMENT_INVALID`.

Columns are found by their Russian header names, so their order does not matter.
Only outflows are considered. A new outflow enters review when its status is not a
failure and the bank counts it as spending (`Учёт в аналитике` is not `Нет` —
that excludes transfers between one's own accounts); incoming money is never stored.
The amount and currency are the operation's own (`Сумма операции`/`Валюта операции`),
and the file's wall-clock time is read in the uploader's `timeZone`.

The file has no operation id and exports overlap, so an operation is recognised by
its fingerprint: card, time to the second, amount and currency, plus an occurrence
number among fully identical rows of one file. Description, account name,
account-currency amount and status are left out because they change. When the
exporting computer changed time zone, the same operation arrives shifted by a whole
number of quarter hours; it is matched to a stored row with the same card, amount
and seconds within 14 hours, but only if that row's own key is not in the same file
(a row skipped for its moment still counts as a key of its file). Of several such
rows, the one at the same moment in UTC is taken first, so a refused purchase does
not void a neighbouring purchase of the same card and amount. A recognised row
refreshes its status and description; a row that turns into a failure (`Ошибка`)
voids expenses already created from it exactly like a Bybit decline. Operations
missing from a newer file are left alone. The first upload may bring any period
within the supported years: a row whose moment falls outside 1970–9999 in UTC is
counted in `skipped`.

## Analytics and rates

`GET /api/workspaces/:workspaceId/analytics?from=YYYY-MM-DD&to=YYYY-MM-DD&currency=RSD&categoryId=` returns:

```ts
{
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

All four query parameters are optional: `from` defaults to the first day of the current Belgrade month, `to` to the current Belgrade date, and `currency` to the configured analytics currency. `categoryId` narrows the result. Missing conversions are omitted from converted totals and reported in `missingCurrencies`; `expenseCount` still counts all matching expenses.

`GET /api/workspaces/:workspaceId/analytics/balance?from=YYYY-MM-DD&to=YYYY-MM-DD&seriesFrom=YYYY-MM-DD&currency=RSD&tz=` is where incomes meet expenses («Итог»):

```ts
{
  currency: string
  timeZone: string
  from: string
  to: string
  seriesFrom: string
  rateDate?: string
  ratesPending?: true
  incomeMinor: number
  incomeCount: number
  expenseMinor: number
  expenseCount: number
  missingCurrencies: string[]
  months: { month: string; incomeMinor: number; expenseMinor: number }[]
  sourcesByMonth?: { month: string; sources: { categoryId: string; amountMinor: number; lastDay: number; missingRate?: boolean }[] }[]
  split?: {
    expenses: { categoryId: string; date: string; amountMinor: number | null }[]
    incomeMinor: number | null
    ratesToRsd: Record<string, number>
  }
  complete?: boolean
  incomeCategories: { categoryId: string; name: string; color: string | null; emoji: string | null; amountMinor: number; count: number }[]
}
```

Totals and `incomeCategories` cover `[from, to]`; `months` lists every calendar month of `[seriesFrom, to]` (empty months included, at most 240), so one request gives a period and the months before it. `seriesFrom` defaults to `from` and may not be later than it. Spending counts every category, without declined or reversed card payments. Amounts are converted by the rate of each record's day, one record at a time, exactly like the expense analytics.

Add `sources=6` for «Доходы». Any other value returns `400 VALIDATION`. Only this option adds `sourcesByMonth` and `complete`. The client chooses the card month with `to`. The six calendar months run from the first day five months earlier through `to`, inclusive, independently of `from` and `seriesFrom`. Each month lists the categories with recorded income, including archived categories. Empty months have an empty list. Each sum uses the analytics currency and each record’s day rate. `lastDay` is the last payment day of that category in the month in `tz`. `complete` indicates full record coverage (the server reads all six months without pagination). A source with a missing rate keeps its known subtotal and carries `missingRate: true`. The other fields keep their original period boundaries.

Add `split=1` for «Обязательные и остальные» when the phone lacks history. Other values return `400 VALIDATION`.
The optional `split` groups expenses by category and local day (`YYYY-MM-DD`) from the first of the month through
`to`, and by category and month (`YYYY-MM`) for the preceding 12 months. `incomeMinor` includes only recorded
income in the month through `to`. Each sum uses the analytics currency and per-record day rates. A missing rate
makes that sum null. `ratesToRsd` supplies the available rates on `to` for the goal currencies, EUR, RSD and
the analytics currency. This option works with `sources=6` and leaves the other response fields unchanged.

Rate routes are global rather than workspace-scoped, but still require a normal session and expected-context headers:

- `GET /api/rates/status` returns `{rateDate:string|null,fetchedAt:string|null,count:number}`.
- `POST /api/rates/refresh` is a JSON mutation (send `{}`) and returns `{fetched:number,dates:string[]}`; an upstream failure returns `502 RATES_UNAVAILABLE`.
- `GET /api/rates/convert?amount=10&from=EUR&to=RSD&date=2026-08-03` converts a fiat major-unit amount and returns `{amount,rateDate,currency}`; no cached conversion returns `503 RATE_MISSING`.

A day takes the last rate known on or before it; a day before the first known rate takes the nearest later one. Bootstrap day rates, both analytics routes and `/rates/convert` follow this one rule. Both analytics routes return stored estimates immediately and skip the source entirely if no conversion is needed after filtering. `rateDate` gives the oldest quote used for conversion. If `ratesPending` is true, the client may repeat the same query once with `afterRates=1` to wait for ongoing downloads. Membership is checked again after waiting.

When conversion is needed, the analytics routes and `/rates/convert` download the days of `[from − 7, to]` — the period and the week before it, so a weekend at the start gets Friday's rate — that no download has brought yet. Each missing piece is a download of its own; at most four downloads of missing days run at once and the rest wait their turn. The refresh of the latest rates (`POST /api/rates/refresh` and the daily scheduled run) is a separate single request outside this limit. The server remembers which days the source has actually returned. Which days an answer covers depends on the kind of source, told by the configured `FRANKFURTER_URL`: Frankfurter v2 (an address ending in `/v2`, the default) publishes a rate for every calendar day, so exactly the returned dates are covered; a compatible v1 mirror (any other address) publishes workdays only, so the returned dates and every day between two neighbouring known dates — its weekends and holidays — are covered, the known dates being the returned ones and, when an earlier download covered them, the days right before and after the piece. An answer without a single good date of the piece covers nothing with either source, even between two covered neighbours: such days are asked again, at most once per half hour. The days after the last known date stay uncovered. Dates outside the requested piece are dropped, neither stored nor covered, and an answer holding only such dates covers nothing. An answer is refused whole when any row is in another base or has none, or when its form is broken: neither an array nor a v1 object, a row that is not an object, a row or a v1 object without a calendar date. A refused answer stores and covers nothing, the stored rates stay, and it counts as a failed attempt. A row whose rate is not a finite positive number (like `"N/A"` or `0`) or whose currency code is empty — in a v1 object, such a currency of `rates` — is skipped alone: it is not stored, the stored rate stays, and its day is not covered, even inside a workday gap, so the day is asked again after half an hour; the other rows are stored and cover their days. Rates and their coverage are written in one transaction: if the coverage cannot be written, the rates are not kept either. Today and later days are never covered, as the source keeps refining a day until it is over. Rates stored without this record (an older base, the daily download of the latest rates) count as not downloaded, so each requested period is downloaded once more. Migration 18 drops stored rates that are not finite positive numbers — an older server could store text such as `"N/A"` or an infinite rate — so such a day counts by the nearest good rate. Days tried in the last 30 minutes, whatever the answer was, and days being downloaded or waiting for their turn are never asked again; the half hour counts from the moment a download calls the source, not from when it was queued. Only `/rates/convert` and explicit follow-ups wait for the downloads touching their period.

## Invitations and capability links

Capability URLs are returned as `${APP_ORIGIN}/#/join/<secret>`, `${APP_ORIGIN}/#/device/<secret>`, or `${APP_ORIGIN}/#/recover/<secret>`. The secret is in the fragment so it is not sent in the initial HTTP request or Referer. The server stores only a hash. Raw URLs are returned only at creation/preparation and never by list endpoints. Callers must treat the URL, raw token, attempt token, and completion token as secrets and must not log or put them in application storage. A recovery URL must instead be saved by the user in an appropriate secret store before rotation is completed.

Invitation management is owner-only:

- `GET /api/workspaces/:workspaceId/invitations` returns `{invitations}` with active items `{id,workspaceId,expiresAt,createdAt}`; it never returns a token or URL.
- `POST /api/workspaces/:workspaceId/invitations` accepts `{ttlHours?}` and returns `201 {invitation,url}`.
- `DELETE /api/workspaces/:workspaceId/invitations/:invitationId` is bodyless and returns `204`.
- `POST /api/access/invitations/preview` with `{token}` returns `{kind:'invitation',workspace:{id,name},expiresAt}` without consuming it.
- `POST /api/access/invitations/accept` with `{token}` requires a normal session and returns `{workspace}`. An existing member gets `409 ALREADY_MEMBER`.

An invalid, expired, consumed, or revoked capability normally returns `410 LINK_INVALID` without disclosing which condition applied. The exception is a consumed device link retried with its original `attemptToken` while its accepted session/link remains valid: that lost-response recovery returns a fresh `AuthenticatedSession` and replaces the prior accepted session. A different attempt token still receives `410 LINK_INVALID`.

## Device links

- `POST /api/me/device-links` with `{}` requires a normal session and returns `201 {deviceLink:{id,expiresAt},url}`.
- `POST /api/access/device-links/preview` with `{token}` returns `{kind:'device',targetUserId,displayName,expiresAt}`.
- `POST /api/access/device-links/accept` with `{token,attemptToken}` returns `AuthenticatedSession` and sets the cookie. `attemptToken` is a stable, caller-generated 32-byte base64url value used for safe retries.

Accept may run as a guest. If a valid normal cookie is present, its expected-context headers are required and its user must match the link target. Conflicts return `409 IDENTITY_CONFLICT` or `409 ALREADY_CONNECTED`.

## Recovery rotation

Recovery rotation is two-phase. `prepare` returns a new recovery URL plus a short-lived completion token; the new recovery secret is not activated until `complete`. The recovery URL must be saved before completion. Reusing an old generation after another rotation completed returns `409 ROTATION_STALE`.

- `POST /api/me/recovery/rotation/prepare` with `{}` requires the current normal or restricted legacy-claim session and returns `{recoveryUrl,completionToken,expiresAt,nextGeneration}`.
- `POST /api/me/recovery/rotation/complete` with `{completionToken}` requires that same session and returns `AuthenticatedSession`. Completing the initial restricted flow closes the legacy claim and replaces the restricted cookie with a normal session.
- `POST /api/access/recovery/preview` with `{token}` returns `{kind:'recovery',targetUserId,displayName}`.
- `POST /api/access/recovery/prepare` with `{token}` returns `{recoveryUrl,completionToken,expiresAt,nextGeneration}`.
- `POST /api/access/recovery/complete` with `{completionToken}` rotates recovery, revokes the user's old sessions, OAuth grants, outstanding authorization codes, active device links targeting the user, and active unconsumed invitations created by the user, creates a normal session, and returns `AuthenticatedSession`.

External recovery prepare/complete may run as a guest. A valid normal cookie requires expected-context headers; a missing/mismatched context returns `409 SESSION_CONTEXT_CHANGED`. Once the context matches, a cookie belonging to another profile returns `409 IDENTITY_CONFLICT`.

## One-time legacy claim and retired API

`POST /api/legacy-claim` is the only use of the old shared PIN. It is a one-time migration bridge, not a login endpoint. The JSON body is `{pin,displayName,attemptToken}`, where `attemptToken` is a stable, caller-generated 32-byte base64url value. Success returns `200 AuthenticatedSession` restricted to recovery setup. The client must complete `/api/me/recovery/rotation/prepare` and `/complete` before normal workspace access is available.

Wrong PIN returns `401 INVALID_PIN`; an incompatible active claim returns `409 CLAIM_IN_PROGRESS`; a normal cookie returns `409 ALREADY_AUTHENTICATED`; and a closed/unavailable claim returns `410 UPGRADE_REQUIRED`. A matching valid restricted retry is non-destructive and returns the current restricted session.

These old authentication methods always return `410 UPGRADE_REQUIRED`:

- `POST /api/session`
- `POST /api/auth/login`
- `GET /api/auth/session`
- `POST /api/auth/logout`

These old unscoped domain methods also return `410 UPGRADE_REQUIRED`:

- `GET /api/bootstrap`
- `GET|POST /api/expenses`
- `GET|PATCH|DELETE /api/expenses/:id`
- `GET|POST /api/categories`
- `PATCH|DELETE /api/categories/:id`
- `PUT /api/categories/order`
- `GET /api/analytics`
- `POST /api/sync`

Clients must use `/api/workspaces/:workspaceId/...`.

## Important conflict/status codes

- `409 SESSION_CONTEXT_CHANGED`: the cookie no longer matches the hydrated user/session.
- `409 VERSION_CONFLICT`: a versioned resource changed; expense/category errors include `details.current`.
- `409 IDEMPOTENCY_CONFLICT`: a client ID was reused with different create data.
- `409 IDENTITY_CONFLICT`: a capability belongs to another profile.
- Other resource-specific `409` codes include `ALREADY_AUTHENTICATED`, `ALREADY_MEMBER`, `ALREADY_CONNECTED`, `OWNER_CANNOT_LEAVE`, `USE_LOGOUT`, `CLAIM_IN_PROGRESS`, `ROTATION_STALE`, `DUPLICATE`, and `MOD_NOT_ADDED`.
- `410 LINK_INVALID`: an access secret is invalid, expired, consumed, or revoked.
- `410 UPGRADE_REQUIRED`: a retired PIN/unscoped API or unavailable legacy claim was used.
- `429 RATE_LIMITED`: retry later; rate-limited responses include `Retry-After`.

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
