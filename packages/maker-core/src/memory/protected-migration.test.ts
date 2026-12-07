import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FactJournal } from './fact-journal.js';
import { stageProtectedMemoryMigration, type ProtectedMemoryMigration } from './protected-migration.js';
import { ProtectedMemoryStore, setProtectedSelection } from './protected-store.js';

const scope = { ownerId: 'owner', botId: 'bot' };
const binding = {ownerEpoch:'owner-epoch',clientEpoch:1,canonicalSessionId:'canonical'};
const shard = (body: string) => `---\ntitle: Preference\ndescription: A preference\ntype: user\nupdatedAt: '2026-01-01T00:00:00.000Z'\n---\n${body}\n`;
let root: string;
let legacyDir: string;
let legacyDb: Database.Database;
let staged: ProtectedMemoryMigration | undefined;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'protected-memory-')));
  legacyDir = path.join(root, 'legacy');
  await fs.mkdir(legacyDir);
  legacyDb = new Database(path.join(legacyDir, 'fts.db'));
  legacyDb.pragma('journal_mode = WAL');
  FactJournal.open(legacyDb, JSON.stringify([scope.ownerId, scope.botId]));
  await fs.writeFile(path.join(legacyDir, 'user_preference.md'), shard('earlier'));
});
afterEach(async () => {
  staged?.database().close();
  staged = undefined;
  legacyDb.close();
  await fs.rm(root, { recursive: true, force: true });
});
async function stage() {
  staged = await stageProtectedMemoryMigration({ legacyDb, backupPath: path.join(root, 'stage.db'),
    openDatabase: filename => new Database(filename), legacyDirs: [legacyDir], authorityId:'fixture-authority', scope, assertAuthorized() {} });
  return staged;
}

