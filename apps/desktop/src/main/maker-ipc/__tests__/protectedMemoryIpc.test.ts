// Unit: owner-only IPC must reject untrusted payloads and never return filesystem paths or binary data.
import { expect, it, vi } from 'vitest';
import { registerProtectedMemoryIpc } from '../protectedMemoryIpc.js';

it('requires explicit actions and rejects path, owner and invalid restore inputs', async () => {
  const handlers = new Map<string, (event: never, raw: unknown) => Promise<unknown>>();
  const service = { status: vi.fn(async () => ({ state: 'not-staged' as const })), stage: vi.fn(), confirm: vi.fn(), resolveConflict: vi.fn() };
  const dispose = registerProtectedMemoryIpc({
    ipc: { handle: (channel, handler) => { handlers.set(channel, handler as never); }, removeHandler: channel => { handlers.delete(channel); } },
    assertTrusted() {}, captureOwner: () => ({ assertCurrent() {} }), getService: () => service as never,
  });
  const call = (name: string, input: unknown) => handlers.get(`local-db:bots:protected-memory:${name}`)!(null as never, input);
  expect(await call('status', { botId: 'bot' })).toEqual({ state: 'not-staged' });
  expect(service.stage).not.toHaveBeenCalled();
  await expect(call('stage', { botId: 'bot', path: '/private/path' })).rejects.toThrow();
  await expect(call('open-legacy-folders', { botId: 'bot', path: '/private/path' })).rejects.toThrow();
  await expect(call('restart-review', { botId: 'bot', expectedManifest: 'x', expectedRevision: 0 })).rejects.toThrow();
  await expect(call('discard-staging-archive', { botId: 'bot', archiveId: '../../fts.db' })).rejects.toThrow();
  await expect(call('confirm', { botId: 'bot', ownerId: 'other', manifest: 'a'.repeat(64) })).rejects.toThrow();
  await expect(call('resolve', { botId: 'bot', id: 1, expectedRevision: 0, expectedManifest: 'a'.repeat(64), decision: 'keep-current', allowRestoreDeleted: true })).rejects.toThrow();
  expect(service.stage).not.toHaveBeenCalled();
  expect(service.confirm).not.toHaveBeenCalled();
  expect(service.resolveConflict).not.toHaveBeenCalled();
  dispose(); expect(handlers.size).toBe(0);
});

it('invalidates a pending status when the owner changes', async () => {
  const handlers = new Map<string, (event: never, raw: unknown) => Promise<unknown>>();
  let current = true;
  const status = vi.fn(async () => { current = false; return { state: 'not-staged' as const }; });
  registerProtectedMemoryIpc({
    ipc: { handle: (channel, handler) => { handlers.set(channel, handler as never); }, removeHandler: channel => { handlers.delete(channel); } },
    assertTrusted() {}, captureOwner: () => ({ assertCurrent() { if (!current) throw Error('OWNER_CHANGED'); } }),
    getService: () => ({ status }) as never,
  });
  await expect(handlers.get('local-db:bots:protected-memory:status')!(null as never, { botId: 'bot' })).rejects.toThrow('OWNER_CHANGED');
});
