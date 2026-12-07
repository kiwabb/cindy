/**
 * Production entry: opt-in native send/terminal composition. Rule: failed or cancelled turns
 * must not become user facts; existing transaction tests have no fact binding.
 * Minimal failure: late success for a replaced Session/generation. Tier: unit, explicit queue fixture.
 */
import { describe, expect, it, vi } from 'vitest';
import type { FactMemoryQueue } from '@cindy/maker-core';
import { bindNativeFactMemory, withNativeFactMemoryTurn, finishNativeFactMemoryTurn, settleNativeFactReply } from '../nativeFactMemory.js';
const source = { logicalTurnId: 'turn-fixture', userMessageId: 'message-fixture', userText: 'fixture only', origin: 'user' as const };
function setup() {
  const session = { id: 'fixture-session', instanceId: 'fixture-instance', remoteHostId: null };
  const queue = { prepare: vi.fn(() => ({ generation: 1 })), finish: vi.fn(), drain: vi.fn(async () => {}), dispose: vi.fn() };
  const errors = vi.fn();
  const dispose = bindNativeFactMemory(session, queue as unknown as FactMemoryQueue, () => {}, errors);
  return { session, queue, dispose, errors };
}
describe('native fact binding, fixture queue', () => {
  it('leaves unbound sends unchanged and accepts completion only for the bound instance/generation', async () => {
    const { session, queue, dispose } = setup();
    const replacement = { ...session, instanceId: 'replacement' };
    await withNativeFactMemoryTurn(replacement, source, async reserved => { expect(reserved).toBeUndefined(); return { accepted: true }; });
    await withNativeFactMemoryTurn(session, source, async reserved => { reserved?.(1); return { accepted: true }; });
    finishNativeFactMemoryTurn(replacement, 1, 'completed');
    finishNativeFactMemoryTurn(session, 2, 'completed');
    expect(queue.finish).not.toHaveBeenCalled();
    finishNativeFactMemoryTurn(session, 1, 'completed', 'fixture assistant reply');
    finishNativeFactMemoryTurn(session, 1, 'completed', 'duplicate callback');
    await vi.waitFor(() => expect(queue.drain).toHaveBeenCalledTimes(1));
    expect(queue.finish).toHaveBeenCalledTimes(1);
    expect(queue.finish).toHaveBeenCalledWith({ generation: 1 }, 'completed', 1, 'fixture assistant reply');
    dispose(); expect(queue.dispose).toHaveBeenCalledOnce();
  });
  // Pi command acknowledgements can carry visible text but are not model replies.
  it.each(['pi/extension_command', 'pi/managed_package_receipt'])('settles %s without scheduling analysis', async kind => {
    const { session, queue, dispose } = setup();
    try {
      await withNativeFactMemoryTurn(session, source, async reserved => {
        reserved?.(1);
        return { accepted: true };
      });
      settleNativeFactReply(session, 1, 'fixture Pi acknowledgement', kind);
      await vi.waitFor(() => expect(queue.finish).toHaveBeenCalledWith({ generation: 1 }, 'failed', 1, 'fixture Pi acknowledgement'));
      expect(queue.drain).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });
  it('discards undispatched and failed turns without draining analysis', async () => {
    const { session, queue, dispose } = setup();
    await withNativeFactMemoryTurn(session, source, async reserved => { reserved?.(1); return { accepted: false, reason: 'cancelled-before-dispatch' }; });
    await vi.waitFor(() => expect(queue.finish).toHaveBeenCalledWith({ generation: 1 }, 'failed', 1, undefined));
    expect(queue.drain).not.toHaveBeenCalled(); dispose();
  });
  it('does not turn fact preparation failure into a broken native send', async () => {
    const { session, queue, dispose, errors } = setup();
    queue.prepare.mockImplementation(() => { throw new Error('fixture scope change'); });
    const result = await withNativeFactMemoryTurn(session, source, async reserved => { reserved?.(1); return { accepted: true }; });
    expect(result.accepted).toBe(true); await vi.waitFor(() => expect(errors).toHaveBeenCalledOnce());
    finishNativeFactMemoryTurn(session, 1, 'completed');
    expect(queue.drain).not.toHaveBeenCalled(); dispose();
  });
  it('ignores non-owner input and a late terminal after dispose', async () => {
    const { session, queue, dispose } = setup();
    await withNativeFactMemoryTurn(session, undefined, async reserved => { expect(reserved).toBeUndefined(); return { accepted: true }; });
    expect(queue.prepare).not.toHaveBeenCalled(); dispose();
    finishNativeFactMemoryTurn(session, 1, 'completed'); expect(queue.finish).not.toHaveBeenCalled();
  });
  it('orders a terminal result after an asynchronous reservation', async () => {
    const { session, queue, dispose } = setup();
    const pending = Promise.withResolvers<{ generation: number }>();
    const asyncQueue = { ...queue, prepare: vi.fn(() => pending.promise) };
    dispose();
    const unbind = bindNativeFactMemory(session, asyncQueue, () => {}, vi.fn());
    try {
      await withNativeFactMemoryTurn(session, source, async reserved => { reserved?.(1); return { accepted: true }; });
      finishNativeFactMemoryTurn(session, 1, 'completed', 'reply');
      expect(asyncQueue.finish).not.toHaveBeenCalled();
      pending.resolve({ generation: 1 });
      await vi.waitFor(() => expect(asyncQueue.drain).toHaveBeenCalledOnce());
      expect(asyncQueue.finish).toHaveBeenCalledWith({ generation: 1 }, 'completed', 1, 'reply');
    } finally { unbind(); }
  });
  it('preserves terminal order when an earlier reservation is slower', async () => {
    const { session, queue, dispose } = setup();
    const first = Promise.withResolvers<{ generation: number }>();
    const asyncQueue = { ...queue, prepare: vi.fn((input: { generation: number }) =>
      input.generation === 1 ? first.promise : Promise.resolve({ generation: input.generation })) };
    dispose();
    const unbind = bindNativeFactMemory(session, asyncQueue, () => {}, vi.fn());
    try {
      await withNativeFactMemoryTurn(session, source, async reserved => { reserved?.(1); return { accepted: true }; });
      await withNativeFactMemoryTurn(session, source, async reserved => { reserved?.(2); return { accepted: true }; });
      finishNativeFactMemoryTurn(session, 1, 'completed');
      finishNativeFactMemoryTurn(session, 2, 'completed');
      expect(asyncQueue.finish).not.toHaveBeenCalled();
      first.resolve({ generation: 1 });
      await vi.waitFor(() => expect(asyncQueue.finish).toHaveBeenCalledTimes(2));
      expect(asyncQueue.finish).toHaveBeenNthCalledWith(1, { generation: 1 }, 'completed', 1, undefined);
      expect(asyncQueue.finish).toHaveBeenNthCalledWith(2, { generation: 2 }, 'completed', 2, undefined);
    } finally { unbind(); }
  });
});
