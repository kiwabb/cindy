import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { Scope } from './types.js';

const configuration = z.strictObject({
  model: z.string().trim().min(1).max(200),
  timezone: z.string().min(1).max(100),
  hour: z.number().int().min(0).max(23),
  minute: z.number().int().min(0).max(59),
  dailyCalls: z.number().int().min(1).max(8),
  ageArchiveEnabled: z.boolean(),
});
export type NightlyMemoryConfiguration = z.infer<typeof configuration>;
export interface NightlyMemoryTicket {
  readonly jobId: string;
  readonly generation: string;
  readonly model: string;
  readonly providerId: 'openai';
  readonly protocol: 'cindy-subscription';
  readonly agentDeviceId: null;
}
interface AuthorizationRow { scope: string; generation: string; enabled: number; configuration: string | null; route: string | null; high_water: number }

export function nightlyLocalDay(now: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (type: string) => parts.find(part => part.type === type)?.value;
  const day = `${get('year')}-${get('month')}-${get('day')}`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw Error('NIGHTLY_TIMEZONE_INVALID');
  return day;
}

function scheduledNight(time: number, selected: NightlyMemoryConfiguration): string {
  const day = nightlyLocalDay(time, selected.timezone);
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: selected.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(time);
  const current = Number(parts.find(part => part.type === 'hour')?.value) * 60 + Number(parts.find(part => part.type === 'minute')?.value);
  const scheduled = selected.hour * 60 + selected.minute;
  if (!Number.isFinite(current)) throw Error('NIGHTLY_TIMEZONE_INVALID');
  return current < scheduled && current + 1440 - scheduled < 360
    ? new Date(Date.parse(`${day}T00:00:00.000Z`) - 86400000).toISOString().slice(0, 10) : day;
}

function routeIdentity(ticket: NightlyMemoryTicket): string {
  if (ticket.providerId !== 'openai' || ticket.protocol !== 'cindy-subscription' || ticket.agentDeviceId !== null
    || typeof ticket.model !== 'string' || !ticket.model) throw Error('NIGHTLY_ROUTE_CHANGED');
  return JSON.stringify([ticket.providerId, ticket.protocol, ticket.agentDeviceId, ticket.model]);
}

function readAuthority(db: Database.Database, scope: Scope): AuthorizationRow {
  const expected = JSON.stringify([scope.ownerId, scope.botId]);
  const memory = db.prepare('SELECT scope, migrated FROM protected_memory_control WHERE id=1').get() as { scope: string; migrated: number } | undefined;
  if (!memory || memory.scope !== expected || memory.migrated !== 1) throw Error('NIGHTLY_PRIVATE_STORE_NOT_READY');
  const row = db.prepare('SELECT scope,generation,enabled,configuration,route,high_water FROM protected_nightly_authorization WHERE id=1').get() as AuthorizationRow | undefined;
  if (!row || row.scope !== expected || !['0', '1'].includes(String(row.enabled)) || !Number.isSafeInteger(row.high_water) || row.high_water < 0)
    throw Error('NIGHTLY_AUTHORITY_INVALID');
  return row;
}

function completedToday(db: Database.Database, generation: string, selected: NightlyMemoryConfiguration | null, time: number): boolean {
  if (!selected) return false;
  return !!db.prepare('SELECT 1 FROM protected_memory_scan_completion WHERE local_day=? AND generation=?')
    .get(scheduledNight(time, selected), generation);
}

/** Must be called inside the protected-memory write transaction on the same connection. */
export function assertNightlyTicket(db: Database.Database, scope: Scope, ticket: NightlyMemoryTicket, jobId: string, intent?: { usesAgeArchive: boolean }): { localDay: string; generation: string } {
  if (!db.inTransaction) throw Error('NIGHTLY_TRANSACTION_REQUIRED');
  if (ticket.jobId !== jobId) throw Error('NIGHTLY_JOB_MISMATCH');
  const row = readAuthority(db, scope);
  const selected = row.configuration === null ? null : configuration.parse(JSON.parse(row.configuration));
  const reserved = db.prepare('SELECT claimed,route,day,reserved_at FROM protected_nightly_budget WHERE job_id=? AND generation=?').get(ticket.jobId, ticket.generation) as { claimed: number; route: string; day: string; reserved_at: number } | undefined;
  if (!row.enabled || !selected || row.generation !== ticket.generation || selected.model !== ticket.model
    || row.route !== routeIdentity(ticket) || reserved?.claimed !== 1 || reserved.route !== row.route || !/^\d{4}-\d{2}-\d{2}$/.test(reserved.day) || !Number.isSafeInteger(reserved.reserved_at))
    throw Error('NIGHTLY_AUTHORIZATION_CHANGED');
  if (intent?.usesAgeArchive && selected?.ageArchiveEnabled !== true) throw Error('NIGHTLY_AGE_ARCHIVE_NOT_AUTHORIZED');
  return { localDay: scheduledNight(reserved.reserved_at, selected), generation: row.generation };
}

