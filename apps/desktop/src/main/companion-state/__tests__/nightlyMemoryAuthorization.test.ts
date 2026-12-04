// Unit: the production SQLite authority fences protected commits and persists conservative call budgets.
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const request = vi.hoisted(() => vi.fn());
vi.mock('../../utility-model/oneShotCandidates.js', () => ({ requestExplicitUtilityText: request }));
import { assertNightlyTicket, createNightlyMemoryAuthorization, readNightlyMemoryAuthorization, revokeNightlyMemoryAuthorization } from '../nightlyMemoryAuthorization.js';
import { requestNightlyMemoryText } from '../nightlyMemoryTransport.js';

const fixtures: Array<{ root: string; handles: Database.Database[] }> = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    for (const db of fixture.handles) db.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
  request.mockReset();
});
const scope = { ownerId: 'owner', botId: 'bot' };
const config = { model: 'selected', timezone: 'UTC', hour: 2, minute: 0, dailyCalls: 1, ageArchiveEnabled: false };
function fixture(migrated = 1) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nightly-memory-'));
  const file = path.join(root, 'protected.db');
  const first = new Database(file);
  fixtures.push({ root, handles: [first] });
  first.exec('CREATE TABLE protected_memory_control(id INTEGER PRIMARY KEY,scope TEXT NOT NULL,migrated INTEGER NOT NULL); CREATE TABLE protected_memory_scan_completion(local_day TEXT NOT NULL,generation TEXT NOT NULL,PRIMARY KEY(local_day,generation)); CREATE TABLE facts(value TEXT NOT NULL)');
  first.prepare('INSERT INTO protected_memory_control VALUES(1,?,?)').run(JSON.stringify([scope.ownerId, scope.botId]), migrated);
  const open = () => { const db = new Database(file); fixtures[fixtures.length - 1].handles.push(db); return db; };
  const create = (db = first) => createNightlyMemoryAuthorization({ db, scope, assertCurrent() {}, now: () => Date.UTC(2026, 0, 2, 2) });
  return { first, open, create };
}

it('requires a confirmed protected store, and defaults to disabled', () => {
  const pending = fixture(0);
  expect(() => pending.create()).toThrow('NIGHTLY_PRIVATE_STORE_NOT_READY');
  const f = fixture(), service = f.create();
  expect(service.status()).toEqual({ enabled: false, revision: 'none', configuration: null, completed: false });
  expect(() => service.reserve('2026-01-02:one')).toThrow('NIGHTLY_NOT_ENABLED');
});

it('persists reservation, claim and daily budget across connections and reauthorization', () => {
  const f = fixture(), first = f.create();
  const enabled = first.set('none', config);
  const ticket = first.reserve('2026-01-02:one'); first.claim(ticket);
  const reopened = f.create(f.open());
  expect(() => reopened.claim(ticket)).toThrow('NIGHTLY_JOB_ALREADY_DISPATCHED');
  const disabled = reopened.set(enabled.revision, null);
  reopened.set(disabled.revision, config);
  expect(() => reopened.reserve('2026-01-02:two')).toThrow('NIGHTLY_BUDGET_EXHAUSTED');
});

it('rolls back authorization when the owner becomes stale before transaction commit', () => {
  const f = fixture();
  let checks = 0;
  const service = createNightlyMemoryAuthorization({ db: f.first, scope, now: () => Date.UTC(2026, 0, 2, 2),
    assertCurrent() { checks++; if (checks === 5) throw Error('OWNER_CHANGED'); } });
  expect(() => service.set('none', config)).toThrow('OWNER_CHANGED');
  expect(service.status()).toEqual({ enabled: false, revision: 'none', configuration: null, completed: false });
});

