import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { ownerScopedPath } from '../../../../dataOwnerPath.js';
import { ownerDatabasePath } from '../../../modelDefaultsProfile.js';
import type { ProtectedMemoryReview } from '../../../../../shared/protectedMemory.js';
import { assertPersonalSchema, assertProtectedSelectionAuthority, runProtectedMemoryRpc } from '../protectedMemoryRpc.js';
import { createPersonalMarkerStore } from '../personalMarkerStore.js';
import { assertPersonalSchemaSnapshot, personalSchemaSnapshotFor } from '../personalSchemaVerifier.js';
import { createMigrationRuntimeManifest, migrationRuntimeManifestPath, runMigrationReplay } from '../../../migrationRunner.js';

function prepare155(db: Database.Database, root: string, ownerId: string): string {
  const directory = path.join(root,'migrations');
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory,'0000_init.sql'), `CREATE TABLE migration_meta (key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE migration_history (seq INTEGER PRIMARY KEY,file_name TEXT,content_hash TEXT,applied_at INTEGER);`);
  fs.writeFileSync(path.join(directory,'0155_last.sql'),'SELECT 1;');
  runMigrationReplay(db,{drizzleDir:directory});
  fs.writeFileSync(migrationRuntimeManifestPath(ownerDatabasePath(root,ownerId)),JSON.stringify(createMigrationRuntimeManifest(directory)));
  assertPersonalSchema(db,ownerDatabasePath(root,ownerId),directory,155);
  return directory;
}

