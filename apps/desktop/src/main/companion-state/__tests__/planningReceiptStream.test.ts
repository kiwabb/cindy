import type { Session } from '@cindy/maker-core';
import { expect, it, vi } from 'vitest';
import { persistSessionStreamEvent } from '../../maker-ipc/sessionEventStream.js';

const fixture = vi.hoisted(() => ({
  owner: {}, bind: vi.fn(), publish: vi.fn(), enqueue: vi.fn(),
  operation: '00000000-0000-4000-8000-000000000004',
}));
vi.mock('../../maker-ipc/sessionEventStreamCore.js', () => ({
  persistSessionStreamEventCore: () => ({ persistId: 'result-row' }),
}));
vi.mock('../../messagePersistBroadcaster.desktop.js', () => ({ enqueueDurableWrite: fixture.enqueue }));
vi.mock('../../localDb/ipc/subagentRuns.js', () => ({ broadcastSubagentRunsChanged() {} }));
vi.mock('../../localDb/ipc/messages.js', () => ({ broadcastLocalPlanningReceipt: fixture.publish }));
vi.mock('../planningReceiptAccess.desktop.js', async original => ({
  ...await original<typeof import('../planningReceiptAccess.desktop.js')>(),
  capturePlanningReceiptOwner: () => fixture.owner, bindPlanningResult: fixture.bind,
}));

it('waits for the durable native result before attempting to bind the original tool card', async () => {
  const session = { id: 'session', instanceId: 'instance', agentKind: 'pi', remoteHostId: null, agentDeviceId: null } as unknown as Session;
  const event = { type: 'tool_result_full', source: 'pi', sessionInstanceId: session.instanceId, sessionTurnGeneration: 2,
    data: { toolUseId: 'tool', fullText: JSON.stringify({ ok: true, result: { status: 'staged', operationId: fixture.operation } }) },
  } as const;
  const deps = { orcaTeamServiceForEvents: null, log: { warn: vi.fn() } };
  const emit = (frame: typeof event & { turnScope?: 'background' }) =>
    persistSessionStreamEvent(deps, session, { event: frame, eventAgentMeta: null } as Parameters<typeof persistSessionStreamEvent>[2]);

  let persisted!: () => void;
  fixture.enqueue.mockImplementation(() => new Promise<void>(resolve => { persisted = resolve; }));
  fixture.bind.mockResolvedValue('use-row');
  emit({ ...event, turnScope: 'background' });
  emit({ ...event, sessionInstanceId: 'stale' });
  expect(fixture.enqueue).not.toHaveBeenCalled();

  emit(event);
  expect(fixture.enqueue).toHaveBeenCalledOnce();
  expect(fixture.bind).not.toHaveBeenCalled();
  persisted();
  await vi.waitFor(() => expect(fixture.publish).toHaveBeenCalledExactlyOnceWith(fixture.owner, session.id, 'use-row'));
  expect(fixture.bind).toHaveBeenCalledExactlyOnceWith(fixture.owner, {
    operationId: fixture.operation, sessionId: session.id, instanceId: session.instanceId, generation: 2,
    toolUseId: 'tool', resultClientId: 'result-row',
  });
});
