import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const migrations = [
  `
  CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
  CREATE TABLE categories (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    placement TEXT NOT NULL CHECK(placement IN ('main','additional')),
    sort_order INTEGER NOT NULL DEFAULT 0,
    color TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT
  );
  CREATE INDEX categories_order_idx ON categories(placement, sort_order);
  CREATE TABLE expenses (
    id TEXT PRIMARY KEY,
    amount_minor INTEGER NOT NULL CHECK(amount_minor > 0),
    currency TEXT NOT NULL CHECK(length(currency) = 3),
    category_id TEXT NOT NULL REFERENCES categories(id),
    occurred_at TEXT NOT NULL,
    note TEXT CHECK(note IS NULL OR length(note) <= 500),
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
  );
  CREATE INDEX expenses_occurred_idx ON expenses(occurred_at DESC) WHERE deleted_at IS NULL;
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX sessions_expiry_idx ON sessions(expires_at);
  CREATE TABLE sync_operations (
    operation_id TEXT PRIMARY KEY,
    result_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE exchange_rates (
    rate_date TEXT NOT NULL,
    base_currency TEXT NOT NULL,
    quote_currency TEXT NOT NULL,
    rate REAL NOT NULL CHECK(rate > 0),
    fetched_at TEXT NOT NULL,
    PRIMARY KEY(rate_date, base_currency, quote_currency)
  );
  CREATE INDEX exchange_rates_lookup_idx ON exchange_rates(base_currency, quote_currency, rate_date DESC);
  `,
  `
  ALTER TABLE sessions ADD COLUMN pin_fingerprint TEXT;
  CREATE TABLE app_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `
];

// Стартовые категории нового пространства: понятные любому человеку, без личных.
const seeds = [
  ["products", "Продукты", "main", 0, "#7CB98B"],
  ["eating-out", "Кафе и рестораны", "main", 1, "#E9A76F"],
  ["home", "Для дома", "additional", 0, "#79A9D1"],
  ["entertainment", "Развлечения", "additional", 1, "#A493D1"],
  ["subscriptions", "Подписки", "additional", 2, "#8DB8B0"],
  ["other", "Прочее", "additional", 3, "#A8A8A8"]
] as const;

// Стартовые категории доходов. Список у доходов свой, поэтому имена могут совпадать с категориями трат.
const incomeSeeds = [
  ["salary", "Зарплата", 0, "#7CB98B"],
  ["side-job", "Подработка", 1, "#79A9D1"],
  ["cashback", "Кэшбэк и проценты", 2, "#E9A76F"],
  ["gifts", "Подарки", 3, "#A493D1"],
  ["other", "Другое", 4, "#A8A8A8"]
] as const;

const LATEST_SCHEMA_VERSION = 28;

type TableCount = {
  categories: number;
  expenses: number;
  syncOperations: number;
};

