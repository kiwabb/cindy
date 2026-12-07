import { copyFileSync, existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { build } from 'vite';
import { expect, it, vi } from 'vitest';
import type { Schedule } from '@cindy/maker-scheduler';
import { createBetterSqliteDatabase } from '../../localDb/betterSqliteFactory';
import { createMigrationRuntimeManifest, listMigrations, migrationRuntimeManifestPath, runMigrationReplay } from '../../localDb/migrationRunner';
import { CompanionOutreachLedger } from '../companionOutreachLedger';
import type { openPersonalFollowUpWorker as OpenWorker } from '../personalFollowUpWorkerClient';

// Build the same two Node entries into one directory, as Forge does.
it('opens a private worker, survives restart, enforces its whitelist and closes', async () => {
  const cache = path.join(process.cwd(), 'node_modules', '.cache');
  mkdirSync(cache, { recursive: true });
  const directory = mkdtempSync(path.join(cache, 'follow-up-worker-'));
  const root = realpathSync(directory);
  const staged = mkdtempSync(path.join(tmpdir(), 'personal-worker-migrations-'));
  const upgrade = mkdtempSync(path.join(tmpdir(), 'personal-worker-upgrade-'));
  try {
    mkdirSync(path.join(staged, 'scripts'), { recursive: true });
    for (const migration of listMigrations(path.join(process.cwd(), 'drizzle')).filter(item => item.seq <= 155)) {
      copyFileSync(migration.sqlPath, path.join(staged, migration.fileName));
      if (migration.tsScriptPath) copyFileSync(migration.tsScriptPath, path.join(staged, 'scripts', path.basename(migration.tsScriptPath)));
    }
    const sharedDbPath = path.join(root, 'shared.sqlite');
    const shared = createBetterSqliteDatabase(sharedDbPath);
    try {
      shared.loadExtension(path.join(process.cwd(), 'native', 'sqlite-vec', `${process.platform}-${process.arch}`,
        process.platform === 'win32' ? 'vec0.dll' : 'vec0.dylib'));
      shared.transaction(() => runMigrationReplay(shared, { drizzleDir: staged }))();
    } finally { shared.close(); }
    writeFileSync(migrationRuntimeManifestPath(sharedDbPath), JSON.stringify(createMigrationRuntimeManifest(staged)));
    await build({
      configFile: false, logLevel: 'silent', root: process.cwd(),
      build: {
        outDir: root, emptyOutDir: false, copyPublicDir: false, minify: false,
        rollupOptions: {
          preserveEntrySignatures: 'strict',
          input: {
            personalFollowUpWorker: 'src/main/scheduler-host/personalFollowUpWorker.ts',
            personalFollowUpWorkerClient: 'src/main/scheduler-host/personalFollowUpWorkerClient.ts',
          },
          external: [...builtinModules, ...builtinModules.map(name => `node:${name}`), 'better-sqlite3', 'sqlite-vec', 'electron'],
          output: { format: 'cjs', entryFileNames: '[name].js', chunkFileNames: '[name].js' },
        },
      },
    });
    const load = createRequire(import.meta.url);
    const { openPersonalFollowUpWorker } = load(path.join(root, 'personalFollowUpWorkerClient.js')) as { openPersonalFollowUpWorker: typeof OpenWorker };
    let active = true;
    const options = { ownerRoot: root, ownerId: 'owner', sharedDbPath, originalDrizzleDir: staged,
      assertCurrent: () => { if (!active) throw new Error('owner changed'); } };
    const schedule: Schedule = { id: 's', name: 'Follow up', prompt: 'hello', companionFollowUpAt: 100,
      kind: 'cron', cronExpr: '* * * * *', timezone: 'UTC', recurring: false, manual: false,
      agentKind: 'codex', workspaceKind: 'project', useWorktree: false, notify: { desktop: false, feishu: false },
      status: 'active', createdAt: 1, updatedAt: 1, nextFireAt: 100, expireAt: 3_600_100 };
    const first = await openPersonalFollowUpWorker(options);
    await first.call('insertSchedule', ['bot', schedule]);
    const rival = await openPersonalFollowUpWorker(options);
    const claims = await Promise.all([first.call('claimDueFire', ['s', 100]), rival.call('claimDueFire', ['s', 100])]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    await expect(first.call('constructor', [])).rejects.toThrow('Invalid private follow-up operation');
    await rival.close();
    await first.close();
    let guardChecks = 0;
    await expect(openPersonalFollowUpWorker({ ...options, assertCurrent() {
      if (++guardChecks > 2) throw new Error('owner boundary');
    } })).rejects.toMatchObject({ name: 'PersonalFollowUpWorkerOpenAborted' });
    const second = await openPersonalFollowUpWorker(options);
    const { nextFireAt: _claimed, ...claimedSchedule } = schedule;
    expect(await second.call('getSchedule', ['s'])).toEqual({ botId: 'bot', schedule: claimedSchedule });
    const inFlight = second.call('updateSchedule', ['s', { name: 'saved before close' }]);
    const closing = second.close();
    await expect(second.call('listSchedules', [])).rejects.toThrow('closing');
    await expect(inFlight).resolves.toMatchObject({ schedule: { name: 'saved before close' } });
    await closing;
    const crash = await openPersonalFollowUpWorker(options);
    const sent = vi.spyOn(Worker.prototype, 'postMessage');
    const uncertain = crash.call('insertSchedule', ['bot', { ...schedule, id: 'possibly-committed' }]);
    const uncertainResult = expect(uncertain).rejects.toMatchObject({ code: 'PERSONAL_FOLLOW_UP_OUTCOME_UNKNOWN' });
    const actualWorker = sent.mock.contexts.at(-1) as Worker;
    await actualWorker.terminate();
    await uncertainResult;
    await crash.whenTerminated();
    expect(crash.isUnavailable()).toBe(true);
    expect(sent).toHaveBeenCalledTimes(1);
    sent.mockRestore();
    await crash.close();
    const third = await openPersonalFollowUpWorker(options);
    expect(await third.call('getSchedule', ['s'])).toMatchObject({ schedule: { name: 'saved before close' } });
    await expect(openPersonalFollowUpWorker({ ...options, ownerId: 'other', assertCurrent() {} })).rejects.toThrow('owner or version mismatch');
    expect(await third.call('ledgerClaim', ['bot', 'existing'])).toBe(true);
    await third.call('ledgerRecordPublication', ['bot', 'existing', 123]);
    const publications = await third.call('ledgerReadPublications', ['bot', 123]);
    expect(publications).toEqual([[new CompanionOutreachLedger(root, 'bot').clientId('existing'), 123]]);
    const migration = listMigrations(path.join(process.cwd(), 'drizzle')).find(item => item.seq === 156)!;
    mkdirSync(path.join(upgrade, 'scripts'), { recursive: true });
    copyFileSync(migration.sqlPath, path.join(upgrade, migration.fileName));
    if (migration.tsScriptPath) copyFileSync(migration.tsScriptPath, path.join(upgrade, 'scripts', path.basename(migration.tsScriptPath)));
    const upgradingDb = createBetterSqliteDatabase(sharedDbPath);
    try {
      upgradingDb.exec('BEGIN IMMEDIATE');
      const fencedClaim = third.call('ledgerClaim', ['bot', 'after-upgrade']);
      runMigrationReplay(upgradingDb, { drizzleDir: upgrade });
      upgradingDb.exec('COMMIT');
      await expect(fencedClaim).rejects.toThrow('COMPANION_SHARED_SCHEMA_UNVERIFIED');
      await expect(third.call('updateSchedule', ['s', { name: 'must not commit' }])).rejects.toThrow('COMPANION_SHARED_SCHEMA_UNVERIFIED');
      const ledger = new CompanionOutreachLedger(root, 'bot');
      expect(await ledger.hasClaim('existing')).toBe(true);
      expect(await ledger.hasClaim('after-upgrade')).toBe(false);
    } finally { upgradingDb.close(); }
    const uninitializedOwner = path.join(root, 'uninitialized-owner');
    mkdirSync(uninitializedOwner);
    await expect(openPersonalFollowUpWorker({ ...options, ownerRoot: uninitializedOwner })).rejects.toThrow();
    expect(existsSync(path.join(uninitializedOwner, 'personal-follow-ups'))).toBe(false);
    active = false;
    await expect(third.call('listSchedules', [])).rejects.toThrow('owner changed');
    await third.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
    rmSync(staged, { recursive: true, force: true });
    rmSync(upgrade, { recursive: true, force: true });
  }
}, 30_000);
