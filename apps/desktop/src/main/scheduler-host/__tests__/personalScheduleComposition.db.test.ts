import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { builtinModules, createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setImmediate as yieldToWorker } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { build } from 'vite';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { Scheduler, type Schedule } from '@cindy/maker-scheduler';
import { expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { activeOwnerScopeKey, commitVolatileAppSession, getActiveAppSession } from '../../appSessionState';
import { createBetterSqliteDatabase } from '../../localDb/betterSqliteFactory';
import { createMigrationRuntimeManifest, listMigrations, migrationRuntimeManifestPath, runMigrationReplay } from '../../localDb/migrationRunner';
import { WorkerThreadTransport } from '../../localDb/client/WorkerThreadTransport';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../localDb/client/current';
import { isCindyPersonalRuntime, setCindyPersonalRuntime } from '../../cindy-make/versionRuntimeIdentity';
import { personalVerifiedSchemaVersion, setPersonalSharedSchema155Owner } from '../../cindy-make/personalSharedSchema';
import { createDrizzleProxy } from '../../localDb/client/drizzleProxy';
import type { DbClient } from '../../localDb/client/DbClient';
import { writeMessageRow } from '../../localDb/messageWrite';
import * as schema from '../../localDb/schema';
import { CompanionOutreachLedger } from '../companionOutreachLedger';
import { companionOutreachPublicationDeadline } from '../companionOutreachPolicy';
import { createPersonalFollowUpLease } from '../personalFollowUpLease';
import { publishCompanionOutreachMessage } from '../companionOutreachPublisher';
import { blockPersonalOutreachPublications, confirmPersonalOutreachOwnerWorkerTerminated,
  drainPersonalOutreachPublications, installPersonalOutreachPublicationGate,
  personalOutreachHasUnknownOutcome, personalOutreachNeedsWorkerFence } from '../personalOutreachPublicationGate';
import { withPersonalFollowUpBinding } from '../personalFollowUpBinding';
import { createPersonalScheduleComposition, type PersonalScheduleComposition } from '../personalScheduleComposition';
import { DrizzleScheduleStorage, type SchedulerDrizzleDb } from '../storage';
import type { openPersonalFollowUpWorker as OpenWorker } from '../personalFollowUpWorkerClient';

it('composes 0155 shared schedules with durable private follow-ups across workers and owner boundaries', async () => {
  const cache = path.join(process.cwd(), 'node_modules', '.cache');
  mkdirSync(cache, { recursive: true });
  const root = realpathSync(mkdtempSync(path.join(cache, 'personal-composition-')));
  const ownerRoot = path.join(root, 'owner');
  mkdirSync(ownerRoot);
  const staged = mkdtempSync(path.join(tmpdir(), 'personal-migrations-'));
  const upgradeDir = mkdtempSync(path.join(tmpdir(), 'personal-upgrade-'));
  mkdirSync(path.join(staged, 'scripts'), { recursive: true });
  const previous = getActiveAppSession();
  let compositions: PersonalScheduleComposition[] = [];
  let sqlite: Database.Database | undefined;
  let sharedTransport: WorkerThreadTransport | undefined;
  let inlineTransport: WorkerThreadTransport | undefined;
  try {
    const source = path.join(process.cwd(), 'drizzle');
    for (const migration of listMigrations(source).filter(item => item.seq <= 155)) {
      copyFileSync(migration.sqlPath, path.join(staged, migration.fileName));
      if (migration.tsScriptPath) copyFileSync(migration.tsScriptPath, path.join(staged, 'scripts', path.basename(migration.tsScriptPath)));
    }
    sqlite = createBetterSqliteDatabase(path.join(root, 'shared.sqlite'));
    const extension = path.join(process.cwd(), 'native', 'sqlite-vec', `${process.platform}-${process.arch}`,
      process.platform === 'win32' ? 'vec0.dll' : 'vec0.dylib');
    sqlite.loadExtension(extension);
    const connection = sqlite;
    connection.transaction(() => runMigrationReplay(connection, { drizzleDir: staged }))();
    writeFileSync(migrationRuntimeManifestPath(path.join(root, 'shared.sqlite')), JSON.stringify(createMigrationRuntimeManifest(staged)));
    expect(connection.prepare("SELECT value FROM migration_meta WHERE key = 'schema_version'").pluck().get()).toBe('155');
    const columns = connection.pragma('table_info(schedules)') as Array<{ name: string }>;
    expect(columns.some(column => column.name === 'companion_follow_up_at')).toBe(false);
    const db = drizzle(connection, { schema }) as SchedulerDrizzleDb;
    const shared = new DrizzleScheduleStorage(() => db, () => {}, () => true);

    await build({
      resolve: { conditions: ['node'], mainFields: ['module', 'jsnext:main', 'jsnext'] },
      configFile: false, logLevel: 'silent', root: process.cwd(),
      define: { 'import.meta.url': JSON.stringify(pathToFileURL(path.join(process.cwd(), 'package.json')).href) },
      build: { outDir: root, emptyOutDir: false, copyPublicDir: false, minify: false, rollupOptions: {
        preserveEntrySignatures: 'strict',
        input: { personalFollowUpWorker: 'src/main/scheduler-host/personalFollowUpWorker.ts',
          personalFollowUpWorkerClient: 'src/main/scheduler-host/personalFollowUpWorkerClient.ts',
          dbWorker: 'src/main/localDb/worker/dbWorker.ts',
          WorkerThreadTransport: 'src/main/localDb/client/WorkerThreadTransport.ts',
          protectedMemoryRpc: 'src/main/localDb/worker/opHandlers/protectedMemoryRpc.ts',
          personalFollowUpLease: 'src/main/scheduler-host/personalFollowUpLease.ts' },
        external: [...builtinModules, ...builtinModules.map(name => `node:${name}`), 'better-sqlite3', 'sqlite-vec', 'electron'],
        output: { format: 'cjs', entryFileNames: '[name].js', chunkFileNames: '[name].js' },
      } },
    });
    const { openPersonalFollowUpWorker } = createRequire(import.meta.url)(path.join(root, 'personalFollowUpWorkerClient.js')) as { openPersonalFollowUpWorker: typeof OpenWorker };
    sharedTransport = new WorkerThreadTransport({ workerScriptPath: path.join(root, 'dbWorker.js'),
      dbPath: path.join(root, 'shared.sqlite'), drizzleDir: realpathSync(staged), personalSharedSchema155: true,
      personalSchemaVersion: 155, sqliteVecExtPath: extension,
      betterSqliteModulePath: createRequire(import.meta.url).resolve('better-sqlite3'), rpcTimeoutMs: 3_000 });
    const transport = sharedTransport;
    expect(await transport.send('tx', { name: 'personalSchedule.verify', args: {} })).toBe(true);
    const { WorkerThreadTransport: BundledTransport } = createRequire(import.meta.url)(
      path.join(root, 'WorkerThreadTransport.js')) as { WorkerThreadTransport: typeof WorkerThreadTransport };
    inlineTransport = new BundledTransport({ useInlineWorker: true, dbPath: path.join(root, 'shared.sqlite'),
      drizzleDir: realpathSync(staged), personalSharedSchema155: true, personalSchemaVersion: 155,
      sqliteVecExtPath: extension, betterSqliteModulePath: createRequire(import.meta.url).resolve('better-sqlite3'),
      rpcTimeoutMs: 3_000 });
    const inline = inlineTransport;
    expect(await inline.send('tx', { name: 'personalSchedule.verify', args: {} })).toBe(true);
    for (const current of [transport, inline]) {
      for (const sql of ['/* leading comment */ ATTACH DATABASE ":memory:" AS hostile',
        '-- leading comment\n PRAGMA foreign_keys = OFF', "SELECT load_extension('untrusted')",
        '/* no migration */ CREATE TABLE hostile_table (id INTEGER)', '-- no drop\n DROP TABLE schedules',
        'SELECT 1; CREATE TABLE hostile_second (id INTEGER)']) {
        await expect(current.send('queryOne', { sql, params: [] })).rejects.toThrow();
      }
      await expect(current.send('queryOne', { sql: 'SELECT * FROM hostile.sqlite_master', params: [] })).rejects.toThrow();
      await expect(current.send('run', { sql: "INSERT INTO schedule_runs (id, schedule_id, fired_at, status) VALUES ('fk-probe', 'missing', 1, 'running')", params: [] }))
        .rejects.toThrow('FOREIGN KEY constraint failed');
      expect(connection.prepare("SELECT count(*) FROM sqlite_master WHERE name IN ('hostile_table', 'hostile_second')").pluck().get()).toBe(0);
    }
    commitVolatileAppSession('cloud', 'fixture-owner', true);
    const ownerScope = activeOwnerScopeKey();
    const assertCurrent = () => { if (activeOwnerScopeKey() !== ownerScope) throw new Error('owner changed'); };
    const openWorker = () => openPersonalFollowUpWorker({ ownerRoot, ownerId: 'fixture-owner',
      sharedDbPath: path.join(root, 'shared.sqlite'), originalDrizzleDir: staged, assertCurrent });
    const compositionLeases = new WeakMap<PersonalScheduleComposition, ReturnType<typeof createPersonalFollowUpLease>>();
    const makeComposition = () => {
      const lease = createPersonalFollowUpLease(ownerRoot);
      const composition = createPersonalScheduleComposition(shared, { ownerRoot, ownerScope, assertCurrent,
        sharedTx: <T>(name: string, args: unknown) => transport.send<T>('tx', { name, args }), openWorker, lease });
      compositionLeases.set(composition, lease);
      compositions.push(composition);
      return composition;
    };
    async function interruptRequest<T>(method: string, phase: 'before' | 'after', action: () => Promise<T>): Promise<T> {
      const originalPost = Worker.prototype.postMessage;
      const originalEmit = Worker.prototype.emit;
      let target: Worker | undefined;
      let requestId: unknown;
      let sends = 0;
      const post = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (this: Worker, value: unknown) {
        if (value && typeof value === 'object' && 'method' in value && value.method === method) {
          sends++;
          target = this;
          requestId = 'id' in value ? value.id : undefined;
          if (phase === 'before') { void this.terminate(); return; }
        }
        originalPost.call(this, value);
      });
      const emit = vi.spyOn(Worker.prototype, 'emit').mockImplementation(function (this: Worker, event: string | symbol, ...args: unknown[]) {
        const message = args[0];
        if (phase === 'after' && this === target && event === 'message' && message &&
            typeof message === 'object' && 'id' in message && message.id === requestId) {
          void this.terminate();
          return true;
        }
        return Reflect.apply(originalEmit, this, [event, ...args]) as boolean;
      });
      try { return await action(); } finally {
        post.mockRestore();
        emit.mockRestore();
        expect(sends).toBe(1);
      }
    }
    const first = makeComposition(), rival = makeComposition();
    const base: Schedule = { id: 'ordinary', name: 'ordinary', prompt: 'hello', kind: 'cron', cronExpr: '* * * * *',
      timezone: 'UTC', recurring: false, manual: false, agentKind: 'codex', workspaceKind: 'project',
      useWorktree: false, notify: { desktop: false, feishu: false }, status: 'active', createdAt: 1,
      updatedAt: 1, nextFireAt: 100 };
    const follow: Schedule = { ...base, id: 'personal-follow-up:00000000-0000-4000-8000-000000000001', name: 'follow-up', workingDir: '/trusted/bot',
      companionFollowUpAt: 100, expireAt: 3_600_100 };
    await first.storage.insert(base);
    await expect(first.storage.insert(follow)).rejects.toThrow();
    await withPersonalFollowUpBinding({ botId: 'bot', ownerScope, workingDir: follow.workingDir! }, () => first.storage.insert(follow));
    expect((await first.storage.list()).map(row => row.id).sort()).toEqual(['ordinary', 'personal-follow-up:00000000-0000-4000-8000-000000000001']);
    expect((await shared.list()).map(row => row.id)).toEqual(['ordinary']);
    expect(connection.prepare('SELECT id FROM schedules ORDER BY id').all()).toEqual([{ id: 'ordinary' }]);
    const neverOpen = vi.fn(async () => { throw new Error('private worker unavailable'); });
    const passive = createPersonalScheduleComposition(shared, { ownerRoot, ownerScope, assertCurrent,
      sharedTx: <T>(name: string, args: unknown) => transport.send<T>('tx', { name, args }),
      openWorker: neverOpen, lease: createPersonalFollowUpLease(ownerRoot) });
    try {
      expect((await passive.storage.list()).map(row => row.id)).toEqual(['ordinary']);
      expect(await passive.storage.get('ordinary')).toMatchObject({ id: 'ordinary' });
      expect(await passive.storage.listSidebarIndexRuns()).toEqual(await shared.listSidebarIndexRuns());
      expect(await passive.storage.getUnreadRunCount()).toEqual(await shared.getUnreadRunCount());
      expect(await passive.storage.listCostSummaries()).toEqual(await shared.listCostSummaries());
      await expect(passive.storage.get(follow.id)).rejects.toMatchObject({ code: 'PERSONAL_FOLLOW_UP_LEASE_UNAVAILABLE' });
      expect(neverOpen).not.toHaveBeenCalled();
    } finally { await passive.close(); }
    const rivalOrdinary = { ...base, id: 'rival-ordinary' };
    await rival.storage.insert(rivalOrdinary);
    expect(await shared.get(rivalOrdinary.id)).toMatchObject({ id: rivalOrdinary.id });
    await rival.storage.delete(rivalOrdinary.id);
    await expect(withPersonalFollowUpBinding({ botId: 'bot', ownerScope, workingDir: follow.workingDir! },
      () => rival.storage.insert({ ...follow, id: 'personal-follow-up:00000000-0000-4000-8000-000000000002' })))
      .rejects.toMatchObject({ code: 'PERSONAL_FOLLOW_UP_LEASE_UNAVAILABLE' });
    await expect(rival.storage.delete('personal-follow-up:00000000-0000-4000-8000-000000000001')).rejects.toMatchObject({ code: 'PERSONAL_FOLLOW_UP_LEASE_UNAVAILABLE' });
    await expect(rival.storage.update('personal-follow-up:00000000-0000-4000-8000-000000000001', { status: 'paused' }))
      .rejects.toMatchObject({ code: 'PERSONAL_FOLLOW_UP_LEASE_UNAVAILABLE' });
    expect((await first.storage.get('personal-follow-up:00000000-0000-4000-8000-000000000001'))?.status).toBe('active');
    expect((await rival.storage.listActive()).map(row => row.id)).toEqual(['ordinary']);
    const bound = (item: Schedule) => withPersonalFollowUpBinding(
      { botId: 'bot', ownerScope, workingDir: item.workingDir! }, () => first.storage.insert(item));
    const absent = { ...follow, id: 'personal-follow-up:00000000-0000-4000-8000-000000000003' };
    await expect(interruptRequest('insertSchedule', 'before', () => bound(absent)))
      .rejects.toMatchObject({ code: 'PERSONAL_FOLLOW_UP_NOT_COMMITTED' });
    expect(await first.storage.get(absent.id)).toBeNull();
    const committed = { ...follow, id: 'personal-follow-up:00000000-0000-4000-8000-000000000004' };
    expect(await interruptRequest('insertSchedule', 'after', () => bound(committed))).toMatchObject({ id: committed.id });
    expect(await first.storage.get(committed.id)).toMatchObject({ id: committed.id });
    await first.storage.delete(committed.id);
    const missingRun = { id: 'before-run', scheduleId: 'personal-follow-up:00000000-0000-4000-8000-000000000001', firedAt: 99, status: 'running' as const };
    await expect(interruptRequest('insertRun', 'before', () => first.storage.insertRun(missingRun)))
      .rejects.toMatchObject({ code: 'PERSONAL_FOLLOW_UP_NOT_COMMITTED' });
    const committedRun = { ...missingRun, id: 'after-run' };
    expect(await interruptRequest('insertRun', 'after', () => first.storage.insertRun(committedRun))).toEqual(committedRun);
    await first.storage.deleteRun(committedRun.id);
    const uncertainClaim = { ...follow, id: 'personal-follow-up:00000000-0000-4000-8000-000000000005' };
    await bound(uncertainClaim);
    const ledger = new CompanionOutreachLedger(ownerRoot, 'bot', first.ledgerBackend);
    expect(await ledger.claim(uncertainClaim.id)).toBe(true);
    await expect(interruptRequest('claimDueFire', 'after', () => first.storage.claimDueFire(uncertainClaim.id, 100)))
      .rejects.toMatchObject({ code: 'PERSONAL_FOLLOW_UP_OUTCOME_UNKNOWN' });
    expect(await first.storage.claimDueFire(uncertainClaim.id, 100)).toBeNull();
    expect(await ledger.hasClaim(uncertainClaim.id)).toBe(true);
    await first.storage.delete(uncertainClaim.id);
    expect(await first.storage.claimDueFire('personal-follow-up:00000000-0000-4000-8000-000000000001', 100)).not.toBeNull();
    await expect(rival.storage.claimDueFire('personal-follow-up:00000000-0000-4000-8000-000000000001', 100)).rejects.toMatchObject({ code: 'PERSONAL_FOLLOW_UP_LEASE_UNAVAILABLE' });

    connection.prepare('INSERT INTO sessions (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run('chat', 'chat', 1, 1);
    expect(await transport.send('tx', { name: 'personalSchedule.findSessions', args: { ids: ['chat', 'missing'] } })).toEqual([{ id: 'chat' }]);
    expect(await transport.send('tx', { name: 'personalSchedule.touchSession', args: { sessionId: 'chat', finishedAt: 101 } })).toBe(1);
    expect(connection.prepare("SELECT updated_at FROM sessions WHERE id = 'chat'").pluck().get()).toBe(101);
    for (const current of [transport, inline]) {
      const projection = await current.send('tx', { name: 'authorization.readProjection', args: { sessionId: 'chat', leadId: 'chat' } });
      expect(projection).toMatchObject({ sessionIntent: '' });
      expect(await current.send('tx', { name: 'toolResults.compactSession', args: { sessionId: 'chat', now: 105 } }))
        .toEqual({ compactedRows: 0, originalBytes: 0 });
      expect(await current.send('queryOne', { sql: 'SELECT count(*) AS n FROM schedules', params: [] })).toEqual({ n: 1 });
    }
    await first.storage.insertRun({ id: 'published-run', scheduleId: 'personal-follow-up:00000000-0000-4000-8000-000000000001', sessionId: 'chat', firedAt: 100,
      finishedAt: 110, status: 'interrupted', errorMsg: 'app restarted' });
    const clientId = new CompanionOutreachLedger(ownerRoot, 'bot').clientId('personal-follow-up:00000000-0000-4000-8000-000000000001');
    connection.prepare(`INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
      VALUES (?, ?, ?, 'assistant', ?, ?, ?)`).run('published-message', clientId, 'chat', 'hello',
      JSON.stringify({ origin: { kind: 'scheduler', scheduleId: 'personal-follow-up:00000000-0000-4000-8000-000000000001', runId: 'published-run' } }), 120);
    expect(await transport.send('tx', { name: 'personalSchedule.findPublications', args: { ids: [clientId] } }))
      .toMatchObject([{ sessionId: 'chat', clientId, createdAt: 120 }]);
    expect(await first.storage.listRuns('personal-follow-up:00000000-0000-4000-8000-000000000001')).toMatchObject([{ id: 'published-run', status: 'success', sessionId: 'chat' }]);
    connection.pragma('foreign_keys = ON');
    connection.prepare('DELETE FROM sessions WHERE id = ?').run('chat');
    expect((await first.storage.listRuns('personal-follow-up:00000000-0000-4000-8000-000000000001'))[0].sessionId).toBeUndefined();
    await first.close();
    await rival.storage.listActive();
    const takeover = { ...follow, id: 'personal-follow-up:00000000-0000-4000-8000-000000000006' };
    await withPersonalFollowUpBinding({ botId: 'bot', ownerScope, workingDir: follow.workingDir! },
      () => rival.storage.insert(takeover));
    await rival.storage.delete(takeover.id);
    await rival.close();
    compositions = [];
    const failedLease = createPersonalFollowUpLease(ownerRoot);
    expect(await failedLease.tryAcquire()).toBe(true);
    const failedHolder = createPersonalScheduleComposition(shared, { ownerRoot, ownerScope, assertCurrent,
      sharedTx: <T>(name: string, args: unknown) => transport.send<T>('tx', { name, args }),
      openWorker: async () => { throw new Error('private worker unavailable'); }, lease: failedLease });
    try {
      await expect(failedHolder.storage.list()).rejects.toThrow('private worker unavailable');
      await expect(failedHolder.close()).rejects.toThrow('private worker unavailable');
    } finally { await failedLease.close(); }

    const restarted = makeComposition();
    expect(await compositionLeases.get(restarted)!.tryAcquire()).toBe(true);
    expect((await restarted.storage.get('personal-follow-up:00000000-0000-4000-8000-000000000001'))?.companionFollowUpAt).toBe(100);
    expect((await restarted.storage.listRuns('personal-follow-up:00000000-0000-4000-8000-000000000001'))[0]).toMatchObject({ id: 'published-run', status: 'success' });
    const originalPost = Worker.prototype.postMessage;
    let updateSends = 0;
    const spy = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (this: Worker, value: unknown) {
      originalPost.call(this, value);
      if (value && typeof value === 'object' && 'method' in value && value.method === 'updateSchedule') {
        updateSends++;
        void this.terminate();
      }
    });
    try {
      await expect(restarted.storage.update('personal-follow-up:00000000-0000-4000-8000-000000000001', { name: 'possibly committed' }))
        .rejects.toMatchObject({ code: 'PERSONAL_FOLLOW_UP_OUTCOME_UNKNOWN' });
      const afterCrash = await restarted.storage.get('personal-follow-up:00000000-0000-4000-8000-000000000001');
      expect(['follow-up', 'possibly committed']).toContain(afterCrash?.name);
      expect(updateSends).toBe(1);
    } finally { spy.mockRestore(); }
    const expired: Schedule = { ...follow, id: 'personal-follow-up:00000000-0000-4000-8000-000000000007', nextFireAt: 100 };
    await withPersonalFollowUpBinding({ botId: 'bot', ownerScope, workingDir: follow.workingDir! }, () => restarted.storage.insert(expired));
    const scheduler = new Scheduler({ storage: restarted.storage, runner: { async fire() { throw new Error('expired follow-up was executed'); } },
      clock: { now: () => expired.expireAt! }, tickIntervalMs: 60_000_000, suspendGapMs: 0 });
    try {
      await scheduler.start();
      expect((await restarted.storage.get('personal-follow-up:00000000-0000-4000-8000-000000000007'))?.status).toBe('expired');
    } finally { await scheduler.stop(); }
    const inFlight = restarted.storage.list();
    const closing = restarted.close();
    await expect(inFlight).rejects.toThrow();
    await closing;
    compositions = [];
    connection.prepare('INSERT INTO sessions (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run('publish-chat', 'chat', 1, 1);
    const messageClient = {
      drizzle: createDrizzleProxy(transport),
      tx: (name: string, args: unknown) => transport.send('tx', { name, args }),
    } as unknown as DbClient;
    // Exercise the production publisher and admission gate against separate, real owner workers.
    connection.prepare('INSERT INTO sessions (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run('gate-chat', 'gate', 1, 1);
    const oldRuntime = isCindyPersonalRuntime();
    const oldSchemaVersion = personalVerifiedSchemaVersion();
    const oldClient = getCurrentDbClientSnapshot();
    setCindyPersonalRuntime(true);
    setPersonalSharedSchema155Owner('fixture-owner');
    const publish = (id: string, beforePublish: () => Promise<void>) => publishCompanionOutreachMessage({
      sessionId: 'gate-chat', clientId: `companion-outreach:${id}`, text: id,
      agentKind: 'pi', createdAt: Date.now(), slotId: id, label: id, attemptId: id,
    }, { beforePublish, publicationDeadline: Date.now() + 60_000, deferMediaRefs: true,
      shouldBroadcast: () => false, broadcastOwnerScope: null });
    const requestField = (value: unknown, field: string): unknown =>
      value !== null && typeof value === 'object' && field in value
        ? (value as Record<string, unknown>)[field] : undefined;
    const isPublishRequest = (value: unknown, id: string) => {
      const args = requestField(value, 'args');
      const body = requestField(args, 'args');
      return requestField(value, 'op') === 'tx' && requestField(args, 'name') === 'message.insert'
        && requestField(body, 'publication') === 'publish'
        && requestField(body, 'clientId') === `companion-outreach:${id}`;
    };
    // The worker is a real thread; fail rather than hanging if the expected event never arrives.
    const waitForPublicationSignal = async (signal: Promise<void>, action: Promise<unknown>, label: string) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        // real-wait: bound the wait for a publication event from the real worker thread.
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 3_000);
      });
      try {
        await Promise.race([signal, action.then(() => { throw new Error(`Publication completed before ${label}`); },
          error => { throw error; }), deadline]);
      } finally { clearTimeout(timer); }
    };
    const openPublisher = async (lease: ReturnType<typeof createPersonalFollowUpLease>, rpcTimeoutMs = 3_000) => {
      const worker = new WorkerThreadTransport({ workerScriptPath: path.join(root, 'dbWorker.js'),
        dbPath: path.join(root, 'shared.sqlite'), drizzleDir: realpathSync(staged), personalSharedSchema155: true,
        personalSchemaVersion: 155, sqliteVecExtPath: extension,
        betterSqliteModulePath: createRequire(import.meta.url).resolve('better-sqlite3'), rpcTimeoutMs });
      await worker.send('tx', { name: 'personalSchedule.verify', args: {} });
      const client = { drizzle: createDrizzleProxy(worker),
        tx: (name: string, args: unknown) => worker.send('tx', { name, args }) } as unknown as DbClient;
      setCurrentDbClient(client, 'fixture-owner');
      return { worker, client, release: installPersonalOutreachPublicationGate(activeOwnerScopeKey(), 'fixture-owner', async () => {
        if (!await lease.tryAcquire()) throw new Error('Personal follow-up lease unavailable');
      }) };
    };
    const closePublisher = async (fixture: Awaited<ReturnType<typeof openPublisher>>) => {
      blockPersonalOutreachPublications();
      await fixture.worker.close();
      confirmPersonalOutreachOwnerWorkerTerminated();
      await drainPersonalOutreachPublications();
      fixture.release();
      clearCurrentDbClient(fixture.client);
    };
    try {
      // A queued publish cannot outlive owner teardown, even after passing its last guard.
      {
        const lease = createPersonalFollowUpLease(ownerRoot);
        expect(await lease.tryAcquire()).toBe(true);
        const privateWorker = await openWorker();
        const child = spawn(process.execPath, ['-e', `
          const lease = require(process.argv[1]).createPersonalFollowUpLease(process.argv[2]);
          process.on('message', async (method) => {
            try {
              if (method === 'close') { await lease.close(); process.send({ ok: true }); }
              else process.send({ ok: true, held: await lease.tryAcquire() });
            }
            catch (error) { process.send({ ok: false, error: String(error) }); }
          });
          process.send({ ready: true });
        `, path.join(root, 'personalFollowUpLease.js'), ownerRoot], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
        expect((await once(child, 'message'))[0]).toEqual({ ready: true });
        const contender = async (method = 'acquire') => {
          const reply = once(child, 'message');
          child.send!(method);
          return (await reply)[0];
        };
        const fixture = await openPublisher(lease);
        const reached = Promise.withResolvers<void>();
        const proceed = Promise.withResolvers<void>();
        const sent = Promise.withResolvers<void>();
        const originalPost = Worker.prototype.postMessage;
        const spy = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (this: Worker, value: unknown) {
          originalPost.call(this, value);
          if (isPublishRequest(value, 'gate-queued')) sent.resolve();
        });
        let guardCalls = 0;
        try {
          const action = publish('gate-queued', async () => {
            if (++guardCalls === 2) { reached.resolve(); await proceed.promise; }
          });
          await waitForPublicationSignal(reached.promise, action, 'queued final admission');
          connection.exec('BEGIN IMMEDIATE');
          proceed.resolve();
          await waitForPublicationSignal(sent.promise, action, 'queued publish request');
          blockPersonalOutreachPublications();
          await expect(interruptRequest('listSchedules', 'before', () => privateWorker.call('listSchedules', []))).rejects.toThrow();
          await privateWorker.whenTerminated();
          expect(await contender()).toEqual({ ok: true, held: false });
          await expect(publish('gate-rejected', async () => {})).rejects.toThrow('admission is closed');
          expect(personalOutreachNeedsWorkerFence()).toBe(true);
          let drained = false;
          const draining = drainPersonalOutreachPublications().then(() => { drained = true; });
          await Promise.resolve();
          expect(drained).toBe(false);
          connection.exec('COMMIT');
          await action;
          await draining;
          expect(personalOutreachNeedsWorkerFence()).toBe(true);
          expect(await contender()).toEqual({ ok: true, held: false });
          await fixture.worker.close();
          expect(await contender()).toEqual({ ok: true, held: false });
          await privateWorker.close();
          expect(await contender()).toEqual({ ok: true, held: false });
          await closePublisher(fixture);
          await lease.close();
          expect(await contender()).toEqual({ ok: true, held: true });
          expect(await contender('close')).toEqual({ ok: true });
        } finally {
          proceed.resolve();
          if (connection.inTransaction) connection.exec('ROLLBACK');
          spy.mockRestore();
          try {
            await closePublisher(fixture);
            await privateWorker.close();
            await lease.close();
          } finally {
            if (child.exitCode === null && child.signalCode === null) {
              const childExit = once(child, 'exit');
              child.kill('SIGKILL');
              await childExit;
            }
          }
        }
        expect(personalOutreachNeedsWorkerFence()).toBe(false);
      }
      // A fixture trigger holds the real publish transaction long enough to observe its SQLite write lock.
      {
        connection.exec(`CREATE TRIGGER gate_hold_publish BEFORE INSERT ON messages
          WHEN NEW.client_id = 'companion-outreach:gate-inflight' BEGIN
          SELECT (WITH RECURSIVE counter(n) AS (VALUES(0) UNION ALL SELECT n + 1 FROM counter WHERE n < 1000000)
            SELECT sum(n) FROM counter); END`);
        const lease = createPersonalFollowUpLease(ownerRoot);
        expect(await lease.tryAcquire()).toBe(true);
        const fixture = await openPublisher(lease);
        const sent = Promise.withResolvers<void>();
        const originalPost = Worker.prototype.postMessage;
        const spy = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (this: Worker, value: unknown) {
          originalPost.call(this, value);
          if (isPublishRequest(value, 'gate-inflight')) sent.resolve();
        });
        try {
          const action = publish('gate-inflight', async () => {});
          await waitForPublicationSignal(sent.promise, action, 'in-flight publish request');
          connection.pragma('busy_timeout = 0');
          let locked = false;
          const until = Date.now() + 2_000;
          while (!locked && Date.now() < until) {
            try {
              connection.exec('BEGIN IMMEDIATE');
              connection.exec('ROLLBACK');
              await yieldToWorker();
            } catch (error) {
              if ((error as { code?: string }).code !== 'SQLITE_BUSY') throw error;
              locked = true;
            }
          }
          expect(locked).toBe(true);
          blockPersonalOutreachPublications();
          expect(personalOutreachNeedsWorkerFence()).toBe(true);
          let drained = false;
          const draining = drainPersonalOutreachPublications().then(() => { drained = true; });
          await Promise.resolve();
          expect(drained).toBe(false);
          await action;
          await draining;
          expect(personalOutreachNeedsWorkerFence()).toBe(true);
        } finally {
          connection.pragma('busy_timeout = 5000');
          spy.mockRestore();
          await closePublisher(fixture);
          await lease.close();
          connection.exec('DROP TRIGGER gate_hold_publish');
        }
        expect(personalOutreachNeedsWorkerFence()).toBe(false);
      }
      // Lose both the committed publish ACK and its readback ACK while the real worker remains alive.
      {
        const lease = createPersonalFollowUpLease(ownerRoot);
        expect(await lease.tryAcquire()).toBe(true);
        const fixture = await openPublisher(lease, 700);
        const sent = Promise.withResolvers<void>();
        const dropped = new Set<unknown>();
        let target: Worker | undefined;
        let publicationSent = false;
        const originalPost = Worker.prototype.postMessage;
        const originalEmit = Worker.prototype.emit;
        const postSpy = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (this: Worker, value: unknown) {
          if (isPublishRequest(value, 'gate-lost')) {
            target = this;
            publicationSent = true;
            dropped.add(requestField(value, 'id'));
          } else if (this === target && publicationSent && requestField(value, 'op') === 'rawAll') {
            dropped.add(requestField(value, 'id'));
          }
          originalPost.call(this, value);
          if (isPublishRequest(value, 'gate-lost')) sent.resolve();
        });
        const emitSpy = vi.spyOn(Worker.prototype, 'emit').mockImplementation(function (this: Worker, event: string | symbol, ...args: unknown[]) {
          if (this === target && event === 'message' && dropped.has(requestField(args[0], 'id'))) return true;
          return Reflect.apply(originalEmit, this, [event, ...args]);
        });
        try {
          const action = publish('gate-lost', async () => {});
          const rejected = expect(action).rejects.toMatchObject({ code: 'DB_TRANSPORT_OUTCOME_UNKNOWN' });
          await waitForPublicationSignal(sent.promise, action, 'lost-ACK publish request');
          blockPersonalOutreachPublications();
          await rejected;
          expect(personalOutreachHasUnknownOutcome()).toBe(true);
          expect(personalOutreachNeedsWorkerFence()).toBe(true);
          await expect(drainPersonalOutreachPublications()).rejects.toThrow('outcome remains unknown');
          expect(connection.prepare("SELECT id FROM messages WHERE client_id = 'companion-outreach:gate-lost'").get()).toBeDefined();
        } finally {
          postSpy.mockRestore();
          emitSpy.mockRestore();
          await closePublisher(fixture);
          await lease.close();
        }
        expect(personalOutreachNeedsWorkerFence()).toBe(false);
      }
    } finally {
      setPersonalSharedSchema155Owner(null);
      setCindyPersonalRuntime(oldRuntime);
      if (oldSchemaVersion && previous.dataOwnerId) setPersonalSharedSchema155Owner(previous.dataOwnerId, oldSchemaVersion);
      if (oldClient) setCurrentDbClient(oldClient.client, oldClient.userId);
    }
    let checks = 0;
    const hostSuccess = await writeMessageRow(messageClient, 'publish-chat',
      { clientId: 'companion-outreach:host-success', role: 'assistant', content: 'host result' },
      { finalAdmission: true, publicationDeadline: Date.now() + 60_000, beforePublish: async () => { checks++; } });
    expect(hostSuccess.created).toBe(true);
    expect(checks).toBe(2);
    let home = true;
    const homeGate = Promise.withResolvers<void>();
    const homeReached = Promise.withResolvers<void>();
    let homeChecks = 0;
    const homeBlocked = writeMessageRow(messageClient, 'publish-chat',
      { clientId: 'companion-outreach:host-home-blocked', role: 'assistant', content: 'blocked' },
      { finalAdmission: true, publicationDeadline: Date.now() + 60_000, beforePublish: async () => {
        if (++homeChecks === 2) { homeReached.resolve(); await homeGate.promise; }
        if (!home) throw new Error('companion home changed');
      } });
    const homeRejected = expect(homeBlocked).rejects.toThrow('companion home changed');
    await homeReached.promise;
    home = false;
    homeGate.resolve();
    await homeRejected;
    expect(connection.prepare("SELECT id FROM messages WHERE client_id = 'companion-outreach:host-home-blocked'").get()).toBeUndefined();
    const ownerGate = Promise.withResolvers<void>();
    const ownerReached = Promise.withResolvers<void>();
    const ownerBefore = activeOwnerScopeKey();
    let ownerChecks = 0;
    const ownerBlocked = writeMessageRow(messageClient, 'publish-chat',
      { clientId: 'companion-outreach:host-owner-blocked', role: 'assistant', content: 'blocked' },
      { finalAdmission: true, publicationDeadline: Date.now() + 60_000, beforePublish: async () => {
        if (++ownerChecks === 2) { ownerReached.resolve(); await ownerGate.promise; }
        if (activeOwnerScopeKey() !== ownerBefore) throw new Error('owner changed');
      } });
    const ownerRejected = expect(ownerBlocked).rejects.toThrow('owner changed');
    await ownerReached.promise;
    commitVolatileAppSession('cloud', 'other-owner', true);
    ownerGate.resolve();
    await ownerRejected;
    expect(connection.prepare("SELECT id FROM messages WHERE client_id = 'companion-outreach:host-owner-blocked'").get()).toBeUndefined();
    commitVolatileAppSession('cloud', 'fixture-owner', true);
    const raceScope = activeOwnerScopeKey();
    const raceGate = Promise.withResolvers<void>();
    const raceReached = Promise.withResolvers<void>();
    let raceChecks = 0;
    const hostPending = writeMessageRow(messageClient, 'publish-chat',
      { clientId: 'companion-outreach:host-queued', role: 'assistant', content: 'queued' },
      { finalAdmission: true, publicationDeadline: Date.now() + 60_000, beforePublish: async () => {
        if (activeOwnerScopeKey() !== raceScope) throw new Error('owner changed');
        if (++raceChecks === 2) { raceReached.resolve(); await raceGate.promise; }
      } });
    const hostPendingRejected = expect(hostPending).rejects.toThrow();
    await raceReached.promise;
    const publishBase = (id: string, deadline: number) => ({
      id, sessionId: 'publish-chat', clientId: `companion-outreach:${id}`, role: 'assistant',
      content: 'private follow-up', toolUseId: null, agentMeta: null, agentKind: null, createdAt: 1,
      guarded: false, finalAdmission: true, publicationDeadline: deadline,
    });
    const queued = [];
    const publishedMessages = [];
    for (const [index, current] of [transport, inline].entries()) {
      const expiredMessage = publishBase(`expired-${index}`, Date.now() - 1);
      for (const publication of ['stage', 'seal']) {
        await current.send('tx', { name: 'message.insert', args: { ...expiredMessage, publication } });
      }
      await expect(current.send('tx', { name: 'message.insert', args: { ...expiredMessage, publication: 'publish' } }))
        .rejects.toThrow('COMPANION_PUBLICATION_EXPIRED');
      const hour = 3_600_000;
      const shanghaiMidnight = Math.floor((Date.now() + 8 * hour) / (24 * hour)) * 24 * hour - 8 * hour;
      for (const autonomous of [false, true]) {
        const boundary = shanghaiMidnight - (autonomous ? 0 : 2 * hour);
        const deadline = companionOutreachPublicationDeadline({
          key: `quiet-${index}-${autonomous}`, occurredAt: boundary - 30 * 60_000,
          expiresAt: boundary + hour, autonomous,
        }, boundary - 1);
        expect(deadline).toBe(boundary);
        const quietMessage = publishBase(`quiet-${index}-${autonomous}`, deadline);
        for (const publication of ['stage', 'seal']) {
          await current.send('tx', { name: 'message.insert', args: { ...quietMessage, publication } });
        }
        await current.send('tx', { name: 'message.insert', args: {
          ...quietMessage, publication: 'publish', publicationDeadline: deadline + hour,
        } }).then(() => true, () => false);
        expect(connection.prepare('SELECT id FROM messages WHERE id = ?').get(quietMessage.id)).toBeUndefined();
        await expect(current.send('tx', { name: 'message.insert', args: { ...quietMessage, publication: 'publish' } }))
          .rejects.toThrow('COMPANION_PUBLICATION_EXPIRED');
      }
      const mismatchMessage = publishBase(`mismatch-${index}`, Date.now() + 60_000);
      for (const publication of ['stage', 'seal']) {
        await current.send('tx', { name: 'message.insert', args: { ...mismatchMessage, publication } });
      }
      const { publicationDeadline: _deadline, ...withoutDeadline } = mismatchMessage;
      for (const altered of [withoutDeadline, { ...mismatchMessage, publicationDeadline: mismatchMessage.publicationDeadline + 60_000 }]) {
        await current.send('tx', { name: 'message.insert', args: { ...altered, publication: 'publish' } }).then(() => true, () => false);
        expect(connection.prepare('SELECT id FROM messages WHERE id = ?').get(mismatchMessage.id)).toBeUndefined();
      }
      expect(await current.send('tx', { name: 'message.insert', args: { ...mismatchMessage, publication: 'publish' } })).toEqual({ changes: 1 });
      const committedMessage = publishBase(`committed-${index}`, Date.now() + 60_000);
      for (const publication of ['stage', 'seal', 'publish']) {
        expect(await current.send('tx', { name: 'message.insert', args: { ...committedMessage, publication } })).toEqual({ changes: 1 });
      }
      publishedMessages.push({ current, committedMessage });
      const pendingMessage = publishBase(`pending-${index}`, Date.now() + 60_000);
      for (const publication of ['stage', 'seal']) {
        await current.send('tx', { name: 'message.insert', args: { ...pendingMessage, publication } });
      }
      queued.push({ current, pendingMessage });
    }
    expect(connection.prepare("SELECT client_id FROM messages WHERE session_id = 'publish-chat' ORDER BY client_id").all())
      .toEqual([{ client_id: 'companion-outreach:committed-0' }, { client_id: 'companion-outreach:committed-1' },
        { client_id: 'companion-outreach:host-success' }, { client_id: 'companion-outreach:mismatch-0' }, { client_id: 'companion-outreach:mismatch-1' }]);
    const nextMigration = listMigrations(source).find(item => item.seq === 156)!;
    mkdirSync(path.join(upgradeDir, 'scripts'), { recursive: true });
    copyFileSync(nextMigration.sqlPath, path.join(upgradeDir, nextMigration.fileName));
    if (nextMigration.tsScriptPath) copyFileSync(nextMigration.tsScriptPath,
      path.join(upgradeDir, 'scripts', path.basename(nextMigration.tsScriptPath)));
    connection.exec('BEGIN IMMEDIATE');
    try {
      const readers = [transport, inline].map(current => current.send('queryOne', { sql: 'SELECT count(*) AS n FROM schedules', params: [] }));
      expect(await Promise.all(readers)).toEqual([{ n: 1 }, { n: 1 }]);
      raceGate.resolve();
      await Promise.resolve();
      await Promise.resolve();
      const sql = "WITH chosen AS (SELECT id FROM schedules WHERE id = 'ordinary') UPDATE schedules SET name = 'wrong' WHERE id IN chosen RETURNING id";
      const writes = [transport, inline].map(current =>
        expect(current.send('rawGet', { sql, params: [] })).rejects.toThrow('COMPANION_SHARED_SCHEMA_UNVERIFIED'));
      const pendingPublications = queued.map(({ current, pendingMessage }) =>
        expect(current.send('tx', { name: 'message.insert', args: { ...pendingMessage, publication: 'publish' } }))
          .rejects.toThrow('COMPANION_SHARED_SCHEMA_UNVERIFIED'));
      runMigrationReplay(connection, { drizzleDir: upgradeDir });
      connection.exec('COMMIT');
      await Promise.all([...writes, ...pendingPublications]);
      await hostPendingRejected;
      await Promise.all(publishedMessages.map(({ current, committedMessage }) =>
        expect(current.send('tx', { name: 'message.insert', args: { ...committedMessage, publication: 'rollback' } }))
          .rejects.toThrow('COMPANION_SHARED_SCHEMA_UNVERIFIED')));
      expect(connection.prepare("SELECT client_id FROM messages WHERE session_id = 'publish-chat' ORDER BY client_id").all())
        .toEqual([{ client_id: 'companion-outreach:committed-0' }, { client_id: 'companion-outreach:committed-1' },
          { client_id: 'companion-outreach:host-success' }, { client_id: 'companion-outreach:mismatch-0' }, { client_id: 'companion-outreach:mismatch-1' }]);
      expect(connection.prepare("SELECT name FROM schedules WHERE id = 'ordinary'").pluck().get()).toBe('ordinary');
    } catch (error) {
      if (connection.inTransaction) connection.exec('ROLLBACK');
      throw error;
    }
    commitVolatileAppSession('cloud', 'other-owner', true);
    await expect(restarted.storage.list()).rejects.toThrow();
  } finally {
    for (const composition of compositions) await composition.close();
    await sharedTransport?.close();
    await inlineTransport?.close();
    sqlite?.close();
    if (previous.mode === 'cloud') commitVolatileAppSession('cloud', previous.dataOwnerId, true);
    else commitVolatileAppSession(previous.mode, undefined, true);
    rmSync(root, { recursive: true, force: true });
    rmSync(staged, { recursive: true, force: true });
    rmSync(upgradeDir, { recursive: true, force: true });
  }
}, 30_000);
