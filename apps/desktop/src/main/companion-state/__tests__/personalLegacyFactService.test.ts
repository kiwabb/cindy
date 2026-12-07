import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildBotMemoryScopeKey, createConsoleLogger, MakerMemoryStore, type FactSource } from '@cindy/maker-core';
import { createPersonalLegacyFactService, type PersonalLegacyFactService } from '../personalLegacyFactService';

const ownerId = 'fixture-owner';
const botId = 'fixture-bot';
const canonicalSessionId = 'fixture-session';
const selectionGeneration = 'selection-one';
const route = { providerId: 'fixture', model: 'model', protocol: 'openai-responses' as const, baseUrl: 'http://127.0.0.1:1/v1' };
const source: FactSource = { sessionId: canonicalSessionId, logicalTurnId: 'turn', userMessageId: 'message', generation: 1, userText: 'I like lime', origin: 'user' };
const add = { action: 'ADD', name: 'fruit', title: 'Fruit', description: 'Fruit preference', body: 'The user likes lime.', quote: 'I like lime', subject: 'user' };
let root: string;
let db: Database.Database;
let selectionDb: Database.Database;
let store: MakerMemoryStore;
let current: boolean;
let service: PersonalLegacyFactService;
const assertCurrent = () => { if (!current) throw new Error('owner changed'); };
const create = () => createPersonalLegacyFactService({
  ownerId, botId, canonicalSessionId, store, assertCurrent,
  bindSelection(_previewRevision, selectedRoute) {
    const row = selectionDb.prepare('SELECT generation, route, active FROM selection WHERE id=1').get() as
      { generation: string; route: string; active: number } | undefined;
    if (row?.active) {
      if (row.route !== JSON.stringify(selectedRoute)) throw new Error('selection changed');
      return row.generation;
    }
    const generation = row ? 'selection-two' : selectionGeneration;
    selectionDb.prepare('INSERT OR REPLACE INTO selection VALUES (1, ?, ?, 1)').run(generation, JSON.stringify(selectedRoute));
    return generation;
  },
  assertSelection(generation, selectedRoute) {
    const row = selectionDb.prepare('SELECT generation, route, active FROM selection WHERE id=1').get() as
      { generation: string; route: string; active: number } | undefined;
    if (!row || !row.active || row.generation !== generation || row.route !== JSON.stringify(selectedRoute)) throw new Error('selection changed');
  },
});
const bind = () => service.execute({ op: 'factBind', previewRevision: 'preview-one', route });
const prepare = async (input = source) => await service.execute({ op: 'factPrepare', selectionGeneration, source: input, route }) as { token: string; generation: number };
const finish = async (token: { token: string; generation: number }) => service.execute({ op: 'factFinish', selectionGeneration, ...token, outcome: 'completed' });
const claim = async () => await service.execute({ op: 'factClaim', selectionGeneration, route }) as { jobId: string; revision: number } | null;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-legacy-facts-'));
  db = new Database(path.join(root, 'memory.db'));
  selectionDb = new Database(path.join(root, 'selection.db'));
  selectionDb.exec('CREATE TABLE selection (id INTEGER PRIMARY KEY, generation TEXT NOT NULL, route TEXT NOT NULL, active INTEGER NOT NULL)');
  current = true;
  store = new MakerMemoryStore({ storageDir: path.join(root, 'memory'), absWorkdir: buildBotMemoryScopeKey(botId), db,
    logger: createConsoleLogger(), scopeCheck: assertCurrent });
  service = create();
  await bind();
});
afterEach(async () => { service.dispose(); db.close(); selectionDb.close(); await fs.rm(root, { recursive: true, force: true }); });

