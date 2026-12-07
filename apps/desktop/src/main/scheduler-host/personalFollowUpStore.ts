import type Database from 'better-sqlite3';
import type { ListFilter, Schedule, ScheduleRun } from '@cindy/maker-scheduler';

/** The caller opens a dedicated private database and enforces its owner/session generation. */
type Sqlite = Database.Database;
export interface PersonalFollowUpSchedule {
  botId: string;
  schedule: Schedule;
}
export interface PersonalFollowUpRun {
  botId: string;
  run: ScheduleRun;
}

type ScheduleRow = { bot_id: string; data: string };
type RunRow = { bot_id: string; data: string };

function scheduleFromRow(row: ScheduleRow): PersonalFollowUpSchedule {
  return { botId: row.bot_id, schedule: JSON.parse(row.data) as Schedule };
}
function runFromRow(row: RunRow): PersonalFollowUpRun {
  return { botId: row.bot_id, run: JSON.parse(row.data) as ScheduleRun };
}
function assertFollowUp(schedule: Schedule): void {
  if (schedule.source === 'bot' || !Number.isSafeInteger(schedule.companionFollowUpAt)) {
    throw new Error('Only companion follow-up schedules may be stored here');
  }
}

/**
 * Durable data for all companions of exactly one host-authorized owner.
 * No method accesses the shared database. Session links, accepted input and
 * costs require host-side shared-database reconciliation; none is implied here.
 * SQLite calls are synchronous so this class can run in the database worker.
 */
export class PersonalFollowUpStore {
  constructor(private readonly db: Sqlite, private readonly ownerId: string) {
    if (!ownerId) throw new Error('Missing owner scope');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');
    db.transaction(() => {
      db.exec(`CREATE TABLE IF NOT EXISTS personal_follow_up_meta (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), owner_id TEXT NOT NULL, version INTEGER NOT NULL
      );`);
      const meta = db.prepare('SELECT owner_id, version FROM personal_follow_up_meta WHERE singleton = 1').get() as
        { owner_id: string; version: number } | undefined;
      if (meta && (meta.owner_id !== ownerId || meta.version !== 1)) throw new Error('Private follow-up database owner or version mismatch');
      if (!meta) db.prepare('INSERT INTO personal_follow_up_meta VALUES (1, ?, 1)').run(ownerId);
      db.exec(`
        CREATE TABLE IF NOT EXISTS personal_follow_up_schedules (
          id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS personal_follow_up_schedules_bot ON personal_follow_up_schedules(bot_id);
        CREATE TABLE IF NOT EXISTS personal_follow_up_runs (
          id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL REFERENCES personal_follow_up_schedules(id) ON DELETE CASCADE,
          data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS personal_follow_up_runs_schedule ON personal_follow_up_runs(schedule_id);
        CREATE INDEX IF NOT EXISTS personal_follow_up_runs_status_heartbeat
          ON personal_follow_up_runs(json_extract(data, '$.status'), json_extract(data, '$.heartbeatAt'));
        CREATE INDEX IF NOT EXISTS personal_follow_up_runs_status_fired
          ON personal_follow_up_runs(json_extract(data, '$.status'), json_extract(data, '$.firedAt') DESC, id DESC);
        CREATE INDEX IF NOT EXISTS personal_follow_up_runs_schedule_fired
          ON personal_follow_up_runs(schedule_id, json_extract(data, '$.firedAt') DESC, id DESC);
        CREATE INDEX IF NOT EXISTS personal_follow_up_runs_session_fired
          ON personal_follow_up_runs(json_extract(data, '$.sessionId'), json_extract(data, '$.firedAt') DESC, id DESC)
          WHERE json_extract(data, '$.sessionId') IS NOT NULL;
        CREATE INDEX IF NOT EXISTS personal_follow_up_runs_unread
          ON personal_follow_up_runs(json_extract(data, '$.firedAt') DESC, id DESC)
          WHERE json_extract(data, '$.readAt') IS NULL
          AND json_extract(data, '$.status') IN ('success', 'failed', 'aborted', 'interrupted');
      `);
    }).immediate();
  }