// DB tier: the real worker handler must preserve legacy files while making a confirmed
// deletion durable, and reject a canonical-session change. Lower-level migration tests
// do not exercise the owner marker, canonical join, and user-facing RPC together.
it('migrates a legacy memory, forgets it without deleting the original, and fences a changed session', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'protected-rpc-')));
  const ownerId = 'owner';
  const botId = 'bot';
  const home = ownerScopedPath(root, ownerId, 'bots', botId, 'memories');
  fs.mkdirSync(home, { recursive: true });
  const original = path.join(home, 'user_preference.md');
  fs.writeFileSync(original, "---\ntitle: Preference\ndescription: A preference\ntype: user\nupdatedAt: '2026-01-01T00:00:00.000Z'\n---\nearlier\n");
  let db = new Database(ownerDatabasePath(root, ownerId));
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT);
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT, canonical_session_id TEXT);
    CREATE TABLE bot_session_links (bot_id TEXT, session_id TEXT, role TEXT, archived_at INTEGER);
    CREATE TABLE protected_memory_markers (bot_id TEXT PRIMARY KEY, state TEXT, authority_id TEXT, revision INTEGER, created_at INTEGER, updated_at INTEGER);
    INSERT INTO sessions VALUES ('session', 'bot', 'active');
    INSERT INTO bot_profiles VALUES ('bot', 'active', 'session');
    INSERT INTO bot_session_links VALUES ('bot', 'session', 'canonical', NULL);`);
  const request = { ownerId, botId, ownerEpoch: 'epoch', clientEpoch: 1, canonicalSessionId: 'session' };
  try {
    expect(await runProtectedMemoryRpc(db, { ...request, op: 'status' })).toEqual({ state: 'not-staged' });
    let review = await runProtectedMemoryRpc(db, { ...request, op: 'stage' }) as ProtectedMemoryReview;
    for (const conflict of review.conflicts) {
      review = await runProtectedMemoryRpc(db, { ...request, op: 'resolve', id: conflict.id,
        expectedManifest: review.manifest, expectedRevision: review.revision, decision: 'import' }) as ProtectedMemoryReview;
    }
    for (const ledger of review.ledgers) {
      review = await runProtectedMemoryRpc(db, { ...request, op: 'reviewLedger', ledgerId: ledger.id,
        fingerprint: ledger.fingerprint, expectedManifest: review.manifest, expectedRevision: review.revision,
        decision: 'include' }) as ProtectedMemoryReview;
    }
    await runProtectedMemoryRpc(db, { ...request, op: 'confirm', manifest: review.manifest });
    const memory = await runProtectedMemoryRpc(db, { ...request, op: 'userRead', filename: 'user_preference.md' }) as
      { body: string; frontmatter: { updatedAt: string } };
    expect(memory.body).toContain('earlier');
    await runProtectedMemoryRpc(db, { ...request, op: 'userDelete', filename: 'user_preference.md',
      expectedUpdatedAt: memory.frontmatter.updatedAt });
    await expect(runProtectedMemoryRpc(db, { ...request, op: 'userRead', filename: 'user_preference.md' }))
      .rejects.toThrow('memory:not-found');
    expect(fs.readFileSync(original, 'utf8')).toContain('earlier');
    db.close();
    db = new Database(ownerDatabasePath(root, ownerId));
    await expect(runProtectedMemoryRpc(db, { ...request, op: 'userRead', filename: 'user_preference.md' }))
      .rejects.toThrow('memory:not-found');
    const marker = db.prepare('SELECT * FROM protected_memory_markers WHERE bot_id = ?').get(botId) as {
      bot_id: string; state: string; authority_id: string; revision: number; created_at: number; updated_at: number;
    };
    db.prepare('DELETE FROM protected_memory_markers WHERE bot_id = ?').run(botId);
    await expect(runProtectedMemoryRpc(db, { ...request, op: 'markerStatus' })).rejects.toThrow('COMPANION_AUTHORITY_MARKER_MISSING');
    await expect(runProtectedMemoryRpc(db, { ...request, op: 'stage' })).rejects.toThrow('COMPANION_AUTHORITY_MARKER_MISSING');
    db.prepare('INSERT INTO protected_memory_markers VALUES (@bot_id, @state, @authority_id, @revision, @created_at, @updated_at)').run(marker);
    db.prepare("UPDATE bot_profiles SET canonical_session_id = 'other' WHERE id = ?").run(botId);
    await expect(runProtectedMemoryRpc(db, { ...request, op: 'userRead', filename: 'user_preference.md' }))
      .rejects.toThrow('COMPANION_CANONICAL_CHANGED');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('refuses legacy fallback and restaging when an authority has lost its marker', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'protected-orphan-')));
  const ownerId = 'owner', botId = 'bot';
  const directory = ownerScopedPath(root, ownerId, 'bots', botId, 'private-memory');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'authority.db'), 'retained authority');
  const db = new Database(ownerDatabasePath(root, ownerId));
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT);
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT, canonical_session_id TEXT);
    CREATE TABLE bot_session_links (bot_id TEXT, session_id TEXT, role TEXT, archived_at INTEGER);
    CREATE TABLE protected_memory_markers (bot_id TEXT PRIMARY KEY, state TEXT, authority_id TEXT, revision INTEGER, created_at INTEGER, updated_at INTEGER);
    INSERT INTO sessions VALUES ('session', 'bot', 'active');
    INSERT INTO bot_profiles VALUES ('bot', 'active', 'session');
    INSERT INTO bot_session_links VALUES ('bot', 'session', 'canonical', NULL);`);
  const request = { ownerId, botId, ownerEpoch: 'epoch', clientEpoch: 1, canonicalSessionId: 'session' };
  try {
    await expect(runProtectedMemoryRpc(db, { ...request, op: 'markerStatus' })).rejects.toThrow('COMPANION_AUTHORITY_MARKER_MISSING');
    await expect(runProtectedMemoryRpc(db, { ...request, op: 'stage' })).rejects.toThrow('COMPANION_AUTHORITY_MARKER_MISSING');
    expect(db.prepare('SELECT * FROM protected_memory_markers').all()).toEqual([]);
    expect(fs.readFileSync(path.join(directory, 'authority.db'), 'utf8')).toBe('retained authority');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('protects shared 0155 memory without altering its schema and remains protected across restart', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'protected-155-')));
  const ownerId = 'owner', botId = 'bot';
  const home = ownerScopedPath(root, ownerId, 'bots', botId, 'memories');
  fs.mkdirSync(home, { recursive: true });
  const original = path.join(home, 'user_preference.md');
  fs.writeFileSync(original, "---\ntitle: Preference\ndescription: A preference\ntype: user\nupdatedAt: '2026-01-01T00:00:00.000Z'\n---\nearlier\n");
  let db = new Database(ownerDatabasePath(root, ownerId));
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT);
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT, canonical_session_id TEXT);
    CREATE TABLE bot_session_links (bot_id TEXT, session_id TEXT, role TEXT, archived_at INTEGER);
    INSERT INTO sessions VALUES ('session', 'bot', 'active');
    INSERT INTO bot_profiles VALUES ('bot', 'active', 'session');
    INSERT INTO bot_session_links VALUES ('bot', 'session', 'canonical', NULL);`);
  const drizzleDir = prepare155(db,root,ownerId);
  const request = { ownerId, botId, ownerEpoch: 'epoch', clientEpoch: 1, canonicalSessionId: 'session' };
  const call = (op: Record<string, unknown>) => runProtectedMemoryRpc(db, { ...request, ...op }, true, drizzleDir);
  try {
    expect(await call({op:'markerStatus'})).toEqual({marked:false,state:null,restart:null});
    let review = await call({op:'stage'}) as ProtectedMemoryReview;
    expect(await call({op:'markerStatus'})).toMatchObject({marked:true,state:'migrating'});
    // Model a crash after restart intent commits but before the old authority is archived.
    const pendingRestart = new Database(ownerScopedPath(root,ownerId,'personal-marker','markers.db'));
    const old = pendingRestart.prepare('SELECT authority_id FROM markers WHERE bot_id=?').get(botId) as {authority_id:string};
    const archiveKey = createHash('sha256').update(old.authority_id).digest('hex');
    pendingRestart.prepare('UPDATE markers SET authority_id=?,revision=revision+1 WHERE bot_id=?')
      .run(`restart:${randomUUID()}:${archiveKey}:${review.revision}:${review.manifest}`,botId);
    pendingRestart.close();
    review = await call({op:'restartReview',expectedManifest:review.manifest,expectedRevision:review.revision}) as ProtectedMemoryReview;
    for (const conflict of review.conflicts) review = await call({op:'resolve',id:conflict.id,expectedManifest:review.manifest,
      expectedRevision:review.revision,decision:'import'}) as ProtectedMemoryReview;
    for (const ledger of review.ledgers) review = await call({op:'reviewLedger',ledgerId:ledger.id,fingerprint:ledger.fingerprint,
      expectedManifest:review.manifest,expectedRevision:review.revision,decision:'include'}) as ProtectedMemoryReview;
    await call({op:'confirm',manifest:review.manifest});
    // Model a crash after the authority commit but before the marker CAS.
    const interrupted = new Database(ownerScopedPath(root,ownerId,'personal-marker','markers.db'));
    interrupted.prepare("UPDATE markers SET state='migrating', revision=revision-1 WHERE bot_id=?").run(botId); interrupted.close();
    const selectionScope = {userDataDir:root,ownerId,botId,canonicalSessionId:'session',drizzleDir};
    expect(() => assertProtectedSelectionAuthority(db,selectionScope)).toThrow('COMPANION_OWNER_TRANSACTION_REQUIRED');
    expect(() => db.transaction(() => assertProtectedSelectionAuthority(db,selectionScope)).immediate())
      .toThrow('COMPANION_PROTECTED_AUTHORITY_REQUIRED');
    expect(await call({op:'markerStatus'})).toMatchObject({marked:true,state:'migrating'});
    await call({op:'confirm',manifest:review.manifest});
    expect(await call({op:'markerStatus'})).toMatchObject({marked:true,state:'protected'});
    db.transaction(() => assertProtectedSelectionAuthority(db,selectionScope)).immediate();
    expect(() => db.transaction(() => assertProtectedSelectionAuthority(db,{...selectionScope,botId:'another-bot'})).immediate())
      .toThrow('COMPANION_CANONICAL_CHANGED');
    const unbound = await call({op:'selection'}) as {generation:string};
    await expect(call({op:'setSelection',expectedGeneration:unbound.generation,active:true}))
      .rejects.toThrow('COMPANION_SELECTION_REQUIRED');
    expect((await call({op:'userRead',filename:'user_preference.md'}) as {body:string}).body).toContain('earlier');
    db.close(); db = new Database(ownerDatabasePath(root, ownerId));
    assertPersonalSchema(db,ownerDatabasePath(root,ownerId),drizzleDir,155);
    expect(await call({op:'markerStatus'})).toMatchObject({marked:true,state:'protected'});
    expect((await call({op:'userRead',filename:'user_preference.md'}) as {body:string}).body).toContain('earlier');
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='protected_memory_markers'").get()).toBeUndefined();
    const sidecar = new Database(ownerScopedPath(root,ownerId,'personal-marker','markers.db'));
    sidecar.prepare('DELETE FROM markers WHERE bot_id=?').run(botId); sidecar.close();
    await expect(call({op:'markerStatus'})).rejects.toThrow('COMPANION_AUTHORITY_MARKER_MISSING');
    await expect(call({op:'stage'})).rejects.toThrow('COMPANION_AUTHORITY_MARKER_MISSING');
    expect(fs.readFileSync(original,'utf8')).toContain('earlier');
  } finally { db.close(); fs.rmSync(root,{recursive:true,force:true}); }
});

it('fails closed without changing either ledger when personal and published markers coexist', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'protected-marker-conflict-')));
  const ownerId = 'owner', botId = 'bot';
  const db = new Database(ownerDatabasePath(root, ownerId));
  db.exec(`CREATE TABLE protected_memory_markers (bot_id TEXT PRIMARY KEY, state TEXT, authority_id TEXT, revision INTEGER, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT);
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT, canonical_session_id TEXT);
    CREATE TABLE bot_session_links (bot_id TEXT, session_id TEXT, role TEXT, archived_at INTEGER);
    INSERT INTO sessions VALUES ('session','bot','active');
    INSERT INTO bot_profiles VALUES ('bot','active','session');
    INSERT INTO bot_session_links VALUES ('bot','session','canonical',NULL);
    INSERT INTO protected_memory_markers VALUES ('bot','protected','published',1,1,1);`);
  const dir = ownerScopedPath(root,ownerId,'personal-marker');
  fs.mkdirSync(dir,{recursive:true});
  const sidecar = new Database(path.join(dir,'markers.db'));
  sidecar.exec(`CREATE TABLE marker_store (id INTEGER PRIMARY KEY, version INTEGER NOT NULL, owner_id TEXT NOT NULL);
    CREATE TABLE markers (bot_id TEXT PRIMARY KEY, state TEXT, authority_id TEXT, revision INTEGER, created_at INTEGER, updated_at INTEGER);
    INSERT INTO marker_store VALUES(1,1,'owner');
    INSERT INTO markers VALUES('bot','protected','different',1,1,1);`);
  sidecar.close();
  try {
    const request = {ownerId,botId,ownerEpoch:'epoch',clientEpoch:1,canonicalSessionId:'session'};
    for (const id of ['different','published']) {
      const change = new Database(path.join(dir,'markers.db'));
      change.prepare('UPDATE markers SET authority_id=? WHERE bot_id=?').run(id,botId); change.close();
      await expect(runProtectedMemoryRpc(db,{...request,op:'markerStatus'})).rejects.toThrow('COMPANION_MARKER_RECONCILIATION_REQUIRED');
      await expect(runProtectedMemoryRpc(db,{...request,op:'confirm',manifest:'x'})).rejects.toThrow('COMPANION_MARKER_RECONCILIATION_REQUIRED');
      const check = new Database(path.join(dir,'markers.db'),{readonly:true});
      expect(check.prepare('SELECT authority_id FROM markers WHERE bot_id=?').get(botId)).toEqual({authority_id:id});
      check.close();
      expect(db.prepare('SELECT authority_id FROM protected_memory_markers WHERE bot_id=?').get(botId)).toEqual({authority_id:'published'});
    }
    await expect(runProtectedMemoryRpc(db,{...request,op:'markerStatus'},true)).rejects.toThrow('COMPANION_SHARED_SCHEMA_UNVERIFIED');
    db.prepare('DELETE FROM protected_memory_markers WHERE bot_id=?').run(botId);
    await expect(runProtectedMemoryRpc(db,{...request,op:'markerStatus'})).rejects.toThrow('COMPANION_MARKER_RECONCILIATION_REQUIRED');
    await expect(runProtectedMemoryRpc(db,{...request,op:'stage'})).rejects.toThrow('COMPANION_MARKER_RECONCILIATION_REQUIRED');
    const retained = new Database(path.join(dir,'markers.db'),{readonly:true});
    expect(retained.prepare('SELECT authority_id FROM markers WHERE bot_id=?').get(botId)).toEqual({authority_id:'published'});
    retained.close();
    expect(db.prepare('SELECT 1 FROM protected_memory_markers WHERE bot_id=?').get(botId)).toBeUndefined();
  } finally { db.close(); fs.rmSync(root,{recursive:true,force:true}); }
});

it('retries marker-first staging when no authority exists, but retains a damaged authority fail-closed', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'protected-marker-recovery-')));
  const ownerId = 'owner', botId = 'bot';
  const home = ownerScopedPath(root,ownerId,'bots',botId,'memories');
  fs.mkdirSync(home,{recursive:true});
  const db = new Database(ownerDatabasePath(root,ownerId));
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT);
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT, canonical_session_id TEXT);
    CREATE TABLE bot_session_links (bot_id TEXT, session_id TEXT, role TEXT, archived_at INTEGER);
    INSERT INTO sessions VALUES ('session','bot','active');
    INSERT INTO bot_profiles VALUES ('bot','active','session');
    INSERT INTO bot_session_links VALUES ('bot','session','canonical',NULL);`);
  const drizzleDir = prepare155(db,root,ownerId);
  const request = {ownerId,botId,ownerEpoch:'epoch',clientEpoch:1,canonicalSessionId:'session'};
  const call = (op:Record<string,unknown>) => runProtectedMemoryRpc(db,{...request,...op},true,drizzleDir);
  const store = createPersonalMarkerStore({userDataDir:root,scope:{ownerId,botId,assertCurrent() {}},
    openDatabase:(filename,options) => new Database(filename,options)});
  try {
    store.initialize({state:'migrating',authorityId:'staged',revision:0,createdAt:1,updatedAt:1});
    expect(await call({op:'markerStatus'})).toMatchObject({marked:true,state:'migrating'});
    await call({op:'stage'});
    const authority = ownerScopedPath(root,ownerId,'bots',botId,'private-memory','authority.db');
    fs.writeFileSync(authority,'damaged authority');
    await expect(call({op:'stage'})).rejects.toThrow();
    await expect(call({op:'status'})).rejects.toThrow();
    expect(await call({op:'markerStatus'})).toMatchObject({marked:true,state:'migrating'});
    expect(fs.readFileSync(authority,'utf8')).toBe('damaged authority');
    const marker = store.read();
    if (marker.kind !== 'marker') throw new Error('missing marker');
    store.compareAndSwap(marker.marker,{state:'retired',authorityId:marker.marker.authorityId,updatedAt:2});
    db.prepare('DELETE FROM bot_profiles WHERE id=?').run(botId);
    expect(await call({op:'markerStatus'})).toMatchObject({marked:true,state:'retired'});
  } finally { store.close(); db.close(); fs.rmSync(root,{recursive:true,force:true}); }
});

