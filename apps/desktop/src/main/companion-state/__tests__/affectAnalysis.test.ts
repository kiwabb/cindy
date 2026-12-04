import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { bindCompanionAffectAnalysis } from '../affectAnalysis.js';
import { finishCompanionStateTurn, withCompanionStateTurn } from '../nativeTurns.js';
import { withBotProfileLocks } from '../../maker-ipc/botProfileLock.js';

it('analyzes only attested durable completions, once per source, with a bounded assistant excerpt', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'companion-affect-fixture-')));
  const binding = { ownerId: 'owner', ownerEpoch: 'epoch', botId: 'bot', sessionId: 'session', instanceId: 'instance', deviceId: 'device' };
  const session = { id: 'session', instanceId: 'instance', remoteHostId: null };
  let durable = true;
  const verify = vi.fn(async () => durable);
  const reportFailure = vi.fn();
  const classification = JSON.stringify({ sentiment: 'positive', intensity: .6, topic: 'plans', summary: 'Looking forward', followUp: true });
  const request = vi.fn(async (_prompt: string, _signal: AbortSignal) => classification);
  const writes = Array.from({ length: 5 }, () => Promise.withResolvers<{ finished: Promise<unknown> }>());
  let writeIndex = 0;
  // Match the Desktop's per-bot serialization, and await the actual disk
  // transaction (including lock release) instead of polling for a snapshot.
  const withCanonicalWrite = <T,>(write: () => Promise<T>): Promise<T> => {
    const finished = withBotProfileLocks([binding.botId], write);
    writes[writeIndex++]?.resolve({ finished });
    return finished;
  };
  const waitForWrite = async (index: number) => {
    const { finished } = await writes[index].promise;
    await finished;
  };
  const setup = () => bindCompanionAffectAnalysis({
    session, binding, ownerRoot: root, assertCurrent() {}, verify, request, reportFailure, withCanonicalWrite,
  });
  let observer = setup();
  const send = async (generation: number, logicalTurnId: string, outcome: 'completed' | 'failed' = 'completed', userKey = logicalTurnId) => {
    await withCompanionStateTurn(session, { origin: 'user', logicalTurnId, userMessageId: 'user-' + userKey, userText: 'original owner text' },
      async reserve => { reserve?.(generation); return { accepted: true }; });
    finishCompanionStateTurn(session, generation, outcome, 'assistant-' + generation, '🐈'.repeat(500) + 'TAIL_EXCLUDED');
  };
  try {
    await send(1, 'failed', 'failed');
    expect(verify).not.toHaveBeenCalled();
    durable = false;
    await send(2, 'missing-row');
    await vi.waitFor(() => expect(reportFailure).toHaveBeenCalledTimes(1));
    expect(request).not.toHaveBeenCalled();
    durable = true;
    await send(3, 'success');
    await waitForWrite(1);
    expect(await observer.read()).toHaveLength(1);
    const [prompt] = request.mock.calls[0];
    expect(prompt).toContain('original owner text');
    expect(prompt).toContain('🐈'.repeat(500));
    expect(prompt).not.toContain('TAIL_EXCLUDED');
    expect((await observer.read())[0]).toMatchObject({ followUp: true, source: { userMessageId: 'user-success', assistantMessageId: 'assistant-3' } });
    observer.dispose();
    observer = setup();
    await send(4, 'retry-with-new-logical-token', 'completed', 'success');
    await waitForWrite(2);
    expect(verify).toHaveBeenCalledTimes(3);
    expect(request).toHaveBeenCalledOnce();
    await send(5, 'later');
    await waitForWrite(4);
    expect(await observer.read()).toHaveLength(2);
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    observer.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