  /** A stale owner fence must be checked by the host before and after each RPC. */
  getOwnerId(): string { return this.ownerId; }

  listSchedules(filter?: ListFilter): PersonalFollowUpSchedule[] {
    const rows = this.db.prepare(`SELECT bot_id, data FROM personal_follow_up_schedules
      WHERE (? IS NULL OR json_extract(data, '$.status') = ?) ORDER BY id`)
      .all(filter?.status ?? null, filter?.status ?? null) as ScheduleRow[];
    return rows.map(scheduleFromRow);
  }

  listSchedulesByIds(ids: readonly string[]): PersonalFollowUpSchedule[] {
    const rows: PersonalFollowUpSchedule[] = [];
    const query = this.db.prepare(`SELECT bot_id, data FROM personal_follow_up_schedules
      WHERE id IN (SELECT value FROM json_each(?))`);
    for (let i = 0; i < ids.length; i += 500) {
      const batch = query.all(JSON.stringify(ids.slice(i, i + 500))) as ScheduleRow[];
      rows.push(...batch.map(scheduleFromRow));
    }
    return rows;
  }

  getSchedule(id: string): PersonalFollowUpSchedule | null {
    const row = this.db.prepare('SELECT bot_id, data FROM personal_follow_up_schedules WHERE id = ?').get(id) as ScheduleRow | undefined;
    return row ? scheduleFromRow(row) : null;
  }

  insertSchedule(botId: string, schedule: Schedule): PersonalFollowUpSchedule {
    if (!botId) throw new Error('Missing companion scope');
    assertFollowUp(schedule);
    const data = JSON.stringify(schedule);
    this.db.prepare('INSERT INTO personal_follow_up_schedules (id, bot_id, data) VALUES (?, ?, ?)').run(schedule.id, botId, data);
    return { botId, schedule: JSON.parse(data) as Schedule };
  }

  updateSchedule(id: string, patch: Partial<Schedule>, expected?: Schedule): PersonalFollowUpSchedule | null {
    return this.db.transaction(() => {
      const row = this.getSchedule(id);
      if (!row) return null;
      const current = row.schedule;
      if (expected && (['lastFiredAt', 'nextFireAt', 'status', 'recurring', 'manual', 'cronExpr', 'timezone', 'intervalMs', 'expireAt'] as const)
        .some(key => (current[key] ?? null) !== (expected[key] ?? null))) return null;
      if ((patch.id !== undefined && patch.id !== id) ||
          (Object.prototype.hasOwnProperty.call(patch, 'companionFollowUpAt') && patch.companionFollowUpAt !== current.companionFollowUpAt)) {
        throw new Error('Cannot change follow-up identity');
      }
      const next = { ...current, ...patch };
      if (patch.lastFinishedAt !== undefined && current.lastFinishedAt !== undefined) {
        next.lastFinishedAt = Math.max(current.lastFinishedAt, patch.lastFinishedAt);
      }
      assertFollowUp(next);
      const data = JSON.stringify(next);
      this.db.prepare('UPDATE personal_follow_up_schedules SET data = ? WHERE id = ?').run(data, id);
      return { botId: row.botId, schedule: JSON.parse(data) as Schedule };
    }).immediate();
  }

  deleteSchedule(id: string): boolean {
    return this.db.prepare('DELETE FROM personal_follow_up_schedules WHERE id = ?').run(id).changes !== 0;
  }

  /** Single-statement compare-and-swap. The scheduler checks due/expiry on its clock. */
  claimDueFire(id: string, expectedNextFireAt: number): PersonalFollowUpSchedule | null {
    const row = this.db.prepare(`UPDATE personal_follow_up_schedules SET data = json_remove(data, '$.nextFireAt')
      WHERE id = ? AND json_extract(data, '$.status') = 'active' AND json_extract(data, '$.nextFireAt') = ?
      RETURNING bot_id, data`).get(id, expectedNextFireAt) as ScheduleRow | undefined;
    return row ? scheduleFromRow(row) : null;
  }

