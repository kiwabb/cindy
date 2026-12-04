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
});