/** Owner-only status remains available while selection, model or conflict gates are closed. */
export function readNightlyMemoryAuthorization(db: Database.Database, scope: Scope, assertOwnerCurrent: () => void) {
  return db.transaction(() => {
    assertOwnerCurrent();
    const row = readAuthority(db, scope);
    const selected = row.configuration === null ? null : configuration.parse(JSON.parse(row.configuration));
    const completed = completedToday(db, row.generation, selected, Date.now());
    assertOwnerCurrent();
    return { enabled: row.enabled === 1, revision: row.generation, configuration: selected, completed };
  })();
}

/** Revocation is independent of canonical selection, conflict state and model availability. */
export function revokeNightlyMemoryAuthorization(db: Database.Database, scope: Scope, expectedRevision: string, assertOwnerCurrent: () => void) {
  return db.transaction(() => {
    assertOwnerCurrent();
    const row = readAuthority(db, scope);
    if (row.generation !== expectedRevision) throw Error('NIGHTLY_SETTINGS_CHANGED');
    const generation = randomUUID();
    db.prepare('UPDATE protected_nightly_authorization SET generation=?,enabled=0,configuration=NULL,route=NULL WHERE id=1').run(generation);
    assertOwnerCurrent();
    return { enabled: false as const, revision: generation, configuration: null };
  }).immediate();
}

/** Initialize disabled authorization on the authority connection in the caller's migration transaction. */
export function initializeNightlyMemoryAuthorization(db: Database.Database, scope: Scope): void {
  const expectedScope = JSON.stringify([scope.ownerId, scope.botId]);
  const control = db.prepare('SELECT scope,migrated FROM protected_memory_control WHERE id=1').get() as { scope: string; migrated: number } | undefined;
  if (!control || control.scope !== expectedScope || control.migrated !== 1) throw Error('NIGHTLY_PRIVATE_STORE_NOT_READY');
  db.exec(`CREATE TABLE IF NOT EXISTS protected_nightly_authorization (
    id INTEGER PRIMARY KEY CHECK(id=1), scope TEXT NOT NULL, generation TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), configuration TEXT, route TEXT, high_water INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS protected_nightly_budget (
    job_id TEXT PRIMARY KEY, generation TEXT NOT NULL, day TEXT NOT NULL, reserved_at INTEGER NOT NULL,
    claimed INTEGER NOT NULL CHECK(claimed IN (0,1)), route TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS protected_nightly_budget_day ON protected_nightly_budget(day,reserved_at);
    CREATE INDEX IF NOT EXISTS protected_nightly_budget_time ON protected_nightly_budget(reserved_at);`);
  db.prepare("INSERT OR IGNORE INTO protected_nightly_authorization VALUES(1,?,'none',0,NULL,NULL,0)").run(expectedScope);
  readAuthority(db, scope);
}

/**
 * This module runs on the owner of the protected-memory SQLite connection, not the
 * Electron Main thread. Never open a second authority database or use a legacy store.
 * Construction is explicit and must happen only after confirmed migration.
 */