it('serializes revoke with the protected write and rejects stale, foreign or mismatched tickets', () => {
  const f = fixture(), service = f.create();
  const enabled = service.set('none', config);
  const ticket = service.reserve('2026-01-02:one'); service.claim(ticket);
  service.verify(ticket);
  expect(() => service.verify({ ...ticket, model: 'other' })).toThrow('NIGHTLY_AUTHORIZATION_CHANGED');
  const other = f.open();
  expect(() => assertNightlyTicket(other, scope, ticket, ticket.jobId)).toThrow('NIGHTLY_TRANSACTION_REQUIRED');
  expect(() => other.transaction(() => assertNightlyTicket(other, scope, ticket, '2026-01-02:other')).immediate()).toThrow('NIGHTLY_JOB_MISMATCH');
  expect(() => other.transaction(() => assertNightlyTicket(other, { ...scope, botId: 'other' }, ticket, ticket.jobId)).immediate()).toThrow('NIGHTLY_PRIVATE_STORE_NOT_READY');
  other.transaction(() => { assertNightlyTicket(other, scope, ticket, ticket.jobId); other.prepare('INSERT INTO facts VALUES(?)').run('before'); }).immediate();
  service.set(enabled.revision, null);
  expect(() => service.verify(ticket)).toThrow('NIGHTLY_AUTHORIZATION_CHANGED');
  expect(() => other.transaction(() => { assertNightlyTicket(other, scope, ticket, ticket.jobId); other.prepare('INSERT INTO facts VALUES(?)').run('after'); }).immediate()).toThrow('NIGHTLY_AUTHORIZATION_CHANGED');
  expect(other.prepare('SELECT value FROM facts').all()).toEqual([{ value: 'before' }]);
});

it('allows owner-only status and revocation while selection or conflict gates are unavailable', () => {
  const f = fixture(), service = f.create();
  const enabled = service.set('none', config);
  const ticket = service.reserve('2026-01-02:one'); service.claim(ticket);
  const assertOwner = () => {};
  expect(readNightlyMemoryAuthorization(f.first, scope, assertOwner)).toEqual({ ...enabled, completed: false });
  expect(() => revokeNightlyMemoryAuthorization(f.first, scope, 'stale', assertOwner)).toThrow('NIGHTLY_SETTINGS_CHANGED');
  const disabled = revokeNightlyMemoryAuthorization(f.first, scope, enabled.revision, assertOwner);
  expect(disabled.enabled).toBe(false);
  expect(() => f.first.transaction(() => assertNightlyTicket(f.first, scope, ticket, ticket.jobId)).immediate()).toThrow('NIGHTLY_AUTHORIZATION_CHANGED');
  expect(() => service.reserve('2026-01-02:two')).toThrow('NIGHTLY_NOT_ENABLED');
});

it('requires separate persisted authorization for age-based archive in the commit transaction', () => {
  const f = fixture(), service = f.create();
  service.set('none', config);
  const ticket = service.reserve('2026-01-02:one'); service.claim(ticket);
  expect(() => f.first.transaction(() => assertNightlyTicket(f.first, scope, ticket, ticket.jobId, { usesAgeArchive: true })).immediate())
    .toThrow('NIGHTLY_AGE_ARCHIVE_NOT_AUTHORIZED');
  f.first.transaction(() => { assertNightlyTicket(f.first, scope, ticket, ticket.jobId, { usesAgeArchive: false }); f.first.prepare('INSERT INTO facts VALUES(?)').run('allowed'); }).immediate();
  expect(f.first.prepare('SELECT value FROM facts').all()).toEqual([{ value: 'allowed' }]);
});

it('rejects new reservations for a persisted completed local day', () => {
  const f = fixture(), service = f.create();
  const enabled = service.set('none', config);
  f.first.prepare('INSERT INTO protected_memory_scan_completion VALUES(?,?)').run('2026-01-02', enabled.revision);
  expect(service.status().completed).toBe(true);
  expect(() => service.reserve('2026-01-02:new')).toThrow('NIGHTLY_RUN_COMPLETED');
});

it('spends a claim before the request and pins the exact model to one subscription attempt', async () => {
  const f = fixture(), service = f.create(); service.set('none', config);
  const ticket = service.reserve('2026-01-02:one');
  request.mockImplementationOnce(async (_prompt, options) => {
    expect(options).toMatchObject({ providerId: 'openai', agentKind: 'codex', model: 'selected', singleSubscriptionAttempt: true });
    await options.beforeDispatch({ providerId: 'xd', agentKind: 'codex', model: 'selected' });
    throw Error('unexpected dispatch');
  });
  const input = { ticket, prompt: 'private', signal: new AbortController().signal,
    claim: async () => service.claim(ticket), assertCurrent: async () => {}, assertSelectedModel: async () => {} };
  await expect(requestNightlyMemoryText(input)).rejects.toThrow('NIGHTLY_ROUTE_CHANGED');
  await expect(requestNightlyMemoryText(input)).rejects.toThrow('NIGHTLY_JOB_ALREADY_DISPATCHED');
  expect(() => service.reserve('2026-01-02:two')).toThrow('NIGHTLY_BUDGET_EXHAUSTED');
});
