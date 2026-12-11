import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { beforeEach, expect, it, vi } from 'vitest';
import { createDbTransportError, DB_TRANSPORT_OUTCOME_UNKNOWN } from '../../localDb/client/DbTransport.js';
import { attachProactiveCompanionPhoto } from '../proactivePhoto.desktop.js';

const fixture = vi.hoisted(() => {
  const limit = vi.fn();
  const query = { from: () => query, innerJoin: () => query, where: () => query, limit };
  const tx = vi.fn();
  const media = vi.fn();
  return {
    limit, tx, media, broadcast: vi.fn(), generation: 1, rewind: 0,
    snapshot: { client: { drizzle: { select: () => query }, tx } },
  };
});
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'owner-epoch',
  getActiveAppSession: () => ({ dataOwnerId: 'owner', generation: fixture.generation }),
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../cindy-media/blobLifecycleLock.js', () => ({ withBlobLifecycleLock: (_: string, run: () => unknown) => run() }));
vi.mock('../../cindy-media/blobStore.desktop.js', () => ({
  openBlobFile: async () => ({ file: { close: async () => undefined }, mimeType: 'image/png', totalSize: 4 }),
}));
vi.mock('../../cindy-media/invocationService.js', () => ({ callCindyMedia: fixture.media }));
vi.mock('../../device-link/broadcast-tap.js', () => ({ captureDataOwnerBroadcastScope: () => ({ owner: true }) }));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => fixture.snapshot }));
vi.mock('../../localDb/ipc/messages.js', () => ({ broadcastMessageAgentMetaUpdate: fixture.broadcast }));
vi.mock('../../maker-ipc/botProfileLock.js', () => ({
  withBotProfileLocks: (_: string[], run: () => unknown) => run(),
}));
vi.mock('../../maker-ipc/sendToSessionLock.js', () => ({
  getSessionRewindGeneration: () => fixture.rewind,
  withSendToSessionLock: (_: string, run: () => unknown) => run(),
}));

const hash = 'a'.repeat(64);
const photoUrl = `cindy-media://blobs/${hash}.png`;
const row = { id: 'assistant-row', content: 'canonical reply', agentMeta: '{}', clearedAt: null, profileVersion: 3 };
const input = () => ({ botId: 'bot', profileVersion: 3, sessionId: 'home', clientId: 'assistant-client',
  messageId: 'assistant-row', model: { providerId: 'selected', modelId: 'image-model', sourceAgent: 'pi' as const },
  prompt: '江晶晶在想象中的花园', signal: new AbortController().signal, isCurrent: () => true });

beforeEach(() => {
  vi.clearAllMocks();
  fixture.generation = 1;
  fixture.rewind = 0;
  fixture.limit.mockReset().mockResolvedValueOnce([row]).mockResolvedValue([{ bytes: 4, mimeType: 'image/png', ext: '.png' }]);
  fixture.tx.mockReset().mockResolvedValueOnce('reserved').mockResolvedValueOnce('committed');
  fixture.media.mockReset().mockResolvedValueOnce({ ok: true, models: [{
    id: 'image-model', provider_id: 'selected', source_agents: ['pi', 'codex'],
  }] }).mockResolvedValueOnce({ ok: true, invocation_id: 'prepared-1',
    input_schema: { properties: { prompt: {} }, required: ['prompt'] },
  }).mockResolvedValueOnce({ ok: true, status: 'complete', xdt_image_urls: [photoUrl] });
  fixture.broadcast.mockResolvedValue(true);
});

it('dispatches only the selected model and attaches generated media to the canonical assistant row', async () => {
  await expect(attachProactiveCompanionPhoto(input())).resolves.toBe('committed');
  expect(fixture.media).toHaveBeenNthCalledWith(2, expect.objectContaining({ action: 'prepare',
    providerId: 'selected', modelId: 'image-model', sourceAgent: 'pi' }), expect.anything(), 'home');
  expect(fixture.media).toHaveBeenNthCalledWith(3, expect.objectContaining({ action: 'request',
    invocationId: 'prepared-1', body: { prompt: expect.stringContaining('江晶晶在想象中的花园') } }),
  expect.anything(), 'home');
  expect(fixture.tx).toHaveBeenNthCalledWith(1, 'companionPhoto.commit', expect.objectContaining({
    phase: 'reserve', messageId: 'assistant-row', clientId: 'assistant-client', jobId: 'prepared-1', profileVersion: 3,
  }));
  expect(fixture.tx).toHaveBeenNthCalledWith(2, 'companionPhoto.commit', expect.objectContaining({
    phase: 'attach', assetId: hash, jobId: 'prepared-1',
  }));
  expect(fixture.broadcast).toHaveBeenCalledWith('home', 'assistant-client', expect.anything());
});

