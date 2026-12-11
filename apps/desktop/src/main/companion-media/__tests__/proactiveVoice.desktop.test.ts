import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runCompanionVoiceTransaction } from '../../localDb/worker/opHandlers/companionVoiceTx.js';
import { attachProactiveCompanionVoice } from '../proactiveVoice.desktop.js';

const h = vi.hoisted(() => {
  const state = {
    db: null as Database.Database | null,
    owner: 1, revoked: false, revokeDuringSynthesis: false, advanceDuringSynthesis: false,
    beforeSecondAdmission: null as (() => void) | null, requests: [] as string[],
    settings: { conversationSelections: { bot: { providerId: 'xd', modelId: 'tts', voice: 'voice' } } },
  };
  return { state, fetch: vi.fn(), ingest: vi.fn(), broadcast: vi.fn() };
});

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => `owner:${h.state.owner}`,
  getActiveAppSession: () => ({ dataOwnerId: 'owner', generation: h.state.owner }),
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => snapshot }));
vi.mock('../../device-link/broadcast-tap.js', () => ({ captureDataOwnerBroadcastScope: () => ({}) }));
vi.mock('../../localDb/ipc/messages.js', () => ({ broadcastMessageAgentMetaUpdate: h.broadcast }));
vi.mock('../../maker-ipc/botProfileLock.js', () => ({ withBotProfileLocks: (_ids: unknown, action: () => unknown) => action() }));
vi.mock('../../maker-ipc/sendToSessionLock.js', () => ({
  getSessionRewindGeneration: () => 0,
  withSendToSessionLock: (_id: string, action: () => unknown) => action(),
}));
vi.mock('../../cindy-media/blobLifecycleLock.js', () => ({ withBlobLifecycleLock: (_id: string, action: () => unknown) => action() }));
vi.mock('../../cindy-media/blobStore.desktop.js', () => ({
  blobUrl: (hash: string) => `cindy-media://blobs/${hash}.wav`,
  openBlobFile: async () => ({ totalSize: 48, file: { close: async () => undefined } }),
}));
vi.mock('../../cindy-media/ingest.js', () => ({ ingestMedia: h.ingest }));
vi.mock('../../voice-input/VoiceInputDataStore.js', () => ({ voiceInputDataStore: { getSettings: () => h.state.settings } }));
vi.mock('../../maker-host/active-catalog.js', () => ({ getActiveCatalog: () => ({ providers: [] }) }));
vi.mock('../../maker-host/generic-oauth.desktop.js', () => ({
  readCachedGenericOAuthAccessToken: async () => null,
  readGenericOAuthAccessToken: async () => null,
}));
vi.mock('../../appCapabilities.js', () => ({ getAppCapabilities: () => ({ canUseCindyGateway: true }) }));
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({ outboundFetch: h.fetch }));
vi.mock('../../voice-conversation/models.js', () => ({
  speechModels: () => [{ id: 'tts', providerId: 'xd' }],
  resolveSpeechConnectionForRequest: async () => {
    h.state.beforeSecondAdmission?.();
    return { protocol: 'openai', baseUrl: 'https://example.test/v1', headers: {} };
  },
}));
vi.mock('../../voice-conversation/speech.js', () => ({
  SpeechSynthesisSession: class {
    private readonly deps: { assertCurrent(): void };
    constructor(deps: { assertCurrent(): void }) { this.deps = deps; }
    async start(input: { text: string }) {
      this.deps.assertCurrent();
      h.state.requests.push(input.text);
      if (h.state.advanceDuringSynthesis) h.state.db!.prepare('UPDATE bot_profiles SET current_version=2').run();
      h.state.revoked = h.state.revokeDuringSynthesis;
      return { sampleRate: 24_000 };
    }
    async read() { this.deps.assertCurrent(); return { pcm: Uint8Array.from([0, 0, 0, 0]).buffer, done: true }; }
    cancel() {}
  },
}));

const snapshot = { client: {
  get drizzle() { return drizzle(h.state.db!); },
  tx: async (_name: string, args: Parameters<typeof runCompanionVoiceTransaction>[1]) =>
    runCompanionVoiceTransaction(h.state.db!, args, text => createHash('sha256').update(text).digest('hex')),
} };

