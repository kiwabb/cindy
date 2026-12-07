import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs');
  const os = require('node:os') as typeof import('node:os');
  const path = require('node:path') as typeof import('node:path');
  return { root: fs.mkdtempSync(path.join(os.tmpdir(), 'owner-fence-session-')) };
});
vi.mock('../../userDataPath.js', () => ({ getUserDataDir: () => fixture.root }));

import { beginAppSessionBoundary, commitActiveAppSession, getActiveAppSession, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../../appSessionState.js';
import { buildDbWorkerBundle } from '../../localDb/__tests__/dbWorkerTestUtils.js';
import { createDbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient, tryGetDbClient } from '../../localDb/client/current.js';
import { createLifecycleDbClientManager } from '../../localDb/client/lifecycleDbClient.js';
import { retainDbClient } from '../../localDb/client/pendingOperations.js';
import { awaitProtectedOwnerClose, createProtectedOwnerFence } from '../protectedOwnerFence.js';
import { quiescePersonalPublications } from '../personalPublicationBoundary.js';
import {
  blockPersonalOutreachPublications,
  confirmPersonalOutreachOwnerWorkerTerminated,
  installPersonalOutreachPublicationGate,
  releasePersonalOutreachForSameOwnerRepair,
  withPersonalOutreachPublication,
} from '../../scheduler-host/personalOutreachPublicationGate.js';

afterAll(() => fs.rmSync(fixture.root, { recursive: true, force: true }));

describe('owner boundary with an open worker SQLite transaction', () => {
  it.each([['inline', true], ['inline', false], ['file', true], ['file', false]] as const)(
    'settles or rolls back the old transaction before publishing the next owner (%s, commit=%s)', async (mode, commit) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-fence-db-'));
    const dbPath = path.join(dir, 'owner.db');
    const drizzleDir = path.join(dir, 'migrations');
    fs.mkdirSync(drizzleDir);
    const workerScriptPath = mode === 'file' ? await buildDbWorkerBundle(path.join(dir, 'bundle')) : undefined;
    const manager = createLifecycleDbClientManager({
      getCurrentDbPath: () => dbPath, closeMainDb() {}, quarantineMainDb() {},
      createWorkerClient: options => createDbClient(options),
      createInprocClient: async () => { throw new Error('in-process transport is not safe for this test'); },
      setCurrentDbClient, clearCurrentDbClient,
      log: { info() {}, warn() {}, error() {} },
    });
    let releaseRetained: (() => void) | undefined;
    let releaseBoundary: (() => void) | undefined;
    const fence = createProtectedOwnerFence({ current: getCurrentDbClientSnapshot,
      pending: isAppSessionBoundaryPending, subscribe: onAppSessionInvalidated });
    try {
      const result = await manager.ensure('old-owner', { useInlineWorker: mode === 'inline', workerScriptPath, drizzleDir,
        betterSqliteModulePath: require.resolve('better-sqlite3'), sqliteVecExtPath: path.join(dir, 'no-vector') });
      expect(result.mode).toBe('worker');
      const client = tryGetDbClient()!;
      expect(client.disposeProtectedFence).toBeTypeOf('function');
      await client.exec('CREATE TABLE changes (value TEXT NOT NULL)');
      commitActiveAppSession('cloud', 'old-owner');
      fence.assertCurrent();
      releaseRetained = retainDbClient(client);
      await client.exec('BEGIN IMMEDIATE');
      await client.exec("INSERT INTO changes VALUES ('settled')");
      releaseBoundary = beginAppSessionBoundary();
      let committed = false;
      const transition = awaitProtectedOwnerClose({ needsAck: fence.requiresAcknowledgement, current: tryGetDbClient,
        closeStrict: () => manager.disposeProtectedFence('test-owner-switch'), closeOrdinary: () => manager.dispose('test-owner-switch'),
        acknowledge: fence.acknowledge, wait: promise => promise,
      }).then(() => { commitActiveAppSession('cloud', 'new-owner'); committed = true; });
      // The retained transaction is actually open in SQLite, not just an unresolved close mock.
      await Promise.resolve();
      expect(committed).toBe(false);
      expect(getActiveAppSession().dataOwnerId).toBe('old-owner');
      const observer = new Database(dbPath, { readonly: true });
      try { expect(observer.prepare('SELECT value FROM changes').all()).toEqual([]); } finally { observer.close(); }
      if (commit) await client.exec('COMMIT');
      expect(committed).toBe(false);
      releaseRetained(); releaseRetained = undefined;
      await transition;
      expect(getActiveAppSession().dataOwnerId).toBe('new-owner');
      const persisted = new Database(dbPath, { readonly: true });
      try { expect(persisted.prepare('SELECT value FROM changes').all()).toEqual(commit ? [{ value: 'settled' }] : []); } finally { persisted.close(); }
      expect(fence.requiresAcknowledgement()).toBe(false);
    } finally {
      releaseRetained?.(); releaseBoundary?.(); fence.dispose();
      await manager.dispose('test-cleanup'); clearCurrentDbClient();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  // DB tier: a real worker holds an uncommitted publication across owner
  // teardown. Without the admission/drain boundary a new owner can become
  // visible while the outgoing worker can still commit.
  it.each(['switch', 'repair'] as const)(
    '%s waits for a real in-flight publication before changing the owner generation', async (kind) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publication-owner-db-'));
    const dbPath = path.join(dir, 'owner.db');
    const drizzleDir = path.join(dir, 'migrations');
    fs.mkdirSync(drizzleDir);
    const manager = createLifecycleDbClientManager({
      getCurrentDbPath: () => dbPath, closeMainDb() {}, quarantineMainDb() {},
      createWorkerClient: options => createDbClient(options),
      createInprocClient: async () => { throw new Error('worker required'); },
      setCurrentDbClient, clearCurrentDbClient,
      log: { info() {}, warn() {}, error() {} },
    });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let releaseBoundary: (() => void) | undefined;
    let uninstall: (() => void) | undefined;
    let publication: Promise<unknown> | undefined;
    try {
      await manager.ensure('old-owner', { useInlineWorker: true, drizzleDir,
        betterSqliteModulePath: require.resolve('better-sqlite3'), sqliteVecExtPath: path.join(dir, 'no-vector') });
      const client = tryGetDbClient()!;
      await client.exec('CREATE TABLE publications (body TEXT NOT NULL)');
      commitActiveAppSession('cloud', 'old-owner');
      const previousGeneration = getActiveAppSession().generation;
      uninstall = installPersonalOutreachPublicationGate('old-scope', 'old-owner');
      publication = withPersonalOutreachPublication('old-scope', async () => {
        await client.exec('BEGIN IMMEDIATE');
        await client.exec("INSERT INTO publications VALUES ('old-owner')");
        started.resolve();
        await release.promise;
        await client.exec('COMMIT');
      });
      await started.promise;
      releaseBoundary = beginAppSessionBoundary();
      let publishedOwner = false;
      const transition = (async () => {
        await quiescePersonalPublications();
        if (kind === 'switch') {
          await manager.disposeProtectedFence('publication-owner-switch');
          confirmPersonalOutreachOwnerWorkerTerminated();
          await quiescePersonalPublications();
          commitActiveAppSession('cloud', 'new-owner');
        } else {
          releasePersonalOutreachForSameOwnerRepair('old-scope');
          commitActiveAppSession('cloud', 'old-owner', true);
        }
        publishedOwner = true;
      })();
      await expect(withPersonalOutreachPublication('old-scope', async () => {}))
        .rejects.toThrow('admission is closed');
      expect(publishedOwner).toBe(false);
      expect(getActiveAppSession().dataOwnerId).toBe('old-owner');
      const observer = new Database(dbPath, { readonly: true });
      try { expect(observer.prepare('SELECT body FROM publications').all()).toEqual([]); } finally { observer.close(); }
      release.resolve();
      await publication;
      await transition;
      expect(getActiveAppSession().dataOwnerId).toBe(kind === 'switch' ? 'new-owner' : 'old-owner');
      expect(getActiveAppSession().generation).toBeGreaterThan(previousGeneration);
      if (kind === 'repair') {
        expect(await client.query('SELECT body FROM publications')).toEqual([{ body: 'old-owner' }]);
      } else {
        expect(tryGetDbClient()).toBeNull();
        const persisted = new Database(dbPath, { readonly: true });
        try { expect(persisted.prepare('SELECT body FROM publications').all()).toEqual([{ body: 'old-owner' }]); }
        finally { persisted.close(); }
      }
    } finally {
      release.resolve();
      await publication?.catch(() => {});
      releaseBoundary?.();
      if (uninstall) {
        blockPersonalOutreachPublications();
        await manager.disposeProtectedFence('test-cleanup');
        confirmPersonalOutreachOwnerWorkerTerminated();
        await quiescePersonalPublications();
        uninstall();
      } else {
        await manager.dispose('test-cleanup');
      }
      clearCurrentDbClient();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