export function createNightlyMemoryAuthorization(input: {
  db: Database.Database; scope: Scope; assertCurrent(): void; now?: () => number;
}) {
  const { db, scope, assertCurrent } = input;
  const now = input.now ?? Date.now;
  assertCurrent();
  db.transaction(() => {
    assertCurrent();
    initializeNightlyMemoryAuthorization(db, scope);
    assertCurrent();
  }).immediate();

  return {
    status() {
      assertCurrent(); const row = readAuthority(db, scope);
      const selected = row.configuration === null ? null : configuration.parse(JSON.parse(row.configuration));
      const completed = completedToday(db, row.generation, selected, now());
      assertCurrent();
      return { enabled: row.enabled === 1, revision: row.generation, configuration: selected, completed };
    },
    /** A null configuration revokes authorization without erasing spent reservations. */
    set(expectedRevision: string, next: NightlyMemoryConfiguration | null) {
      const parsed = next === null ? null : configuration.parse(next);
      if (parsed) nightlyLocalDay(now(), parsed.timezone);
      return db.transaction(() => {
        assertCurrent(); const row = readAuthority(db, scope);
        if (row.generation !== expectedRevision) throw Error('NIGHTLY_SETTINGS_CHANGED');
        const generation = randomUUID();
        const route = parsed ? JSON.stringify(['openai', 'cindy-subscription', null, parsed.model]) : null;
        db.prepare('UPDATE protected_nightly_authorization SET generation=?,enabled=?,configuration=?,route=? WHERE id=1')
          .run(generation, parsed === null ? 0 : 1, parsed === null ? null : JSON.stringify(parsed), route);
        assertCurrent();
        return { enabled: parsed !== null, revision: generation, configuration: parsed };
      }).immediate();
    },
    reserve(jobId: string): NightlyMemoryTicket {
      if (typeof jobId !== 'string' || !jobId.trim() || jobId.length > 200) throw Error('NIGHTLY_JOB_INVALID');
      return db.transaction(() => {
        assertCurrent(); const row = readAuthority(db, scope);
        if (!row.enabled || row.configuration === null) throw Error('NIGHTLY_NOT_ENABLED');
        const selected = configuration.parse(JSON.parse(row.configuration));
        const time = now();
        if (!Number.isSafeInteger(time) || time < row.high_water) throw Error('NIGHTLY_CLOCK_INVALID');
        const day = nightlyLocalDay(time, selected.timezone);
        if (!jobId.startsWith(`${day}:`) || jobId.length <= day.length + 1) throw Error('NIGHTLY_JOB_INVALID');
        if (completedToday(db, row.generation, selected, time)) throw Error('NIGHTLY_RUN_COMPLETED');
        if (db.prepare('SELECT 1 FROM protected_nightly_budget WHERE job_id=?').get(jobId)) throw Error('NIGHTLY_JOB_ALREADY_RESERVED');
        const count = db.prepare('SELECT COUNT(*) AS count FROM protected_nightly_budget WHERE day=? OR reserved_at>?').get(day, time - 86400000) as { count: number };
        if (count.count >= selected.dailyCalls) throw Error('NIGHTLY_BUDGET_EXHAUSTED');
        const ticket: NightlyMemoryTicket = Object.freeze({ jobId, generation: row.generation, model: selected.model,
          providerId: 'openai', protocol: 'cindy-subscription', agentDeviceId: null });
        if (row.route !== routeIdentity(ticket)) throw Error('NIGHTLY_ROUTE_CHANGED');
        db.prepare('INSERT INTO protected_nightly_budget VALUES(?,?,?,?,0,?)').run(jobId, row.generation, day, time, routeIdentity(ticket));
        db.prepare('UPDATE protected_nightly_authorization SET high_water=? WHERE id=1').run(time);
        assertCurrent();
        return ticket;
      }).immediate();
    },
    /** Read both the selected route and the reservation from one SQLite snapshot. */
    verify(ticket: NightlyMemoryTicket): void {
      db.transaction(() => {
        assertCurrent(); const row = readAuthority(db, scope);
        const selected = row.configuration === null ? null : configuration.parse(JSON.parse(row.configuration));
        const reservation = db.prepare('SELECT route FROM protected_nightly_budget WHERE job_id=? AND generation=?')
          .get(ticket.jobId, ticket.generation) as { route: string } | undefined;
        if (!row.enabled || row.generation !== ticket.generation || selected?.model !== ticket.model
          || row.route !== routeIdentity(ticket) || !reservation || reservation.route !== row.route)
          throw Error('NIGHTLY_AUTHORIZATION_CHANGED');
        assertCurrent();
      })();
    },
    /** Claims before dispatch; a failure, cancellation or crash still spends the reservation. */
    claim(ticket: NightlyMemoryTicket): void {
      db.transaction(() => {
        assertCurrent(); const row = readAuthority(db, scope);
        const selected = row.configuration === null ? null : configuration.parse(JSON.parse(row.configuration));
        if (!row.enabled || row.generation !== ticket.generation || selected?.model !== ticket.model || row.route !== routeIdentity(ticket)) throw Error('NIGHTLY_AUTHORIZATION_CHANGED');
        const result = db.prepare('UPDATE protected_nightly_budget SET claimed=1 WHERE job_id=? AND generation=? AND claimed=0 AND route=?').run(ticket.jobId, ticket.generation, routeIdentity(ticket));
        if (result.changes !== 1) throw Error('NIGHTLY_JOB_ALREADY_DISPATCHED');
        assertNightlyTicket(db, scope, ticket, ticket.jobId); assertCurrent();
      }).immediate();
    },
  };
}
