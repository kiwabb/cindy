import { isDeepStrictEqual } from 'node:util';
import type { ListFilter, Schedule, ScheduleRun } from '@cindy/maker-scheduler';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { broadcastSessionPatched } from '../localDb/ipc/sessions.js';
import type { DrizzleScheduleStorage, ScheduleSidebarIndexRun } from './storage.js';
import { CompanionOutreachLedger, type CompanionOutreachLedgerBackend } from './companionOutreachLedger.js';
import { currentPersonalFollowUpBinding } from './personalFollowUpBinding.js';
import { PersonalFollowUpWorkerOpenAborted, type PersonalFollowUpWorker } from './personalFollowUpWorkerClient.js';
import { PERSONAL_FOLLOW_UP_SCHEDULE_PREFIX } from './personalFollowUpNamespace.js';

type PrivateSchedule = { botId: string; schedule: Schedule };
type PrivateRun = { botId: string; run: ScheduleRun };
type PrivateWorker = PersonalFollowUpWorker;

const PRIVATE_WRITES: Record<string, true> = Object.fromEntries([
  'insertSchedule', 'updateSchedule', 'deleteSchedule', 'claimDueFire', 'insertRun', 'updateRun',
  'deleteRun', 'touchRunHeartbeats', 'markRunningAsInterrupted', 'markRunRead', 'markAllUnreadRuns',
  'markAllRunsRead', 'reconcilePublishedRun', 'ledgerClaim', 'ledgerRecordPublication',
].map(method => [method, true]));

type Options = {
  ownerRoot: string;
  ownerScope: string;
  assertCurrent(): void;
  sharedTx<T>(name: string, args: unknown): Promise<T>;
  openWorker(): Promise<PrivateWorker>;
  lease: { isHeld(): boolean; requestAcquire(): void; tryAcquire(): Promise<boolean>; close(): Promise<void> };
};

export interface PersonalScheduleComposition {
  storage: DrizzleScheduleStorage;
  ledgerBackend: CompanionOutreachLedgerBackend;
  close(): Promise<void>;
}