function tableExists(db: Database.Database, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

function schemaVersionAtStartup(db: Database.Database): number {
  if (!tableExists(db, "schema_migrations")) return 0;
  const row = db.prepare("SELECT max(version) AS version FROM schema_migrations").get() as { version: number | null };
  return row.version ?? 0;
}

function tableCount(db: Database.Database, table: "categories" | "expenses" | "sync_operations"): number {
  const row = db.prepare(`SELECT count(*) AS count FROM ${table}`).get() as { count: number };
  return row.count;
}

function assertIntegrity(db: Database.Database, expected: TableCount): void {
  const actual = {
    categories: tableCount(db, "categories"),
    expenses: tableCount(db, "expenses"),
    syncOperations: tableCount(db, "sync_operations")
  };
  if (actual.categories !== expected.categories || actual.expenses !== expected.expenses || actual.syncOperations !== expected.syncOperations) {
    throw new Error(`Migration v3 row-count mismatch: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }

  const missingOwners = db.prepare(`SELECT w.id
    FROM workspaces w
    LEFT JOIN memberships m ON m.workspace_id = w.id AND m.user_id = w.owner_user_id
    WHERE m.user_id IS NULL`).all();
  if (missingOwners.length > 0) throw new Error("Migration v3 produced a workspace without its owner membership");

  const foreignKeyErrors = db.pragma("foreign_key_check") as unknown[];
  if (foreignKeyErrors.length > 0) throw new Error(`Migration v3 foreign-key check failed: ${JSON.stringify(foreignKeyErrors)}`);

  const quickCheck = db.pragma("quick_check") as { quick_check: string }[];
  if (quickCheck.length !== 1 || quickCheck[0]?.quick_check !== "ok") {
    throw new Error(`Migration v3 quick check failed: ${JSON.stringify(quickCheck)}`);
  }
}

function migrateToVersion3(
  db: Database.Database,
  wasLegacyInstallation: boolean,
  legacyUserId: string,
  legacyWorkspaceId: string,
  appliedAt: string
): void {
  const expected = {
    categories: tableCount(db, "categories"),
    expenses: tableCount(db, "expenses"),
    syncOperations: tableCount(db, "sync_operations")
  };

  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      recovery_token_hash TEXT UNIQUE,
      recovery_generation INTEGER NOT NULL DEFAULT 0 CHECK(recovery_generation >= 0),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE memberships (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      user_id TEXT NOT NULL REFERENCES users(id),
      joined_at TEXT NOT NULL,
      added_by_user_id TEXT REFERENCES users(id),
      PRIMARY KEY(workspace_id, user_id)
    );
    CREATE INDEX memberships_user_idx ON memberships(user_id, workspace_id);

    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      owner_user_id TEXT NOT NULL REFERENCES users(id),
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(id, owner_user_id),
      FOREIGN KEY(id, owner_user_id) REFERENCES memberships(workspace_id, user_id)
        DEFERRABLE INITIALLY DEFERRED
    );

    CREATE TABLE sessions_new (
      id TEXT PRIMARY KEY,
      token_hash TEXT UNIQUE NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id),
      kind TEXT NOT NULL CHECK(kind IN ('normal','legacy_claim_pending')),
      label TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT
    );
    DROP TABLE sessions;
    ALTER TABLE sessions_new RENAME TO sessions;
    CREATE INDEX sessions_user_idx ON sessions(user_id, created_at);
    CREATE INDEX sessions_expiry_idx ON sessions(expires_at);
    CREATE INDEX sessions_active_idx ON sessions(user_id, last_seen_at) WHERE revoked_at IS NULL;

    CREATE TABLE access_tokens (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('invitation','device_link','recovery_rotation')),
      token_hash TEXT UNIQUE NOT NULL,
      workspace_id TEXT REFERENCES workspaces(id),
      target_user_id TEXT REFERENCES users(id),
      created_by_user_id TEXT REFERENCES users(id),
      created_by_session_id TEXT REFERENCES sessions(id),
      replacement_token_hash TEXT,
      expected_generation INTEGER CHECK(expected_generation IS NULL OR expected_generation >= 0),
      revoke_sessions INTEGER NOT NULL DEFAULT 0 CHECK(revoke_sessions IN (0,1)),
      accept_attempt_hash TEXT,
      accepted_session_id TEXT REFERENCES sessions(id),
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      consumed_at TEXT,
      revoked_at TEXT,
      CHECK(
        (kind = 'invitation'
          AND workspace_id IS NOT NULL AND target_user_id IS NULL
          AND created_by_user_id IS NOT NULL AND created_by_session_id IS NOT NULL
          AND replacement_token_hash IS NULL AND expected_generation IS NULL
          AND revoke_sessions = 0
          AND accept_attempt_hash IS NULL AND accepted_session_id IS NULL)
        OR
        (kind = 'device_link'
          AND workspace_id IS NULL AND target_user_id IS NOT NULL
          AND created_by_user_id IS NOT NULL AND created_by_session_id IS NOT NULL
          AND created_by_user_id = target_user_id
          AND replacement_token_hash IS NULL AND expected_generation IS NULL
          AND revoke_sessions = 0
          AND ((consumed_at IS NULL AND accept_attempt_hash IS NULL AND accepted_session_id IS NULL)
            OR (consumed_at IS NOT NULL AND accept_attempt_hash IS NOT NULL AND accepted_session_id IS NOT NULL)))
        OR
        (kind = 'recovery_rotation'
          AND workspace_id IS NULL AND target_user_id IS NOT NULL
          AND replacement_token_hash IS NOT NULL AND expected_generation IS NOT NULL
          AND accept_attempt_hash IS NULL AND accepted_session_id IS NULL
          AND ((revoke_sessions = 0 AND created_by_user_id IS NOT NULL
              AND created_by_user_id = target_user_id AND created_by_session_id IS NOT NULL)
            OR (revoke_sessions = 1 AND created_by_user_id IS NULL AND created_by_session_id IS NULL)))
      )
    );
    CREATE INDEX access_tokens_kind_idx ON access_tokens(kind);
    CREATE INDEX access_tokens_target_idx ON access_tokens(target_user_id, kind);
    CREATE INDEX access_tokens_workspace_idx ON access_tokens(workspace_id, kind);
    CREATE INDEX access_tokens_expiry_idx ON access_tokens(expires_at);

    CREATE TABLE legacy_claims (
      workspace_id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('open','claimed_pending','closed')),
      attempt_hash TEXT,
      pending_session_id TEXT REFERENCES sessions(id),
      pending_expires_at TEXT,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(workspace_id, owner_user_id) REFERENCES workspaces(id, owner_user_id),
      CHECK(
        (state = 'open' AND attempt_hash IS NULL AND pending_session_id IS NULL AND pending_expires_at IS NULL)
        OR (state = 'claimed_pending' AND attempt_hash IS NOT NULL AND pending_session_id IS NOT NULL AND pending_expires_at IS NOT NULL)
        OR (state = 'closed' AND attempt_hash IS NULL AND pending_session_id IS NULL AND pending_expires_at IS NULL)
      )
    );
    CREATE UNIQUE INDEX legacy_claims_singleton_idx ON legacy_claims((1));

    CREATE TABLE categories_new (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      id TEXT NOT NULL,
      name TEXT NOT NULL COLLATE NOCASE,
      placement TEXT NOT NULL CHECK(placement IN ('main','additional')),
      sort_order INTEGER NOT NULL DEFAULT 0,
      color TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT,
      PRIMARY KEY(workspace_id, id),
      UNIQUE(workspace_id, name COLLATE NOCASE)
    );
    CREATE TABLE expenses_new (
      workspace_id TEXT NOT NULL,
      id TEXT NOT NULL,
      amount_minor INTEGER NOT NULL CHECK(amount_minor > 0),
      currency TEXT NOT NULL CHECK(length(currency) = 3),
      category_id TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      note TEXT CHECK(note IS NULL OR length(note) <= 500),
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      PRIMARY KEY(workspace_id, id),
      FOREIGN KEY(workspace_id, category_id) REFERENCES categories_new(workspace_id, id)
    );
    CREATE TABLE sync_operations_new (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      operation_id TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(workspace_id, operation_id)
    );
  `);

  if (wasLegacyInstallation) {
    db.prepare(`INSERT INTO users
      (id,display_name,recovery_token_hash,recovery_generation,created_at,updated_at)
      VALUES (?, ?, NULL, 0, ?, ?)`).run(legacyUserId, "Владелец", appliedAt, appliedAt);
    db.prepare(`INSERT INTO workspaces
      (id,name,owner_user_id,version,created_at,updated_at) VALUES (?, ?, ?, 1, ?, ?)`)
      .run(legacyWorkspaceId, "Основное", legacyUserId, appliedAt, appliedAt);
    db.prepare(`INSERT INTO memberships
      (workspace_id,user_id,joined_at,added_by_user_id) VALUES (?, ?, ?, NULL)`)
      .run(legacyWorkspaceId, legacyUserId, appliedAt);
    db.prepare(`INSERT INTO legacy_claims
      (workspace_id,owner_user_id,state,attempt_hash,pending_session_id,pending_expires_at,updated_at)
      VALUES (?, ?, 'open', NULL, NULL, NULL, ?)`)
      .run(legacyWorkspaceId, legacyUserId, appliedAt);

    db.prepare(`INSERT INTO categories_new
      (workspace_id,id,name,placement,sort_order,color,version,created_at,updated_at,archived_at)
      SELECT ?,id,name,placement,sort_order,color,version,created_at,updated_at,archived_at FROM categories`)
      .run(legacyWorkspaceId);
    db.prepare(`INSERT INTO expenses_new
      (workspace_id,id,amount_minor,currency,category_id,occurred_at,note,version,created_at,updated_at,deleted_at)
      SELECT ?,id,amount_minor,currency,category_id,occurred_at,note,version,created_at,updated_at,deleted_at FROM expenses`)
      .run(legacyWorkspaceId);
    db.prepare(`INSERT INTO sync_operations_new(workspace_id,operation_id,result_json,created_at)
      SELECT ?,operation_id,result_json,created_at FROM sync_operations`).run(legacyWorkspaceId);
  }

  db.exec(`
    DROP TABLE expenses;
    DROP TABLE sync_operations;
    DROP TABLE categories;
    ALTER TABLE categories_new RENAME TO categories;
    ALTER TABLE expenses_new RENAME TO expenses;
    ALTER TABLE sync_operations_new RENAME TO sync_operations;
    CREATE INDEX categories_order_idx ON categories(workspace_id, placement, sort_order);
    CREATE INDEX categories_archived_idx ON categories(workspace_id, archived_at);
    CREATE INDEX expenses_occurred_idx ON expenses(workspace_id, occurred_at DESC) WHERE deleted_at IS NULL;
    CREATE INDEX expenses_deleted_idx ON expenses(workspace_id, deleted_at);
    CREATE INDEX sync_operations_created_idx ON sync_operations(workspace_id, created_at);
  `);

  assertIntegrity(db, expected);
}

export function seedWorkspaceCategories(db: Database.Database, workspaceId: string): void {
  const insert = db.prepare(`INSERT OR IGNORE INTO categories
    (workspace_id,id,name,placement,sort_order,color,version,created_at,updated_at)
    VALUES (?,?,?,?,?,?,1,?,?)`);
  const now = new Date().toISOString();
  for (const seed of seeds) insert.run(workspaceId, ...seed, now, now);
}

/** Ключ уникальности имени категории дохода: регистр складывается в JS, кириллица тоже. */
export const incomeCategoryNameKey = (name: string) => name.toLowerCase();

export function seedWorkspaceIncomeCategories(db: Database.Database, workspaceId: string, now = new Date().toISOString()): void {
  const insert = db.prepare(`INSERT OR IGNORE INTO income_categories
    (workspace_id,id,name,name_key,sort_order,color,version,created_at,updated_at)
    VALUES (?,?,?,?,?,?,1,?,?)`);
  for (const [id, name, order, color] of incomeSeeds) insert.run(workspaceId, id, name, incomeCategoryNameKey(name), order, color, now, now);
}

// Валюта пространства появилась в схеме 11. Существующим пространствам ставим ту, в которой записывали чаще всего
// (удалённые записи не считаются, при равенстве — валюта более свежей покупки): так подстановка в новом расходе
// не меняется от обновления. Пространство без записей остаётся в динарах.
export function backfillWorkspaceCurrencies(db: Database.Database): void {
  db.prepare(`UPDATE workspaces SET currency = COALESCE((
      SELECT e.currency FROM expenses e WHERE e.workspace_id = workspaces.id AND e.deleted_at IS NULL
      GROUP BY e.currency ORDER BY count(*) DESC, max(e.occurred_at) DESC, e.currency LIMIT 1
    ), 'RSD')`).run();
}

export function openDatabase(path: string): Database.Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");

    const versionAtStartup = schemaVersionAtStartup(db);
    if (versionAtStartup > LATEST_SCHEMA_VERSION) {
      throw new Error(`Database schema version ${versionAtStartup} is newer than supported version ${LATEST_SCHEMA_VERSION}`);
    }
    const wasLegacyInstallation = versionAtStartup === 1 || versionAtStartup === 2;
    const legacyUserId = randomUUID();
    const legacyWorkspaceId = randomUUID();

    const migrate = db.transaction(() => {
      db.exec("CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
      for (let i = 0; i < LATEST_SCHEMA_VERSION; i++) {
        const version = i + 1;
        if (db.prepare("SELECT 1 FROM schema_migrations WHERE version = ?").get(version)) continue;
        const appliedAt = new Date().toISOString();
        if (version <= migrations.length) db.exec(migrations[i]!);
        else if (version === 3) migrateToVersion3(db, wasLegacyInstallation, legacyUserId, legacyWorkspaceId, appliedAt);
        else if (version === 4) db.exec("CREATE UNIQUE INDEX IF NOT EXISTS legacy_claims_singleton_idx ON legacy_claims((1))");
        else if (version === 5) db.prepare(`UPDATE categories
          SET name = 'Кафе и рестораны', version = version + 1, updated_at = ?
          WHERE id = 'eating-out' AND name = 'Eating out' COLLATE NOCASE
            AND NOT EXISTS (
              SELECT 1 FROM categories AS conflicting
              WHERE conflicting.workspace_id = categories.workspace_id
                AND conflicting.id <> categories.id
                AND conflicting.name = 'Кафе и рестораны' COLLATE NOCASE
            )`).run(appliedAt);
        else if (version === 6) db.exec(`
          CREATE TABLE oauth_clients (
            client_id TEXT PRIMARY KEY,
            redirect_uris_json TEXT NOT NULL CHECK(json_valid(redirect_uris_json)),
            client_name TEXT NOT NULL CHECK(length(client_name) BETWEEN 1 AND 100),
            created_at TEXT NOT NULL
          );
          CREATE TABLE oauth_authorization_codes (
            code_hash TEXT PRIMARY KEY,
            client_id TEXT NOT NULL REFERENCES oauth_clients(client_id),
            user_id TEXT NOT NULL REFERENCES users(id),
            redirect_uri TEXT NOT NULL,
            scope TEXT NOT NULL,
            code_challenge TEXT NOT NULL,
            resource TEXT NOT NULL,
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            consumed_at TEXT
          );
          CREATE INDEX oauth_codes_expiry_idx ON oauth_authorization_codes(expires_at);
          CREATE TABLE oauth_tokens (
            access_token_hash TEXT PRIMARY KEY,
            refresh_token_hash TEXT UNIQUE NOT NULL,
            client_id TEXT NOT NULL REFERENCES oauth_clients(client_id),
            user_id TEXT NOT NULL REFERENCES users(id),
            scope TEXT NOT NULL,
            resource TEXT NOT NULL,
            created_at TEXT NOT NULL,
            access_expires_at TEXT NOT NULL,
            refresh_expires_at TEXT NOT NULL,
            revoked_at TEXT
          );
          CREATE INDEX oauth_tokens_user_idx ON oauth_tokens(user_id,created_at);
          CREATE INDEX oauth_tokens_access_expiry_idx ON oauth_tokens(access_expires_at);
          CREATE INDEX oauth_tokens_refresh_expiry_idx ON oauth_tokens(refresh_expires_at);
        `);
        else if (version === 7) db.exec(`
          CREATE TABLE bybit_card_connections (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL UNIQUE REFERENCES workspaces(id) ON DELETE CASCADE,
            connected_by_user_id TEXT NOT NULL REFERENCES users(id),
            credentials_encrypted TEXT NOT NULL,
            region TEXT NOT NULL,
            enabled_at TEXT NOT NULL,
            last_synced_at TEXT,
            status TEXT NOT NULL CHECK(status IN ('active','error')),
            last_error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE INDEX bybit_card_connections_status_idx ON bybit_card_connections(status,last_synced_at);
          CREATE TABLE bybit_card_transactions (
            id TEXT PRIMARY KEY,
            connection_id TEXT NOT NULL REFERENCES bybit_card_connections(id) ON DELETE CASCADE,
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            external_key TEXT NOT NULL,
            txn_id TEXT,
            order_no TEXT,
            side TEXT NOT NULL,
            trade_status TEXT NOT NULL,
            provider_status TEXT NOT NULL,
            amount_minor INTEGER NOT NULL CHECK(amount_minor > 0),
            currency TEXT NOT NULL CHECK(length(currency)=3),
            merchant_name TEXT,
            merchant_country TEXT,
            merchant_city TEXT,
            mcc_code TEXT,
            merchant_category TEXT,
            occurred_at TEXT NOT NULL,
            review_status TEXT NOT NULL CHECK(review_status IN ('pending','classified','ignored')),
            expense_id TEXT,
            raw_json TEXT NOT NULL CHECK(json_valid(raw_json)),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(connection_id,external_key)
          );
          CREATE INDEX bybit_card_transactions_review_idx ON bybit_card_transactions(workspace_id,review_status,occurred_at);
          CREATE INDEX bybit_card_transactions_expense_idx ON bybit_card_transactions(workspace_id,expense_id);
        `);
        else if (version === 8) db.exec(`
          CREATE TABLE tags (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            id TEXT NOT NULL,
            name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 30),
            name_key TEXT NOT NULL,
            version INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY(workspace_id, id),
            UNIQUE(workspace_id, name_key)
          );
          CREATE TABLE expense_tags (
            workspace_id TEXT NOT NULL,
            expense_id TEXT NOT NULL,
            tag_id TEXT NOT NULL,
            PRIMARY KEY(workspace_id, expense_id, tag_id),
            FOREIGN KEY(workspace_id, expense_id) REFERENCES expenses(workspace_id, id) ON DELETE CASCADE,
            FOREIGN KEY(workspace_id, tag_id) REFERENCES tags(workspace_id, id) ON DELETE CASCADE
          );
          CREATE INDEX expense_tags_tag_idx ON expense_tags(workspace_id, tag_id);
        `);
        else if (version === 9) db.exec(`
          ALTER TABLE tags ADD COLUMN color TEXT;
          ALTER TABLE tags ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
          UPDATE tags SET sort_order = (SELECT count(*) FROM tags AS earlier
            WHERE earlier.workspace_id = tags.workspace_id
              AND (earlier.name_key < tags.name_key OR (earlier.name_key = tags.name_key AND earlier.id < tags.id)));
        `);
        else if (version === 10) db.exec(`
          ALTER TABLE expenses ADD COLUMN voided_at TEXT;
          ALTER TABLE expenses ADD COLUMN void_reason TEXT CHECK(void_reason IS NULL OR json_valid(void_reason));
        `);
        else if (version === 11) {
          db.exec("ALTER TABLE workspaces ADD COLUMN currency TEXT NOT NULL DEFAULT 'RSD'");
          backfillWorkspaceCurrencies(db);
        }
        // Одна операция карты может распасться на несколько расходов, поэтому связь ведёт расход,
        // а не колонка `expense_id` операции: возврат и отмена должны находить все части сразу.
        else if (version === 12) db.exec(`
          ALTER TABLE expenses ADD COLUMN source_transaction_id TEXT;
          CREATE INDEX expenses_source_idx ON expenses(workspace_id, source_transaction_id)
            WHERE source_transaction_id IS NOT NULL;
          UPDATE expenses SET source_transaction_id = (
            SELECT t.id FROM bybit_card_transactions t
            WHERE t.workspace_id = expenses.workspace_id AND t.expense_id = expenses.id
          ) WHERE EXISTS (
            SELECT 1 FROM bybit_card_transactions t
            WHERE t.workspace_id = expenses.workspace_id AND t.expense_id = expenses.id
          );
        `);
        /*
         * Разделение платежа: операция распадается на части, и каждая часть — обычная строка очереди
         * со своей суммой и своей категорией. Исходная операция остаётся в состоянии `split`: она уже
         * не ждёт разбора, но хранит настоящую сумму платежа и возвращается на место, если части собрать обратно.
         */
        else if (version === 13) db.exec(`
          CREATE TABLE bybit_card_transactions_new (
            id TEXT PRIMARY KEY,
            connection_id TEXT NOT NULL REFERENCES bybit_card_connections(id) ON DELETE CASCADE,
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            external_key TEXT NOT NULL,
            txn_id TEXT,
            order_no TEXT,
            side TEXT NOT NULL,
            trade_status TEXT NOT NULL,
            provider_status TEXT NOT NULL,
            amount_minor INTEGER NOT NULL CHECK(amount_minor > 0),
            currency TEXT NOT NULL CHECK(length(currency)=3),
            merchant_name TEXT,
            merchant_country TEXT,
            merchant_city TEXT,
            mcc_code TEXT,
            merchant_category TEXT,
            occurred_at TEXT NOT NULL,
            review_status TEXT NOT NULL CHECK(review_status IN ('pending','classified','ignored','split')),
            expense_id TEXT,
            split_of_id TEXT REFERENCES bybit_card_transactions_new(id) ON DELETE CASCADE,
            split_index INTEGER NOT NULL DEFAULT 0 CHECK(split_index >= 0),
            raw_json TEXT NOT NULL CHECK(json_valid(raw_json)),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(connection_id,external_key),
            CHECK((split_of_id IS NULL AND split_index = 0) OR (split_of_id IS NOT NULL AND split_index > 0))
          );
          INSERT INTO bybit_card_transactions_new
            (id,connection_id,workspace_id,external_key,txn_id,order_no,side,trade_status,provider_status,amount_minor,currency,
             merchant_name,merchant_country,merchant_city,mcc_code,merchant_category,occurred_at,review_status,expense_id,
             split_of_id,split_index,raw_json,created_at,updated_at)
            SELECT id,connection_id,workspace_id,external_key,txn_id,order_no,side,trade_status,provider_status,amount_minor,currency,
             merchant_name,merchant_country,merchant_city,mcc_code,merchant_category,occurred_at,review_status,expense_id,
             NULL,0,raw_json,created_at,updated_at FROM bybit_card_transactions;
          DROP TABLE bybit_card_transactions;
          ALTER TABLE bybit_card_transactions_new RENAME TO bybit_card_transactions;
          CREATE INDEX bybit_card_transactions_review_idx ON bybit_card_transactions(workspace_id,review_status,occurred_at);
          CREATE INDEX bybit_card_transactions_expense_idx ON bybit_card_transactions(workspace_id,expense_id);
          CREATE INDEX bybit_card_transactions_split_idx ON bybit_card_transactions(split_of_id,split_index);
        `);
        /*
         * Очередь разбора становится общей для всех карт: к операциям Bybit добавляются строки выписки Т‑Банка,
         * у которых нет подключения. Ключ операции уникален в пределах пространства и источника — у Bybit
         * в пространстве одно подключение, и при переподключении старые строки уходят вместе с ним.
         */
        else if (version === 14) db.exec(`
          CREATE TABLE card_transactions (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            source TEXT NOT NULL CHECK(source IN ('bybit-card','tbank')),
            connection_id TEXT REFERENCES bybit_card_connections(id) ON DELETE CASCADE,
            external_key TEXT NOT NULL,
            txn_id TEXT,
            order_no TEXT,
            side TEXT NOT NULL,
            trade_status TEXT NOT NULL,
            provider_status TEXT NOT NULL,
            amount_minor INTEGER NOT NULL CHECK(amount_minor > 0),
            currency TEXT NOT NULL CHECK(length(currency)=3),
            merchant_name TEXT,
            merchant_country TEXT,
            merchant_city TEXT,
            mcc_code TEXT,
            merchant_category TEXT,
            occurred_at TEXT NOT NULL,
            review_status TEXT NOT NULL CHECK(review_status IN ('pending','classified','ignored','split')),
            expense_id TEXT,
            split_of_id TEXT REFERENCES card_transactions(id) ON DELETE CASCADE,
            split_index INTEGER NOT NULL DEFAULT 0 CHECK(split_index >= 0),
            raw_json TEXT NOT NULL CHECK(json_valid(raw_json)),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(workspace_id,source,external_key),
            CHECK((source = 'bybit-card') = (connection_id IS NOT NULL)),
            CHECK((split_of_id IS NULL AND split_index = 0) OR (split_of_id IS NOT NULL AND split_index > 0))
          );
          INSERT INTO card_transactions
            (id,workspace_id,source,connection_id,external_key,txn_id,order_no,side,trade_status,provider_status,amount_minor,currency,
             merchant_name,merchant_country,merchant_city,mcc_code,merchant_category,occurred_at,review_status,expense_id,
             split_of_id,split_index,raw_json,created_at,updated_at)
            SELECT id,workspace_id,'bybit-card',connection_id,external_key,txn_id,order_no,side,trade_status,provider_status,amount_minor,currency,
             merchant_name,merchant_country,merchant_city,mcc_code,merchant_category,occurred_at,review_status,expense_id,
             split_of_id,split_index,raw_json,created_at,updated_at FROM bybit_card_transactions
            ORDER BY split_of_id IS NOT NULL, rowid;
          DROP TABLE bybit_card_transactions;
          CREATE INDEX card_transactions_review_idx ON card_transactions(workspace_id,review_status,occurred_at);
          CREATE INDEX card_transactions_expense_idx ON card_transactions(workspace_id,expense_id);
          CREATE INDEX card_transactions_split_idx ON card_transactions(split_of_id,split_index);
          CREATE INDEX card_transactions_connection_idx ON card_transactions(connection_id,external_key);
          CREATE INDEX card_transactions_amount_idx ON card_transactions(workspace_id,source,currency,amount_minor,occurred_at);
        `);
        /*
         * Моды: пространство само выбирает, какие интеграции у него есть. Подключённая карта Bybit и загруженные
         * выписки Т‑Банка становятся добавленными модами, чтобы после обновления ничего не пропало.
         * Очередь разбора пересобирается: ключ Bybit, который отключили, больше не уносит её строки — неразобранное
         * ждёт людей, — а источник операции больше не перечислен в схеме, его знает список модов.
         * Ключ, вставленный человеком, который уже вышел из пространства, отключается: так теперь происходит при выходе.
         */
        else if (version === 15) db.exec(`
          CREATE TABLE workspace_mods (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            mod_id TEXT NOT NULL,
            added_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
            added_at TEXT NOT NULL,
            PRIMARY KEY(workspace_id, mod_id)
          );
          INSERT INTO workspace_mods(workspace_id,mod_id,added_by_user_id,added_at)
            SELECT workspace_id,'bybit-card',connected_by_user_id,created_at FROM bybit_card_connections;
          INSERT OR IGNORE INTO workspace_mods(workspace_id,mod_id,added_by_user_id,added_at)
            SELECT workspace_id,'tbank',NULL,min(created_at) FROM card_transactions WHERE source='tbank' GROUP BY workspace_id;
          CREATE TABLE card_transactions_new (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            source TEXT NOT NULL,
            connection_id TEXT REFERENCES bybit_card_connections(id) ON DELETE SET NULL,
            external_key TEXT NOT NULL,
            txn_id TEXT,
            order_no TEXT,
            side TEXT NOT NULL,
            trade_status TEXT NOT NULL,
            provider_status TEXT NOT NULL,
            amount_minor INTEGER NOT NULL CHECK(amount_minor > 0),
            currency TEXT NOT NULL CHECK(length(currency)=3),
            merchant_name TEXT,
            merchant_country TEXT,
            merchant_city TEXT,
            mcc_code TEXT,
            merchant_category TEXT,
            occurred_at TEXT NOT NULL,
            review_status TEXT NOT NULL CHECK(review_status IN ('pending','classified','ignored','split')),
            expense_id TEXT,
            split_of_id TEXT REFERENCES card_transactions_new(id) ON DELETE CASCADE,
            split_index INTEGER NOT NULL DEFAULT 0 CHECK(split_index >= 0),
            raw_json TEXT NOT NULL CHECK(json_valid(raw_json)),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(workspace_id,source,external_key),
            CHECK((split_of_id IS NULL AND split_index = 0) OR (split_of_id IS NOT NULL AND split_index > 0))
          );
          INSERT INTO card_transactions_new
            (id,workspace_id,source,connection_id,external_key,txn_id,order_no,side,trade_status,provider_status,amount_minor,currency,
             merchant_name,merchant_country,merchant_city,mcc_code,merchant_category,occurred_at,review_status,expense_id,
             split_of_id,split_index,raw_json,created_at,updated_at)
            SELECT id,workspace_id,source,connection_id,external_key,txn_id,order_no,side,trade_status,provider_status,amount_minor,currency,
             merchant_name,merchant_country,merchant_city,mcc_code,merchant_category,occurred_at,review_status,expense_id,
             split_of_id,split_index,raw_json,created_at,updated_at FROM card_transactions
            ORDER BY split_of_id IS NOT NULL, rowid;
          DROP TABLE card_transactions;
          ALTER TABLE card_transactions_new RENAME TO card_transactions;
          CREATE INDEX card_transactions_review_idx ON card_transactions(workspace_id,review_status,occurred_at);
          CREATE INDEX card_transactions_expense_idx ON card_transactions(workspace_id,expense_id);
          CREATE INDEX card_transactions_split_idx ON card_transactions(split_of_id,split_index);
          CREATE INDEX card_transactions_connection_idx ON card_transactions(connection_id,external_key);
          CREATE INDEX card_transactions_amount_idx ON card_transactions(workspace_id,source,currency,amount_minor,occurred_at);
          DELETE FROM bybit_card_connections WHERE NOT EXISTS (
            SELECT 1 FROM memberships m
            WHERE m.workspace_id = bybit_card_connections.workspace_id AND m.user_id = bybit_card_connections.connected_by_user_id
          );
        `);
        /*
         * Личные настройки переезжают из памяти телефона в аккаунт (settings.ts). Настройки в пространстве держатся
         * за участие в нём: вышел или удалили — они стираются каскадом. Пересборка memberships в будущей миграции
         * при включённых внешних ключах сотрёт их тоже, поэтому её нужно проводить с переносом этой таблицы.
         */
        else if (version === 16) db.exec(`
          CREATE TABLE user_settings (
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            key TEXT NOT NULL,
            value_json TEXT NOT NULL CHECK(json_valid(value_json)),
            updated_at TEXT NOT NULL,
            PRIMARY KEY(user_id, key)
          );
          CREATE TABLE member_settings (
            workspace_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            key TEXT NOT NULL,
            value_json TEXT NOT NULL CHECK(json_valid(value_json)),
            updated_at TEXT NOT NULL,
            PRIMARY KEY(workspace_id, user_id, key),
            FOREIGN KEY(workspace_id, user_id) REFERENCES memberships(workspace_id, user_id) ON DELETE CASCADE
          );
        `);
        // Значок-эмодзи категории: общий для пространства, как имя и цвет. У существующих категорий его нет.
        else if (version === 17) db.exec("ALTER TABLE categories ADD COLUMN emoji TEXT");
        /*
         * Доходы живут отдельно от трат: своя таблица и свой список категорий. Так ни одна сумма расходов не может
         * случайно захватить зарплату, а «Подарки» бывают и среди трат, и среди доходов. Имя категории дохода
         * уникально внутри её списка: ключ name_key складывает регистр в JS, потому что NOCASE не знает кириллицы.
         * Заодно запись начинает помнить, кто её внёс, — и доход, и расход. У старых расходов автора нет; индекс по
         * автору нужен, чтобы удаление профиля не просматривало все записи всех пространств.
         * Обе таблицы держатся за пространство, как теги и моды: удалённое пространство уносит свои доходы и их
         * категории каскадом. Доход ссылается на категорию составным ключом, поэтому не может взять чужую.
         * Только добавление: memberships и прежние таблицы не перестраиваются. Стартовые категории доходов получает
         * каждое пространство, которое уже есть; новые — при создании (workspaces.ts).
         * Покрытие курсов — какие дни источник уже отдал (rates.ts). У прежних курсов его нет: период, о котором
         * спросят, один раз скачивается заново. Прежний сервер не проверял курс и мог записать строку (`"N/A"`): SQLite
         * кладёт её в REAL как текст, а суммы по такому курсу выходили `null`. Мог записать и бесконечность (`1e999`
         * в ответе): она хранится как REAL, и суммы по ней выходили нулём. Такие курсы, бесконечные и не больше нуля
         * удаляются, день считается по ближайшему годному; новые курсы проверяются при разборе ответа.
         */
        else if (version === 18) {
          db.exec(`
            CREATE TABLE income_categories (
              workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
              id TEXT NOT NULL,
              name TEXT NOT NULL,
              name_key TEXT NOT NULL,
              sort_order INTEGER NOT NULL DEFAULT 0,
              color TEXT,
              emoji TEXT,
              version INTEGER NOT NULL DEFAULT 1,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL,
              archived_at TEXT,
              PRIMARY KEY(workspace_id, id),
              UNIQUE(workspace_id, name_key)
            );
            CREATE INDEX income_categories_order_idx ON income_categories(workspace_id, sort_order);
            CREATE TABLE incomes (
              workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
              id TEXT NOT NULL,
              amount_minor INTEGER NOT NULL CHECK(amount_minor > 0),
              currency TEXT NOT NULL CHECK(length(currency) = 3),
              category_id TEXT NOT NULL,
              occurred_at TEXT NOT NULL,
              note TEXT CHECK(note IS NULL OR length(note) <= 500),
              created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
              version INTEGER NOT NULL DEFAULT 1,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL,
              deleted_at TEXT,
              PRIMARY KEY(workspace_id, id),
              FOREIGN KEY(workspace_id, category_id) REFERENCES income_categories(workspace_id, id)
            );
            CREATE INDEX incomes_occurred_idx ON incomes(workspace_id, occurred_at DESC) WHERE deleted_at IS NULL;
            CREATE INDEX incomes_author_idx ON incomes(created_by_user_id);
            ALTER TABLE expenses ADD COLUMN created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL;
            CREATE INDEX expenses_author_idx ON expenses(created_by_user_id);
            CREATE TABLE exchange_rate_coverage (
              from_date TEXT PRIMARY KEY,
              to_date TEXT NOT NULL CHECK(to_date >= from_date)
            );
            DELETE FROM exchange_rates WHERE typeof(rate) NOT IN ('integer', 'real') OR rate <= 0 OR rate > 1.7976931348623157e308;
          `);
          for (const workspaceId of db.prepare("SELECT id FROM workspaces").pluck().all() as string[]) {
            seedWorkspaceIncomeCategories(db, workspaceId, appliedAt);
          }
        }
        /*
         * Места «Денег»: карты, наличные, кошельки, брокер. У места одна валюта и одна сумма на день — повторное
         * обновление за день заменяет строку. Удаление места — архив (archived_at), суммы остаются для истории.
         * kind переключает этап акций ('shares'); scale — число знаков после запятой у amount_minor (у фиата — как у
         * расходов этой валюты). Автор места при удалении осиротевшего пользователя обнуляется, место остаётся.
         * create_request — отпечаток запроса, которым место создано: повтор того же POST узнаётся по нему, а не по
         * сегодняшней дате и суммам, которые с тех пор могли поменяться.
         */
        else if (version === 19) db.exec(`
          CREATE TABLE places (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            id TEXT NOT NULL,
            name TEXT NOT NULL,
            currency TEXT NOT NULL,
            kind TEXT NOT NULL DEFAULT 'sum',
            sort_order INTEGER NOT NULL DEFAULT 0,
            version INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
            archived_at TEXT,
            create_request TEXT NOT NULL,
            PRIMARY KEY(workspace_id, id)
          );
          CREATE TABLE place_amounts (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            place_id TEXT NOT NULL,
            day TEXT NOT NULL,
            amount_minor INTEGER NOT NULL CHECK(amount_minor >= 0),
            scale INTEGER NOT NULL CHECK(scale >= 0),
            PRIMARY KEY(workspace_id, place_id, day),
            FOREIGN KEY(workspace_id, place_id) REFERENCES places(workspace_id, id) ON DELETE CASCADE
          );
        `);
        else if (version === 20) db.exec(`
          CREATE TABLE place_positions (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            id TEXT NOT NULL,
            place_id TEXT NOT NULL,
            name TEXT NOT NULL,
            currency TEXT NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            version INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            created_day TEXT NOT NULL,
            archived_at TEXT,
            archived_day TEXT,
            create_request TEXT NOT NULL,
            PRIMARY KEY(workspace_id, id),
            FOREIGN KEY(workspace_id, place_id) REFERENCES places(workspace_id, id) ON DELETE CASCADE
          );
          CREATE INDEX place_positions_place_idx ON place_positions(workspace_id, place_id, sort_order);
          CREATE TABLE position_days (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            position_id TEXT NOT NULL,
            day TEXT NOT NULL,
            shares_e6 INTEGER NOT NULL CHECK(shares_e6 >= 0),
            price_e4 INTEGER NOT NULL CHECK(price_e4 >= 0),
            PRIMARY KEY(workspace_id, position_id, day),
            FOREIGN KEY(workspace_id, position_id) REFERENCES place_positions(workspace_id, id) ON DELETE CASCADE
          );
        `);
        else if (version === 21) db.exec(`
          CREATE TABLE goal_plans (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            from_month TEXT NOT NULL,
            amount_minor INTEGER CHECK(amount_minor > 0),
            currency TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            updated_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
            PRIMARY KEY(workspace_id, from_month)
          );
        `);
        else if (version === 22) db.exec(`
          CREATE TABLE goal_months (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            month TEXT NOT NULL,
            amount_minor INTEGER NOT NULL CHECK(amount_minor > 0),
            currency TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            updated_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
            PRIMARY KEY(workspace_id, month)
          );
        `);
        else if (version === 23) db.exec(`
          ALTER TABLE categories ADD COLUMN obligatory INTEGER NOT NULL DEFAULT 0 CHECK(obligatory IN (0,1));
        `);
        else if (version === 24) db.exec(`
          ALTER TABLE place_positions ADD COLUMN moex_secid TEXT;
          ALTER TABLE place_positions ADD COLUMN moex_board TEXT;
          ALTER TABLE place_positions ADD COLUMN moex_lost INTEGER CHECK(moex_lost IN (0,1));
          ALTER TABLE position_days ADD COLUMN price_currency TEXT;
          UPDATE position_days SET price_currency=(
            SELECT p.currency FROM place_positions p
            WHERE p.workspace_id=position_days.workspace_id AND p.id=position_days.position_id
          );
          ALTER TABLE position_days ADD COLUMN moex_price_day TEXT;
          ALTER TABLE position_days ADD COLUMN moex_closed INTEGER CHECK(moex_closed IN (0,1));
        `);
        else if (version === 25) {
          // Одно согласие переживает ротацию пары. Старые токены не помнят выбранный redirect_uri.
          db.exec(`
            ALTER TABLE oauth_tokens ADD COLUMN connection_id TEXT;
            ALTER TABLE oauth_tokens ADD COLUMN redirect_host TEXT;
            UPDATE oauth_tokens SET connection_id=lower(hex(randomblob(16)));
            CREATE UNIQUE INDEX oauth_live_connection_idx ON oauth_tokens(connection_id) WHERE revoked_at IS NULL;
          `);
          const clients = db.prepare("SELECT client_id, redirect_uris_json FROM oauth_clients WHERE client_id IN (SELECT client_id FROM oauth_tokens)")
            .all() as { client_id: string; redirect_uris_json: string }[];
          const backfill = db.prepare("UPDATE oauth_tokens SET redirect_host=? WHERE client_id=?");
          for (const client of clients) {
            const hosts = new Set((JSON.parse(client.redirect_uris_json) as string[]).map((uri) => new URL(uri).hostname));
            if (hosts.size === 1) backfill.run([...hosts][0], client.client_id);
          }
        }
        else if (version === 26) db.exec(`
          ALTER TABLE oauth_authorization_codes ADD COLUMN workspace_grants_json TEXT
            CHECK(workspace_grants_json IS NULL OR (json_valid(workspace_grants_json) AND json_type(workspace_grants_json)='array'));
          ALTER TABLE oauth_tokens ADD COLUMN workspace_grants_json TEXT
            CHECK(workspace_grants_json IS NULL OR (json_valid(workspace_grants_json) AND json_type(workspace_grants_json)='array'));
        `);
        else if (version === 27) {
          // У займа нет ссылки на обычную категорию. Переносим связи тегов до удаления старой
          // таблицы, иначе ON DELETE CASCADE сотрёт их даже внутри транзакции.
          for (const table of ["expenses", "incomes"]) {
            const expense = table === "expenses";
            const columns = "workspace_id,id,amount_minor,currency,category_id,occurred_at,note,version,created_at,updated_at,deleted_at,created_by_user_id"
              + (expense ? ",voided_at,void_reason,source_transaction_id" : "");
            db.exec(`
              CREATE TABLE ${table}_new (
                workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
                id TEXT NOT NULL,
                amount_minor INTEGER NOT NULL CHECK(amount_minor > 0),
                currency TEXT NOT NULL CHECK(length(currency) = 3),
                category_id TEXT,
                occurred_at TEXT NOT NULL,
                note TEXT CHECK(note IS NULL OR length(note) <= 500),
                version INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                deleted_at TEXT,
                created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
                ${expense ? "voided_at TEXT, void_reason TEXT CHECK(void_reason IS NULL OR json_valid(void_reason)), source_transaction_id TEXT," : ""}
                returned_on TEXT CHECK(returned_on IS NULL OR (category_id IS NULL AND length(returned_on) = 10)),
                PRIMARY KEY(workspace_id,id),
                FOREIGN KEY(workspace_id,category_id) REFERENCES ${expense ? "categories" : "income_categories"}(workspace_id,id)
              );
              INSERT INTO ${table}_new (${columns}) SELECT ${columns} FROM ${table};
            `);
            if (expense) db.exec(`
              CREATE TABLE expense_tags_new (
                workspace_id TEXT NOT NULL,
                expense_id TEXT NOT NULL,
                tag_id TEXT NOT NULL,
                PRIMARY KEY(workspace_id,expense_id,tag_id),
                FOREIGN KEY(workspace_id,expense_id) REFERENCES expenses_new(workspace_id,id) ON DELETE CASCADE,
                FOREIGN KEY(workspace_id,tag_id) REFERENCES tags(workspace_id,id) ON DELETE CASCADE
              );
              INSERT INTO expense_tags_new SELECT workspace_id,expense_id,tag_id FROM expense_tags;
              DROP TABLE expense_tags;
              ALTER TABLE expense_tags_new RENAME TO expense_tags;
              CREATE INDEX expense_tags_tag_idx ON expense_tags(workspace_id,tag_id);
            `);
            db.exec(`
              DROP TABLE ${table};
              ALTER TABLE ${table}_new RENAME TO ${table};
              CREATE INDEX ${table}_occurred_idx ON ${table}(workspace_id, occurred_at DESC) WHERE deleted_at IS NULL;
              CREATE INDEX ${table}_author_idx ON ${table}(created_by_user_id);
              CREATE INDEX ${table}_loans_idx ON ${table}(workspace_id,occurred_at DESC) WHERE category_id IS NULL AND deleted_at IS NULL;
            `);
          }
          db.exec(`
            CREATE INDEX expenses_deleted_idx ON expenses(workspace_id,deleted_at);
            CREATE INDEX expenses_source_idx ON expenses(workspace_id,source_transaction_id) WHERE source_transaction_id IS NOT NULL;
          `);
        }
        else if (version === 28) db.exec(`
          -- Мод «ИИ»: провайдеры пространства по порядку и уже полученные ответы о продавцах.
          CREATE TABLE ai_providers (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            id TEXT NOT NULL,
            position INTEGER NOT NULL,
            kind TEXT NOT NULL CHECK(kind IN ('claude','openai','deepseek','custom')),
            format TEXT NOT NULL CHECK(format IN ('anthropic','openai')),
            base_url TEXT NOT NULL,
            model TEXT NOT NULL,
            key_encrypted TEXT NOT NULL,
            connected_by_user_id TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
            problem TEXT CHECK(problem IN ('no-money','bad-key','broken')),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY(workspace_id,id)
          );
          CREATE TABLE ai_lookups (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            merchant_key TEXT NOT NULL,
            answer_json TEXT NOT NULL CHECK(json_valid(answer_json)),
            provider_kind TEXT NOT NULL,
            model TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY(workspace_id,merchant_key)
          );
        `);
        db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(version, appliedAt);
      }
    });
    migrate();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function startBackupHeartbeat(db: Database.Database): () => void {
  const write = () => db.prepare(`INSERT INTO app_meta(key,value) VALUES ('backup_heartbeat',?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(new Date().toISOString());
  write();
  const timer = setInterval(write, 6 * 60 * 60 * 1000);
  timer.unref();
  return () => clearInterval(timer);
}
