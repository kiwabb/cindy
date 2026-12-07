import { expect, it, vi } from 'vitest';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { awaitProtectedOwnerClose, createProtectedOwnerFence } from '../protectedOwnerFence.js';
import { createDbTransportError, DB_TRANSPORT_OUTCOME_UNKNOWN } from '../../localDb/client/DbTransport.js';
import { quiescePersonalPublications } from '../personalPublicationBoundary.js';
import { confirmPersonalOutreachOwnerWorkerTerminated, installPersonalOutreachPublicationGate,
  withPersonalOutreachPublication } from '../../scheduler-host/personalOutreachPublicationGate.js';

it('keeps protected work fenced after owner invalidation until the exact old worker closes', () => {
  const old = { disposeProtectedFence: vi.fn() } as unknown as DbClient;
  const next = { disposeProtectedFence: vi.fn() } as unknown as DbClient;
  let client = old, pending = false, invalidate = () => {};
  const fence = createProtectedOwnerFence({ current: () => ({ client }), pending: () => pending,
    subscribe: callback => { invalidate = callback; return () => {}; } });
  fence.assertCurrent();
  pending = true; invalidate(); client = next; pending = false;
  expect(() => fence.assertCurrent()).toThrow('PROTECTED_OWNER_FENCE_UNAVAILABLE');
  fence.acknowledge(next);
  expect(() => fence.assertCurrent()).toThrow('PROTECTED_OWNER_FENCE_UNAVAILABLE');
  fence.acknowledge(old);
  expect(fence.assertCurrent()).toBeUndefined();
  fence.dispose();
});

it('does not authorize in-process or unacknowledged same-owner repair', () => {
  const worker = { disposeProtectedFence: vi.fn() } as unknown as DbClient;
  const fallback = {} as DbClient;
  let client = worker, invalidate = () => {};
  const fence = createProtectedOwnerFence({ current: () => ({ client }), pending: () => false,
    subscribe: callback => { invalidate = callback; return () => {}; } });
  fence.assertCurrent();
  invalidate();
  expect(() => fence.assertCurrent()).toThrow('PROTECTED_OWNER_FENCE_UNAVAILABLE');
  fence.acknowledge(worker); client = fallback;
  expect(() => fence.assertCurrent()).toThrow('PROTECTED_OWNER_FENCE_UNAVAILABLE');
  fence.dispose();
});

it('does not publish the next owner until the old worker acknowledges termination', async () => {
  const client = { disposeProtectedFence: vi.fn() } as unknown as DbClient;
  let invalidate = () => {}, resolveClose = () => {}, committed = false;
  const fence = createProtectedOwnerFence({ current: () => ({ client }), pending: () => false,
    subscribe: callback => { invalidate = callback; return () => {}; } });
  fence.assertCurrent(); invalidate();
  const close = new Promise<void>(resolve => { resolveClose = resolve; });
  const transition = awaitProtectedOwnerClose({ needsAck: fence.requiresAcknowledgement, current: () => client,
    closeStrict: () => close, closeOrdinary: async () => {}, acknowledge: fence.acknowledge, wait: promise => promise,
  }).then(() => { committed = true; });
  await Promise.resolve();
  expect(committed).toBe(false);
  resolveClose(); await transition;
  expect(committed).toBe(true);
  fence.dispose();
});

it('does not publish the next owner when the old worker termination is unknown', async () => {
  const client = { disposeProtectedFence: vi.fn() } as unknown as DbClient;
  let invalidate = () => {}, committed = false;
  const fence = createProtectedOwnerFence({ current: () => ({ client }), pending: () => false,
    subscribe: callback => { invalidate = callback; return () => {}; } });
  fence.assertCurrent(); invalidate();
  await expect(awaitProtectedOwnerClose({ needsAck: fence.requiresAcknowledgement, current: () => client,
    closeStrict: () => Promise.reject(new Error('unknown')), closeOrdinary: async () => {},
    acknowledge: fence.acknowledge, wait: promise => promise,
  }).then(() => { committed = true; })).rejects.toThrow('PROTECTED_MEMORY_OWNER_CLOSE_UNCONFIRMED');
  expect(committed).toBe(false);
  expect(() => fence.assertCurrent()).toThrow('PROTECTED_OWNER_FENCE_UNAVAILABLE');
  fence.dispose();
});

// Unit: a lost publication response cannot authorize an owner transition.
// The worker integration tests cover real SQLite transactions; this isolates
// the unknown-response branch and the repair-without-worker-close contract.
it('keeps repair blocked on unknown publication and waits for worker exit on switch', async () => {
  const uninstall = installPersonalOutreachPublicationGate('old-scope', 'old-owner');
  const workerExit = Promise.withResolvers<void>();
  let committed = false;
  try {
    await expect(withPersonalOutreachPublication('old-scope', async () => {
      throw createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'response lost');
    })).rejects.toMatchObject({ code: DB_TRANSPORT_OUTCOME_UNKNOWN });
    await expect(quiescePersonalPublications()).rejects.toThrow('outcome remains unknown');
    const transition = quiescePersonalPublications(() => workerExit.promise).then(() => { committed = true; });
    await Promise.resolve();
    expect(committed).toBe(false);
    await expect(withPersonalOutreachPublication('old-scope', async () => {}))
      .rejects.toThrow('admission is closed');
    workerExit.resolve();
    await transition;
    expect(committed).toBe(true);
  } finally {
    workerExit.resolve();
    confirmPersonalOutreachOwnerWorkerTerminated();
    await quiescePersonalPublications();
    uninstall();
  }
});

it('does not publish a new owner if the old worker termination fails', async () => {
  const uninstall = installPersonalOutreachPublicationGate('old-scope', 'old-owner');
  let committed = false;
  try {
    await expect(withPersonalOutreachPublication('old-scope', async () => {
      throw createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'response lost');
    })).rejects.toMatchObject({ code: DB_TRANSPORT_OUTCOME_UNKNOWN });
    await expect(quiescePersonalPublications(async () => { throw new Error('worker still alive'); })
      .then(() => { committed = true; })).rejects.toThrow('worker still alive');
    expect(committed).toBe(false);
    await expect(quiescePersonalPublications()).rejects.toThrow('outcome remains unknown');
  } finally {
    confirmPersonalOutreachOwnerWorkerTerminated();
    await quiescePersonalPublications();
    uninstall();
  }
});