/** Combine ordinary shared automations with the owner-private companion ledger. */
export function createPersonalScheduleComposition(shared: DrizzleScheduleStorage, options: Options): PersonalScheduleComposition {
  let workerPromise: Promise<PrivateWorker> | undefined;
  let closed = false;
  const hasLease = () => {
    options.lease.requestAcquire();
    return options.lease.isHeld();
  };
  const requireLease = async () => {
    if (!await options.lease.tryAcquire()) {
      throw Object.assign(new Error('Companion follow-up is owned by another personal instance'), {
        code: 'PERSONAL_FOLLOW_UP_LEASE_UNAVAILABLE',
      });
    }
  };
  const sharedSchedule = async <T>(id: string, action: () => Promise<T>): Promise<T> => {
    if (id.startsWith(PERSONAL_FOLLOW_UP_SCHEDULE_PREFIX) && !await shared.get(id)) {
      throw Object.assign(new Error('Companion follow-up is owned by another personal instance'), {
        code: 'PERSONAL_FOLLOW_UP_LEASE_UNAVAILABLE',
      });
    }
    return action();
  };
  const assertCurrent = () => {
    if (closed) throw new Error('Personal schedule storage is closed');
    options.assertCurrent();
  };
  const call = async <T>(method: string, ...args: unknown[]): Promise<T> => {
    assertCurrent();
    if (Object.hasOwn(PRIVATE_WRITES, method)) { await requireLease(); assertCurrent(); }
    let observed = workerPromise ??= options.openWorker();
    let worker: PrivateWorker;
    try {
      worker = await observed;
    } catch (error) {
      if (error instanceof PersonalFollowUpWorkerOpenAborted && workerPromise === observed) workerPromise = undefined;
      throw error;
    }
    assertCurrent();
    if (worker.isUnavailable()) {
      await worker.whenTerminated();
      assertCurrent();
      if (workerPromise === observed) workerPromise = undefined;
      observed = workerPromise ??= options.openWorker();
      worker = await observed;
      assertCurrent();
    }
    let result: T;
    try {
      result = await worker.call(method, args) as T;
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error &&
          error.code === 'PERSONAL_FOLLOW_UP_OUTCOME_UNKNOWN') {
        const id = args[0];
        Object.assign(error, { operation: method, ...(typeof id === 'string' ? { operationId: id } : {}) });
      }
      throw error;
    }
    assertCurrent();
    return result;
  };
  const findSchedule = async (id: string) => {
    const row = await call<PrivateSchedule | null>('getSchedule', id);
    if (row && await shared.get(id)) throw new Error('Shared and personal schedule IDs conflict');
    return row;
  };
  const findRun = (id: string) => call<PrivateRun | null>('getRun', id);
  const allRuns = () => call<PrivateRun[]>('listAllRuns');

  // SQLite cannot enforce cross-database session foreign keys. Project deleted
  // sessions as NULL on every read, without writing into either database.
  const projectRuns = async (rows: PrivateRun[]): Promise<PrivateRun[]> => {
    const ids = [...new Set(rows.flatMap(({ run }) => run.sessionId ? [run.sessionId] : []))];
    const existing = new Set<string>();
    for (let i = 0; i < ids.length; i += 500) {
      assertCurrent();
      const found = await options.sharedTx<Array<{ id: string }>>('personalSchedule.findSessions', {
        ids: ids.slice(i, i + 500),
      });
      assertCurrent();
      for (const row of found) existing.add(row.id);
    }
    return rows.map(row => row.run.sessionId && !existing.has(row.run.sessionId)
      ? { ...row, run: { ...row.run, sessionId: undefined } } : row);
  };

  // A committed message wins over a terminal failure; a live owner is untouched.
  const reconcile = async (rows: PrivateRun[]): Promise<PrivateRun[]> => {
    if (!hasLease()) return rows;
    const eligible = rows.filter(({ run }) => ['interrupted', 'failed', 'aborted'].includes(run.status));
    if (!eligible.length) return rows;
    const byRun = new Map(eligible.map(row => [row.run.id, row]));
    const keys = [...new Set(eligible.map(row =>
      new CompanionOutreachLedger(options.ownerRoot, row.botId).clientId(row.run.scheduleId)))];
    let changed = false;
    for (let i = 0; i < keys.length; i += 500) {
      assertCurrent();
      const found = await options.sharedTx<Array<{
        sessionId: string; clientId: string | null; createdAt: number; agentMeta: string | null;
      }>>('personalSchedule.findPublications', { ids: keys.slice(i, i + 500) });
      assertCurrent();
      for (const message of found) {
        let origin: { kind?: unknown; scheduleId?: unknown; runId?: unknown } | undefined;
        try { origin = JSON.parse(message.agentMeta ?? '{}').origin; } catch { continue; }
        const row = typeof origin?.runId === 'string' ? byRun.get(origin.runId) : undefined;
        if (!row || origin?.kind !== 'scheduler' || origin.scheduleId !== row.run.scheduleId ||
            message.clientId !== new CompanionOutreachLedger(options.ownerRoot, row.botId).clientId(row.run.scheduleId)) continue;
        if (await call<boolean>('reconcilePublishedRun', row.run.id, message.sessionId, message.createdAt)) changed = true;
      }
    }
    return changed ? Promise.all(rows.map(async row => await findRun(row.run.id) ?? row)) : rows;
  };
  const readRuns = async (rows: PrivateRun[]) => projectRuns(await reconcile(rows));

  const methods = {
    async list(filter?: ListFilter) {
      if (!hasLease()) return shared.list(filter);
      const [ordinary, privateRows] = await Promise.all([shared.list(filter), call<PrivateSchedule[]>('listSchedules', filter)]);
      if (privateRows.length) {
        const ordinaryIds = new Set(ordinary.map(schedule => schedule.id));
        if (privateRows.some(row => ordinaryIds.has(row.schedule.id))) {
          throw new Error('Shared and personal schedule IDs conflict');
        }
      }
      assertCurrent();
      return [...ordinary, ...privateRows.map(row => row.schedule)];
    },
    async listActive() {
      if (!hasLease()) return shared.listActive();
      return methods.list({ status: 'active' });
    },
    async get(id: string) {
      if (!hasLease()) return sharedSchedule(id, () => shared.get(id));
      const row = await findSchedule(id); return row?.schedule ?? await shared.get(id);
    },
    async insert(schedule: Schedule) {
      if (schedule.companionFollowUpAt === undefined) {
        if (schedule.id.startsWith(PERSONAL_FOLLOW_UP_SCHEDULE_PREFIX)) throw new Error('Reserved personal follow-up schedule ID');
        return shared.insert(schedule);
      }
      if (!schedule.id.startsWith(PERSONAL_FOLLOW_UP_SCHEDULE_PREFIX)) {
        throw new Error('Invalid personal follow-up schedule ID');
      }
      const binding = currentPersonalFollowUpBinding();
      if (!binding || binding.ownerScope !== options.ownerScope || activeOwnerScopeKey() !== binding.ownerScope ||
          binding.workingDir !== schedule.workingDir) throw new Error('Invalid companion follow-up creation context');
      await requireLease();
      assertCurrent();
      if (await shared.get(schedule.id)) throw new Error('Schedule ID already exists');
      if (currentPersonalFollowUpBinding() !== binding) throw new Error('Companion follow-up creation context expired');
      let row: PrivateSchedule;
      try {
        row = await call<PrivateSchedule>('insertSchedule', binding.botId, schedule);
      } catch (error) {
        if (!error || typeof error !== 'object' || !('code' in error) ||
            error.code !== 'PERSONAL_FOLLOW_UP_OUTCOME_UNKNOWN') throw error;
        let persisted: PrivateSchedule | null;
        try {
          persisted = await findSchedule(schedule.id);
        } catch (cause) {
          throw Object.assign(new Error('Follow-up creation outcome is unknown', { cause }), {
            code: 'PERSONAL_FOLLOW_UP_OUTCOME_UNKNOWN', scheduleId: schedule.id,
          });
        }
        if (!persisted) throw Object.assign(new Error('Follow-up creation was not committed', { cause: error }), {
          code: 'PERSONAL_FOLLOW_UP_NOT_COMMITTED', scheduleId: schedule.id,
        });
        if (persisted.botId !== binding.botId || !isDeepStrictEqual(persisted.schedule, JSON.parse(JSON.stringify(schedule)))) {
          throw Object.assign(new Error('Follow-up creation outcome conflicts with stored data', { cause: error }), {
            code: 'PERSONAL_FOLLOW_UP_OUTCOME_UNKNOWN', scheduleId: schedule.id,
          });
        }
        row = persisted;
      }
      if (currentPersonalFollowUpBinding() !== binding) throw new Error('Companion follow-up creation context expired');
      return row.schedule;
    },
    async update(id: string, patch: Partial<Schedule>, expected?: Schedule) {
      if (!hasLease()) return sharedSchedule(id, () => shared.update(id, patch, expected));
      if (!await findSchedule(id)) return shared.update(id, patch, expected);
      return (await call<PrivateSchedule | null>('updateSchedule', id, patch, expected))?.schedule ?? null;
    },
    async delete(id: string) {
      if (!hasLease()) return sharedSchedule(id, () => shared.delete(id));
      if (await findSchedule(id)) { await call('deleteSchedule', id); return; }
      await shared.delete(id);
    },
    async claimDueFire(id: string, at: number) {
      if (!hasLease()) return sharedSchedule(id, () => shared.claimDueFire(id, at));
      if (!await findSchedule(id)) return shared.claimDueFire(id, at);
      return (await call<PrivateSchedule | null>('claimDueFire', id, at))?.schedule ?? null;
    },
    async insertRun(run: ScheduleRun) {
      if (!hasLease()) return sharedSchedule(run.scheduleId, () => shared.insertRun(run));
      if (!await findSchedule(run.scheduleId)) return shared.insertRun(run);
      try {
        return (await call<PrivateRun>('insertRun', run)).run;
      } catch (error) {
        if (!error || typeof error !== 'object' || !('code' in error) ||
            error.code !== 'PERSONAL_FOLLOW_UP_OUTCOME_UNKNOWN') throw error;
        let persisted: PrivateRun | null;
        try {
          persisted = await findRun(run.id);
        } catch (cause) {
          throw Object.assign(new Error('Follow-up run creation outcome is unknown', { cause }), {
            code: 'PERSONAL_FOLLOW_UP_OUTCOME_UNKNOWN', scheduleId: run.scheduleId, runId: run.id,
          });
        }
        if (!persisted) throw Object.assign(new Error('Follow-up run creation was not committed', { cause: error }), {
          code: 'PERSONAL_FOLLOW_UP_NOT_COMMITTED', scheduleId: run.scheduleId, runId: run.id,
        });
        if (!isDeepStrictEqual(persisted.run, JSON.parse(JSON.stringify(run)))) {
          throw Object.assign(new Error('Follow-up run creation outcome conflicts with stored data', { cause: error }), {
            code: 'PERSONAL_FOLLOW_UP_OUTCOME_UNKNOWN', scheduleId: run.scheduleId, runId: run.id,
          });
        }
        return persisted.run;
      }
    },
    async updateRun(id: string, patch: Partial<ScheduleRun>) {
      if (!hasLease()) return shared.updateRun(id, patch);
      if (!await findRun(id)) return shared.updateRun(id, patch);
      const row = await call<PrivateRun | null>('updateRun', id, patch);
      if (!row) return null;
      const projected = (await projectRuns([row]))[0].run;
      if (patch.finishedAt !== undefined && projected.sessionId) {
        assertCurrent();
        await options.sharedTx('personalSchedule.touchSession', {
          sessionId: projected.sessionId, finishedAt: patch.finishedAt,
        });
        assertCurrent();
        broadcastSessionPatched(projected.sessionId, { updatedAt: new Date(patch.finishedAt).toISOString() });
      }
      return projected;
    },
    async listRuns(id: string, limit?: number) {
      if (!hasLease()) return sharedSchedule(id, () => shared.listRuns(id, limit));
      if (!await findSchedule(id)) {
        const runs = await shared.listRuns(id, limit);
        await options.sharedTx('personalSchedule.verify', {});
        assertCurrent();
        return runs;
      }
      const rows = await readRuns(await call<PrivateRun[]>('listRuns', id, limit));
      const runs = await shared.hydratePrivateRunCosts(rows.map(row => row.run));
      assertCurrent();
      const all = await reconcile(await call<PrivateRun[]>('listScheduleRuns', id));
      await options.sharedTx('personalSchedule.verify', {});
      assertCurrent();
      return runs.map(run => ({ ...run, ...((run.status === 'failed' || run.status === 'interrupted') &&
        all.some(other => other.run.scheduleId === run.scheduleId && other.run.status === 'success' &&
          (other.run.firedAt > run.firedAt || other.run.firedAt === run.firedAt && other.run.id > run.id))
        ? { failureRecovered: true } : {}) }));
    },
    async deleteRun(id: string, options?: { excludeBotSchedules?: boolean }) {
      if (!hasLease()) return shared.deleteRun(id, options);
      if (!await findRun(id)) return shared.deleteRun(id, options);
      return (await call<PrivateRun | null>('deleteRun', id))?.run ?? null;
    },
    async hasRunningRuns(id?: string) {
      if (!hasLease()) return id ? sharedSchedule(id, () => shared.hasRunningRuns(id)) : shared.hasRunningRuns();
      return await call<boolean>('hasRunningRuns', id) || await shared.hasRunningRuns(id);
    },
    async hasUnfinishedRuns(id: string) {
      if (!hasLease()) return sharedSchedule(id, () => shared.hasUnfinishedRuns(id));
      const schedule = await findSchedule(id);
      if (!schedule) return shared.hasUnfinishedRuns(id);
      const rows = await call<PrivateRun[]>('listUnfinishedRuns', id);
      if (rows.some(row => row.run.status === 'running')) return true;
      return call<boolean>('ledgerHasClaim', schedule.botId, id);
    },
    async markRunningAsInterrupted(staleBefore: number, exclude?: readonly string[], opts?: { legacyStaleBefore?: number }) {
      const owned = hasLease();
      const [ordinary, privateIds] = await Promise.all([
        shared.markRunningAsInterrupted(staleBefore, exclude, opts),
        owned ? call<string[]>('markRunningAsInterrupted', staleBefore, exclude, opts) : Promise.resolve([]),
      ]);
      if (privateIds.length) await reconcile(await call<PrivateRun[]>('listReconcileCandidates', privateIds));
      return [...new Set([...ordinary, ...privateIds])];
    },
    async touchRunHeartbeats(ids: readonly string[], at: number) {
      const owned = hasLease();
      await Promise.all([shared.touchRunHeartbeats(ids, at), owned ? call('touchRunHeartbeats', ids, at) : Promise.resolve()]);
    },
    async getUnreadRunCount() {
      if (!hasLease()) return shared.getUnreadRunCount();
      const [ordinary, privateCount] = await Promise.all([
        shared.getUnreadRunCount(), call<number>('getUnreadRunCount'),
      ]);
      return ordinary + privateCount;
    },
    async markRunRead(id: string) {
      if (!hasLease()) return shared.markRunRead(id);
      const row = await findRun(id);
      if (!row) return shared.markRunRead(id);
      await reconcile([row]);
      return call<string | null>('markRunRead', id);
    },
    async markAllUnreadRuns() {
      const owned = hasLease();
      const [ordinary, privateCount] = await Promise.all([
        shared.markAllUnreadRuns(), owned ? call<number>('markAllUnreadRuns') : Promise.resolve(0),
      ]);
      return ordinary + privateCount;
    },
    async markAllRunsRead(id: string) {
      if (!hasLease()) return sharedSchedule(id, () => shared.markAllRunsRead(id));
      if (!await findSchedule(id)) return shared.markAllRunsRead(id);
      return call<number>('markAllRunsRead', id);
    },
    async hasUnrecoveredMatchingFailure(run: ScheduleRun) {
      if (!hasLease()) return sharedSchedule(run.scheduleId, () => shared.hasUnrecoveredMatchingFailure(run));
      if (!await findSchedule(run.scheduleId)) return shared.hasUnrecoveredMatchingFailure(run);
      if (!run.errorMsg) return false;
      const rows = await reconcile(await call<PrivateRun[]>('listScheduleRuns', run.scheduleId));
      return rows.some(({ run: previous }) => previous.id !== run.id && previous.errorMsg === run.errorMsg &&
        (previous.status === 'failed' || previous.status === 'interrupted') && previous.firedAt <= run.firedAt &&
        !rows.some(({ run: later }) => later.status === 'success' &&
          (later.firedAt > previous.firedAt || later.firedAt === previous.firedAt && later.id > previous.id)));
    },
    async hasSuccessfulPrRunSince(id: string, since: number) {
      if (!hasLease()) return sharedSchedule(id, () => shared.hasSuccessfulPrRunSince(id, since));
      if (await findSchedule(id)) return false;
      return shared.hasSuccessfulPrRunSince(id, since);
    },
    async latestClosureFailure(id: string, sessionId: string) {
      if (!hasLease()) return sharedSchedule(id, () => shared.latestClosureFailure(id, sessionId));
      if (await findSchedule(id)) return undefined;
      return shared.latestClosureFailure(id, sessionId);
    },
    async listCostSummaries() {
      if (!hasLease()) return shared.listCostSummaries();
      const rows = await readRuns(await allRuns());
      const result = await shared.listCostSummaries(rows.map(row => row.run));
      await options.sharedTx('personalSchedule.verify', {});
      assertCurrent();
      return result;
    },
    async listSidebarIndexRuns(): Promise<ScheduleSidebarIndexRun[]> {
      if (!hasLease()) return shared.listSidebarIndexRuns();
      const [ordinary, candidates] = await Promise.all([
        shared.listSidebarIndexRuns(), call<PrivateRun[]>('listSidebarCandidates'),
      ]);
      const reconciled = await reconcile(candidates);
      const runs = await projectRuns(reconciled === candidates ? candidates : await call<PrivateRun[]>('listSidebarCandidates'));
      const schedules = await call<PrivateSchedule[]>('listSchedulesByIds', [...new Set(runs.map(row => row.run.scheduleId))]);
      const byId = new Map(schedules.map(({ schedule }) => [schedule.id, schedule]));
      const privateIndex: ScheduleSidebarIndexRun[] = runs.flatMap(({ run }) => {
        const schedule = byId.get(run.scheduleId);
        if (!schedule) return [];
        const failed = run.status === 'failed' || run.status === 'interrupted';
        const recovered = failed && Boolean(run.failureRecovered);
        return [{ runId: run.id, scheduleId: schedule.id, scheduleName: schedule.name,
          scheduleStatus: schedule.status, scheduleSource: schedule.source, nextFireAt: schedule.nextFireAt,
          workingDir: schedule.workingDir, projectConfigId: schedule.projectConfigId, sessionId: run.sessionId,
          status: run.status, readAt: run.readAt, firedAt: run.firedAt,
          ...(failed ? { finishedAt: run.finishedAt, failureRecovered: recovered, failureKind: 'execution' as const, errorMsg: run.errorMsg } : {}) }];
      });
      const combined = [...ordinary, ...privateIndex];
      const latest = new Map<string, ScheduleSidebarIndexRun>();
      for (const run of combined) {
        if (!run.sessionId) continue;
        const previous = latest.get(run.sessionId);
        if (!previous || (run.firedAt ?? 0) > (previous.firedAt ?? 0) ||
            (run.firedAt ?? 0) === (previous.firedAt ?? 0) && run.runId > previous.runId) latest.set(run.sessionId, run);
      }
      const latestIds = new Set([...latest.values()].map(run => run.runId));
      const unread = combined.filter(run => run.readAt == null && ['success', 'failed', 'aborted', 'interrupted'].includes(run.status))
        .sort((a, b) => (b.firedAt ?? 0) - (a.firedAt ?? 0) || b.runId.localeCompare(a.runId)).slice(0, 200).reverse();
      const unreadIds = new Set(unread.map(run => run.runId));
      const failedBySession = new Map<string, ScheduleSidebarIndexRun>();
      for (const run of combined) {
        if (!run.sessionId || !['failed', 'interrupted'].includes(run.status) || run.failureRecovered) continue;
        const prior = failedBySession.get(run.sessionId);
        if (!prior || (run.firedAt ?? 0) > (prior.firedAt ?? 0) ||
            (run.firedAt ?? 0) === (prior.firedAt ?? 0) && run.runId > prior.runId) failedBySession.set(run.sessionId, run);
      }
      return [...unread.filter(run => !latestIds.has(run.runId)),
        ...[...failedBySession.values()].filter(run => !latestIds.has(run.runId) && !unreadIds.has(run.runId)),
        ...combined.filter(run => run.status === 'running' && !latestIds.has(run.runId)).map(run => ({ ...run, sessionId: undefined })),
        ...latest.values()];
    },
  };

  const storage = new Proxy(shared, {
    get(target, key) {
      const value = typeof key === 'string' && key in methods
        ? methods[key as keyof typeof methods] : Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        assertCurrent();
        const result = await value.apply(target, args);
        assertCurrent();
        return result;
      };
    },
  });
  return {
    storage,
    ledgerBackend: {
      readPublications: (botId, after) => call<Array<readonly [string, number]>>('ledgerReadPublications', botId, after),
      recordPublication: (botId, eventKey, at) => call<void>('ledgerRecordPublication', botId, eventKey, at),
      hasClaim: (botId, eventKey) => call<boolean>('ledgerHasClaim', botId, eventKey),
      claim: (botId, eventKey) => call<boolean>('ledgerClaim', botId, eventKey),
    },
    async close() {
      closed = true;
      if (workerPromise) {
        try {
          await (await workerPromise).close();
        } catch (error) {
          if (!(error instanceof PersonalFollowUpWorkerOpenAborted)) throw error;
        }
      }
      await options.lease.close();
    },
  };
}
