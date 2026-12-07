import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ root: '', pending: false, marked: false, release: vi.fn(), client: {} }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'owner-generation',
  getActiveAppSession: () => ({ dataOwnerId: 'owner' }),
  isAppSessionBoundaryPending: () => state.pending,
  ownerScopedUserDataPath: () => state.root,
}));
vi.mock('../../cindy-make/personalSharedSchema.js', () => ({ isPersonalSharedSchema155: () => true }));
vi.mock('../../cindy-make/versionRuntimeIdentity.js', () => ({ isCindyPersonalRuntime: () => true }));
vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientSnapshot: () => ({ userId: 'owner', client: state.client, clientEpoch: 1 }),
}));
vi.mock('../../maker-ipc/protectedMemoryWorker.desktop.js', () => ({ protectedMemoryWorker: { markerStatus: async () => ({ marked: state.marked }) } }));
vi.mock('../../device-link/crossProcessLock.js', () => ({
  withSecurityBoundaryLock: async (_path: string, _options: unknown, work: (status: { held: true }) => Promise<unknown>) => {
    try { return await work({ held: true }); } finally { state.release(); }
  },
}));
import { drainMemoryCloudGate, withLegacyMemoryAccess, withMemoryCloudGate } from '../memoryCloudGate.js';

beforeEach(async () => {
  state.root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'memory-gate-')));
  state.pending = false;
  state.marked = false;
  state.release.mockClear();
});
afterEach(async () => { await fs.rm(state.root, { recursive: true, force: true }); });

it('drains detached nested work before releasing the lock and rejects work after the boundary', async () => {
  const started = Promise.withResolvers<void>();
  const childStarted = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const outer = withMemoryCloudGate('bot', async () => {
    void withMemoryCloudGate('bot', async () => { childStarted.resolve(); await finish.promise; });
    await childStarted.promise;
    started.resolve();
  });
  await started.promise;
  state.pending = true;
  let drained = false;
  const drain = drainMemoryCloudGate().then(() => { drained = true; });
  await Promise.resolve();
  expect(drained).toBe(false);
  expect(state.release).not.toHaveBeenCalled();
  await expect(withMemoryCloudGate('bot', async () => {})).rejects.toThrow('COMPANION_OWNER_CHANGED');
  finish.resolve();
  await expect(outer).rejects.toThrow('COMPANION_OWNER_CHANGED');
  await drain;
  expect(state.release).toHaveBeenCalledOnce();
});

it('releases the lock after an operation fails', async () => {
  await expect(withMemoryCloudGate('bot', async () => { throw new Error('failure'); })).rejects.toThrow('failure');
  expect(state.release).toHaveBeenCalledOnce();
});

it('does not run a legacy operation once the marker appears', async () => {
  const read = vi.fn(async () => 'legacy');
  expect(await withLegacyMemoryAccess('bot:bot', read)).toBe('legacy');
  state.marked = true;
  await expect(withLegacyMemoryAccess('bot:bot', read)).rejects.toThrow('COMPANION_PROTECTED_LEGACY_PATH_BLOCKED');
  expect(read).toHaveBeenCalledOnce();
});