it('will not pay twice after a durable reservation or a lost reservation receipt', async () => {
  fixture.tx.mockReset().mockResolvedValue('unknown');
  await expect(attachProactiveCompanionPhoto(input())).resolves.toBe('unknown');
  expect(fixture.media).toHaveBeenCalledTimes(2);
  expect(fixture.tx).toHaveBeenCalledTimes(1);
  fixture.limit.mockReset().mockResolvedValueOnce([{ ...row, agentMeta: '{"companionPhotoAttempt":{"jobId":"prepared-1"}}' }]);
  await expect(attachProactiveCompanionPhoto(input())).resolves.toBe('skipped');
  expect(fixture.media).toHaveBeenCalledTimes(2);
});

it('does not regenerate after unknown paid dispatch and revocation prevents attachment', async () => {
  fixture.media.mockReset().mockResolvedValueOnce({ ok: true, models: [{ id: 'image-model',
    provider_id: 'selected', source_agent: 'pi',
  }] }).mockResolvedValueOnce({ ok: true, invocation_id: 'prepared-1',
    input_schema: { properties: { prompt: {} }, required: ['prompt'] },
  }).mockResolvedValueOnce({ ok: false, errorCode: 'SUBMISSION_OUTCOME_UNKNOWN' });
  await expect(attachProactiveCompanionPhoto(input())).resolves.toBe('unknown');
  expect(fixture.media).toHaveBeenCalledTimes(3);
  expect(fixture.tx).toHaveBeenCalledTimes(1);
  fixture.limit.mockReset().mockResolvedValueOnce([row]);
  fixture.tx.mockReset().mockResolvedValueOnce('reserved');
  fixture.media.mockReset().mockResolvedValueOnce({ ok: true, models: [{ id: 'image-model', provider_id: 'selected', source_agent: 'pi' }] })
    .mockResolvedValueOnce({ ok: true, invocation_id: 'prepared-2', input_schema: { properties: { prompt: {} }, required: ['prompt'] } })
    .mockImplementationOnce(async () => { fixture.rewind++; return { ok: true, status: 'complete', xdt_image_urls: [photoUrl] }; });
  await expect(attachProactiveCompanionPhoto(input())).resolves.toBe('skipped');
  expect(fixture.tx).toHaveBeenCalledTimes(1);
  expect(fixture.broadcast).not.toHaveBeenCalled();
});

it('does not publish unrelated messages or substitute a model with a different source route', async () => {
  fixture.limit.mockReset().mockResolvedValueOnce([]);
  await expect(attachProactiveCompanionPhoto(input())).resolves.toBe('skipped');
  expect(fixture.media).not.toHaveBeenCalled();
  fixture.limit.mockReset().mockResolvedValueOnce([row]);
  fixture.media.mockReset().mockResolvedValueOnce({ ok: true, models: [{ id: 'image-model',
    provider_id: 'selected', source_agent: 'codex',
  }] });
  await expect(attachProactiveCompanionPhoto(input())).resolves.toBe('skipped');
  expect(fixture.media).toHaveBeenCalledTimes(1);
  expect(fixture.tx).not.toHaveBeenCalled();
});

it('refuses a photo for a later publication version on the same canonical session', async () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE sessions(id TEXT, source TEXT, status TEXT, cleared_at INTEGER);
      CREATE TABLE bot_profiles(id TEXT, canonical_session_id TEXT, status TEXT, hidden_at INTEGER, current_version INTEGER);
      CREATE TABLE bot_session_links(bot_id TEXT, session_id TEXT, role TEXT, archived_at INTEGER, profile_version INTEGER);
      CREATE TABLE messages(id TEXT, session_id TEXT, client_id TEXT, role TEXT, content TEXT, agent_meta TEXT, rewind_at INTEGER);
      INSERT INTO sessions VALUES ('home', 'bot', 'active', NULL);
      INSERT INTO bot_profiles VALUES ('bot', 'home', 'active', NULL, 4);
      INSERT INTO bot_session_links VALUES ('bot', 'home', 'canonical', NULL, 4);
      INSERT INTO messages VALUES ('assistant-row', 'home', 'assistant-client', 'assistant', 'canonical reply', '{}', NULL);`);
    vi.spyOn(fixture.snapshot.client.drizzle, 'select').mockImplementation(
      (...args: unknown[]) => drizzle(db).select(args[0] as never) as never);
    expect(await attachProactiveCompanionPhoto(input())).toBe('skipped');
    expect(fixture.media).not.toHaveBeenCalled();
  } finally {
    db.close();
    vi.restoreAllMocks();
  }
});

it('recovers a lost attachment response read-only, never retrying its write', async () => {
  // The reservation succeeds; only the attachment reply is lost.
  fixture.tx.mockReset().mockResolvedValueOnce('reserved')
    .mockRejectedValueOnce(createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'reply lost'))
    .mockResolvedValueOnce('existing');
  await expect(attachProactiveCompanionPhoto(input())).resolves.toBe('committed');
  expect(fixture.tx).toHaveBeenNthCalledWith(3, 'companionPhoto.commit', expect.objectContaining({
    phase: 'inspect', assetId: hash, jobId: 'prepared-1',
  }));
  expect(fixture.broadcast).toHaveBeenCalledTimes(1);
});
