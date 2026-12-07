import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { Schedule, ScheduleRun } from '@cindy/maker-scheduler';
import { PersonalFollowUpStore } from '../personalFollowUpStore';

const directories: string[] = [];
const connections: Database.Database[] = [];
afterEach(() => {
  for (const connection of connections.splice(0)) connection.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'follow-up-store-'));
  directories.push(directory);
  const filename = join(directory, 'private.sqlite');
  return (owner = 'owner') => {
    const db = new Database(filename);
    connections.push(db);
    return new PersonalFollowUpStore(db, owner);
  };
}
function schedule(overrides: Partial<Schedule> = {}): Schedule {
  return { id: 'schedule', name: 'Follow up', prompt: 'hello', companionFollowUpAt: 100,
    kind: 'cron', cronExpr: '* * * * *', timezone: 'UTC', recurring: false, manual: false,
    agentKind: 'codex', workspaceKind: 'project', useWorktree: false, notify: { desktop: false, feishu: false },
    status: 'active', createdAt: 1, updatedAt: 1, nextFireAt: 100, expireAt: 3_600_100, ...overrides };
}
function run(overrides: Partial<ScheduleRun> = {}): ScheduleRun {
  return { id: 'run', scheduleId: 'schedule', firedAt: 100, status: 'running', ...overrides };
}