it.each([155,157] as const)('requires exact migration identity for personal schema %i', version => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'personal-schema-identity-')));
  const dir = path.join(root,'migrations');
  const filename = path.join(root,'owner.db');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir,'0000_init.sql'), `CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE migration_history (seq INTEGER PRIMARY KEY, file_name TEXT, content_hash TEXT, applied_at INTEGER);`);
  fs.writeFileSync(path.join(dir,`${version.toString().padStart(4,'0')}_last.sql`),'CREATE TABLE fixture (id INTEGER);');
  const db = new Database(filename);
  try {
    runMigrationReplay(db,{drizzleDir:dir});
    const manifest = createMigrationRuntimeManifest(dir);
    fs.writeFileSync(migrationRuntimeManifestPath(filename),JSON.stringify(manifest));
    expect(() => assertPersonalSchema(db,filename,dir,version)).not.toThrow();
    expect(() => assertPersonalSchema(db,filename,dir,version === 155 ? 157 : 155)).toThrow('COMPANION_SHARED_SCHEMA_UNVERIFIED');
    const snapshot = personalSchemaSnapshotFor(db,filename,dir,version);
    const authority = new Database(':memory:');
    authority.prepare('ATTACH DATABASE ? AS canonical_owner').run(filename);
    const contender = new Database(filename,{timeout:0});
    try {
      authority.exec('BEGIN IMMEDIATE');
      assertPersonalSchemaSnapshot(authority,snapshot,'canonical_owner');
      expect(() => contender.prepare("UPDATE migration_meta SET value='999' WHERE key='schema_version'").run()).toThrow();
      authority.exec('ROLLBACK');
      db.prepare("UPDATE migration_meta SET value='999' WHERE key='schema_version'").run();
      expect(() => assertPersonalSchemaSnapshot(authority,snapshot,'canonical_owner')).toThrow('COMPANION_SHARED_SCHEMA_UNVERIFIED');
      db.prepare("UPDATE migration_meta SET value=? WHERE key='schema_version'").run(String(version));
    } finally { if (authority.inTransaction) authority.exec('ROLLBACK'); contender.close(); authority.close(); }
    manifest.migrations[0].scriptHash = 'tampered';
    fs.writeFileSync(migrationRuntimeManifestPath(filename),JSON.stringify(manifest));
    expect(() => assertPersonalSchema(db,filename,dir,version)).toThrow('COMPANION_SHARED_SCHEMA_UNVERIFIED');
  } finally { db.close(); fs.rmSync(root,{recursive:true,force:true}); }
});