  insertRun(run: ScheduleRun): PersonalFollowUpRun {
    return this.db.transaction(() => {
      const schedule = this.getSchedule(run.scheduleId);
      if (!schedule) throw new Error('Private follow-up schedule not found');
      const data = JSON.stringify(run);
      this.db.prepare('INSERT INTO personal_follow_up_runs (id, schedule_id, data) VALUES (?, ?, ?)').run(run.id, run.scheduleId, data);
      return { botId: schedule.botId, run: JSON.parse(data) as ScheduleRun };
    }).immediate();
  }

  getRun(id: string): PersonalFollowUpRun | null {
    const row = this.db.prepare(`SELECT s.bot_id, r.data FROM personal_follow_up_runs r
      JOIN personal_follow_up_schedules s ON s.id = r.schedule_id WHERE r.id = ?`).get(id) as RunRow | undefined;
    return row ? runFromRow(row) : null;
  }

  updateRun(id: string, patch: Partial<ScheduleRun>): PersonalFollowUpRun | null {
    return this.db.transaction(() => {
      const row = this.getRun(id);
      if (!row) return null;
      if ((patch.id !== undefined && patch.id !== id) ||
          (patch.scheduleId !== undefined && patch.scheduleId !== row.run.scheduleId)) throw new Error('Cannot change run identity');
      const data = JSON.stringify({ ...row.run, ...patch });
      this.db.prepare('UPDATE personal_follow_up_runs SET data = ? WHERE id = ?').run(data, id);
      return { botId: row.botId, run: JSON.parse(data) as ScheduleRun };
    }).immediate();
  }

  listRuns(scheduleId: string, limit?: number): PersonalFollowUpRun[] {
    const cap = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 50;
    const rows = this.db.prepare(`SELECT s.bot_id, r.data FROM personal_follow_up_runs r
      JOIN personal_follow_up_schedules s ON s.id = r.schedule_id WHERE r.schedule_id = ?
      ORDER BY json_extract(r.data, '$.firedAt') DESC, r.id DESC LIMIT ?`).all(scheduleId, cap) as RunRow[];
    return rows.map(runFromRow);
  }

  listScheduleRuns(scheduleId: string): PersonalFollowUpRun[] {
    const rows = this.db.prepare(`SELECT s.bot_id, r.data FROM personal_follow_up_runs r
      JOIN personal_follow_up_schedules s ON s.id = r.schedule_id WHERE r.schedule_id = ?
      ORDER BY json_extract(r.data, '$.firedAt') DESC, r.id DESC`).all(scheduleId) as RunRow[];
    return rows.map(runFromRow);
  }

  listAllRuns(): PersonalFollowUpRun[] {
    const rows = this.db.prepare(`SELECT s.bot_id, r.data FROM personal_follow_up_runs r
      JOIN personal_follow_up_schedules s ON s.id = r.schedule_id
      ORDER BY json_extract(r.data, '$.firedAt') DESC, r.id DESC`).all() as RunRow[];
    return rows.map(runFromRow);
  }

  listReconcileCandidates(scheduleIds?: readonly string[]): PersonalFollowUpRun[] {
    if (scheduleIds && scheduleIds.length === 0) return [];
    const rows = this.db.prepare(`SELECT s.bot_id, r.data FROM personal_follow_up_runs r
      JOIN personal_follow_up_schedules s ON s.id = r.schedule_id
      WHERE json_extract(r.data, '$.status') IN ('failed', 'interrupted', 'aborted')
      AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(?) WHERE value = r.schedule_id))`)
      .all(scheduleIds ? JSON.stringify(scheduleIds) : null, scheduleIds ? JSON.stringify(scheduleIds) : null) as RunRow[];
    return rows.map(runFromRow);
  }

