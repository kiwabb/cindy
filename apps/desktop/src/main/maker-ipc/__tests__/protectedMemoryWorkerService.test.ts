// Unit: worker requests must use the owner/canonical identity captured by Main, and stale results are discarded.
import { expect, it, vi } from 'vitest';
import { createProtectedMemoryWorkerService } from '../protectedMemoryWorkerService.js';

it('constructs a scoped request and discards responses after owner invalidation', async () => {
  let valid = true;
  const tx = vi.fn(async () => { valid = false; return { state: 'not-staged' }; });
  const service = createProtectedMemoryWorkerService(async () => ({ ownerId: 'owner', ownerEpoch: 'epoch', clientEpoch: 1, canonicalSessionId: 'session',
    assertCurrent() { if (!valid) throw Error('OWNER_CHANGED'); }, tx }), async () => { throw Error('UNUSED'); });
  await expect(service.status('bot')).rejects.toThrow('OWNER_CHANGED');
  expect(tx).toHaveBeenCalledWith('protectedMemory.execute', { op: 'status', botId: 'bot', ownerId: 'owner', ownerEpoch: 'epoch', clientEpoch: 1, canonicalSessionId: 'session' });
});

it('passes a review decision with its manifest and exact revision to the worker', async () => {
  const tx = vi.fn(async () => ({ state: 'pending', revision: 3, manifest: 'a'.repeat(64), conflicts: [] }));
  const service = createProtectedMemoryWorkerService(async () => ({ ownerId: 'owner', ownerEpoch: 'epoch', clientEpoch: 1, canonicalSessionId: 'session',
    assertCurrent() {}, tx }), async () => { throw Error('UNUSED'); });
  await service.resolveConflict('bot', { id: 2, expectedManifest: 'a'.repeat(64), expectedRevision: 3, decision: 'keep-current' });
  expect(tx).toHaveBeenCalledWith('protectedMemory.execute', expect.objectContaining({ op: 'resolve', botId: 'bot', id: 2,
    expectedManifest: 'a'.repeat(64), expectedRevision: 3, decision: 'keep-current', ownerId: 'owner', canonicalSessionId: 'session' }));
});

it('pins the original canonical session for every operation of a background run', async () => {
  const tx = vi.fn(async () => ({ generation: 'selected', active: true }));
  const resolve = vi.fn(async () => ({ ownerId: 'owner', ownerEpoch: 'epoch', clientEpoch: 1, canonicalSessionId: 'old-session',
    assertCurrent() {}, tx }));
  const service = createProtectedMemoryWorkerService(resolve, resolve);
  const run = await service.bind('bot');
  await run.selection();
  await run.nightlyStatus();
  expect(resolve).toHaveBeenCalledOnce();
  expect(tx).toHaveBeenNthCalledWith(1, 'protectedMemory.execute', expect.objectContaining({ canonicalSessionId: 'old-session', op: 'selection' }));
  expect(tx).toHaveBeenNthCalledWith(2, 'protectedMemory.execute', expect.objectContaining({ canonicalSessionId: 'old-session', op: 'nightlyStatus' }));
});

it('revokes by owner without requiring a canonical session or active selection', async () => {
  const tx = vi.fn(async () => ({ enabled: false, revision: 'new', configuration: null }));
  const service = createProtectedMemoryWorkerService(async () => { throw Error('NO_CANONICAL'); },
    async () => ({ ownerId: 'owner', ownerEpoch: 'epoch', clientEpoch: 1, assertCurrent() {}, tx }));
  expect(await service.nightlyRevoke('bot', 'old')).toEqual({ enabled: false, revision: 'new', configuration: null });
  expect(tx).toHaveBeenCalledWith('protectedMemory.execute', { op: 'nightlySet', expectedRevision: 'old',
    configuration: null, botId: 'bot', ownerId: 'owner', ownerEpoch: 'epoch', clientEpoch: 1 });
});
