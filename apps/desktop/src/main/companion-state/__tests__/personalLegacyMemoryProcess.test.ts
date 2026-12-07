import { fork, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { Session, type AgentSessionHandle } from '@cindy/maker-core';
import { ownerScopedPath } from '../../dataOwnerPath.js';
import { ownerDatabasePath } from '../../localDb/modelDefaultsProfile.js';
import { createMigrationRuntimeManifest, migrationRuntimeManifestPath, runMigrationReplay } from '../../localDb/migrationRunner.js';
import { createPersonalMarkerStore } from '../../localDb/worker/opHandlers/personalMarkerStore.js';
import type { PersonalLegacyMemoryCommand, PersonalLegacyMemoryMessage } from '../personalLegacyMemoryProtocol.js';
import { capturePersonalMemorySession, enterPersonalMemorySession, registerPersonalMemorySession } from '../personalMemorySessionFence.js';

// DB tier: a real OS child must honor a competing original writer and refuse a schema upgrade.
it('isolates real legacy CRUD in a separate process and fails closed on owner lock or schema change', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'personal-legacy-process-')));
  const ownerId = 'owner', botId = 'bot', sessionId = 'session';
  const ownerRoot = ownerScopedPath(root, ownerId);
  fs.mkdirSync(path.join(ownerRoot, 'bots', botId, 'memories'), { recursive: true });
  fs.mkdirSync(path.join(ownerRoot, 'bots', botId, 'workspace'), { recursive: true });
  const dbPath = ownerDatabasePath(root, ownerId);
  const db = new Database(dbPath, { timeout: 0 });
  const drizzleDir = path.join(root, 'migrations');
  fs.mkdirSync(drizzleDir);
  fs.writeFileSync(path.join(drizzleDir, '0000_init.sql'), `CREATE TABLE migration_meta (key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE migration_history (seq INTEGER PRIMARY KEY,file_name TEXT,content_hash TEXT,applied_at INTEGER);`);
  fs.writeFileSync(path.join(drizzleDir, '0155_last.sql'), 'SELECT 1;');
  runMigrationReplay(db, { drizzleDir });
  fs.writeFileSync(migrationRuntimeManifestPath(dbPath), JSON.stringify(createMigrationRuntimeManifest(drizzleDir)));
  db.exec(`CREATE TABLE bot_profiles (id TEXT PRIMARY KEY,status TEXT,canonical_session_id TEXT,current_version INTEGER);
    CREATE TABLE bot_profile_versions (bot_id TEXT,version INTEGER,capabilities_json TEXT);
    CREATE TABLE sessions (id TEXT PRIMARY KEY,source TEXT,status TEXT,working_dir TEXT,project_dir TEXT);
    CREATE TABLE bot_session_links (bot_id TEXT,session_id TEXT,role TEXT,archived_at INTEGER);
    INSERT INTO bot_profiles VALUES ('bot','active','session',1);
    INSERT INTO bot_profile_versions VALUES ('bot',1,'{}');
    INSERT INTO sessions VALUES ('session','bot','active',NULL,NULL);
    INSERT INTO bot_session_links VALUES ('bot','session','canonical',NULL);`);
  const child = fork(path.join(__dirname, 'fixtures', 'personalLegacyMemoryChild.ts'), [], {
    execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const messages: PersonalLegacyMemoryMessage[] = [];
  const waiters = new Set<() => void>();
  let exited = false, stderr = '';
  child.stderr?.on('data', data => { stderr += String(data); });
  child.on('message', value => { messages.push(value as PersonalLegacyMemoryMessage); for (const wake of waiters) wake(); });
  child.on('exit', () => { exited = true; for (const wake of waiters) wake(); });
  const receive = async (predicate: (message: PersonalLegacyMemoryMessage) => boolean) => {
    for (;;) {
      const index = messages.findIndex(predicate);
      if (index >= 0) return messages.splice(index, 1)[0];
      if (exited) throw Error(`fixture child exited before response: ${stderr}`);
      const next = Promise.withResolvers<void>();
      const wake = () => next.resolve(); waiters.add(wake);
      try { await next.promise; } finally { waiters.delete(wake); }
    }
  };
  const send = (message: PersonalLegacyMemoryCommand) => child.send(message);
  const run = async (id: number, operation: Omit<Extract<PersonalLegacyMemoryCommand, { type: 'execute'; op: 'list' }>, 'type' | 'id' | 'botId' | 'canonicalSessionId'>) => {
    send({ type: 'execute', id, botId, canonicalSessionId: sessionId, ...operation });
    return receive(message => (message.type === 'result' || message.type === 'error') && message.id === id);
  };
  try {
    await receive(message => message.type === 'ready');
    const requireModule = createRequire(import.meta.url);
    send({ type: 'start', input: { userDataDir: root, ownerId, ownerEpoch: 'fixture-epoch', clientEpoch: 1, dbPath, drizzleDir,
      betterSqliteModulePath: requireModule.resolve('better-sqlite3') } });
    await receive(message => message.type === 'started');
    db.exec('BEGIN IMMEDIATE');
    const blocked = await run(1, { op: 'list', args: [] });
    expect(blocked.type).toBe('error');
    db.exec('ROLLBACK');
    send({ type: 'execute', id: 2, botId, canonicalSessionId: sessionId, op: 'write', args: [{
      type: 'user', name: 'fixture', title: 'Fixture', description: 'Fixture preference', body: 'fixture value',
    }] });
    expect((await receive(message => (message.type === 'result' || message.type === 'error') && message.id === 2)).type).toBe('result');
    const listed = await run(3, { op: 'list', args: [] });
    expect(listed).toMatchObject({ type: 'result', result: [{ filename: 'user_fixture.md', body: 'fixture value' }] });
    const route = { providerId: 'fixture', model: 'fixture', protocol: 'openai-responses' as const, baseUrl: 'http://127.0.0.1:1' };
    fs.writeFileSync(path.join(ownerRoot, 'bots', botId, 'companion-memory-preview.json'), JSON.stringify({
      schema: 1, revision: 'preview-one', enabled: true, selection: { ownerId, botId, sessionId, route },
    }));
    const fact = async (id: number, operation: Record<string, unknown>) => {
      send({ type: 'execute', id, botId, canonicalSessionId: sessionId, ...operation } as PersonalLegacyMemoryCommand);
      const response = await receive(message => (message.type === 'result' || message.type === 'error') && message.id === id);
      expect(response.type).toBe('result');
      return (response as { result: unknown }).result;
    };
    const first = await fact(10, { op: 'factBind', previewRevision: 'preview-one', route }) as { selectionGeneration: string };
    const turn = await fact(11, { op: 'factPrepare', selectionGeneration: first.selectionGeneration, route,
      source: { origin: 'user', sessionId, logicalTurnId: 'turn', userMessageId: 'message', generation: 1, userText: 'remember lime' } });
    await fact(12, { op: 'factFinish', selectionGeneration: first.selectionGeneration, ...(turn as object), outcome: 'completed' });
    if (process.platform !== 'win32') {
      const job = await fact(13, { op: 'factClaim', selectionGeneration: first.selectionGeneration, route }) as { jobId: string; revision: number };
      const fifo = path.join(ownerRoot, 'bots', botId, 'memories', 'user_block.md');
      expect(spawnSync('mkfifo', [fifo]).status).toBe(0);
      const tracker = registerPersonalMemorySession(sessionId);
      const applyModel = vi.fn(async () => {});
      const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
      const handle = { id: 'fixture', agentKind: 'pi', model: 'fixture', setModel: applyModel, abort: async () => {},
        close: async () => {}, send: async () => {}, events: async function* () {}, isTurnRunning: () => false,
        setInteractionResolver() {} } as unknown as AgentSessionHandle;
      const session = new Session({ id: sessionId, agentKind: 'pi', workDir: root, handle,
        capabilities: { switchModel: { supported: true } } as never, logger, turnStallMs: 0 });
      session.registerRouteChangeFence(() => tracker.quiesce().then(async () => {
        await fact(16, { op: 'factRevoke', previewRevision: 'preview-one', route, reason: 'route' });
      }));
      const release = enterPersonalMemorySession(capturePersonalMemorySession(sessionId));
      const completing = fact(17, { op: 'factComplete', selectionGeneration: first.selectionGeneration, ...job, route,
        changes: [{ action: 'NOOP' }] }).finally(release);
      const writer = await fs.promises.open(fifo, 'w');
      try {
        const changing = session.setModel('other-model');
        expect(() => capturePersonalMemorySession(sessionId)).toThrow('COMPANION_SESSION_QUIESCING');
        expect(applyModel).not.toHaveBeenCalled();
        expect(() => db.exec('BEGIN IMMEDIATE')).toThrow();
        await writer.writeFile("---\ntitle: Block\ndescription: Fixture\ntype: user\nupdatedAt: '2026-01-01T00:00:00.000Z'\n---\nfixture\n");
        await writer.close();
        await completing;
        await changing;
        expect(applyModel).toHaveBeenCalledOnce();
        await session.close();
      } finally {
        await writer.close().catch(() => {});
        tracker.close();
        fs.unlinkSync(fifo);
      }
    } else {
      await fact(13, { op: 'factRevoke', previewRevision: 'preview-one', route, reason: 'route' });
    }
    const second = await fact(14, { op: 'factBind', previewRevision: 'preview-one', route }) as { selectionGeneration: string };
    expect(second.selectionGeneration).not.toBe(first.selectionGeneration);
    expect(await fact(15, { op: 'factClaim', selectionGeneration: second.selectionGeneration, route })).toBeNull();
    await fact(18, { op: 'factRevoke', previewRevision: 'preview-one', route, reason: 'selection' });
    send({ type: 'execute', id: 19, botId, canonicalSessionId: sessionId, op: 'factBind', previewRevision: 'preview-one', route });
    expect(await receive(message => (message.type === 'result' || message.type === 'error') && message.id === 19))
      .toMatchObject({ type: 'error', code: 'COMPANION_SELECTION_REVOKED' });
    db.prepare('UPDATE bot_profile_versions SET capabilities_json=? WHERE bot_id=?')
      .run(JSON.stringify({ projectMode: true }), botId);
    const raw = "---\ntitle: Project\ndescription: Project fixture\ntype: user\nupdatedAt: '2026-01-01T00:00:00.000Z'\n---\nproject value\n";
    send({ type: 'execute', id: 5, botId, canonicalSessionId: sessionId, op: 'cloudRestore', filename: 'user_project.md', raw });
    expect((await receive(message => (message.type === 'result' || message.type === 'error') && message.id === 5)).type).toBe('result');
    expect(fs.readFileSync(path.join(ownerRoot, 'bots', botId, 'workspace', '.cindy', 'memory', 'user_project.md'), 'utf8')).toContain('project value');
    expect(fs.existsSync(path.join(ownerRoot, 'bots', botId, 'memories', 'user_project.md'))).toBe(false);
    send({ type: 'execute', id: 6, botId, canonicalSessionId: sessionId, op: 'cloudSnapshot' });
    expect(await receive(message => (message.type === 'result' || message.type === 'error') && message.id === 6))
      .toMatchObject({ type: 'result', result: expect.arrayContaining([expect.objectContaining({ filename: 'user_project.md' })]) });
    send({ type: 'execute', id: 7, botId, canonicalSessionId: sessionId, op: 'cloudRemove', filename: 'user_project.md' });
    expect((await receive(message => (message.type === 'result' || message.type === 'error') && message.id === 7)).type).toBe('result');
    expect(fs.existsSync(path.join(ownerRoot, 'bots', botId, 'workspace', '.cindy', 'memory', 'user_project.md'))).toBe(false);
    db.prepare('UPDATE bot_profile_versions SET capabilities_json=? WHERE bot_id=?').run('{broken', botId);
    send({ type: 'execute', id: 9, botId, canonicalSessionId: sessionId, op: 'cloudRestore', filename: 'user_project.md', raw });
    expect((await receive(message => (message.type === 'result' || message.type === 'error') && message.id === 9)).type).toBe('error');
    const markers = createPersonalMarkerStore({ userDataDir: root, scope: { ownerId, botId, assertCurrent() {} },
      openDatabase: (filename, options) => new Database(filename, options) });
    db.exec('BEGIN IMMEDIATE');
    try {
      markers.initialize({ state: 'protected', authorityId: 'fixture-authority', revision: 0, createdAt: 1, updatedAt: 1 });
      db.exec('COMMIT');
    } finally { if (db.inTransaction) db.exec('ROLLBACK'); markers.close(); }
    send({ type: 'execute', id: 8, botId, canonicalSessionId: null, op: 'factRetireBot' });
    expect((await receive(message => (message.type === 'result' || message.type === 'error') && message.id === 8)).type).toBe('result');
    const selection = new Database(path.join(ownerRoot, 'personal-memory-selection', 'selection.db'), { readonly: true });
    try { expect(selection.prepare('SELECT active FROM selections WHERE bot_id=?').get(botId)).toEqual({ active: 2 }); }
    finally { selection.close(); }
    db.prepare("UPDATE migration_meta SET value='156' WHERE key='schema_version'").run();
    const changed = await run(4, { op: 'list', args: [] });
    expect(changed).toMatchObject({ type: 'error', code: 'COMPANION_SHARED_SCHEMA_UNVERIFIED' });
    send({ type: 'close' });
    await receive(message => message.type === 'closed');
    if (!exited) await new Promise<void>(resolve => child.once('exit', () => resolve()));
    expect(child.exitCode).toBe(0);
  } finally {
    if (db.inTransaction) db.exec('ROLLBACK');
    if (!exited) { child.kill('SIGKILL'); await new Promise<void>(resolve => child.once('exit', () => resolve())); }
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