  /** Return the bounded private candidates required for the host's global sidebar merge. */
  listSidebarCandidates(): PersonalFollowUpRun[] {
    const rows = this.db.prepare(`WITH
      latest AS (
        SELECT id, row_number() OVER (
          PARTITION BY json_extract(data, '$.sessionId')
          ORDER BY json_extract(data, '$.firedAt') DESC, id DESC
        ) AS rank FROM personal_follow_up_runs
        WHERE json_extract(data, '$.sessionId') IS NOT NULL
      ),
      failures AS (
        SELECT f.id, row_number() OVER (
          PARTITION BY json_extract(f.data, '$.sessionId')
          ORDER BY json_extract(f.data, '$.firedAt') DESC, f.id DESC
        ) AS rank FROM personal_follow_up_runs f
        WHERE json_extract(f.data, '$.sessionId') IS NOT NULL
          AND json_extract(f.data, '$.status') IN ('failed', 'interrupted')
          AND NOT EXISTS (
            SELECT 1 FROM personal_follow_up_runs recovered
            WHERE recovered.schedule_id = f.schedule_id AND json_extract(recovered.data, '$.status') = 'success'
              AND (json_extract(recovered.data, '$.firedAt') > json_extract(f.data, '$.firedAt')
                OR (json_extract(recovered.data, '$.firedAt') = json_extract(f.data, '$.firedAt') AND recovered.id > f.id))
          )
      ),
      unread AS (
        SELECT id FROM personal_follow_up_runs WHERE json_extract(data, '$.readAt') IS NULL
          AND json_extract(data, '$.status') IN ('success', 'failed', 'aborted', 'interrupted')
          ORDER BY json_extract(data, '$.firedAt') DESC, id DESC LIMIT 200
      )
      SELECT s.bot_id, r.data, EXISTS (
        SELECT 1 FROM personal_follow_up_runs recovered
        WHERE recovered.schedule_id = r.schedule_id AND json_extract(recovered.data, '$.status') = 'success'
          AND (json_extract(recovered.data, '$.firedAt') > json_extract(r.data, '$.firedAt')
            OR (json_extract(recovered.data, '$.firedAt') = json_extract(r.data, '$.firedAt') AND recovered.id > r.id))
      ) AS recovered FROM personal_follow_up_runs r
      JOIN personal_follow_up_schedules s ON s.id = r.schedule_id
      WHERE r.id IN (
        SELECT id FROM latest WHERE rank = 1 UNION SELECT id FROM failures WHERE rank = 1
        UNION SELECT id FROM unread UNION SELECT id FROM personal_follow_up_runs WHERE json_extract(data, '$.status') = 'running'
      )`).all() as Array<RunRow & { recovered: number }>;
    return rows.map(row => {
      const value = runFromRow(row);
      if (value.run.status === 'failed' || value.run.status === 'interrupted') {
        value.run.failureRecovered = Boolean(row.recovered);
      }
      return value;
    });
  }

  /** Only a host-verified committed message may be used as publication evidence. */
  reconcilePublishedRun(runId: string, sessionId: string, finishedAt: number): boolean {
    return this.db.prepare(`UPDATE personal_follow_up_runs
      SET data = json_set(json_remove(data, '$.errorMsg'), '$.status', 'success', '$.sessionId', ?, '$.finishedAt', ?)
      WHERE id = ? AND json_extract(data, '$.status') IN ('interrupted', 'failed', 'aborted')`)
      .run(sessionId, finishedAt, runId).changes !== 0;
  }

  getUnreadRunCount(): number {
    const row = this.db.prepare(`SELECT count(*) AS count FROM personal_follow_up_runs
      WHERE json_extract(data, '$.readAt') IS NULL
      AND json_extract(data, '$.status') IN ('success', 'failed', 'aborted', 'interrupted')`).get() as { count: number };
    return row.count;
  }

