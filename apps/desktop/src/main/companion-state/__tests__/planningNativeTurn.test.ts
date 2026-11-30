import { describe, expect, it, vi } from 'vitest';
import { assertCompanionCompletion, captureCompanionOwnerTurn, finishCompanionStateTurn, withCompanionStateTurn } from '../nativeTurns.js';
import type { Binding } from '../types.js';

const binding: Binding = { ownerId: 'owner', ownerEpoch: 'epoch', botId: 'bot', sessionId: 'session', instanceId: 'instance', deviceId: 'device' };
const source = { logicalTurnId: 'root', userMessageId: 'input', userText: 'Fixture', origin: 'user' } as const;

// Host contract: tools can attach to a reserved owner turn even when state
// analysis is off. The existing product terminal controls the write boundary.
describe('planning owner turn', () => {
  it('accepts only the exact active instance and expires the proof with settlement', async () => {
    const session = { id: binding.sessionId, instanceId: binding.instanceId, remoteHostId: null };
    await withCompanionStateTurn(session, source, async reserve => { reserve?.(2); return { accepted: true }; });
    expect(captureCompanionOwnerTurn({ ...session }, 2)).toBeUndefined();
    expect(captureCompanionOwnerTurn(session, 1)).toBeUndefined();
    const owner = captureCompanionOwnerTurn(session, 2)!;
    const completed = vi.fn(async proof => { assertCompanionCompletion(proof); });
    const settled = vi.fn();
    owner.stage({ binding, assertCurrent() {}, completed, settled });
    expect(() => owner.stage({ binding, assertCurrent() {}, completed, settled })).toThrow();
    finishCompanionStateTurn(session, 1, 'completed', 'assistant');
    expect(completed).not.toHaveBeenCalled();
    finishCompanionStateTurn(session, 2, 'completed', 'assistant');
    expect(completed).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(settled).toHaveBeenCalledExactlyOnceWith({ status: 'saved' }));
    expect(captureCompanionOwnerTurn(session, 2)).toBeUndefined();
    await vi.waitFor(() => expect(() => assertCompanionCompletion(completed.mock.calls[0][0])).toThrow());
  });

  it('does not expose a turn after failure, unsuccessful acceptance or with no owner source', async () => {
    const session = { id: binding.sessionId, instanceId: binding.instanceId, remoteHostId: null };
    await withCompanionStateTurn(session, source, async reserve => { reserve?.(3); return { accepted: false, reason: 'cancelled-before-dispatch' }; });
    expect(captureCompanionOwnerTurn(session, 3)).toBeUndefined();
    await withCompanionStateTurn(session, undefined, async reserve => { reserve?.(4); return { accepted: true }; });
    expect(captureCompanionOwnerTurn(session, 4)).toBeUndefined();
    await withCompanionStateTurn(session, source, async reserve => { reserve?.(5); return { accepted: true }; });
    const completed = vi.fn(async () => {});
    const settled = vi.fn();
    captureCompanionOwnerTurn(session, 5)!.stage({ binding, assertCurrent() {}, completed, settled });
    finishCompanionStateTurn(session, 5, 'failed');
    finishCompanionStateTurn(session, 5, 'completed', 'late-assistant');
    expect(completed).not.toHaveBeenCalled();
    expect(settled).toHaveBeenCalledExactlyOnceWith({ status: 'not_saved', reason: 'turn_failed' });
    expect(captureCompanionOwnerTurn(session, 5)).toBeUndefined();
  });
});

it('settles missing assistant identity or durable rows as not saved and CAS as conflict', async () => {
  const session = { id: binding.sessionId, instanceId: binding.instanceId, remoteHostId: null };
  const completed = vi.fn(async () => {});
  const settled = vi.fn();
  for (const [generation, assistant, error, result] of [
    [1, undefined, undefined, { status: 'not_saved', reason: 'assistant_missing' }],
    [2, 'assistant', 'COMPANION_PLANNING_TURN_NOT_DURABLE', { status: 'not_saved', reason: 'messages_not_durable' }],
    [3, 'assistant', 'COMPANION_CAS_CONFLICT', { status: 'conflict' }],
  ] as const) {
    completed.mockClear();
    settled.mockClear();
    if (error) completed.mockRejectedValueOnce(Error(error));
    await withCompanionStateTurn(session, source, async reserve => { reserve?.(generation); return { accepted: true }; });
    captureCompanionOwnerTurn(session, generation)!.stage({ binding, assertCurrent() {}, completed, settled });
    finishCompanionStateTurn(session, generation, 'completed', assistant);
    finishCompanionStateTurn(session, generation, 'completed', 'duplicate');
    await vi.waitFor(() => expect(settled).toHaveBeenCalledExactlyOnceWith(result));
    expect(completed).toHaveBeenCalledTimes(assistant ? 1 : 0);
  }
});
