import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
/**
 * messagesWriteReadback.test.ts
 * ---------------------------------------------------------------------------
 * 写路径去大字段回读(perf):createMessage happy path 与 updateMessageContent
 * 不再把整行 content 从 DB worker 读回主进程。这里守住两条不变量:
 *   1. 返回值语义与"整行回读 + messageToCamel"完全一致(JSON.parse 失败回退
 *      裸串、字符串 '123' 解析成数字、assistant 引文剥离);
 *   2. 写后的 SELECT 不再包含 content 列(updateMessageContent 窄回读),
 *      createMessage happy path 在 INSERT 之后没有任何 SELECT。
 */
import Database from 'better-sqlite3';
import { ipcMain } from 'electron';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { messages, sessions } from '../../schema';
import { tx as runInprocTx } from '../../worker/opHandlers/tx';

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof drizzle> | null,
  sqlite: null as Database.Database | null,
  client: null as any,
  queries: [] as string[],
  mediaRefCalls: [] as Array<{ sessionId: string; role: string; content: unknown }>,
  mediaRefDbs: [] as unknown[],
  afterRestore: undefined as (() => Promise<void>) | undefined,
  afterPreview: undefined as (() => Promise<void>) | undefined,
  onMessageCreated: vi.fn(async () => undefined),
  nextIds: [] as string[],
  voiceEpoch: 0,
  voiceSnapshot: null as import('../../client/current').CurrentDbClientSnapshot | null,
  openVoice: vi.fn(),
  sendToWindow: vi.fn(),
  ownerRoot: undefined as string | undefined,
}));

vi.mock('@paralleldrive/cuid2', async importOriginal => {
  const original = await importOriginal<typeof import('@paralleldrive/cuid2')>();
  return { ...original, createId: () => h.nextIds.shift() ?? original.createId() };
});

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => h.ownerRoot ? [{ isDestroyed: () => false, webContents: { send: h.sendToWindow } }] : [] },
}));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../../session-import/legacy', () => ({
  adoptLegacySessionBeforeOpen: vi.fn(async () => undefined),
}));
vi.mock('../../../embedders/chat-history-embedder', () => ({
  onMessageCreated: h.onMessageCreated,
}));
vi.mock('../../latestMessageText', async importOriginal => {
  const original = await importOriginal<typeof import('../../latestMessageText')>();
  return { ...original, async latestVisiblePreviewRow(...args: Parameters<typeof original.latestVisiblePreviewRow>) {
    const row = await original.latestVisiblePreviewRow(...args);
    await h.afterPreview?.();
    return row;
  } };
});
vi.mock('../../../git-context/prRefsStore', () => ({
  recomputePrRefsForSession: vi.fn(async () => undefined),
  recordPrRefsForMessage: vi.fn(async () => undefined),
}));
vi.mock('../../../cindy-media/chatAttachments', () => ({
  commitMessageMediaRefs: vi.fn(async (params: { sessionId: string; role: string; content: unknown }, db?: unknown) => {
    h.mediaRefCalls.push(params);
    h.mediaRefDbs.push(db);
    return null;
  }),
  collectCindyMediaHashes: vi.fn(() => []),
}));
vi.mock('../../../cindy-media/taskImageDelivery', async importOriginal => {
  const original = await importOriginal<typeof import('../../../cindy-media/taskImageDelivery')>();
  return { ...original, async restoreTaskImageRows(...args: Parameters<typeof original.restoreTaskImageRows>) {
    const rows = await original.restoreTaskImageRows(...args);
    await h.afterRestore?.();
    return rows;
  } };
});
vi.mock('../../../cindy-media/ledger', () => ({
  removeRefs: vi.fn(async () => undefined),
  removeSessionAttachmentRefIfUnreferencedByLiveMessage: vi.fn(async () => undefined),
}));
vi.mock('../../../device-link/invoke-context', () => ({
  isDeviceLinkInvoke: vi.fn(() => false),
}));
vi.mock('../../../device-link/broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: vi.fn(() => null),
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: vi.fn(),
}));
vi.mock('../../client/current', () => ({
  getDbClient: () => h.client,
  tryGetDbClient: () => h.client,
  getCurrentDbClientSnapshot: () => h.voiceSnapshot,
}));

vi.mock('../../../cindy-media/blobStore.desktop.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../cindy-media/blobStore.desktop.js')>(),
  openBlobFile: h.openVoice,
}));
vi.mock('../../../appSessionState.js', async importOriginal => {
  const original = await importOriginal<typeof import('../../../appSessionState.js')>();
  return {
    ...original,
    getActiveAppSession: () => h.voiceSnapshot
      ? { mode: 'local', dataOwnerId: h.voiceSnapshot.userId, generation: h.voiceEpoch } : original.getActiveAppSession(),
    activeOwnerScopeKey: () => h.voiceSnapshot ? 'fixture:' + h.voiceEpoch : original.activeOwnerScopeKey(),
    isAppSessionBoundaryPending: () => h.voiceSnapshot ? false : original.isAppSessionBoundaryPending(),
    ownerScopedUserDataPath: () => h.ownerRoot ?? original.ownerScopedUserDataPath(),
  };
});

import { broadcastLocalPlanningReceipt, broadcastMessageAgentMetaUpdate, broadcastMessageRow, createMessage, registerMessageIpc, updateMessageContent } from '../messages';
import { capturePlanningReceiptOwner } from '../../../companion-state/planningReceiptAccess.desktop.js';
import { createPlanningReceiptStore } from '../../../companion-state/privatePlanning.js';
import { createNativeCompanionMedia } from '../../../companion-media/nativeHost';
import { createCompanionPhotoRows } from '../../../companion-media/photoRows.js';
import { readMirrorRowsAfter } from '../../../companion-cloud/mirrorRowsAfter.js';
import { createReadMessagesList } from '../localHistoryViewReader.js';
import { messageToCamel } from '../../mapper';
import { readCompanionVoicePlayback, serveCompanionVoicePlayback } from '../../../companion-media/voicePlayback.desktop.js';
import { getMessagesForHistory } from '../../chatHistoryReader';
import { setTaskChangeListener } from '../../taskEvents';
import { GhostTaskEventIndex } from '../../../cindy-brain/taskEventIndex';
import type { GhostSubscriptionGateway } from '../../../cindy-brain/subscriptionGateway';
import type { InstalledGhost } from '../../../../shared/ghost';
import { getSafeDataOwnerPushStamp } from '../../../device-link/broadcast-tap';
import { decodeCursor } from '@cindy/mcps/history-cursor';