  markRunRead(id: string): string | null {
    const row = this.db.prepare(`UPDATE personal_follow_up_runs SET data = json_set(data, '$.readAt', ?)
      WHERE id = ? AND json_extract(data, '$.readAt') IS NULL
      AND json_extract(data, '$.status') IN ('success', 'failed', 'aborted', 'interrupted')
      RETURNING schedule_id`).get(Date.now(), id) as { schedule_id: string } | undefined;
    return row?.schedule_id ?? null;
  }

  markAllUnreadRuns(): number {
    return this.db.prepare(`UPDATE personal_follow_up_runs SET data = json_set(data, '$.readAt', ?)
      WHERE json_extract(data, '$.readAt') IS NULL
      AND json_extract(data, '$.status') IN ('success', 'failed', 'aborted', 'interrupted')`).run(Date.now()).changes;
  }

  markAllRunsRead(scheduleId: string): number {
    return this.db.prepare(`UPDATE personal_follow_up_runs SET data = json_set(data, '$.readAt', ?)
      WHERE schedule_id = ? AND json_extract(data, '$.readAt') IS NULL
      AND json_extract(data, '$.status') IN ('success', 'failed', 'aborted', 'interrupted')`).run(Date.now(), scheduleId).changes;
  }

  deleteRun(id: string): PersonalFollowUpRun | null {
    return this.db.transaction(() => {
      const row = this.getRun(id);
      if (!row) return null;
      this.db.prepare('DELETE FROM personal_follow_up_runs WHERE id = ?').run(id);
      return row;
    }).immediate();
  }

  touchRunHeartbeats(runIds: readonly string[], heartbeatAt: number): void {
    if (!runIds.length) return;
    this.db.prepare(`UPDATE personal_follow_up_runs
      SET data = json_set(data, '$.heartbeatAt', MAX(COALESCE(json_extract(data, '$.heartbeatAt'), ?), ?))
      WHERE json_extract(data, '$.status') = 'running'
      AND EXISTS (SELECT 1 FROM json_each(?) WHERE value = personal_follow_up_runs.id)`)
      .run(heartbeatAt, heartbeatAt, JSON.stringify(runIds));
  }

  markRunningAsInterrupted(staleBefore: number, excludeRunIds: readonly string[] = [], opts?: { legacyStaleBefore?: number }): string[] {
    const rows = this.db.prepare(`UPDATE personal_follow_up_runs
      SET data = json_set(data, '$.status', 'interrupted', '$.finishedAt', ?, '$.errorMsg', 'app restarted')
      WHERE json_extract(data, '$.status') = 'running'
      AND ((json_extract(data, '$.heartbeatAt') IS NOT NULL AND json_extract(data, '$.heartbeatAt') < ?)
        OR (json_extract(data, '$.heartbeatAt') IS NULL AND json_extract(data, '$.firedAt') < ?))
      AND NOT EXISTS (SELECT 1 FROM json_each(?) WHERE value = personal_follow_up_runs.id)
      RETURNING schedule_id`).all(Date.now(), staleBefore, opts?.legacyStaleBefore ?? staleBefore, JSON.stringify(excludeRunIds)) as Array<{ schedule_id: string }>;
    return [...new Set(rows.map(row => row.schedule_id))];
  }

  hasRunningRuns(scheduleId?: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM personal_follow_up_runs WHERE (? IS NULL OR schedule_id = ?)
      AND json_extract(data, '$.status') = 'running' LIMIT 1`).get(scheduleId ?? null, scheduleId ?? null);
  }

  /** No shared accepted-input assumption: the host must resolve interrupted runs conservatively. */
  listUnfinishedRuns(scheduleId: string): PersonalFollowUpRun[] {
    const rows = this.db.prepare(`SELECT s.bot_id, r.data FROM personal_follow_up_runs r
      JOIN personal_follow_up_schedules s ON s.id = r.schedule_id WHERE r.schedule_id = ?
      AND json_extract(r.data, '$.status') IN ('running', 'interrupted') ORDER BY r.id`).all(scheduleId) as RunRow[];
    return rows.map(runFromRow);
  }
}
