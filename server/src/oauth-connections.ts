import type { Database } from "better-sqlite3";

export const HISTORY_SCOPE = "history:read";
export const READ_SCOPE = "moapp:read";
export const WRITE_SCOPE = "moapp:write";

export function listOAuthConnections(db: Database, userId: string) {
  const rows = db.prepare(`SELECT t.connection_id id, c.client_name name, t.redirect_host domain, t.scope
    FROM oauth_tokens t JOIN oauth_clients c ON c.client_id=t.client_id
    WHERE t.user_id=? AND t.revoked_at IS NULL AND t.refresh_expires_at>?
    ORDER BY c.client_name, t.redirect_host, t.connection_id`)
    .all(userId, new Date().toISOString()) as { id: string; name: string; domain: string | null; scope: string }[];
  return rows.map(({ scope, ...client }) => ({ ...client, canWrite: scope.split(/\s+/).includes(WRITE_SCOPE) }));
}

export function disconnectOAuth(db: Database, userId: string, connectionId: string) {
  return db.prepare("UPDATE oauth_tokens SET revoked_at=? WHERE user_id=? AND connection_id=? AND revoked_at IS NULL")
    .run(new Date().toISOString(), userId, connectionId).changes > 0;
}

export function revokeUserOAuth(db: Database, userId: string, now: string) {
  db.prepare("UPDATE oauth_tokens SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL").run(now, userId);
  // Старый код согласия тоже не должен превращаться в новую пару после восстановления.
  db.prepare("DELETE FROM oauth_authorization_codes WHERE user_id=? AND consumed_at IS NULL").run(userId);
}