function setupDb(): void {
  const sqlite = new Database(':memory:', { verbose: (sql) => h.queries.push(String(sql)) });
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      list_preview TEXT,
      list_preview_role TEXT,
      list_message_count INTEGER,
      cleared_at INTEGER,
      working_dir TEXT,
      agent_kind TEXT NOT NULL DEFAULT 'cc',
      sdk_session_id TEXT,
      remote_host_id TEXT,
      agent_device_id TEXT,
      user_send_at INTEGER,
      title TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active'
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_use_id TEXT,
      agent_meta TEXT,
      agent_kind TEXT,
      created_at INTEGER NOT NULL,
      rewind_at INTEGER
    );
    CREATE UNIQUE INDEX uniq_messages_session_client ON messages(session_id, client_id);
  `);
  sqlite.prepare("INSERT INTO sessions (id, cleared_at, status) VALUES ('s1', NULL, 'active')").run();
  const db = drizzle(sqlite, {
    schema: { messages, sessions },
  });
  h.sqlite = sqlite;
  h.db = db;
  h.client = {
    drizzle: db,
    tx: vi.fn(async (name: string, args: unknown) => {
      return runInprocTx(sqlite, { name, args });
    }),
    exec: vi.fn(async (sql: string, params: unknown[] = []) => h.sqlite!.prepare(sql).run(...params)),
    query: vi.fn(async (sql: string, params: unknown[] = []) => h.sqlite!.prepare(sql).all(...params)),
    queryOne: vi.fn(async (sql: string, params: unknown[] = []) => h.sqlite!.prepare(sql).get(...params)),
  };
}

function createPhotoLedger(sqlite: Database.Database): void {
  sqlite.exec(`
    ALTER TABLE sessions ADD COLUMN source TEXT;
    UPDATE sessions SET source = 'bot';
    CREATE TABLE bot_profiles(id TEXT, canonical_session_id TEXT, status TEXT, hidden_at INTEGER, current_version INTEGER);
    CREATE TABLE bot_session_links(bot_id TEXT, session_id TEXT, role TEXT, archived_at INTEGER, profile_version INTEGER);
    INSERT INTO bot_profiles VALUES ('bot', 's1', 'active', NULL, 1);
    INSERT INTO bot_session_links VALUES ('bot', 's1', 'canonical', NULL, 1);
    CREATE TABLE media_blobs(hash TEXT PRIMARY KEY, is_cache INTEGER);
    CREATE TABLE media_refs(id TEXT PRIMARY KEY, hash TEXT, ref_kind TEXT, ref_id TEXT, origin_session_id TEXT,
      origin_kind TEXT, origin_id TEXT, created_at INTEGER);
  `);
}

afterEach(() => {
  setTaskChangeListener(undefined);
  vi.mocked(getSafeDataOwnerPushStamp).mockReset();
  h.nextIds.length = 0;
  h.voiceSnapshot = null;
  h.voiceEpoch = 0;
  h.openVoice.mockReset();
  h.sendToWindow.mockClear();
  h.sqlite?.close();
});

describe('message write paths avoid large-content readback', () => {
  beforeEach(() => {
    h.queries.length = 0;
    h.mediaRefCalls.length = 0;
    h.mediaRefDbs.length = 0;
    setupDb();
  });

  // In-memory real tx: a lost worker receipt may follow a commit, but must
  // never cause another insert or accept a row detached from the fork.
  it.each([[true, null], [false, null], [true, 'source'], [false, 'source']] as const)(
    'resolves an unknown Pi publication by readback only (committed=%s, source=%s)', async (committed, source) => {
    const sqlite = h.sqlite!;
    sqlite.exec(`
      ALTER TABLE sessions ADD COLUMN source TEXT;
      CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT, current_version INTEGER, canonical_session_id TEXT);
      CREATE TABLE bot_session_links (bot_id TEXT, session_id TEXT, role TEXT, archived_at INTEGER, profile_version INTEGER);
      INSERT INTO bot_profiles VALUES ('bot', 'active', 1, 's1');
      INSERT INTO bot_session_links VALUES ('bot', 's1', 'canonical', NULL, 1);
    `);
    sqlite.prepare("UPDATE sessions SET source='bot', agent_kind='pi', sdk_session_id=? WHERE id='s1'").run(source);
    const snapshot = await h.client.tx('message.userActivitySnapshot', { sessionId: 's1' });
    const original = h.client.tx.getMockImplementation();
    h.client.tx.mockImplementation(async (name: string, args: { publication?: string }) => {
      if (args.publication === 'publish') {
        if (committed) await original(name, args);
        throw Object.assign(new Error('lost receipt'), { code: 'DB_TRANSPORT_OUTCOME_UNKNOWN' });
      }
      return original(name, args);
    });
    const body = { clientId: 'pi-answer', role: 'assistant' as const, agentKind: 'pi' as const, content: 'result' };
    const opts = { finalAdmission: true as const, beforePublish: async () => {}, userActivitySnapshot: snapshot,
      publicationDeadline: Date.now() + 60_000, piSessionAdoption: { expectedSourcePath: source, forkPath: 'fork', botId: 'bot', profileVersion: 1 } };
    if (committed) {
      await expect(createMessage('s1', body, opts)).resolves.toMatchObject({ clientId: body.clientId, content: body.content });
    } else {
      await expect(createMessage('s1', body, opts)).rejects.toThrow('lost receipt');
    }
    expect(h.client.tx.mock.calls.filter(([, args]: [string, { publication?: string }]) => args.publication === 'publish')).toHaveLength(1);
    expect(sqlite.prepare("SELECT sdk_session_id FROM sessions WHERE id='s1'").get())
      .toEqual({ sdk_session_id: committed ? 'fork' : source });
    expect(sqlite.prepare("SELECT client_id FROM messages WHERE client_id='pi-answer'").all())
      .toEqual(committed ? [{ client_id: 'pi-answer' }] : []);
  });

  // The row can commit before owner changes. Readback must not hand old
  // session content to a hook that resolves the new owner's media ledger.
  it('pins create and edit media refs to their DB and refuses late IPC create hooks', async () => {
    const content = `![fixture](cindy-media://blobs/${'a'.repeat(64)}.png)`;
    await createMessage('s1', { clientId: 'normal', role: 'assistant', content });
    await updateMessageContent('s1', 'normal', content + ' updated');
    expect(h.mediaRefDbs.map(db => db === h.db)).toEqual([true, true]);
    h.mediaRefCalls.length = 0;
    vi.mocked(ipcMain.handle).mockClear();
    registerMessageIpc();
    const create = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === 'local-db:messages:create')![1];
    const oldClient = h.client;
    let resume!: () => void;
    let entered!: () => void;
    const suspended = new Promise<void>(resolve => { entered = resolve; });
    h.afterRestore = () => new Promise<void>(resolve => { resume = resolve; entered(); });
    const creating = create({} as never, 's1', { clientId: 'old-owner', role: 'assistant', content });
    try {
      await suspended;
      h.client = { ...oldClient };
      resume();
      await expect(creating).rejects.toThrow(/Owner scope changed/);
      expect(h.mediaRefCalls).toEqual([]);
    } finally {
      h.client = oldClient;
      h.afterRestore = undefined;
    }
  });

  it('does not hand an old-owner row to embedding when ownership changes during the preview read', async () => {
    vi.mocked(ipcMain.handle).mockClear();
    h.onMessageCreated.mockClear();
    registerMessageIpc();
    const create = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === 'local-db:messages:create')![1];
    const oldClient = h.client;
    h.afterPreview = async () => { h.client = { ...oldClient }; };
    try {
      await expect(create({} as never, 's1', { clientId: 'old-preview', role: 'assistant', content: 'old owner' }))
        .rejects.toThrow(/Owner scope changed/);
      expect(h.onMessageCreated).not.toHaveBeenCalled();
    } finally {
      h.client = oldClient;
      h.afterPreview = undefined;
    }
  });

  it('keeps the companion media receipt namespace and updates host-only', async () => {
    vi.mocked(ipcMain.handle).mockClear();
    registerMessageIpc();
    const handler = (name: string) => vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === name)![1];
    const clientId = 'host-companion-media-job-a';
    const receipt = { version: 1 as const, kind: 'candid' as const, assetId: 'a'.repeat(64) };
    await expect(handler('local-db:messages:create')({} as never, 's1', {
      clientId, role: 'assistant', content: 'forged', agentMeta: { companionMedia: receipt },
    })).rejects.toThrow();
    await createMessage('s1', { clientId, role: 'assistant', content: 'host', agentMeta: { companionMedia: receipt } }, { beforePublish: async () => {} });
    await expect(handler('local-db:messages:updateAgentMeta')({} as never, 's1', clientId, null)).rejects.toThrow();
    await expect(handler('local-db:messages:updateContent')({} as never, 's1', clientId, 'tampered')).rejects.toThrow();
    expect(messageToCamel((await h.db!.select().from(messages))[0]!).agentMeta?.companionMedia).toEqual(receipt);
  });

  // A canonical history page can carry the planning receipt and the voice
  // revision on their original messages. The ordinary IPC cannot mint either.
  it('preserves authoritative planning and voice projections across history, live delivery, and IPC edits', async () => {
    const sqlite = h.sqlite!;
    createPhotoLedger(sqlite);
    sqlite.exec('ALTER TABLE media_blobs ADD COLUMN mime_type TEXT; ALTER TABLE media_refs ADD COLUMN label TEXT');
    const assetId = 'c'.repeat(64);
    sqlite.prepare("INSERT INTO media_blobs VALUES (?, 0, 'audio/mpeg')").run(assetId);
    h.voiceSnapshot = { client: h.client, userId: 'fixture-owner', clientEpoch: 1 };
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'cindy-mixed-receipt-')));
    h.ownerRoot = root;
    try {
      const owner = capturePlanningReceiptOwner();
      const store = createPlanningReceiptStore(root, { ownerId: owner.ownerId, botId: 'bot' }, owner.current);
      const turn = { sessionId: 's1', instanceId: 'instance', generation: 1, userMessageId: 'user' };
      const operation = await store.issue(turn, owner.current);
      const use = { clientId: 'planning-tool', role: 'tool_use' as const, toolUseId: 'native-tool',
        content: { toolName: 'cindy_mcp_call_tool', input: { server: 'cindy_helper', tool: 'companion_planning', args: { action: 'write' } } },
        createdAt: 1 };
      await createMessage('s1', use);
      await store.bind(operation, turn, use.clientId);
      await store.settle(operation, 'conflict');
      const reply = await createMessage('s1', { clientId: 'reply', role: 'assistant', content: 'reply text', createdAt: 2,
        agentMeta: { autoReviewUserText: { text: 'host evidence', acceptedAt: 1 } } });
      const voice = { version: 1, assetId, jobId: 'job' };
      expect(await h.client.tx('companionVoice.attach', {
        sessionId: 's1', botId: 'bot', profileVersion: 1, messageId: reply.id, clientId: reply.clientId,
        bodyDigest: createHash('sha256').update('reply text').digest('hex'), clearBoundary: null,
        assetId, jobId: voice.jobId, now: 3,
      })).toBe('committed');
      vi.mocked(ipcMain.handle).mockClear();
      registerMessageIpc();
      const handler = (name: string) => vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === `local-db:messages:${name}`)![1];
      const forgedMeta = { companionVoice: voice, companionPlanningReceipt: 'saved',
        companionMedia: { version: 1, kind: 'candid', assetId }, autoReviewUserText: 'forged' };
      const created = await handler('create')({} as never, 's1', {
        clientId: 'forged', role: 'assistant', content: 'other', agentMeta: forgedMeta, createdAt: 3,
      });
      expect(created.agentMeta).toEqual({});
      expect(created.companionVoiceRevision).toBeUndefined();
      await expect(handler('create')({} as never, 's1', { ...use, clientId: 'forged-tool' })).rejects.toThrow();
      await expect(handler('updateContent')({} as never, 's1', use.clientId, 'tampered')).rejects.toThrow();
      await expect(handler('updateAgentMeta')({} as never, 's1', use.clientId, {})).rejects.toThrow();
      await handler('updateAgentMeta')({} as never, 's1', reply.clientId, { ...forgedMeta, estimate: true });
      const meta = () => JSON.parse(sqlite.prepare('SELECT agent_meta FROM messages WHERE id = ?').pluck().get(reply.id) as string);
      expect(meta()).toEqual({ estimate: true, autoReviewUserText: { text: 'host evidence', acceptedAt: 1 }, companionVoice: voice });
      const history = () => handler('list')({} as never, 's1', { limit: 10 }) as Promise<import('../../../../renderer/lib/ccAgent.types.js').Message[]>;
      const rows = await history();
      expect(rows.find(row => row.clientId === use.clientId)?.agentMeta?.companionPlanningReceipt).toBe('conflict');
      const voiceRevision = rows.find(row => row.clientId === reply.clientId)?.companionVoiceRevision;
      expect(voiceRevision).toMatch(/^[0-9a-f]{64}$/);
      sqlite.prepare("UPDATE messages SET agent_meta = json_set(agent_meta, '$.companionPlanningReceipt', 'saved') WHERE id = ?").run(reply.id);
      const legacy = (await history()).find(row => row.clientId === reply.clientId);
      expect(legacy?.agentMeta).not.toHaveProperty('companionPlanningReceipt');
      expect(legacy?.companionVoiceRevision).toBe(voiceRevision);
      h.sendToWindow.mockClear();
      await broadcastLocalPlanningReceipt(owner, 's1', use.clientId);
      await broadcastMessageAgentMetaUpdate('s1', reply.clientId);
      expect(h.sendToWindow).toHaveBeenCalledWith('local-db:messages:created', expect.objectContaining({ message:
        expect.objectContaining({ clientId: use.clientId, agentMeta: expect.objectContaining({ companionPlanningReceipt: 'conflict' }) }) }));
      expect(h.sendToWindow).toHaveBeenCalledWith('local-db:messages:created', expect.objectContaining({ message:
        expect.objectContaining({ clientId: reply.clientId, companionVoiceRevision: voiceRevision }) }));

      for (const [name, payload] of [['updateContent', 'wrong owner'], ['updateAgentMeta', { estimate: false }]] as const) {
        const priorClient = h.client;
        const edit = handler(name)({} as never, 's1', reply.clientId, payload);
        h.client = { ...priorClient };
        try { await expect(edit).rejects.toThrow(/Owner scope changed/); } finally { h.client = priorClient; }
      }
      expect(meta().companionVoice).toEqual(voice);
      await handler('updateContent')({} as never, 's1', reply.clientId, 'edited');
      expect(meta()).not.toHaveProperty('companionVoice');
      const updated = await history();
      expect(updated.find(row => row.clientId === reply.clientId)?.companionVoiceRevision).toBeUndefined();
      expect(updated.find(row => row.clientId === use.clientId)?.agentMeta?.companionPlanningReceipt).toBe('conflict');
    } finally {
      h.ownerRoot = undefined;
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])(
    'hides pending companion rows from readers during cancellation and owner or bot switches (generated=%s)',
    async generated => {
      const asset = { id: 'a'.repeat(64), mime: 'image/png', url: `cindy-media://blobs/${'a'.repeat(64)}.png` };
      if (generated) {
        createPhotoLedger(h.sqlite!);
        h.sqlite!.prepare('INSERT INTO media_blobs VALUES (?, 0)').run(asset.id);
      }
      const { tapWindowBroadcast } = await import('../../../device-link/broadcast-tap');
      const broadcasts = vi.mocked(tapWindowBroadcast);
      const target = {
        ownerId: 'owner', botId: 'bot', sessionId: 's1', soul: 'profile', generation: 1,
        clearBoundary: null, rewindGeneration: 0, agentKind: 'pi' as const,
      };
      let activeTarget = target;
      const photoRows = createCompanionPhotoRows(h.client!.drizzle, 's1');
      const readDeviceHistory = createReadMessagesList({});
      const history = () => getMessagesForHistory({ sessionIds: ['s1'], workdir: null, fromMs: null, toMs: null,
        agentKind: null, roles: ['assistant'], includeRewound: false, limit: 10, cursor: null, order: 'asc' });
      const build = () => createNativeCompanionMedia({
        isCurrent: () => true,
        readTarget: async () => activeTarget,
        readLifeSchedule: async () => undefined,
        readAsset: async (_target, _id, purpose, jobId, messageId) => {
          if (purpose === 'committed' && !h.sqlite!.prepare(
            "SELECT 1 FROM media_refs WHERE hash = ? AND ref_kind = 'message' AND ref_id = ? AND origin_id = ?",
          ).get(asset.id, messageId, `host-companion-media-${jobId}`)) return;
          return asset;
        },
        now: () => new Date(),
        lock: async action => action(),
        ...photoRows,
        write: async (body, check, _target, _signal, newAssetId) => {
          await createMessage('s1', body, { beforePublish: check, deferMediaRefs: true,
            ...(newAssetId ? { companionMedia: { hash: newAssetId, botId: 'bot', profileVersion: 1, clearBoundary: null } } : {}),
          });
          return (await photoRows.readRow(body.clientId))!;
        },
      });
      const host = build();
      const request = { id: 'one-photo', kind: 'candid', useLifeState: false } as const;
      const prepared = (await host.prepare(request))!;
      const saved = await host.publish(prepared, asset.id, '窗边', undefined, generated);
      const reopened = build();
      expect(await reopened.publish((await reopened.prepare(request))!, asset.id, '重复', undefined, generated)).toEqual(saved);
      expect(await reopened.readAlbum({ limit: 10 })).toMatchObject([{ messageId: saved.id }]);
      for (const interruption of ['cancel', 'owner', 'bot'] as const) {
        activeTarget = target;
        broadcasts.mockClear();
        const abort = new AbortController();
        let reachedPublish!: () => void;
        let acknowledgePublish!: () => void;
        const publishing = new Promise<void>(resolve => { reachedPublish = resolve; });
        const acknowledge = new Promise<void>(resolve => { acknowledgePublish = resolve; });
        h.client.tx.mockImplementation(async (name: string, args: { publication?: string; finalAdmission?: boolean }) => {
          const result = runInprocTx(h.sqlite!, { name, args });
          if (args.publication === 'seal' || (args.publication === 'publish' && !args.finalAdmission)) {
            reachedPublish();
            await acknowledge;
          }
          return result;
        });
        const jobId = `late-${interruption}`;
        const late = (await reopened.prepare({ ...request, id: jobId }, abort.signal))!;
        const pending = expect(reopened.publish(late, asset.id, '过期', abort.signal, generated))
          .rejects.toThrow('COMPANION_MEDIA_STALE');
        await publishing;
        const assertVisible = async () => {
          const [local, device, mirror, album] = await Promise.all([
            history(), readDeviceHistory('s1', { beforeTs: Date.now() + 1000 }, true),
            readMirrorRowsAfter('s1', { createdAt: 0, id: '' }, 10),
            reopened.readAlbum({ limit: 10 }),
          ]);
          expect({
            local: local.items.map(row => row.id),
            device: device.map(row => row.id),
            mirror: mirror.map(row => row.id),
            album: album.map(row => row.messageId),
          }).toEqual({ local: [saved.id], device: [saved.id], mirror: [saved.id], album: [saved.id] });
          if (generated) {
            expect(h.sqlite!.prepare('SELECT ref_id FROM media_refs').pluck().all()).toEqual([saved.id]);
          }
        };
        try {
          await assertVisible();
        } finally {
          if (interruption === 'cancel') abort.abort();
          if (interruption === 'owner') activeTarget = { ...target, ownerId: 'other-owner' };
          if (interruption === 'bot') activeTarget = { ...target, botId: 'other-bot', sessionId: 'other-chat' };
          acknowledgePublish();
          await pending;
        }
        activeTarget = target;
        await assertVisible();
        expect(broadcasts).not.toHaveBeenCalled();
      }
      expect(h.mediaRefCalls).toEqual([]);
    },
  );


  // Model Main sending a publish request while valid and the worker seeing it
  // at the deadline. The real SQLite tx must leave no visible row or ref.
  it.each(['source', 'slot', 'valid'] as const)('checks the staged photo window immediately before visibility (%s)', async boundary => {
    const hash = 'a'.repeat(64);
    const sqlite = h.sqlite!;
    createPhotoLedger(sqlite);
    sqlite.prepare('INSERT INTO media_blobs VALUES (?, 0)').run(hash);
    const start = Date.parse('2026-11-30T07:30:00Z');
    const endsAt = boundary === 'source' ? start + 1_000 : Date.parse('2026-11-30T08:00:00Z');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const tx = h.client.tx;
    tx.mockImplementation(async (name: string, args: { publication?: string }) => {
      if (args.publication === 'publish' && boundary !== 'valid') clock.mockReturnValue(endsAt);
      return runInprocTx(sqlite, { name, args });
    });
    try {
      const publication = createMessage('s1', {
        clientId: 'host-companion-media-expired', role: 'assistant',
        content: `![fixture](cindy-media://blobs/${hash}.png)`,
        agentMeta: { companionMedia: { version: 1, kind: 'candid', assetId: hash, storage: 'message' } },
      }, {
        beforePublish: async () => { expect(Date.now()).toBe(start); },
        companionMedia: { hash, botId: 'bot', profileVersion: 1, clearBoundary: null },
        sceneWindow: { date: '2026-11-30', timezone: 'Asia/Shanghai', start: '15:00', end: '16:00',
          validUntil: boundary === 'source' ? endsAt : endsAt + 1_000 },
      });
      const committed = boundary === 'valid' ? 1 : 0;
      if (committed) await expect(publication).resolves.toMatchObject({ clientId: 'host-companion-media-expired' });
      else await expect(publication).rejects.toThrow('COMPANION_MEDIA_SCENE_EXPIRED');
      expect(sqlite.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(committed);
      expect(sqlite.prepare('SELECT count(*) FROM media_refs').pluck().get()).toBe(committed);
      expect(sqlite.prepare('SELECT count(*) FROM temp.cindy_pending_message_publications').pluck().get()).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  it('publishes a companion photo and its exact message reference atomically', async () => {
    const hash = 'a'.repeat(64);
    const sqlite = h.sqlite!;
    createPhotoLedger(sqlite);
    sqlite.prepare("INSERT INTO media_refs VALUES ('other-ref', ?, 'message', 'other-row', 's1', 'tool', NULL, 1)").run(hash);
    const asset = { hash, botId: 'bot', profileVersion: 1, clearBoundary: null };
    const { tapWindowBroadcast } = await import('../../../device-link/broadcast-tap');
    vi.mocked(tapWindowBroadcast).mockClear();
    const write = (job: string, guard = async () => {}, shouldBroadcast?: () => boolean, linkedHash = hash) =>
      createMessage('s1', {
        clientId: `host-companion-media-${job}`, role: 'assistant',
        content: `![照片](cindy-media://blobs/${linkedHash}.png)`,
        agentMeta: { companionMedia: { version: 1, kind: 'candid', assetId: hash, storage: 'message' } },
      }, { beforePublish: guard, deferMediaRefs: true, companionMedia: asset, shouldBroadcast });
    const refs = () => sqlite.prepare('SELECT ref_id FROM media_refs ORDER BY ref_id').pluck().all();
    const messageCount = () => sqlite.prepare('SELECT count(*) FROM messages').pluck().get();

    // The recycler won before the transaction. Never publish without a blob ledger row.
    await expect(write('missing')).rejects.toThrow('COMPANION_MEDIA_BLOB_UNAVAILABLE');
    expect(messageCount()).toBe(0);

    sqlite.prepare('INSERT INTO media_blobs VALUES (?, 0)').run(hash);
    await expect(write('wrong-link', undefined, undefined, 'c'.repeat(64)))
      .rejects.toThrow('COMPANION_MEDIA_INVALID_RECEIPT');
    await expect(write('cancel-before', async () => { throw new Error('cancelled before publish'); }))
      .rejects.toThrow('cancelled before publish');
    await expect(write('moved', async () => {
      sqlite.prepare('UPDATE bot_session_links SET profile_version = 2').run();
    })).rejects.toThrow('COMPANION_MEDIA_STALE');
    sqlite.prepare('UPDATE bot_session_links SET profile_version = 1').run();
    expect(messageCount()).toBe(0);

    // Simulate a durable commit whose broadcast never occurred. Retry reads its receipt,
    // with no additional message transaction or broadcast.
    const saved = await write('committed', undefined, () => false);
    expect(await write('committed')).toEqual(saved);
    expect(tapWindowBroadcast).not.toHaveBeenCalled();
    expect(messageCount()).toBe(1);
    expect(refs()).toEqual([saved.id, 'other-row'].sort());

    let calls = 0;
    await expect(write('cancelled', async () => {
      if (++calls === 2) throw new Error('cancelled at publish receipt');
    })).rejects.toThrow('cancelled at publish receipt');
    expect(messageCount()).toBe(1);
    expect(refs()).toEqual([saved.id, 'other-row'].sort());

    const phases: Array<string | undefined> = [];
    h.client.tx.mockImplementation(async (name: string, args: { publication?: string }) => {
      phases.push(args.publication);
      if (args.publication === 'publish') {
        throw Object.assign(new Error('lost reply'), { code: 'DB_TRANSPORT_OUTCOME_UNKNOWN' });
      }
      return runInprocTx(sqlite, { name, args });
    });
    await expect(write('unknown')).rejects.toMatchObject({ code: 'DB_TRANSPORT_OUTCOME_UNKNOWN' });
    expect(phases).toEqual(['stage', 'seal', 'publish']);
    expect(messageCount()).toBe(1);
    expect(refs()).toEqual([saved.id, 'other-row'].sort());
  });

  it('attaches voice to the original completed row and protects its reference across metadata writers', async () => {
    const sqlite = h.sqlite!;
    createPhotoLedger(sqlite);
    sqlite.exec("ALTER TABLE media_blobs ADD COLUMN mime_type TEXT; ALTER TABLE media_refs ADD COLUMN label TEXT");
    const assetId = 'a'.repeat(64);
    sqlite.prepare("INSERT INTO media_blobs VALUES (?, 0, 'audio/mpeg')").run(assetId);
    const row = await createMessage('s1', { clientId: 'import:voice', role: 'assistant', content: 'original', createdAt: 1 });
    const args = { sessionId: 's1', botId: 'bot', profileVersion: 1, messageId: row.id, clientId: row.clientId,
      bodyDigest: createHash('sha256').update('original').digest('hex'), clearBoundary: null,
      assetId, jobId: 'voice-job', now: 2 };
    const attach = (overrides = {}) => h.client.tx('companionVoice.attach', { ...args, ...overrides });
    expect(await attach({ readOnly: true })).toBe('unknown');
    expect(await attach({ bodyDigest: 'b'.repeat(64) })).toBe('stale');
    expect(await attach({ clearBoundary: 99 })).toBe('stale');
    expect(await attach()).toBe('committed');
    expect(await attach()).toBe('existing');
    expect(await attach({ readOnly: true })).toBe('existing');
    const voice = { version: 1, assetId, jobId: 'voice-job' };
    const rows = () => sqlite.prepare("SELECT id, client_id, content, created_at, agent_meta FROM messages ORDER BY id").all() as
      Array<{ id: string; client_id: string; content: string; created_at: number; agent_meta: string | null }>;
    const current = () => rows().find(entry => entry.id === row.id)!;
    expect(rows()).toHaveLength(1);
    expect(current()).toMatchObject({ id: row.id, client_id: row.clientId, content: 'original', created_at: 1 });
    sqlite.prepare("INSERT INTO media_refs (id, hash, ref_kind, ref_id, origin_session_id, origin_kind, origin_id, created_at) VALUES ('other', ?, 'message', 'other-row', 's1', 'tool', NULL, 1)").run(assetId);
    vi.mocked(ipcMain.handle).mockClear();
    registerMessageIpc();
    const handler = (name: string) => vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === name)![1];
    await handler('local-db:messages:updateAgentMeta')({} as never, 's1', row.clientId,
      { companionVoice: { jobId: 'forgery' }, estimate: true });
    expect(JSON.parse(current().agent_meta!)).toEqual({ estimate: true, companionVoice: voice });
    await handler('local-db:messages:create')({} as never, 's1', {
      clientId: 'forged', role: 'assistant', content: 'text', agentMeta: { companionVoice: voice },
    });
    expect(rows().find(entry => entry.client_id === 'forged')?.agent_meta).toBe('{}');
    const reimport = (content: string) => h.client.tx('sessionImport.execute', {
      action: 'messages', sessionId: 's1', clientIdPrefix: 'import:', idPrefix: 'import:',
      rows: [{ key: 'voice', role: 'assistant', content, agentMeta: JSON.stringify({ companionVoice: { jobId: 'forgery' } }), createdAt: 1 }],
    });
    await reimport('original');
    expect(JSON.parse(current().agent_meta!).companionVoice).toEqual(voice);
    sqlite.prepare('UPDATE messages SET rewind_at = 3 WHERE id = ?').run(row.id);
    expect(await attach({ readOnly: true })).toBe('stale');
    await reimport('ignored while rewound');
    expect(current().content).toBe('original');
    expect(JSON.parse(current().agent_meta!).companionVoice).toEqual(voice);
    expect(sqlite.prepare('SELECT count(*) FROM media_refs').pluck().get()).toBe(2);
    sqlite.prepare('UPDATE messages SET rewind_at = NULL WHERE id = ?').run(row.id);
    await reimport('changed');
    expect(JSON.parse(current().agent_meta!)).not.toHaveProperty('companionVoice');
    expect(sqlite.prepare('SELECT id FROM media_refs').pluck().all()).toEqual(['other']);
    expect(await attach({ readOnly: true })).toBe('stale');
    expect(await attach({ bodyDigest: createHash('sha256').update('changed').digest('hex') })).toBe('committed');
    await updateMessageContent('s1', row.clientId, 'manual edit');
    expect(JSON.parse(current().agent_meta!)).not.toHaveProperty('companionVoice');
    expect(sqlite.prepare('SELECT id FROM media_refs').pluck().all()).toEqual(['other']);
  });

  it('projects the original row and serves only its current authorized voice Range', async () => {
    const sqlite = h.sqlite!;
    createPhotoLedger(sqlite);
    sqlite.exec("ALTER TABLE media_blobs ADD COLUMN mime_type TEXT; ALTER TABLE media_blobs ADD COLUMN ext TEXT; ALTER TABLE media_blobs ADD COLUMN bytes INTEGER; ALTER TABLE media_refs ADD COLUMN label TEXT");
    h.voiceSnapshot = { client: h.client, userId: 'voice-owner', clientEpoch: 1 };
    const assetId = 'a'.repeat(64);
    sqlite.prepare("INSERT INTO media_blobs VALUES (?, 0, 'audio/mpeg', '.mp3', 4)").run(assetId);
    const row = await createMessage('s1', { clientId: 'voice-row', role: 'assistant', content: 'original', createdAt: 1 });
    const reply = () => readCompanionVoicePlayback('s1', row.clientId);
    expect(await reply()).toBeUndefined();
    expect(await h.client.tx('companionVoice.attach', {
      sessionId: 's1', botId: 'bot', profileVersion: 1, messageId: row.id, clientId: row.clientId,
      bodyDigest: createHash('sha256').update('original').digest('hex'), clearBoundary: null,
      assetId, jobId: 'fixture-private-job', now: 2,
    })).toBe('committed');
    const list = createReadMessagesList({ importBeforeList: async () => {}, restoreTaskImages: async (_client, rows) => rows });
    const [history] = await list('s1', { limit: 5 });
    expect(history).toMatchObject({ id: row.id, clientId: row.clientId, content: 'original',
      companionVoiceRevision: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(JSON.stringify(history)).not.toContain(assetId);
    expect(JSON.stringify(history)).not.toContain('fixture-private-job');
    const { tapWindowBroadcast } = await import('../../../device-link/broadcast-tap');
    vi.mocked(tapWindowBroadcast).mockClear();
    expect(await broadcastMessageAgentMetaUpdate('s1', row.clientId)).toBe(true);
    expect(tapWindowBroadcast).toHaveBeenCalledWith('local-db:messages:created',
      expect.objectContaining({ message: expect.objectContaining({
        clientId: row.clientId, content: 'original', companionVoiceRevision: history.companionVoiceRevision,
      }) }));
    const grant = await reply();
    expect(grant).toMatch(/^cindy-media:\/\/companion-voice\/v1\//);
    expect(grant).not.toContain(assetId);
    const fetchRange = (url = grant!, range = 'bytes=1-2') =>
      serveCompanionVoicePlayback(new Request(url, { headers: { range } }));
    const file = {
      close: vi.fn(async () => {}),
      createReadStream: ({ start, end }: { start: number; end: number }) =>
        Readable.from([Buffer.from('abcd').subarray(start, end + 1)]),
    };
    h.openVoice.mockResolvedValue({ file, totalSize: 4, mimeType: 'audio/mpeg' });
    expect((await fetchRange(grant!.replace('/voice-row/', '/forged/'))).status).toBe(403);
    const last = grant!.at(-1);
    expect((await fetchRange(grant!.slice(0, -1) + (last === '0' ? '1' : '0'))).status).toBe(403);
    expect(h.openVoice).not.toHaveBeenCalled();
    const partial = await fetchRange();
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe('bytes 1-2/4');
    expect(partial.headers.get('cache-control')).toBe('private, no-store');
    expect(await partial.text()).toBe('bc');
    expect((await fetchRange(grant!, 'bytes=9-12')).status).toBe(416);
    h.voiceEpoch++;
    expect((await fetchRange()).status).toBe(403);
    const afterSwitch = await reply();
    expect(afterSwitch).not.toBe(grant);
    sqlite.prepare("UPDATE sessions SET cleared_at = 3 WHERE id = 's1'").run();
    expect((await fetchRange(afterSwitch!)).status).toBe(403);
    expect(await reply()).toBeUndefined();
    sqlite.prepare("UPDATE sessions SET cleared_at = NULL WHERE id = 's1'").run();
    h.openVoice.mockImplementationOnce(async () => {
      await updateMessageContent('s1', row.clientId, 'changed before Range');
      return { file, totalSize: 4, mimeType: 'audio/mpeg' };
    });
    expect((await fetchRange(afterSwitch!)).status).toBe(403);
    expect(file.close).toHaveBeenCalled();
    expect((await list('s1', { limit: 5 }))[0].companionVoiceRevision).toBeUndefined();
    expect(await reply()).toBeUndefined();
  });

  // Unit, #9801 performance contract: the existing tests only checked the index,
  // after the producer had already resolved an extra owner stamp for no listener.
  it('does no extra owner lookup or DB work for an unsubscribed message broadcast', () => {
    const stamp = vi.mocked(getSafeDataOwnerPushStamp);
    stamp.mockClear();
    const queriesBefore = h.queries.length;
    broadcastMessageRow('s1', { id: 'unused', clientId: 'unused', role: 'assistant', content: 'reply' } as never);
    expect(stamp).toHaveBeenCalledOnce(); // The original window/device broadcast only.
    expect(h.queries).toHaveLength(queriesBefore);
  });

  // Unit, #9801: the earlier index fixture supplied a rowid manually. Exercise
  // createMessage -> content event -> shared history query with same-ms reversed IDs.
  it('resumes history after a committed message event without losing a later same-ms row', async () => {
    const owner = { dataOwnerId: 'owner', ownerGeneration: 1 };
    vi.mocked(getSafeDataOwnerPushStamp).mockReturnValue(owner);
    h.nextIds.push('z-first', 'a-second');
    const index = new GhostTaskEventIndex();
    index.replace([{ enabled: true, manifest: { subscribe: { topics: ['message'] } },
      approval: { state: 'approved', revision: 'r1' } } as InstalledGhost], owner);
    const publishIndexed = vi.fn();
    setTaskChangeListener((event, stamp) => index.publish(event, stamp,
      () => ({ publishIndexed }) as unknown as GhostSubscriptionGateway));
    await createMessage('s1', { clientId: 'first', role: 'assistant', content: 'first', createdAt: 1_000 });
    await createMessage('s1', { clientId: 'second', role: 'assistant', content: 'second', createdAt: 1_000 });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(publishIndexed).toHaveBeenCalledTimes(2);
    const event = publishIndexed.mock.calls[0]![3] as { historyCursor: string };
    const page = await getMessagesForHistory({ sessionIds: ['s1'], workdir: null, fromMs: null, toMs: null,
      agentKind: null, roles: ['assistant'], includeRewound: false, limit: 10,
      cursor: decodeCursor(event.historyCursor), order: 'asc' });
    expect(page.items.map(item => item.clientId)).toEqual(['second']);
  });

  it('keeps View-only MCP App data out of create, reload and owner broadcasts', async () => {
    const { tapWindowBroadcast } = await import('../../../device-link/broadcast-tap');
    vi.mocked(tapWindowBroadcast).mockClear();
    const content = { mcpApp: {
      version: 1, serverId: 'private-server', serverRevision: 'private-revision',
      resourceUri: 'ui://private/app',
      tool: { name: 'form', title: 'Draft', inputSchema: { type: 'object', private: 'schema' } },
      arguments: { private: 'input' },
      result: { content: [{ type: 'text', text: 'Saved', _meta: { private: 'block' } }],
        structuredContent: { private: 'structured' }, _meta: { private: 'view-only' } },
    } };
    const publicContent = { mcpAppHistory: { version: 1, title: 'Draft', text: 'Saved', customMcp: true } };
    const created = await createMessage('s1', { clientId: 'app-card', role: 'assistant', content, agentMeta: { mcpApp: true } });
    expect(created.content).toEqual(publicContent);
    const row = (await h.db!.select().from(messages))[0]!;
    expect(JSON.parse(row.content)).toEqual(content);
    expect(messageToCamel(row).content).toEqual(publicContent);
    expect(tapWindowBroadcast).toHaveBeenCalledWith('local-db:messages:created',
      expect.objectContaining({ message: expect.objectContaining({ clientId: 'app-card', content: publicContent }) }));
    vi.mocked(tapWindowBroadcast).mockClear();
    // The shared broadcaster also accepts Main-created rows without the DB mapper.
    broadcastMessageRow('s1', { ...created, content });
    expect(tapWindowBroadcast).toHaveBeenLastCalledWith('local-db:messages:created',
      expect.objectContaining({ message: expect.objectContaining({ content: publicContent }) }));
    expect(content.mcpApp.result._meta).toEqual({ private: 'view-only' });
  });

  it.each([false, true])('publishes only after the post-write guard succeeds (revoked=%s)', async revoked => {
    const { tapWindowBroadcast } = await import('../../../device-link/broadcast-tap');
    const { onMessageCreated } = await import('../../../embedders/chat-history-embedder');
    const { recordPrRefsForMessage } = await import('../../../git-context/prRefsStore');
    vi.mocked(tapWindowBroadcast).mockClear();
    vi.mocked(onMessageCreated).mockClear();
    vi.mocked(recordPrRefsForMessage).mockClear();
    const beforePublish = vi.fn(async () => {
      const published = beforePublish.mock.calls.length === 2;
      expect(h.sqlite!.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(published ? 1 : 0);
      expect(h.sqlite!.prepare('SELECT count(*) FROM temp.cindy_pending_message_publications').pluck().get()).toBe(published ? 0 : 1);
      expect(tapWindowBroadcast).not.toHaveBeenCalled();
      expect(h.mediaRefCalls).toEqual([]);
      expect(onMessageCreated).not.toHaveBeenCalled();
      expect(recordPrRefsForMessage).not.toHaveBeenCalled();
      if (revoked) throw new Error('revoked at server');
    });
    const sending = createMessage('s1', { clientId: 'private-message', role: 'assistant', content: 'Private result' }, { beforePublish });
    if (revoked) {
      await expect(sending).rejects.toThrow('revoked at server');
      expect(h.sqlite!.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(0);
      expect(tapWindowBroadcast).not.toHaveBeenCalled();
      expect(h.mediaRefCalls).toEqual([]);
      expect(onMessageCreated).not.toHaveBeenCalled();
      expect(recordPrRefsForMessage).not.toHaveBeenCalled();
    } else {
      await expect(sending).resolves.toMatchObject({ clientId: 'private-message', content: 'Private result' });
      expect(h.sqlite!.prepare('SELECT client_id, rewind_at FROM messages').get()).toEqual({ client_id: 'private-message', rewind_at: null });
      expect(tapWindowBroadcast).toHaveBeenCalledWith('local-db:messages:created', expect.anything());
      expect(h.mediaRefCalls).toHaveLength(1);
      await createMessage('s1', { clientId: 'private-message', role: 'assistant', content: 'Private result' }, { beforePublish });
      expect(beforePublish).toHaveBeenCalledTimes(2);
      expect(h.sqlite!.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(1);
    }
    expect(h.sqlite!.prepare('SELECT count(*) FROM temp.cindy_pending_message_publications').pluck().get()).toBe(0);
  });

  // #6420: native delivery commits refs under its own task guard; the generic async hook must not race it.
  it('defers automatic attachment refs only for the Host writer that owns their guarded commit', async () => {
    const content = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    await createMessage('s1', { clientId: 'native-image', role: 'tool_result', content }, {
      beforePublish: async () => {}, deferMediaRefs: true,
    });
    expect(h.mediaRefCalls).toEqual([]);
    expect(h.sqlite!.prepare('SELECT content FROM messages WHERE client_id = ?').pluck().get('native-image'))
      .toBe(content);
    await createMessage('s1', { clientId: 'ordinary-image', role: 'tool_result', content });
    expect(h.mediaRefCalls).toEqual([{ sessionId: 's1', role: 'tool_result', content }]);
  });

  it.each([false, true])('rolls back a publication revoked during commit before delivery hooks (lostReceipt=%s)', async lostReceipt => {
    const { tapWindowBroadcast } = await import('../../../device-link/broadcast-tap');
    const { onMessageCreated } = await import('../../../embedders/chat-history-embedder');
    const { recordPrRefsForMessage } = await import('../../../git-context/prRefsStore');
    vi.mocked(tapWindowBroadcast).mockClear();
    vi.mocked(onMessageCreated).mockClear();
    vi.mocked(recordPrRefsForMessage).mockClear();
    let revoked = false;
    h.client.tx.mockImplementation(async (name: string, args: { publication?: string }) => {
      const result = runInprocTx(h.sqlite!, { name, args });
      if (args.publication === 'publish') {
        revoked = true;
        if (lostReceipt) throw new Error('Publication receipt lost');
      }
      return result;
    });
    const beforePublish = vi.fn(async () => {
      if (revoked) throw new Error('revoked during commit');
    });
    const body = { clientId: 'revoked-publication', role: 'assistant' as const, content: 'Private result' };
    await expect(createMessage('s1', body, { beforePublish })).rejects.toThrow('revoked during commit');
    expect(beforePublish).toHaveBeenCalledTimes(2);
    expect(h.sqlite!.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(0);
    expect(h.sqlite!.prepare('SELECT count(*) FROM temp.cindy_pending_message_publications').pluck().get()).toBe(0);
    expect(tapWindowBroadcast).not.toHaveBeenCalled();
    expect(h.mediaRefCalls).toEqual([]);
    expect(onMessageCreated).not.toHaveBeenCalled();
    expect(recordPrRefsForMessage).not.toHaveBeenCalled();
    // The same client receipt can be retried once permission is available again.
    h.client.tx.mockImplementation(async (name: string, args: unknown) => runInprocTx(h.sqlite!, { name, args }));
    revoked = false;
    await expect(createMessage('s1', body, { beforePublish })).resolves.toMatchObject(body);
    expect(h.sqlite!.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(1);
    expect(onMessageCreated).toHaveBeenCalledOnce();
  });

  it.each(['committed', 'not-committed', 'mismatched'] as const)('recovers only an exact committed publication after a lost receipt: %s', async outcome => {
    const { tapWindowBroadcast } = await import('../../../device-link/broadcast-tap');
    const { onMessageCreated } = await import('../../../embedders/chat-history-embedder');
    const { recordPrRefsForMessage } = await import('../../../git-context/prRefsStore');
    vi.mocked(tapWindowBroadcast).mockClear();
    vi.mocked(onMessageCreated).mockClear();
    vi.mocked(recordPrRefsForMessage).mockClear();
    h.client.tx.mockImplementation(async (name: string, args: { publication?: string }) => {
      if (args.publication !== 'publish') return runInprocTx(h.sqlite!, { name, args });
      if (outcome !== 'not-committed') {
        runInprocTx(h.sqlite!, { name, args });
        if (outcome === 'mismatched') h.sqlite!.prepare("UPDATE messages SET content='Different result'").run();
      }
      throw new Error('Publication receipt lost');
    });
    const beforePublish = vi.fn(async () => {});
    const body = { clientId: 'lost-receipt', role: 'assistant' as const, content: 'Private result' };
    const sending = createMessage('s1', body, { beforePublish });
    if (outcome === 'committed') {
      const receipt = await sending;
      expect(receipt).toMatchObject(body);
      expect(await createMessage('s1', body, { beforePublish })).toEqual(receipt);
      expect(beforePublish).toHaveBeenCalledTimes(2);
      expect(vi.mocked(tapWindowBroadcast).mock.calls.filter(([channel]) => channel === 'local-db:messages:created')).toHaveLength(1);
      expect(h.mediaRefCalls).toHaveLength(1);
      expect(onMessageCreated).toHaveBeenCalledOnce();
      expect(recordPrRefsForMessage).toHaveBeenCalledOnce();
    } else {
      await expect(sending).rejects.toThrow('Publication receipt lost');
      expect(tapWindowBroadcast).not.toHaveBeenCalled();
      expect(h.mediaRefCalls).toEqual([]);
      expect(onMessageCreated).not.toHaveBeenCalled();
      expect(recordPrRefsForMessage).not.toHaveBeenCalled();
    }
    expect(h.sqlite!.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(outcome === 'not-committed' ? 0 : 1);
    expect(h.sqlite!.prepare('SELECT count(*) FROM temp.cindy_pending_message_publications').pluck().get()).toBe(0);
  });

  it('requires a newly committed row for a fresh native publication proof', async () => {
    const beforePublish = vi.fn(async () => {});
    const body = { clientId: 'fresh-proof', role: 'assistant' as const, content: 'Private result' };
    await expect(createMessage('s1', body, { beforePublish, requireNewPublication: true })).resolves.toMatchObject(body);
    await expect(createMessage('s1', body, { beforePublish, requireNewPublication: true }))
      .rejects.toThrow('MESSAGE_PUBLICATION_ALREADY_EXISTS');
    expect(beforePublish).toHaveBeenCalledTimes(2);
    expect(h.sqlite!.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(1);
  });

  describe('createMessage happy path', () => {
    it('issues no SELECT after the INSERT and returns the inserted row', async () => {
      const msg = await createMessage('s1', {
        clientId: 'c1',
        role: 'tool_result',
        content: 'big tool output',
        toolUseId: 'tu1',
        createdAt: 1000,
      });

      const insertIdx = h.queries.findIndex((q) => /^insert into ["`]?messages["`]?\s/i.test(q));
      expect(insertIdx).toBeGreaterThanOrEqual(0);
      expect(
        h.queries.slice(insertIdx + 1).filter((q) => /\bfrom ["`]?messages["`]?\b/i.test(q)),
      ).toEqual([]);

      expect(msg.clientId).toBe('c1');
      expect(msg.content).toBe('big tool output');
      expect(msg.toolUseId).toBe('tu1');
      expect(msg.createdAt).toBe(new Date(1000).toISOString());
      const stored = h.sqlite!
        .prepare('SELECT content, rewind_at FROM messages WHERE client_id = ?')
        .get('c1') as { content: string; rewind_at: number | null };
      expect(stored).toEqual({ content: 'big tool output', rewind_at: null });
    });

    it('keeps messageToCamel parse semantics on the constructed return value', async () => {
      const numericLike = await createMessage('s1', {
        clientId: 'c-num',
        role: 'user',
        content: '123',
      });
      expect(numericLike.content).toBe(123);

      const objectContent = await createMessage('s1', {
        clientId: 'c-obj',
        role: 'user',
        content: { text: 'hi', files: [] },
      });
      expect(objectContent.content).toEqual({ text: 'hi', files: [] });

      const cited = await createMessage('s1', {
        clientId: 'c-cite',
        role: 'assistant',
        content: 'answerciteopaque tail',
      });
      expect(cited.content).toBe('answer tail');
    });

    it('still returns the existing row on idempotent duplicate create', async () => {
      await createMessage('s1', { clientId: 'dup', role: 'user', content: 'first' });
      const again = await createMessage('s1', { clientId: 'dup', role: 'user', content: 'second' });
      expect(again.content).toBe('first');
    });
  });

  describe('updateMessageContent narrow readback', () => {
    it('re-reads the row without the content column and backfills from the input', async () => {
      await createMessage('s1', {
        clientId: 'u1',
        role: 'tool_result',
        content: 'summary',
        toolUseId: 'tu1',
      });
      h.queries.length = 0;

      const updated = await updateMessageContent('s1', 'u1', 'full text output');
      expect(updated?.content).toBe('full text output');
      expect(updated?.role).toBe('tool_result');

      const postUpdateSelects = h.queries.filter(
        (q) => /^select\b/i.test(q) && /\bfrom ["`]?messages["`]?\b/i.test(q),
      );
      expect(postUpdateSelects.length).toBeGreaterThan(0);
      for (const q of postUpdateSelects) {
        expect(q).not.toMatch(/select[^]*\bcontent\b[^]*from ["`]?messages/i);
      }

      const stored = h.sqlite!
        .prepare('SELECT content FROM messages WHERE client_id = ?')
        .get('u1') as { content: string };
      expect(stored.content).toBe('full text output');
    });

    it('feeds the media-ref hook with the DB role and the just-written content', async () => {
      await createMessage('s1', { clientId: 'u2', role: 'tool_result', content: 'summary' });
      h.mediaRefCalls.length = 0;

      await updateMessageContent('s1', 'u2', 'full text with cindy-media url');
      expect(h.mediaRefCalls).toEqual([
        { sessionId: 's1', role: 'tool_result', content: 'full text with cindy-media url' },
      ]);
    });

    it('returns null when the row does not exist', async () => {
      const updated = await updateMessageContent('s1', 'missing', 'anything');
      expect(updated).toBeNull();
      expect(h.mediaRefCalls).toEqual([]);
    });

    it('keeps object-content serialization identical to a full readback', async () => {
      await createMessage('s1', { clientId: 'u3', role: 'ask_user', content: { status: 'pending' } });
      const updated = await updateMessageContent('s1', 'u3', { status: 'answered', answers: { q: 'a' } });
      expect(updated?.content).toEqual({ status: 'answered', answers: { q: 'a' } });
      const stored = h.sqlite!
        .prepare('SELECT content FROM messages WHERE client_id = ?')
        .get('u3') as { content: string };
      expect(JSON.parse(stored.content)).toEqual({ status: 'answered', answers: { q: 'a' } });
    });
  });
});
