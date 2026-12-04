import { expect, it, vi } from 'vitest';
import { createProtectedFactMemoryQueue } from '../protectedFactMemoryQueue.js';

it('waits for worker preparation before finishing and analyzing a completed native turn', async () => {
  const route = { providerId: 'openai', model: 'chosen', protocol: 'cindy-subscription' as const, agentDeviceId: null };
  const { promise: prepared, resolve } = Promise.withResolvers<{ token: string; generation: number }>();
  const worker = { factPrepare: vi.fn(() => prepared), factFinish: vi.fn(async () => null),
    factClaim: vi.fn().mockResolvedValueOnce({ jobId: 'job', revision: 0, route, userText: 'I like tea', facts: [] }).mockResolvedValue(null),
    factComplete: vi.fn(async () => null), factFail: vi.fn(async () => null) };
  const analyze = vi.fn(async () => ({ route, changes: [{ action: 'NOOP' }] }));
  const committed = vi.fn();
  const queue = createProtectedFactMemoryQueue({ worker: worker as never, selectionGeneration: 'selection', route,
    analysis: { route, analyze }, assertCurrent() {}, onCommitted: committed, reportFailure: vi.fn() });
  const token = queue.prepare({ sessionId: 'session', logicalTurnId: 'turn', userMessageId: 'message', generation: 1,
    origin: 'user', userText: 'I like tea' });
  queue.finish(token, 'completed', 1, 'Noted');
  const draining = queue.drain();
  expect(worker.factFinish).not.toHaveBeenCalled();
  resolve({ token: 'worker-token', generation: 1 });
  await draining;
  expect(worker.factFinish).toHaveBeenCalledWith('selection', expect.objectContaining({ token: 'worker-token', outcome: 'completed' }));
  expect(analyze).toHaveBeenCalledWith(expect.objectContaining({ userText: 'I like tea' }));
  expect(worker.factComplete).toHaveBeenCalledWith('selection', expect.objectContaining({ jobId: 'job', changes: [{ action: 'NOOP' }] }));
  expect(committed).toHaveBeenCalledOnce();
  queue.dispose();
});
