# Moapp

Mobile-first expense tracker with isolated account workspaces for households and
small groups. A browser holds one passwordless profile at a time; that profile
can belong to several workspaces and switch between them locally. The primary
data lives in SQLite and is replicated to Cloudflare R2.

## Development

Requirements: Node.js 22+ and npm.

```bash
npm install
npm run build
npm test
```

The repository is split into two workspaces:

- `client` — React/Vite progressive web app;
- `server` — Fastify API, SQLite storage, profile sessions, workspaces, and
  exchange rates.

Layout, gesture and animation changes are checked in a real WebKit engine with
the scripts in [client/e2e](./client/e2e/README.md) (`npm run e2e:shots`,
`npm run e2e:swipe`, `npm run e2e:analytics`); they are not part of `npm test`.

### Local Bybit Card demo

The mock exercises credential validation, request signing, the exact
enable-time boundary, synchronization, and the review UI without a real Bybit
key or payment. Start it in a separate terminal:

```bash
npm run dev:bybit-mock
```

Then start the API with a separate local encryption key and the development-only
mock origin:

```bash
DATABASE_PATH=/tmp/moapp-local.sqlite \
SESSION_SECRET=moapp-local-development-session-secret-2026 \
INTEGRATION_ENCRYPTION_KEY=moapp-local-development-integration-key-2026 \
APP_ORIGIN=http://localhost:5173 \
BYBIT_API_BASE_URL=http://127.0.0.1:4010 \
npm run dev --workspace=server
```

In **Настройки → Моды**, add «Карта Bybit» from the catalog, choose `Global / Serbia` and use:

- API key: `moapp-demo-key`
- API secret: `moapp-demo-secret`

The mock deliberately returns one operation just before the enable boundary
(it must not appear), three settled operations at or after it, one open
authorization that must appear as "awaiting settlement", and one declined
operation that must stay hidden. The override is
rejected in production and accepts only a loopback HTTP origin.

## AI review mod

**Настройки → Моды → Разбор с ИИ** adds «Что это?» to the review queue: the merchant is
looked up on the web through the workspace's own API key. Providers are asked in
order, the rest are fallbacks. Presets (Claude, OpenAI, DeepSeek) list only
models with server-side web search; a custom address speaks either the Claude
Messages API or the OpenAI Responses API, must be public HTTPS, and is saved only
after a test request that really searched. Merchant name, city, country, MCC,
amount, currency, date and category names are sent to the provider, only when the
button is pressed. Preset models live in `server/src/ai-providers.ts`.

## ChatGPT and MCP

The MCP endpoint at `${APP_ORIGIN}/mcp` uses Moapp's OAuth 2.1 authorization
code flow with dynamic client registration and S256 PKCE. It reuses the
browser's Moapp profile. The consent screen lists the profile's workspaces
and offers two choices.

- **Только смотреть** (default) grants `moapp:read` for expenses, incomes,
  categories, tags, wallets, positions, goals, analytics, currency conversion
  and pending card transactions.
- **Смотреть и менять** adds `moapp:write` to manage records and review the
  queue as the connected profile.

The consent page shows the actual callback host and warns about third-party
domains. In Moapp, use **Настройки → Подключения → Отключить** to revoke one
connection and its refresh token. Account recovery and **Выйти везде** revoke
all connections. Reconnect to change permissions. Existing `history:read` tokens keep their
original access to the workspace list and expense history. Access tokens
last one hour. Refresh tokens expire after 30 days and rotate on use
with the original grant. SQLite stores only SHA-256 hashes of codes
and tokens. See the [API contract](server/API_CONTRACT.md#oauth-21-and-mcp).

To test it, deploy the app over HTTPS, enable developer mode in ChatGPT, and
add `${APP_ORIGIN}/mcp` as the MCP server URL. Open Moapp in the same browser
profile first. Because the application cookie is deliberately
`SameSite=Strict`, the first authorization page may ask for one extra
"Продолжить" click before showing consent.

Deployment files live in `infra`, with the production workflow in
`.github/workflows`.

## Product defaults

- Passwordless profiles with one or more isolated workspaces.
- Separate invitation links for people, device links for another browser, and a
  personal recovery link for restoring the profile and all remaining
  memberships.
- Capability links use URL fragments (`#/join/...`, `#/device/...`, and
  `#/recover/...`) so their secrets are not sent in the HTTP URL.
- RSD as the default expense and analytics currency.
- Frankfurter v2 for daily and historical exchange rates.
- SQLite as the primary database.
- Cloudflare R2 as off-server backup storage.
- MCP with optional write access, built-in OAuth 2.1 and live workspace membership checks.
- Integrations are mods that any member adds to a workspace: read-only Bybit Card import with an explicit enable-time boundary, and T-Bank statement upload (CSV). Both feed one card review queue, and unreviewed operations stay there when a mod is removed.
- Host Nginx terminates HTTPS and proxies to `127.0.0.1:8892`.

The recovery link is the profile's long-lived master secret. Save it somewhere
private before relying on the profile, never share it as an invitation, and
rotate it if it may have been exposed. Each browser can hold only one profile;
connecting a device link for another profile requires explicitly signing out
and clearing that browser's local Moapp data.

See [README-deploy.md](./README-deploy.md) after the infrastructure files have
been configured.