describe('personal follow-up SQLite store', () => {
  it('persists all bots across connections, rejects another owner and ordinary schedules', () => {
    const open = setup();
    const a = open();
    const first = schedule({ workingDir: '/trusted/a' });
    a.insertSchedule('a', first);
    a.insertSchedule('b', schedule({ id: 'second' }));
    a.insertRun(run({ resultText: 'stored' }));
    const b = open();
    expect(b.getSchedule('schedule')).toEqual({ botId: 'a', schedule: first });
    expect(b.listSchedules().map(row => row.botId)).toEqual(['a', 'b']);
    expect(b.listAllRuns()).toEqual([{ botId: 'a', run: run({ resultText: 'stored' }) }]);
    expect(() => open('another-owner')).toThrow('owner or version mismatch');
    expect(() => a.insertSchedule('a', schedule({ id: 'ordinary', companionFollowUpAt: undefined }))).toThrow();
    expect(() => a.insertSchedule('a', schedule({ id: 'bot', source: 'bot' }))).toThrow();
    expect(() => a.updateSchedule('schedule', { companionFollowUpAt: 200 })).toThrow();
    expect(() => a.insertRun(run({ id: 'bad', scheduleId: 'missing' }))).toThrow();
  });

  it('atomically claims once and respects pause, delete, expiry snapshots and watermarks', () => {
    const open = setup();
    const a = open(), b = open();
    const original = a.insertSchedule('a', schedule({ lastFinishedAt: 50 })).schedule;
    expect(b.claimDueFire('schedule', 99)).toBeNull();
    expect(a.claimDueFire('schedule', 100)?.schedule.nextFireAt).toBeUndefined();
    expect(b.claimDueFire('schedule', 100)).toBeNull();
    expect(b.updateSchedule('schedule', { status: 'expired' }, original)).toBeNull();
    const current = b.updateSchedule('schedule', { nextFireAt: 200, status: 'paused', expireAt: 200, lastFinishedAt: 70 })!;
    expect(a.updateSchedule('schedule', { lastFinishedAt: 60 })?.schedule.lastFinishedAt).toBe(70);
    expect(b.claimDueFire('schedule', 200)).toBeNull();
    expect(current.schedule.expireAt).toBe(200);
    expect(a.deleteSchedule('schedule')).toBe(true);
    expect(b.claimDueFire('schedule', 200)).toBeNull();
  });

  it('heartbeats, reaps strictly stale attempts, and never overwrites a terminal run', () => {
    const open = setup();
    const a = open(), b = open();
    a.insertSchedule('a', schedule());
    a.insertRun(run({ id: 'stale', heartbeatAt: 9 }));
    a.insertRun(run({ id: 'boundary', heartbeatAt: 10 }));
    a.insertRun(run({ id: 'excluded', heartbeatAt: 1 }));
    a.insertRun(run({ id: 'legacy', firedAt: 5 }));
    b.touchRunHeartbeats(['stale'], 10);
    expect(a.markRunningAsInterrupted(10, ['excluded'], { legacyStaleBefore: 5 })).toEqual([]);
    expect(a.markRunningAsInterrupted(11, ['excluded'], { legacyStaleBefore: 6 })).toEqual(['schedule']);
    expect(b.getRun('stale')?.run).toMatchObject({ status: 'interrupted', heartbeatAt: 10, errorMsg: 'app restarted' });
    b.touchRunHeartbeats(['stale'], 20);
    expect(a.getRun('stale')?.run.heartbeatAt).toBe(10);
    expect(a.hasRunningRuns()).toBe(true);
    expect(a.listUnfinishedRuns('schedule')).toHaveLength(4);
    a.deleteSchedule('schedule');
    expect(b.listAllRuns()).toEqual([]);
  });

  it('atomically records read and reconciles only failed or interrupted published runs', () => {
    const open = setup();
    const a = open(), b = open();
    a.insertSchedule('a', schedule());
    a.insertRun(run({ id: 'interrupted', status: 'interrupted', errorMsg: 'app restarted' }));
    a.insertRun(run({ id: 'running' }));
    a.insertRun(run({ id: 'failed', status: 'failed' }));
    a.insertRun(run({ id: 'aborted', status: 'aborted' }));
    a.insertRun(run({ id: 'skipped', status: 'skipped' }));
    expect(a.reconcilePublishedRun('running', 'session', 300)).toBe(false);
    expect(a.reconcilePublishedRun('failed', 'session', 300)).toBe(true);
    expect(a.reconcilePublishedRun('aborted', 'session', 300)).toBe(true);
    expect(a.reconcilePublishedRun('skipped', 'session', 300)).toBe(false);
    expect(a.reconcilePublishedRun('interrupted', 'session', 300)).toBe(true);
    expect(b.reconcilePublishedRun('interrupted', 'session', 300)).toBe(false);
    expect(b.getRun('interrupted')?.run).toMatchObject({ status: 'success', sessionId: 'session', finishedAt: 300 });
    expect(b.getRun('interrupted')?.run.errorMsg).toBeUndefined();
    expect(a.markRunRead('interrupted')).toBe('schedule');
    expect(b.markRunRead('interrupted')).toBeNull();
    expect(b.markRunRead('running')).toBeNull();
    expect(a.markAllRunsRead('schedule')).toBe(2);
    expect(b.markAllUnreadRuns()).toBe(0);
  });

  it('returns bounded sidebar candidates without dropping old live or unrecovered session runs', () => {
    const store = setup()();
    store.insertSchedule('a', schedule());
    store.insertSchedule('b', schedule({ id: 'second' }));
    store.insertSchedule('c', schedule({ id: 'third' }));
    store.insertRun(run({ id: 'old-failure', sessionId: 'chat', firedAt: 1, status: 'failed', readAt: 2 }));
    store.insertRun(run({ id: 'latest-chat', scheduleId: 'second', sessionId: 'chat', firedAt: 2, status: 'success', readAt: 3 }));
    store.insertRun(run({ id: 'running-old', firedAt: 1 }));
    store.insertRun(run({ id: 'recovered-failure', scheduleId: 'third', firedAt: 999, status: 'failed' }));
    store.insertRun(run({ id: 'recovery', scheduleId: 'third', firedAt: 1000, status: 'success', readAt: 7 }));
    for (let n = 0; n < 205; n++) store.insertRun(run({ id: `unread-${n}`, scheduleId: 'second', firedAt: 100 + n, status: 'success' }));
    const candidates = new Set(store.listSidebarCandidates().map(row => row.run.id));
    expect(candidates.has('old-failure')).toBe(true);
    expect(candidates.has('latest-chat')).toBe(true);
    expect(candidates.has('running-old')).toBe(true);
    expect(store.listSidebarCandidates().find(row => row.run.id === 'recovered-failure')?.run.failureRecovered).toBe(true);
    expect(candidates.has('unread-0')).toBe(false);
    expect(candidates.has('unread-204')).toBe(true);
    expect(store.getUnreadRunCount()).toBe(206);
    expect(store.listReconcileCandidates(['schedule']).map(row => row.run.id)).toEqual(['old-failure']);
    expect(store.listReconcileCandidates([])).toEqual([]);
    expect(store.listSchedulesByIds(['second']).map(row => row.botId)).toEqual(['b']);
    expect(store.listSchedulesByIds([])).toEqual([]);
  });
});