beforeEach(() => {
  h.state.db = new Database(':memory:');
  h.state.owner++;
  h.state.revoked = false;
  h.state.revokeDuringSynthesis = false;
  h.state.advanceDuringSynthesis = false;
  h.state.beforeSecondAdmission = null;
  h.state.requests = [];
  h.state.settings = { conversationSelections: { bot: { providerId: 'xd', modelId: 'tts', voice: 'voice' } } };
  const db = h.state.db;
  db.exec(`CREATE TABLE sessions(id TEXT, source TEXT, status TEXT, cleared_at INTEGER);
    CREATE TABLE bot_profiles(id TEXT, canonical_session_id TEXT, status TEXT, hidden_at INTEGER, current_version INTEGER);
    CREATE TABLE bot_session_links(bot_id TEXT, session_id TEXT, role TEXT, archived_at INTEGER, profile_version INTEGER);
    CREATE TABLE messages(id TEXT, session_id TEXT, client_id TEXT, role TEXT, content TEXT, agent_meta TEXT, created_at INTEGER, rewind_at INTEGER);
    CREATE TABLE media_blobs(hash TEXT PRIMARY KEY, ext TEXT, bytes INTEGER, mime_type TEXT, is_cache INTEGER);
    CREATE TABLE media_refs(id TEXT PRIMARY KEY, hash TEXT, ref_kind TEXT, ref_id TEXT, origin_session_id TEXT, origin_kind TEXT, origin_id TEXT, label TEXT, created_at INTEGER);
    INSERT INTO sessions VALUES ('session','bot','active',NULL);
    INSERT INTO bot_profiles VALUES ('bot','session','active',NULL,1);
    INSERT INTO bot_session_links VALUES ('bot','session','canonical',NULL,1);
    INSERT INTO messages VALUES ('row','session','reply','assistant','the persisted message',NULL,1,NULL);`);
  h.ingest.mockReset().mockImplementation(async ({ buffer, refs, isCache }: { buffer: Uint8Array; refs: unknown[]; isCache: boolean }) => {
    expect(new TextDecoder().decode(buffer.subarray(0, 4))).toBe('RIFF');
    expect(new TextDecoder().decode(buffer.subarray(8, 12))).toBe('WAVE');
    expect(new DataView(buffer.buffer).getUint32(40, true)).toBe(4);
    expect(refs).toEqual([]);
    expect(isCache).toBe(false);
    const hash = createHash('sha256').update(buffer).digest('hex');
    db.prepare('INSERT INTO media_blobs VALUES (?, ?, ?, ?, ?)').run(hash, '.wav', buffer.byteLength, 'audio/wav', 0);
    return { hash };
  });
  h.broadcast.mockReset().mockResolvedValue(undefined);
});
afterEach(() => h.state.db?.close());

const input = () => ({ botId: 'bot', profileVersion: 1, sessionId: 'session', clientId: 'reply', messageId: 'row',
  signal: new AbortController().signal, isCurrent: () => !h.state.revoked });

it('pins playable managed audio to the original row and never synthesizes it again', async () => {
  expect(await attachProactiveCompanionVoice(input())).toBe('committed');
  const row = h.state.db!.prepare(`SELECT m.content, m.agent_meta, r.hash, r.origin_id, b.mime_type
    FROM messages m JOIN media_refs r ON r.ref_id=m.id JOIN media_blobs b ON b.hash=r.hash`).get() as {
      content: string; agent_meta: string; hash: string; origin_id: string; mime_type: string;
    };
  expect(row.content).toBe('the persisted message');
  expect(row.mime_type).toBe('audio/wav');
  expect(JSON.parse(row.agent_meta).companionVoice).toEqual({ version: 1, assetId: row.hash, jobId: row.origin_id });
  expect(h.state.db!.prepare('SELECT count(*) AS n FROM messages').get()).toEqual({ n: 1 });
  expect(await attachProactiveCompanionVoice(input())).toBe('skipped');
  expect(h.state.requests).toEqual(['the persisted message']);
  expect(h.broadcast).toHaveBeenCalledOnce();
});

it('does not attach after opt-in is revoked during synthesis', async () => {
  h.ingest.mockImplementation(() => { throw new Error('must not ingest'); });
  h.state.revokeDuringSynthesis = true;
  expect(await attachProactiveCompanionVoice(input())).toBe('skipped');
  expect(h.state.requests).toEqual(['the persisted message']);
  expect(h.state.db!.prepare('SELECT count(*) AS n FROM media_refs').get()).toEqual({ n: 0 });
});

it('requires an explicit per-bot speech selection and an unclaimed original row', async () => {
  h.state.settings = { conversationSelections: {} } as typeof h.state.settings;
  expect(await attachProactiveCompanionVoice(input())).toBe('skipped');
  h.state.settings = { conversationSelections: { bot: { providerId: 'xd', modelId: 'tts', voice: 'voice' } } };
  h.state.db!.prepare('UPDATE messages SET agent_meta=?').run('{"companionVoice":{"version":1}}');
  expect(await attachProactiveCompanionVoice(input())).toBe('skipped');
  expect(h.state.requests).toEqual([]);
});

it.each([
  ['archived canonical link', "UPDATE bot_session_links SET archived_at=2"],
  ['hidden profile', "UPDATE bot_profiles SET hidden_at=2"],
  ['newer profile version', "UPDATE bot_profiles SET current_version=2; UPDATE bot_session_links SET profile_version=2"],
])('never pays for an already %s', async (_state, sql) => {
  h.state.db!.exec(sql);
  expect(await attachProactiveCompanionVoice(input())).toBe('skipped');
  expect(h.state.requests).toEqual([]);
  expect(h.state.db!.prepare('SELECT count(*) AS n FROM media_refs').get()).toEqual({ n: 0 });
});

it('rechecks publication after preparation, before the billable voice request', async () => {
  h.state.beforeSecondAdmission = () => { h.state.db!.prepare('UPDATE bot_session_links SET archived_at=2').run(); };
  expect(await attachProactiveCompanionVoice(input())).toBe('skipped');
  expect(h.state.requests).toEqual([]);
});

it('does not attach synthesized audio across a same-session profile version switch', async () => {
  h.state.advanceDuringSynthesis = true;
  expect(await attachProactiveCompanionVoice(input())).toBe('skipped');
  expect(h.state.requests).toEqual(['the persisted message']);
  expect(h.state.db!.prepare('SELECT count(*) AS n FROM media_refs').get()).toEqual({ n: 0 });
});