it('refuses marker and authority writes after the shared schema changes', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'protected-schema-fence-')));
  const ownerId = 'owner', botId = 'bot';
  fs.mkdirSync(ownerScopedPath(root,ownerId,'bots',botId,'memories'),{recursive:true});
  const db = new Database(ownerDatabasePath(root,ownerId));
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT);
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT, canonical_session_id TEXT);
    CREATE TABLE bot_session_links (bot_id TEXT, session_id TEXT, role TEXT, archived_at INTEGER);
    INSERT INTO sessions VALUES ('session','bot','active');
    INSERT INTO bot_profiles VALUES ('bot','active','session');
    INSERT INTO bot_session_links VALUES ('bot','session','canonical',NULL);`);
  const drizzleDir = prepare155(db,root,ownerId);
  const request = {ownerId,botId,ownerEpoch:'epoch',clientEpoch:1,canonicalSessionId:'session'};
  const call = (op:Record<string,unknown>) => runProtectedMemoryRpc(db,{...request,...op},true,drizzleDir);
  try {
    const review = await call({op:'stage'}) as ProtectedMemoryReview;
    const sidecarPath = ownerScopedPath(root,ownerId,'personal-marker','markers.db');
    const sidecar = new Database(sidecarPath);
    const marker = sidecar.prepare('SELECT * FROM markers WHERE bot_id=?').get(botId);
    sidecar.close();
    db.prepare("UPDATE migration_meta SET value='156' WHERE key='schema_version'").run();
    await expect(call({op:'restartReview',expectedManifest:review.manifest,expectedRevision:review.revision}))
      .rejects.toThrow('COMPANION_SHARED_SCHEMA_UNVERIFIED');
    await expect(call({op:'confirm',manifest:review.manifest})).rejects.toThrow('COMPANION_SHARED_SCHEMA_UNVERIFIED');
    const after = new Database(sidecarPath,{readonly:true});
    expect(after.prepare('SELECT * FROM markers WHERE bot_id=?').get(botId)).toEqual(marker);
    after.close();
    const authority = new Database(ownerScopedPath(root,ownerId,'bots',botId,'private-memory','authority.db'),{readonly:true});
    expect(authority.prepare('SELECT migrated FROM protected_memory_control WHERE id=1').get()).toEqual({migrated:0});
    authority.close();
  } finally { db.close(); fs.rmSync(root,{recursive:true,force:true}); }
});
