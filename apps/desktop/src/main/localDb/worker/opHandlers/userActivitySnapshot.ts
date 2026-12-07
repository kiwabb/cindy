import type Database from 'better-sqlite3';
import type { UserActivitySnapshot } from '../../client/tx/types.js';

/** One SQLite statement captures both session boundaries and committed user rows. */
export function readUserActivitySnapshot(db: Database.Database, sessionId: string): UserActivitySnapshot | null {
  return (db.prepare(`SELECT s.id AS sessionId, s.user_send_at AS userSendAt, s.cleared_at AS clearedAt,
    u.userMessageCount, u.latestUserRowid, u.latestUserCreatedAt FROM sessions s
    CROSS JOIN (SELECT count(*) AS userMessageCount, max(rowid) AS latestUserRowid,
      max(created_at) AS latestUserCreatedAt FROM messages
      WHERE session_id = ? AND role = 'user'
      AND COALESCE(json_extract(CASE WHEN json_valid(agent_meta) THEN agent_meta END, '$.origin.kind'), '') != 'scheduler') u
    WHERE s.id = ?`).get(sessionId, sessionId) as UserActivitySnapshot | undefined) ?? null;
}

export function assertUserActivitySnapshot(db: Database.Database, sessionId: string, expected: UserActivitySnapshot): void {
  const current = readUserActivitySnapshot(db, sessionId);
  if (!current || expected.sessionId !== sessionId || current.userSendAt !== expected.userSendAt ||
      current.clearedAt !== expected.clearedAt || current.userMessageCount !== expected.userMessageCount ||
      current.latestUserRowid !== expected.latestUserRowid ||
      current.latestUserCreatedAt !== expected.latestUserCreatedAt) {
    throw new Error('COMPANION_USER_ACTIVITY_CHANGED');
  }
}
