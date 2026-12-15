import type { Database } from "better-sqlite3";
import type { WorkspaceSummary } from "./types.js";

export const HISTORY_SCOPE = "history:read";
export const READ_SCOPE = "moapp:read";
export const WRITE_SCOPE = "moapp:write";

// Только SQL NULL означает старое согласие на все пространства. Дату вступления
// запоминаем, чтобы новое приглашение после выхода не восстановило прежний доступ.
export type WorkspaceGrant = ReadonlyMap<string, string> | null;

export function encodeWorkspaceGrant(workspaces: WorkspaceSummary[]): string {
  return JSON.stringify(workspaces.map(({ id, joinedAt }) => [id, joinedAt]));
}

export function parseWorkspaceGrant(json: string | null): WorkspaceGrant {
  return json === null ? null : new Map<string, string>(JSON.parse(json));
}

export function allowsWorkspace(grant: WorkspaceGrant, workspace: WorkspaceSummary): boolean {
  return grant === null || grant.get(workspace.id) === workspace.joinedAt;
}

export function listOAuthConnections(db: Database, userId: string, workspaces: WorkspaceSummary[]) {
  const rows = db.prepare(`SELECT t.connection_id id, c.client_name name, t.redirect_host domain, t.scope, t.workspace_grants_json
    FROM oauth_tokens t JOIN oauth_clients c ON c.client_id=t.client_id
    WHERE t.user_id=? AND t.revoked_at IS NULL AND t.refresh_expires_at>?
    ORDER BY c.client_name, t.redirect_host, t.connection_id`)
    .all(userId, new Date().toISOString()) as {
      id: string; name: string; domain: string | null; scope: string; workspace_grants_json: string | null;
    }[];
  return rows.map(({ scope, workspace_grants_json, ...client }) => {
    const grant = parseWorkspaceGrant(workspace_grants_json);
    const workspaceNames = workspaces.filter((workspace) => allowsWorkspace(grant, workspace)).map(({ name }) => name);
    return { ...client, canWrite: scope.split(/\s+/).includes(WRITE_SCOPE), workspaceNames };
  });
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