describe('protected memory migration', () => {
  it('fences stage and later legacy captures without holding the owner lock during authority writes', async () => {
    const ownerPath = path.join(root, 'owner.db');
    const fenceDb = new Database(ownerPath);
    const competing = new Database(ownerPath, { timeout: 0 });
    const otherDir = path.join(root, 'second-legacy');
    await fs.mkdir(otherDir);
    const otherDb = new Database(path.join(otherDir, 'fts.db'));
    fenceDb.exec('CREATE TABLE fixture_owner (value INTEGER)');
    FactJournal.open(otherDb, JSON.stringify([scope.ownerId, scope.botId]));
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let captures = 0, held = false, extraSnapshots = 0;
    const withLegacyCaptureFence = async <T>(work: () => Promise<T>): Promise<T> => {
      fenceDb.exec('BEGIN IMMEDIATE');
      held = true;
      try {
        captures++;
        if (captures === 1) { entered.resolve(); await release.promise; }
        return await work();
      } finally {
        held = false;
        fenceDb.exec('ROLLBACK');
      }
    };
    const backupPath = path.join(root, 'fenced-stage.db');
    try {
      const staging = stageProtectedMemoryMigration({ legacyDb, legacyDbRoot: legacyDir,
        additionalLegacyDbs: [{ root: otherDir, db: otherDb }], backupPath,
        openDatabase: filename => {
          if (filename === backupPath) expect(held).toBe(false);
          else { expect(held).toBe(true); extraSnapshots++; }
          return new Database(filename);
        },
        legacyDirs: [legacyDir, otherDir], authorityId: 'fixture-authority', scope,
        assertAuthorized() {}, withLegacyCaptureFence });
      await entered.promise;
      expect(() => competing.prepare('INSERT INTO fixture_owner VALUES (1)').run()).toThrow();
      release.resolve();
      staged = await staging;
      expect(captures).toBe(1);
      expect(extraSnapshots).toBe(1);
      competing.prepare('INSERT INTO fixture_owner VALUES (1)').run();
      await fs.writeFile(path.join(legacyDir, 'user_preference.md'), shard('changed after capture'));
      const status = await staged.scanLegacyChanges();
      expect(captures).toBe(2);
      expect(extraSnapshots).toBe(3);
      expect(status.conflicts.some(item => item.filename === 'user_preference.md' &&
        item.after?.toString().includes('changed after capture'))).toBe(true);
    } finally {
      release.resolve();
      competing.close(); fenceDb.close(); otherDb.close();
    }
  });

  it('does not stage or alter legacy files when the capture fence cannot be acquired', async () => {
    const backupPath = path.join(root, 'blocked-stage.db');
    await expect(stageProtectedMemoryMigration({ legacyDb, backupPath, openDatabase: filename => new Database(filename),
      legacyDirs: [legacyDir], authorityId: 'fixture-authority', scope, assertAuthorized() {},
      withLegacyCaptureFence: async () => { throw Error('OWNER_LOCK_UNAVAILABLE'); } }))
      .rejects.toThrow('OWNER_LOCK_UNAVAILABLE');
    await expect(fs.stat(backupPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(legacyDir, 'user_preference.md'), 'utf8')).toContain('earlier');
  });

  it('retains legacy file changes for review and will not confirm an obsolete manifest', async () => {
    const migration = await stage();
    const before = migration.status();
    await fs.writeFile(path.join(legacyDir, 'user_preference.md'), shard('later'));
    await expect(migration.confirm(before.manifest)).rejects.toThrow();
    const pending = migration.status();
    const conflict = pending.conflicts.find(item => item.filename === 'user_preference.md');
    expect(conflict?.before?.toString()).toContain('earlier');
    expect(conflict?.after?.toString()).toContain('later');
    expect(await fs.readFile(path.join(legacyDir, 'user_preference.md'), 'utf8')).toContain('later');
    expect(pending.state).toBe('pending');
  });

  it('reviews each legacy ledger before atomically importing the selected sources and facts', async () => {
    const otherDir = path.join(root,'other');
    await fs.mkdir(otherDir);
    const otherDb = new Database(path.join(otherDir,'fts.db'));
    try {
      otherDb.pragma('journal_mode = WAL');
      FactJournal.open(otherDb,JSON.stringify([scope.ownerId,scope.botId]));
      legacyDb.prepare('INSERT INTO memory_fact_sources VALUES(?,?,?)').run('source-a','hash-a',0);
      otherDb.prepare('INSERT INTO memory_fact_sources VALUES(?,?,?)').run('source-b','hash-b',0);
      await fs.writeFile(path.join(otherDir,'user_other.md'),shard('other preference'));
      staged = await stageProtectedMemoryMigration({legacyDb,legacyDbRoot:legacyDir,
        additionalLegacyDbs:[{root:otherDir,db:otherDb}],backupPath:path.join(root,'stage.db'),
        openDatabase:filename => new Database(filename),legacyDirs:[legacyDir,otherDir],
        authorityId:'fixture-authority',scope,assertAuthorized() {}});
      let status = staged.status();
      expect(status.ledgers).toHaveLength(2);
      expect(status.ledgers.every(ledger => ledger.state === 'pending')).toBe(true);
      await expect(staged.confirm(status.manifest)).rejects.toThrow();
      for (const conflict of status.conflicts) {
        status = staged.status();
        await staged.resolveConflict({id:conflict.id,expectedManifest:status.manifest,expectedRevision:status.revision,decision:'import'});
      }
      for (const ledger of staged.status().ledgers) {
        status = staged.status();
        await staged.reviewLedger({ledgerId:ledger.id,fingerprint:ledger.fingerprint,decision:'include',
          expectedManifest:status.manifest,expectedRevision:status.revision});
      }
      status = staged.status();
      await staged.confirm(status.manifest);
      const rows = staged.database().prepare('SELECT id FROM memory_fact_sources ORDER BY id').all();
      expect(rows).toEqual([{id:'source-a'},{id:'source-b'}]);
      const facts = staged.database().prepare('SELECT filename FROM protected_memory_records WHERE deleted=0 ORDER BY filename').all();
      expect(facts).toEqual([{filename:'user_other.md'},{filename:'user_preference.md'}]);
      expect(await fs.readFile(path.join(otherDir,'user_other.md'),'utf8')).toContain('other preference');
    } finally { otherDb.close(); }
  });

  it('rolls back conflicting ledger sources and permits an explicit exclusion', async () => {
    const otherDir = path.join(root,'other-conflict');
    await fs.mkdir(otherDir);
    const otherDb = new Database(path.join(otherDir,'fts.db'));
    try {
      FactJournal.open(otherDb,JSON.stringify([scope.ownerId,scope.botId]));
      legacyDb.prepare('INSERT INTO memory_fact_sources VALUES(?,?,?)').run('same','hash-a',0);
      otherDb.prepare('INSERT INTO memory_fact_sources VALUES(?,?,?)').run('same','hash-b',0);
      staged = await stageProtectedMemoryMigration({legacyDb,legacyDbRoot:legacyDir,
        additionalLegacyDbs:[{root:otherDir,db:otherDb}],backupPath:path.join(root,'stage.db'),
        openDatabase:filename => new Database(filename),legacyDirs:[legacyDir,otherDir],
        authorityId:'fixture-authority',scope,assertAuthorized() {}});
      let status = staged.status();
      for (const conflict of status.conflicts) {
        status = staged.status();
        await staged.resolveConflict({id:conflict.id,expectedManifest:status.manifest,expectedRevision:status.revision,decision:'import'});
      }
      for (const ledger of staged.status().ledgers) {
        status = staged.status();
        await staged.reviewLedger({ledgerId:ledger.id,fingerprint:ledger.fingerprint,decision:'include',
          expectedManifest:status.manifest,expectedRevision:status.revision});
      }
      status = staged.status();
      await expect(staged.confirm(status.manifest)).rejects.toThrow('Conflicting legacy fact source');
      expect(staged.database().prepare('SELECT id FROM memory_fact_sources').all()).toEqual([]);
      status = staged.status();
      const other = status.ledgers.find(ledger => ledger.rootLabel === 'legacy-scope')!;
      await staged.reviewLedger({ledgerId:other.id,fingerprint:other.fingerprint,decision:'exclude',
        expectedManifest:status.manifest,expectedRevision:status.revision});
      await staged.confirm(staged.status().manifest);
      expect(staged.database().prepare('SELECT source_hash FROM memory_fact_sources WHERE id=?').get('same')).toEqual({source_hash:'hash-a'});
    } finally { otherDb.close(); }
  });


  it('checks revocation in the same transaction as the complete batch', async () => {
    const migration = await stage();
    await migration.confirm(migration.status().manifest);
    const db = migration.database();
    db.exec('CREATE TABLE fixture_auth (enabled INTEGER NOT NULL); INSERT INTO fixture_auth VALUES (1)');
    const selection = setProtectedSelection(db,scope,() => {},'none',true,binding);
    const store = new ProtectedMemoryStore(db, scope, () => {}, (connection, _scope, ticket: number) => {
      const row = connection.prepare('SELECT enabled FROM fixture_auth').get() as {enabled:number};
      if (!connection.inTransaction || !row.enabled || ticket !== 1)
        throw new Error('revoked');
      return {localDay:'2026-01-01',generation:'fixture'};
    },selection.generation,binding);
    const snapshot = store.snapshot();
    const record = snapshot.records[0];
    const page = store.scanPage(4096);
    db.exec('UPDATE fixture_auth SET enabled=0');
    expect(() => store.commitBatch({ expectedRevision: snapshot.revision, jobId: 'nightly', ticket: 1,
      mutations: [{ action: 'delete', filename: record.filename }], derivations: [], archives:[],
      scan:{cursor:page.cursor,nextCursor:page.nextCursor,maxBytes:page.maxBytes} })).toThrow('revoked');
    expect(store.snapshot()).toEqual(snapshot);
  });

  it('blocks an old store after durable selection revocation', async () => {
    const migration = await stage();
    await migration.confirm(migration.status().manifest);
    const db = migration.database();
    const selected = setProtectedSelection(db,scope,() => {},'none',true,binding);
    const store = new ProtectedMemoryStore(db,scope,() => {},() => ({localDay:'2026-01-01',generation:'fixture'}),selected.generation,binding);
    const before = store.snapshot();
    setProtectedSelection(db,scope,() => {},selected.generation,false,binding);
    expect(() => store.commitUserBatch({expectedRevision:before.revision,jobId:'late',
      mutations:[{action:'delete',filename:before.records[0].filename}]})).toThrow('selection changed');
    expect(() => store.snapshot()).toThrow('selection changed');
  });

  it('allows an authorized owner to forget a fact after automation is revoked', async () => {
    const migration = await stage();
    await migration.confirm(migration.status().manifest);
    const db = migration.database();
    const selected = setProtectedSelection(db,scope,() => {},'none',true,binding);
    setProtectedSelection(db,scope,() => {},selected.generation,false,binding);
    const owner = new ProtectedMemoryStore(db,scope,() => {},() => ({localDay:'2026-01-01',generation:'fixture'}),null,binding);
    const before = owner.visibleSnapshot();
    owner.commitUserBatch({expectedRevision:before.revision,jobId:'owner-forget',
      mutations:[{action:'delete',filename:before.records[0].filename}]});
    expect(owner.visibleSnapshot().records).toEqual([]);
    expect(db.prepare('SELECT reason FROM protected_memory_tombstones WHERE filename=?').get(before.records[0].filename)).toEqual({reason:'user'});
  });

  it('invalidates dependent views transitively when an original source is forgotten', async () => {
    const migration = await stage();
    await migration.confirm(migration.status().manifest);
    const selection = setProtectedSelection(migration.database(),scope,() => {},'none',true,binding);
    const store = new ProtectedMemoryStore(migration.database(), scope, () => {}, () => ({localDay:'2026-01-01',generation:'fixture'}),selection.generation,binding);
    const page = store.scanPage(4096);
    const original = page.records[0];
    const merged = { ...original, filename:'digest_merged.md', slug:'merged', body:'merged preference',
      frontmatter:{...original.frontmatter,type:'digest' as const} };
    store.commitBatch({expectedRevision:page.revision,jobId:'night-1',ticket:'ticket',
      mutations:[{action:'put',record:merged}],
      derivations:[{filename:merged.filename,kind:'view',contentHash:FactJournal.contentHash(merged),
        sources:[{filename:original.filename,updatedAt:original.frontmatter.updatedAt}]}], archives:[],
      scan:{cursor:page.cursor,nextCursor:page.nextCursor,maxBytes:page.maxBytes}});
    const second = store.snapshot();
    const later = {...merged,filename:'digest_later.md',slug:'later',body:'later merged preference'};
    store.commitUserBatch({expectedRevision:second.revision,jobId:'derived',
      mutations:[{action:'put',record:later}],
      derivation:{filename:later.filename,contentHash:FactJournal.contentHash(later),
        sources:[{filename:merged.filename,updatedAt:merged.frontmatter.updatedAt}]}});
    const beforeDelete = store.snapshot();
    store.commitUserBatch({expectedRevision:beforeDelete.revision,jobId:'forget',
      mutations:[{action:'delete',filename:original.filename}]});
    const names = store.snapshot().records.map(record => record.filename);
    expect(names).not.toContain(merged.filename);
    expect(names).not.toContain(later.filename);
    expect(() => store.history(original.filename)).toThrow('forgotten');
  });

  it('preserves merge sources and restores the unrelated source after a correction', async () => {
    const migration = await stage();
    await migration.confirm(migration.status().manifest);
    const selection = setProtectedSelection(migration.database(),scope,() => {},'none',true,binding);
    const store = new ProtectedMemoryStore(migration.database(),scope,() => {},() => ({localDay:'2026-01-01',generation:'fixture'}),selection.generation,binding);
    const original = store.snapshot().records[0];
    const other = {...original,filename:'user_other.md',slug:'other',body:'another fact'};
    store.commitUserBatch({expectedRevision:store.snapshot().revision,jobId:'add-other',mutations:[{action:'put',record:other}]});
    const page = store.scanPage(4096);
    const merged = {...original,filename:'user_merged.md',slug:'merged',body:'both facts'};
    store.commitBatch({expectedRevision:page.revision,jobId:'merge',ticket:'ticket',mutations:[{action:'put',record:merged}],
      derivations:[{filename:merged.filename,kind:'merge',contentHash:FactJournal.contentHash(merged),
        sources:[original,other].map(record => ({filename:record.filename,updatedAt:record.frontmatter.updatedAt}))}],
      archives:[],scan:{cursor:page.cursor,nextCursor:page.nextCursor,maxBytes:page.maxBytes}});
    expect(store.visibleSnapshot().records.map(record => record.filename)).toEqual([merged.filename]);
    expect(store.snapshot().records.map(record => record.filename)).toContain(other.filename);
    const corrected = {...original,body:'corrected fact'};
    store.commitUserBatch({expectedRevision:store.snapshot().revision,jobId:'correct',mutations:[{action:'put',record:corrected}]});
    const names = store.visibleSnapshot().records.map(record => record.filename);
    expect(names).toContain(original.filename);
    expect(names).toContain(other.filename);
    expect(names).not.toContain(merged.filename);
  });
});