describe('personal legacy fact service', () => {
  it('commits grounded facts, preserves provenance and rejects duplicate completion', async () => {
    await finish(await prepare());
    const job = await claim();
    expect(job).not.toBeNull();
    await service.execute({ op: 'factComplete', selectionGeneration, ...job!, route, changes: [add] });
    const facts = (await store.list()).filter(record => record.frontmatter.type === 'user');
    expect(facts).toHaveLength(1);
    expect(facts[0]!.body).toContain('"messageId":"message"');
    expect((await store.list()).some(record => record.filename === 'digest_fact_summary.md')).toBe(true);
    await expect(service.execute({ op: 'factComplete', selectionGeneration, ...job!, route, changes: [add] })).rejects.toThrow();
  });
  it('does not apply analysis after user correction or owner change', async () => {
    await finish(await prepare());
    const job = (await claim())!;
    await service.execute({ op: 'factInvalidate', selectionGeneration });
    await expect(service.execute({ op: 'factComplete', selectionGeneration, ...job, route, changes: [add] })).rejects.toThrow();
    expect(await store.list()).toEqual([]);
    current = false;
    await expect(service.execute({ op: 'factInspect', selectionGeneration })).rejects.toThrow('owner changed');
  });
  it('recovers ambiguous analyzing jobs as review after process replacement', async () => {
    await finish(await prepare());
    expect(await claim()).not.toBeNull();
    service.dispose();
    service = create();
    await bind();
    expect(await service.execute({ op: 'factInspect', selectionGeneration })).toEqual([
      expect.objectContaining({ status: 'review', detail: 'interrupted' }),
    ]);
    expect(await claim()).toBeNull();
  });
  it('recovers a pending job when the same selection is reauthorized', async () => {
    await finish(await prepare());
    service.dispose();
    service = create();
    await bind();
    const job = (await claim())!;
    await service.execute({ op: 'factComplete', selectionGeneration, ...job, route, changes: [add] });
    expect((await store.list()).some(record => record.frontmatter.type === 'user')).toBe(true);
  });
  it('rejects a stale selection and forged user evidence', async () => {
    await finish(await prepare());
    const job = (await claim())!;
    await expect(service.execute({ op: 'factComplete', selectionGeneration: 'other', ...job, route, changes: [add] })).rejects.toThrow();
    await expect(service.execute({ op: 'factComplete', selectionGeneration, ...job, route, changes: [{ ...add, quote: 'unspoken' }] })).rejects.toThrow();
    expect(await store.list()).toEqual([]);
    expect(await service.execute({ op: 'factInspect', selectionGeneration })).toEqual([
      expect.objectContaining({ status: 'review' }),
    ]);
  });
  it('does not overwrite review when a second process recovers an analyzing job', async () => {
    await finish(await prepare());
    const job = (await claim())!;
    const otherDb = new Database(path.join(root, 'memory.db'));
    try {
      const otherStore = new MakerMemoryStore({ storageDir: path.join(root, 'memory'), absWorkdir: buildBotMemoryScopeKey(botId),
        db: otherDb, logger: createConsoleLogger(), scopeCheck: assertCurrent });
      await otherStore.init();
      otherStore.bindLegacyFactJournal({ ownerId, botId });
      await expect(service.execute({ op: 'factComplete', selectionGeneration, ...job, route, changes: [add] })).rejects.toThrow();
      expect(await service.execute({ op: 'factInspect', selectionGeneration })).toEqual([
        expect.objectContaining({ status: 'review', detail: 'interrupted' }),
      ]);
      expect(await store.list()).toEqual([]);
    } finally { otherDb.close(); }
  });
  it('does not cancel another process generation when an old service rebinds', async () => {
    const other = create();
    try {
      selectionDb.prepare('UPDATE selection SET active=0 WHERE id=1').run();
      const next = await other.execute({ op: 'factBind', previewRevision: 'preview-one', route }) as { selectionGeneration: string };
      const token = await other.execute({ op: 'factPrepare', selectionGeneration: next.selectionGeneration, source, route }) as
        { token: string; generation: number };
      await other.execute({ op: 'factFinish', selectionGeneration: next.selectionGeneration, ...token, outcome: 'completed' });
      await service.execute({ op: 'factBind', previewRevision: 'preview-one', route });
      expect(await other.execute({ op: 'factClaim', selectionGeneration: next.selectionGeneration, route })).not.toBeNull();
    } finally { other.dispose(); }
  });
  it('revokes durable authority before any interruptible journal cleanup', async () => {
    await finish(await prepare());
    selectionDb.prepare('UPDATE selection SET active=0 WHERE id=1').run();
    await expect(service.execute({ op: 'factClaim', selectionGeneration, route })).rejects.toThrow('selection changed');
    service.dispose();
    service = create();
    const nextSelection = 'selection-two';
    expect(await service.execute({ op: 'factBind', previewRevision: 'preview-one', route })).toEqual({ selectionGeneration: nextSelection });
    expect(await service.execute({ op: 'factClaim', selectionGeneration: nextSelection, route })).toBeNull();
  });
  it('never claims a prior selection generation after process restart', async () => {
    await finish(await prepare());
    service.dispose();
    selectionDb.prepare('UPDATE selection SET active=0 WHERE id=1').run();
    service = create();
    const nextSelection = 'selection-two';
    expect(await service.execute({ op: 'factBind', previewRevision: 'preview-one', route })).toEqual({ selectionGeneration: nextSelection });
    expect(await service.execute({ op: 'factClaim', selectionGeneration: nextSelection, route })).toBeNull();
    expect(await service.execute({ op: 'factInspect', selectionGeneration: nextSelection })).toEqual([
      expect.objectContaining({ status: 'conflict' }),
    ]);
  });
});
