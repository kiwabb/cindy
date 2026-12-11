import { beforeEach, expect, it, vi } from 'vitest';
import { createDbTransportError, DB_TRANSPORT_OUTCOME_UNKNOWN } from '../../localDb/client/DbTransport.js';
import { bindCompletedCompanionVoice } from '../voice.desktop.js';

const fixture = vi.hoisted(() => {
  const limit = vi.fn();
  const query = {
    from: () => query,
    innerJoin: () => query,
    where: () => query,
    limit,
  };
  const tx = vi.fn();
  return {
    limit, tx, broadcast: vi.fn(), scope: {}, generation: 1,
    snapshot: { client: { drizzle: { select: () => query }, tx } },
  };
});

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'owner-epoch',
  getActiveAppSession: () => ({ dataOwnerId: 'owner', generation: fixture.generation }),
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../companion-state/nativeTurns.js', () => ({ assertCompanionCompletion: () => undefined }));
vi.mock('../../cindy-media/blobLifecycleLock.js', () => ({
  withBlobLifecycleLock: (_hash: string, action: () => unknown) => action(),
}));
vi.mock('../../cindy-media/blobStore.desktop.js', () => ({
  blobUrl: () => 'managed-asset',
  openBlobFile: async () => ({ totalSize: 4, file: { close: async () => undefined } }),
}));
vi.mock('../../device-link/broadcast-tap.js', () => ({ captureDataOwnerBroadcastScope: () => fixture.scope }));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => fixture.snapshot }));
vi.mock('../../localDb/ipc/messages.js', () => ({ broadcastMessageAgentMetaUpdate: fixture.broadcast }));
vi.mock('../../maker-ipc/botProfileLock.js', () => ({
  withBotProfileLocks: (_botIds: string[], action: () => unknown) => action(),
}));
vi.mock('../../maker-ipc/sendToSessionLock.js', () => ({
  getSessionRewindGeneration: () => 0,
  withSendToSessionLock: (_sessionId: string, action: () => unknown) => action(),
}));

const assetId = 'a'.repeat(64);
const bind = () => bindCompletedCompanionVoice({
  ownerId: 'owner', ownerEpoch: 'owner-epoch', sessionId: 'session', botId: 'bot',
  assistantMessageId: 'assistant-client-id',
} as Parameters<typeof bindCompletedCompanionVoice>[0], () => true);

beforeEach(() => {
  vi.clearAllMocks();
  fixture.generation = 1;
  fixture.limit.mockResolvedValueOnce([{ id: 'assistant-row', content: 'fixture text', clearBoundary: null,
    profileVersion: 1 }]).mockResolvedValue([{ ext: 'wav', bytes: 4 }]);
  fixture.tx.mockReset().mockRejectedValueOnce(createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'reply lost'));
  fixture.broadcast.mockResolvedValue(true);
});

it('broadcasts the original row once when readback confirms a lost write receipt', async () => {
  fixture.tx.mockResolvedValueOnce('existing').mockResolvedValueOnce('existing');
  const voice = await bind();

  await expect(voice?.commit(assetId, 'job')).resolves.toBe('existing');
  expect(fixture.tx).toHaveBeenNthCalledWith(1, 'companionVoice.attach',
    expect.objectContaining({ readOnly: false, profileVersion: 1 }));
  expect(fixture.tx).toHaveBeenNthCalledWith(2, 'companionVoice.attach',
    expect.objectContaining({ readOnly: true, profileVersion: 1 }));
  expect(fixture.broadcast).toHaveBeenCalledExactlyOnceWith('session', 'assistant-client-id', fixture.scope);

  await expect(voice?.recover(assetId, 'job')).resolves.toBe('existing');
  expect(fixture.broadcast).toHaveBeenCalledTimes(1);
});

it('does not broadcast if the owner generation changes during readback', async () => {
  fixture.tx.mockImplementationOnce(async () => {
    fixture.generation++;
    return 'existing';
  });
  const voice = await bind();

  await expect(voice?.commit(assetId, 'job')).resolves.toBe('existing');
  expect(fixture.broadcast).not.toHaveBeenCalled();
});

it('does not broadcast unconfirmed recovery', async () => {
  fixture.tx.mockResolvedValueOnce('unknown');
  const voice = await bind();

  await expect(voice?.commit(assetId, 'job')).resolves.toBe('unknown');
  expect(fixture.broadcast).not.toHaveBeenCalled();
});

it('does not notify a cancelled attachment after its receipt is recovered', async () => {
  const abort = new AbortController();
  fixture.tx.mockImplementationOnce(async () => {
    abort.abort();
    return 'existing';
  });
  const voice = await bind();

  await expect(voice?.commit(assetId, 'job', abort.signal)).resolves.toBe('existing');
  expect(fixture.broadcast).not.toHaveBeenCalled();
});
