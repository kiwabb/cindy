import { createHash, randomBytes } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { promises as fs, constants as fsConstants, openSync, closeSync } from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';
import type Database from 'better-sqlite3';
import { parseFilename } from './storage.js';
import { FactJournal } from './fact-journal.js';
import { eraseMigrationCopies } from './protected-redaction.js';
import { isMemoryType, MemoryError, type MemoryRecord } from './types.js';

export interface ProtectedMigrationScope { ownerId: string; botId: string }
export interface ProtectedMigrationConflict {
  id: number;
  root: string;
  filename: string;
  before: Buffer | null;
  after: Buffer | null;
  current: MemoryRecord | null;
  tombstone: boolean;
  controlDatabase: boolean;
  state: 'pending' | 'kept' | 'imported';
}
export interface ProtectedMigrationStatus {
  state: 'pending' | 'ready';
  revision: number;
  manifest: string;
  backupPath: string;
  ledgers: ProtectedLedgerReview[];
  conflicts: ProtectedMigrationConflict[];
}
export interface ProtectedLedgerReview {
  id:string; rootLabel:'bot-memory'|'legacy-scope'; fingerprint:string; state:'pending'|'included'|'excluded';
  sourceCount:number; jobCount:number; derivationCount:number; suppressionCount:number;
}
export interface ProtectedMigrationOptions {
  /** Opened legacy database. Its backup API reads committed WAL contents consistently. */
  legacyDb: Database.Database;
  /** A new private destination, never an existing database or symlink. */
  backupPath: string;
  openDatabase(path: string): Database.Database;
  legacyDbRoot?:string;
  additionalLegacyDbs?:readonly {root:string;db:Database.Database}[];
  legacyDirs: readonly string[];
  authorityId: string;
  scope: ProtectedMigrationScope;
  assertAuthorized(): void;
  /** Holds the host's owner/schema fence only while taking local legacy snapshots. */
  withLegacyCaptureFence?: <T>(work: () => Promise<T>) => Promise<T>;
}
interface CapturedFile { root: string; filename: string; bytes: Buffer }
interface ConflictRow { id: number; root: string; filename: string; before: Buffer | null; after: Buffer | null; state: 'pending' | 'kept' | 'imported' }
const CONTROL_SNAPSHOT = '\0legacy-control.sqlite';
interface LedgerData {
  sources:Array<{id:string;source_hash:string;revision:number}>;
  jobs:Array<{id:string;source_hash:string;status:string;detail:string}>;
  derivations:Array<{filename:string;content_hash:string;sources:string;invalidated:number}>;
  suppressions:Array<{filename:string}>;
}
interface LedgerSnapshot {root:string;id:string;fingerprint:string;data:LedgerData}
function readLedger(db:Database.Database, scope:ProtectedMigrationScope):LedgerData {
  const integrity = db.pragma('integrity_check') as Array<Record<string,string>>;
  if (integrity.length !== 1 || Object.values(integrity[0])[0] !== 'ok') throw new MemoryError('not-ready','Legacy memory database is damaged');
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{name:string}>).map(row => row.name));
  const allowed = /^(sqlite_.*|memory_fts(?:_(?:data|idx|content|docsize|config))?|memory_fact_(?:control|sources|jobs|derivations|suppressed_derivations))$/;
  if ([...tables].some(name => !allowed.test(name))) throw new MemoryError('not-ready','Unknown legacy memory database tables');
  if (!tables.has('memory_fact_control')) {
    if ([...tables].some(name => name.startsWith('memory_fact_'))) throw new MemoryError('not-ready','Incomplete legacy fact journal');
    return {sources:[],jobs:[],derivations:[],suppressions:[]};
  }
  if (!['memory_fact_sources','memory_fact_jobs','memory_fact_derivations','memory_fact_suppressed_derivations'].every(name => tables.has(name)))
    throw new MemoryError('not-ready','Incomplete legacy fact journal');
  const control = db.prepare('SELECT id,scope,revision FROM memory_fact_control').all() as Array<{id:number;scope:string;revision:number}>;
  if (control.length !== 1 || control[0].id !== 1 || control[0].scope !== JSON.stringify([scope.ownerId,scope.botId]) ||
      !Number.isSafeInteger(control[0].revision) || control[0].revision < 0) throw new MemoryError('not-ready','Legacy fact journal scope mismatch');
  return {sources:db.prepare('SELECT id,source_hash,revision FROM memory_fact_sources ORDER BY id').all() as LedgerData['sources'],
    jobs:db.prepare('SELECT id,source_hash,status,detail FROM memory_fact_jobs ORDER BY id').all() as LedgerData['jobs'],
    derivations:db.prepare('SELECT filename,content_hash,sources,invalidated FROM memory_fact_derivations ORDER BY filename,content_hash').all() as LedgerData['derivations'],
    suppressions:db.prepare('SELECT filename FROM memory_fact_suppressed_derivations ORDER BY filename').all() as LedgerData['suppressions']};
}
async function captureLedger(root:string, legacy:Database.Database, backupPath:string, openDatabase:(path:string)=>Database.Database,
  scope:ProtectedMigrationScope, guard:()=>void):Promise<LedgerSnapshot> {
  const file = `${backupPath}.${process.pid}.${randomBytes(8).toString('hex')}.capture`;
  const reserved = await fs.open(file,'wx',0o600);
  await reserved.close();
  try {
    guard(); await legacy.backup(file); guard();
    const bytes = await fs.readFile(file);
    const db = openDatabase(file);
    try {
      return {root,id:createHash('sha256').update(root).digest('hex'),fingerprint:createHash('sha256').update(bytes).digest('hex'),data:readLedger(db,scope)};
    } finally { db.close(); }
  } finally { await removeCapture(file); }
}

async function captureDatabase(db: Database.Database, backupPath: string, assertAuthorized: () => void): Promise<Buffer> {
  const file = `${backupPath}.${process.pid}.${randomBytes(8).toString('hex')}.capture`;
  const reserved = await fs.open(file, 'wx', 0o600);
  await reserved.close();
  try {
    assertAuthorized();
    await db.backup(file);
    assertAuthorized();
    return await fs.readFile(file);
  } finally {
    await removeCapture(file);
  }
}
async function removeCapture(file:string):Promise<void> {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try { await fs.unlink(file + suffix); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}



function hashFiles(files: readonly CapturedFile[]): string {
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(JSON.stringify([file.root, file.filename, file.bytes.length]));
    hash.update(file.bytes);
  }
  return hash.digest('hex');
}

async function capture(roots: readonly string[], assertAuthorized: () => void): Promise<CapturedFile[]> {
  const files: CapturedFile[] = [];
  for (const root of roots) {
    if (!path.isAbsolute(root)) throw new MemoryError('not-ready', 'Legacy memory directory is not canonical');
    try {
      const stat = await fs.lstat(root);
      if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(root) !== root)
        throw new MemoryError('not-ready', 'Legacy memory directory is not canonical');
      files.push({root,filename:'\0directory',bytes:Buffer.from('present')});
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      files.push({root,filename:'\0directory',bytes:Buffer.from('absent')});
      continue;
    }
    async function visit(relative: string): Promise<void> {
      const dir = path.join(root, relative);
      const entries = await fs.readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        assertAuthorized();
        const name = path.join(relative, entry.name);
        if (!relative && ['fts.db', 'fts.db-wal', 'fts.db-shm', 'fts.db-journal'].includes(entry.name)) continue;
        if (entry.isSymbolicLink()) throw new MemoryError('not-ready', 'Legacy memory contains a symbolic link');
        if (entry.isDirectory()) { await visit(name); continue; }
        if (!entry.isFile()) throw new MemoryError('not-ready', 'Legacy memory contains an unsupported entry');
        const handle = await fs.open(path.join(root, name), fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
        try {
          if (!(await handle.stat()).isFile()) throw new MemoryError('not-ready', 'Legacy entry is not a file');
          files.push({ root, filename: name, bytes: await handle.readFile() });
        } finally { await handle.close(); }
      }
    }
    await visit('');
  }
  assertAuthorized();
  return files;
}

function decodeRecord(filename: string, raw: Buffer): MemoryRecord {
  const name = parseFilename(filename);
  if (!name || !isUtf8(raw)) throw new MemoryError('invalid-frontmatter', 'Legacy memory is not a valid UTF-8 shard');
  let parsed: ReturnType<typeof matter>;
  try { parsed = matter(raw.toString('utf8')); }
  catch { throw new MemoryError('invalid-frontmatter', `Cannot parse legacy memory ${filename}`); }
  const data = parsed.data;
  const timestamp = data.updatedAt instanceof Date ? data.updatedAt.toISOString() : data.updatedAt;
  if (typeof data.title !== 'string' || !data.title || typeof data.description !== 'string' || !data.description ||
      !isMemoryType(data.type) || data.type !== name.type || typeof timestamp !== 'string' || !timestamp)
    throw new MemoryError('invalid-frontmatter', `Invalid legacy memory ${filename}`);
  const length = Number.isSafeInteger(data.bodyLength) && data.bodyLength >= 0 ? data.bodyLength as number : undefined;
  const body = length === undefined ? parsed.content.trim()
    : parsed.content.length === length + 1 && parsed.content.endsWith('\n') ? parsed.content.slice(0, -1) : parsed.content;
  return { filename, slug: name.slug, frontmatter: { title: data.title, description: data.description, type: data.type,
    updatedAt: timestamp, ...(length === undefined ? {} : { bodyLength: length }) }, body, sizeBytes: raw.length };
}

/** Back up the complete SQLite database, including committed WAL pages, before inspecting it. */
export async function stageProtectedMemoryMigration(options: ProtectedMigrationOptions): Promise<ProtectedMemoryMigration> {
  const { legacyDb, backupPath, openDatabase, scope, assertAuthorized } = options;
  const additional = options.additionalLegacyDbs ?? [];
  const primaryRoot = options.legacyDbRoot ?? options.legacyDirs[0];
  const multiple = additional.length > 0;
  if (!options.legacyDirs.includes(primaryRoot) || additional.some(item => !options.legacyDirs.includes(item.root)) ||
      new Set([primaryRoot,...additional.map(item => item.root)]).size !== additional.length + 1)
    throw new MemoryError('not-ready','Invalid legacy ledger roots');
  assertAuthorized();
  if (!scope.ownerId || !scope.botId || !options.authorityId || !path.isAbsolute(backupPath) || !options.legacyDirs.length ||
      new Set(options.legacyDirs).size !== options.legacyDirs.length ||
      options.legacyDirs.some(root => {
        const relative = path.relative(root, backupPath);
        return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
      }))
    throw new MemoryError('not-ready', 'Invalid private memory migration scope or backup path');
  const captureSources = async () => {
    assertAuthorized();
    const reserved = openSync(backupPath, 'wx', 0o600);
    closeSync(reserved);
    // If backup fails, retain the staging file and source for inspection.
    await legacyDb.backup(backupPath);
    assertAuthorized();
    const files = await capture(options.legacyDirs, assertAuthorized);
    const additionalLedgers: LedgerSnapshot[] = [];
    for (const item of additional)
      additionalLedgers.push(await captureLedger(item.root,item.db,backupPath,openDatabase,scope,assertAuthorized));
    return { files, additionalLedgers };
  };
  const { files, additionalLedgers } = options.withLegacyCaptureFence
    ? await options.withLegacyCaptureFence(captureSources) : await captureSources();
  const db = openDatabase(backupPath);
  try {
    const integrity = db.pragma('integrity_check') as Array<Record<string, string>>;
    if (integrity.length !== 1 || Object.values(integrity[0])[0] !== 'ok') throw new MemoryError('not-ready', 'Legacy memory database is damaged');
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{name:string}>;
    const allowed = /^(memory_fts(?:_(?:data|idx|content|docsize|config))?|memory_fact_(?:control|sources|jobs|derivations|suppressed_derivations))$/;
    if (tables.some(row => !allowed.test(row.name))) throw new MemoryError('not-ready', 'Unknown legacy memory database tables');
    const names = new Set(tables.map(row => row.name));
    if (names.has('memory_fact_control')) {
      if (!['memory_fact_sources', 'memory_fact_jobs', 'memory_fact_derivations', 'memory_fact_suppressed_derivations'].every(name => names.has(name)))
        throw new MemoryError('not-ready', 'Incomplete legacy fact journal');
      const control = db.prepare('SELECT id,scope,revision FROM memory_fact_control').all() as Array<{id:number;scope:string;revision:number}>;
      if (control.length !== 1 || control[0].id !== 1 || control[0].scope !== JSON.stringify([scope.ownerId, scope.botId]) ||
          !Number.isSafeInteger(control[0].revision) || control[0].revision < 0)
        throw new MemoryError('not-ready', 'Legacy fact journal scope mismatch');
      const active = db.prepare("SELECT 1 FROM memory_fact_jobs WHERE status NOT IN ('done','conflict','review') LIMIT 1").get();
      if (!multiple && active) throw new MemoryError('not-ready', 'Legacy fact journal has unfinished jobs');
      if (!multiple && db.prepare('SELECT 1 FROM memory_fact_derivations WHERE invalidated != 0 LIMIT 1').get())
        throw new MemoryError('not-ready', 'Legacy derived memories need review');
    } else if (tables.some(row => row.name.startsWith('memory_fact_'))) {
      throw new MemoryError('not-ready', 'Incomplete legacy fact journal');
    }
    assertAuthorized();
    const primaryHash = createHash('sha256').update(await fs.readFile(backupPath)).digest();
    const ledgers:LedgerSnapshot[] = multiple ? [{root:primaryRoot,id:createHash('sha256').update(primaryRoot).digest('hex'),
      fingerprint:primaryHash.toString('hex'),data:readLedger(db,scope)}] : [];
    ledgers.push(...additionalLedgers);
    files.push({ root: primaryRoot, filename: CONTROL_SNAPSHOT, bytes:primaryHash });
    for (const ledger of ledgers.slice(1)) files.push({root:ledger.root,filename:CONTROL_SNAPSHOT,bytes:Buffer.from(ledger.fingerprint,'hex')});
    const manifest = hashFiles(files);
    const records = new Map<string, MemoryRecord>();
    const duplicates: CapturedFile[] = [];
    for (const file of files) {
      if (file.filename.includes(path.sep) || !parseFilename(file.filename)) continue;
      const record = decodeRecord(file.filename, file.bytes);
      if (multiple) { duplicates.push(file); continue; }
      if (records.has(record.filename)) { duplicates.push(file); continue; }
      records.set(record.filename, record);
    }
    if (!multiple && names.has('memory_fact_control')) {
      const links = db.prepare('SELECT filename,content_hash,sources FROM memory_fact_derivations').all() as Array<{filename:string;content_hash:string;sources:string}>;
      const suppressed = new Set((db.prepare('SELECT filename FROM memory_fact_suppressed_derivations').all() as Array<{filename:string}>).map(row => row.filename));
      for (const link of links) {
        const record = records.get(link.filename);
        if (!record) continue;
        const hash = createHash('sha256').update(JSON.stringify([record.frontmatter.title,record.frontmatter.description,record.body.trim()])).digest('hex');
        if (hash !== link.content_hash) continue;
        if (suppressed.has(link.filename)) throw new MemoryError('not-ready', 'Suppressed derived memory requires review');
        let sources: Array<{filename:string;updatedAt:string}>;
        try { sources = JSON.parse(link.sources) as Array<{filename:string;updatedAt:string}>; }
        catch { throw new MemoryError('not-ready', 'Invalid legacy derivation'); }
        if (!Array.isArray(sources) || sources.some(source => !source || typeof source.filename !== 'string' ||
            typeof source.updatedAt !== 'string' || records.get(source.filename)?.frontmatter.updatedAt !== source.updatedAt))
          throw new MemoryError('not-ready', 'Stale legacy derived memory requires review');
      }
    }
    assertAuthorized();
    db.transaction(() => {
      assertAuthorized();
      db.exec(`CREATE TABLE protected_memory_control (id INTEGER PRIMARY KEY CHECK(id=1), scope TEXT NOT NULL, revision INTEGER NOT NULL, migrated INTEGER NOT NULL, authority_id TEXT NOT NULL);
        CREATE TABLE protected_memory_records (filename TEXT PRIMARY KEY, record TEXT, deleted INTEGER NOT NULL CHECK(deleted IN (0,1)));
        CREATE TABLE protected_memory_jobs (id TEXT PRIMARY KEY, request_hash TEXT NOT NULL, result TEXT NOT NULL);
        CREATE TABLE protected_memory_history (job_id TEXT NOT NULL, filename TEXT NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL, derivations TEXT NOT NULL, PRIMARY KEY(job_id,filename));
        CREATE TABLE protected_memory_tombstones (filename TEXT PRIMARY KEY, reason TEXT NOT NULL CHECK(reason IN ('user','automated')));
        CREATE TABLE protected_memory_selection (id INTEGER PRIMARY KEY CHECK(id=1), generation TEXT NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1)), owner_epoch TEXT, client_epoch INTEGER, canonical_session_id TEXT);
        CREATE TABLE protected_memory_visibility (filename TEXT PRIMARY KEY, target TEXT, reason TEXT NOT NULL);
        CREATE TABLE protected_memory_scan (id INTEGER PRIMARY KEY CHECK(id=1), cursor TEXT);
        CREATE TABLE protected_memory_scan_completion (local_day TEXT NOT NULL, generation TEXT NOT NULL, PRIMARY KEY(local_day,generation));
        CREATE TABLE protected_fact_turns (token TEXT PRIMARY KEY, source TEXT NOT NULL, route TEXT NOT NULL, revision INTEGER NOT NULL, generation INTEGER NOT NULL, selection_generation TEXT NOT NULL);
        CREATE TABLE protected_worker_boot (id INTEGER PRIMARY KEY CHECK(id=1), boot_id TEXT NOT NULL);
        CREATE TABLE protected_migration (id INTEGER PRIMARY KEY CHECK(id=1), manifest TEXT NOT NULL, roots TEXT NOT NULL);
        CREATE TABLE protected_migration_files (root TEXT NOT NULL, filename TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(root,filename));
        CREATE TABLE protected_migration_redacted_names (filename TEXT PRIMARY KEY);
        CREATE TABLE protected_migration_redacted_files (root TEXT NOT NULL, filename TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(root,filename));
        CREATE TABLE protected_migration_ledgers (id TEXT PRIMARY KEY,root TEXT NOT NULL UNIQUE,fingerprint TEXT NOT NULL,state TEXT NOT NULL,data TEXT NOT NULL);
        CREATE TABLE protected_migration_conflicts (id INTEGER PRIMARY KEY, root TEXT NOT NULL, filename TEXT NOT NULL, before BLOB, after BLOB, state TEXT NOT NULL);`);
      db.exec(`CREATE TABLE IF NOT EXISTS memory_fact_control (id INTEGER PRIMARY KEY CHECK(id=1), scope TEXT NOT NULL, revision INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS memory_fact_sources (id TEXT PRIMARY KEY, source_hash TEXT NOT NULL, revision INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS memory_fact_jobs (id TEXT PRIMARY KEY, source_hash TEXT NOT NULL, status TEXT NOT NULL, payload TEXT, detail TEXT NOT NULL DEFAULT '');
        CREATE TABLE IF NOT EXISTS memory_fact_derivations (filename TEXT NOT NULL, content_hash TEXT NOT NULL, sources TEXT NOT NULL, invalidated INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(filename,content_hash));
        CREATE TABLE IF NOT EXISTS memory_fact_suppressed_derivations (filename TEXT PRIMARY KEY);`);
      db.prepare('INSERT OR IGNORE INTO memory_fact_control VALUES(1,?,0)').run(JSON.stringify([scope.ownerId,scope.botId]));
      if (multiple) {
        db.exec('DELETE FROM memory_fact_sources; DELETE FROM memory_fact_jobs; DELETE FROM memory_fact_derivations; DELETE FROM memory_fact_suppressed_derivations; UPDATE memory_fact_control SET revision=0;');
        if (names.has('memory_fts')) db.exec('DELETE FROM memory_fts');
        const addLedger = db.prepare("INSERT INTO protected_migration_ledgers VALUES(?,?,?,'pending',?)");
        for (const ledger of ledgers) addLedger.run(ledger.id,ledger.root,ledger.fingerprint,JSON.stringify(ledger.data));
      }
      db.prepare('INSERT INTO protected_memory_control VALUES(1,?,0,0,?)').run(JSON.stringify([scope.ownerId, scope.botId]),options.authorityId);
      db.prepare("INSERT INTO protected_memory_selection VALUES(1,'none',0,NULL,NULL,NULL)").run();
      db.prepare('INSERT INTO protected_memory_scan VALUES(1,NULL)').run();
      db.prepare('INSERT INTO protected_migration VALUES(1,?,?)').run(manifest, JSON.stringify(options.legacyDirs));
      const addFile = db.prepare('INSERT INTO protected_migration_files VALUES(?,?,?)');
      for (const file of files) addFile.run(file.root, file.filename, file.bytes);
      const addConflict = db.prepare("INSERT INTO protected_migration_conflicts(root,filename,before,after,state) VALUES(?,?,NULL,?,'pending')");
      for (const file of duplicates) addConflict.run(file.root,file.filename,file.bytes);
      const addRecord = db.prepare('INSERT INTO protected_memory_records VALUES(?,?,0)');
      for (const record of records.values()) addRecord.run(record.filename, JSON.stringify(record));
      assertAuthorized();
    }).immediate();
    return new ProtectedMemoryMigration(db, backupPath, scope, assertAuthorized, legacyDb, options.authorityId,primaryRoot,additional,openDatabase,options.withLegacyCaptureFence);
  } catch (error) { db.close(); throw error; }
}

export class ProtectedMemoryMigration {
  constructor(private readonly db: Database.Database, readonly backupPath: string,
    private readonly scope: ProtectedMigrationScope, private readonly assertAuthorized: () => void,
    private readonly legacyDb: Database.Database, private readonly authorityId: string,
    private readonly legacyDbRoot:string = '', private readonly additionalLegacyDbs:readonly {root:string;db:Database.Database}[] = [],
    private readonly openDatabase?:(path:string)=>Database.Database,
    private readonly withLegacyCaptureFence?: <T>(work: () => Promise<T>) => Promise<T>) {}

  private check(): void {
    this.assertAuthorized();
    const control = this.db.prepare('SELECT scope,authority_id FROM protected_memory_control WHERE id=1').get() as {scope:string;authority_id:string} | undefined;
    if (!control || control.scope !== JSON.stringify([this.scope.ownerId, this.scope.botId]) || control.authority_id !== this.authorityId)
      throw new MemoryError('not-ready', 'Private memory scope or authority mismatch');
  }

  status(): ProtectedMigrationStatus {
    this.check();
    const migration = this.db.prepare('SELECT manifest,roots FROM protected_migration WHERE id=1').get() as {manifest:string;roots:string};
    const control = this.db.prepare('SELECT migrated,revision FROM protected_memory_control WHERE id=1').get() as {migrated:number;revision:number};
    const rows = this.db.prepare('SELECT id,root,filename,before,after,state FROM protected_migration_conflicts WHERE state=\'pending\' ORDER BY id').all() as ConflictRow[];
    const getCurrent = this.db.prepare('SELECT record,deleted FROM protected_memory_records WHERE filename=?');
    const conflicts = rows.map(row => {
      const current = getCurrent.get(row.filename) as {record:string|null;deleted:number} | undefined;
      return { ...row, current: current?.record ? JSON.parse(current.record) as MemoryRecord : null,
        tombstone: !!current?.deleted, controlDatabase: row.filename === CONTROL_SNAPSHOT };
    });
    const roots = JSON.parse(migration.roots) as string[];
    const ledgerRows = this.db.prepare('SELECT id,root,fingerprint,state,data FROM protected_migration_ledgers ORDER BY root').all() as
      Array<{id:string;root:string;fingerprint:string;state:ProtectedLedgerReview['state'];data:string}>;
    const ledgers = ledgerRows.map(row => {
      const data = JSON.parse(row.data) as LedgerData;
      return {id:row.id,rootLabel:row.root === roots[0] ? 'bot-memory' as const : 'legacy-scope' as const,
        fingerprint:row.fingerprint,state:row.state,sourceCount:data.sources.length,jobCount:data.jobs.length,
        derivationCount:data.derivations.length,suppressionCount:data.suppressions.length};
    });
    this.check();
    return { state: control.migrated ? 'ready' : 'pending', revision: control.revision, manifest: migration.manifest, backupPath: this.backupPath, conflicts, ledgers };
  }

  /** Capture each observed external change, including bytes and deletions; never overwrite the source. */
  async scanLegacyChanges(): Promise<ProtectedMigrationStatus> {
    this.check();
    const migration = this.db.prepare('SELECT roots FROM protected_migration WHERE id=1').get() as {roots:string};
    const roots = JSON.parse(migration.roots) as string[];
    const expectedLedgers = this.db.prepare('SELECT root FROM protected_migration_ledgers ORDER BY root').all() as Array<{root:string}>;
    if (expectedLedgers.length) {
      const openedRoots = [this.legacyDbRoot || roots[0],...this.additionalLegacyDbs.map(item => item.root)].sort();
      if (openedRoots.length !== expectedLedgers.length || expectedLedgers.some((row,index) => row.root !== openedRoots[index]))
        throw new MemoryError('not-ready','A reviewed legacy ledger is unavailable; restore it and retry');
    }
    if (!expectedLedgers.length && this.additionalLegacyDbs.length) {
      const control = this.db.prepare('SELECT migrated FROM protected_memory_control WHERE id=1').get() as {migrated:number};
      if (!control.migrated) throw new MemoryError('version-conflict','A new legacy ledger appeared during migration; restart review');
    }
    const captureSources = async () => {
      const files = await capture(roots, this.assertAuthorized);
      const snapshots:LedgerSnapshot[] = [];
      if (this.additionalLegacyDbs.length) {
        if (!this.openDatabase) throw new MemoryError('not-ready','Legacy ledger snapshot opener unavailable');
        for (const entry of [{root:this.legacyDbRoot || roots[0],db:this.legacyDb},...this.additionalLegacyDbs])
          snapshots.push(await captureLedger(entry.root,entry.db,this.backupPath,this.openDatabase,this.scope,this.assertAuthorized));
        for (const ledger of snapshots) files.push({root:ledger.root,filename:CONTROL_SNAPSHOT,bytes:Buffer.from(ledger.fingerprint,'hex')});
      } else {
        files.push({ root: this.legacyDbRoot || roots[0], filename: CONTROL_SNAPSHOT,
          bytes: createHash('sha256').update(await captureDatabase(this.legacyDb, this.backupPath, this.assertAuthorized)).digest() });
      }
      return { files, snapshots };
    };
    const { files, snapshots } = this.withLegacyCaptureFence
      ? await this.withLegacyCaptureFence(captureSources) : await captureSources();
    this.check();
    const manifest = hashFiles(files);
    const current = new Map(files.map(file => [JSON.stringify([file.root, file.filename]), file]));
    this.db.transaction(() => {
      this.check();
      if (snapshots.length) {
        const update = this.db.prepare("UPDATE protected_migration_ledgers SET fingerprint=?,state='pending',data=? WHERE id=? AND fingerprint<>?");
        const addLedger = this.db.prepare("INSERT OR IGNORE INTO protected_migration_ledgers VALUES(?,?,?,'pending',?)");
        const hasRedactions = !!this.db.prepare('SELECT 1 FROM protected_migration_redacted_names LIMIT 1').get();
        for (const ledger of snapshots) {
          if (hasRedactions) for (const job of ledger.data.jobs) job.detail = '';
          addLedger.run(ledger.id,ledger.root,ledger.fingerprint,JSON.stringify(ledger.data));
          update.run(ledger.fingerprint,JSON.stringify(ledger.data),ledger.id,ledger.fingerprint);
        }
      }
      const previous = this.db.prepare('SELECT root,filename,bytes FROM protected_migration_files').all() as CapturedFile[];
      const redacted = this.db.prepare('SELECT root,filename,digest FROM protected_migration_redacted_files').all() as Array<{root:string;filename:string;digest:string}>;
      const redactedNames = new Set((this.db.prepare('SELECT filename FROM protected_migration_redacted_names').all() as Array<{filename:string}>).map(row => row.filename));
      const digest = (bytes:Buffer) => createHash('sha256').update(bytes).digest('hex');
      const old = new Map<string,{root:string;filename:string;bytes:Buffer|null;digest:string}>([
        ...previous.map(file => [JSON.stringify([file.root,file.filename]),{...file,digest:digest(file.bytes)}] as const),
        ...redacted.map(file => [JSON.stringify([file.root,file.filename]),{...file,bytes:null}] as const)]);
      const add = this.db.prepare("INSERT INTO protected_migration_conflicts(root,filename,before,after,state) VALUES(?,?,?,?,'pending')");
      for (const key of new Set([...old.keys(), ...current.keys()])) {
        const before = old.get(key); const after = current.get(key);
        if (before && after && before.digest === digest(after.bytes)) continue;
        const entry = after ?? before!;
        if (snapshots.length && entry.filename === CONTROL_SNAPSHOT) continue;
        const hidden = redactedNames.has(entry.filename);
        add.run(entry.root, entry.filename, hidden ? null : before?.bytes ?? null, hidden ? null : after?.bytes ?? null);
      }
      this.db.prepare('DELETE FROM protected_migration_files').run();
      this.db.prepare('DELETE FROM protected_migration_redacted_files').run();
      const insert = this.db.prepare('INSERT INTO protected_migration_files VALUES(?,?,?)');
      const saveDigest = this.db.prepare('INSERT INTO protected_migration_redacted_files VALUES(?,?,?)');
      for (const file of files) {
        if (redactedNames.has(file.filename)) saveDigest.run(file.root,file.filename,digest(file.bytes));
        else insert.run(file.root,file.filename,file.bytes);
      }
      this.db.prepare('UPDATE protected_migration SET manifest=? WHERE id=1').run(manifest);
      this.check();
    }).immediate();
    return this.status();
  }
  async reviewLedger(input:{ledgerId:string;fingerprint:string;decision:'include'|'exclude';expectedManifest:string;expectedRevision:number}):Promise<void> {
    const status = await this.scanLegacyChanges();
    if (status.manifest !== input.expectedManifest) throw new MemoryError('version-conflict','Legacy ledger changed');
    this.db.transaction(() => {
      this.check();
      const control = this.db.prepare('SELECT revision,migrated FROM protected_memory_control WHERE id=1').get() as {revision:number;migrated:number};
      if ((control.migrated && input.decision !== 'exclude') || control.revision !== input.expectedRevision || !['include','exclude'].includes(input.decision))
        throw new MemoryError('version-conflict','Legacy ledger review changed');
      const result = this.db.prepare("UPDATE protected_migration_ledgers SET state=? WHERE id=? AND fingerprint=?")
        .run(input.decision === 'include' ? 'included' : 'excluded',input.ledgerId,input.fingerprint);
      if (result.changes !== 1) throw new MemoryError('version-conflict','Legacy ledger review changed');
      this.db.prepare('UPDATE protected_memory_control SET revision=revision+1 WHERE id=1').run();
      this.check();
    }).immediate();
  }


  async confirm(expectedManifest: string, initialize?: (db:Database.Database,scope:ProtectedMigrationScope) => void): Promise<void> {
    const status = await this.scanLegacyChanges();
    if (status.manifest !== expectedManifest || status.conflicts.length) throw new MemoryError('version-conflict', 'Legacy memory changed or requires review');
    this.db.transaction(() => {
      this.check();
      if (this.db.prepare("SELECT 1 FROM protected_migration_ledgers WHERE state='pending' LIMIT 1").get())
        throw new MemoryError('version-conflict','Every legacy ledger requires review');
      const ledgers = this.db.prepare("SELECT data FROM protected_migration_ledgers WHERE state='included' ORDER BY root").all() as Array<{data:string}>;
      for (const item of ledgers) {
        const data = JSON.parse(item.data) as LedgerData;
        for (const source of data.sources) {
          const old = this.db.prepare('SELECT source_hash,revision FROM memory_fact_sources WHERE id=?').get(source.id) as {source_hash:string;revision:number} | undefined;
          if (old && (old.source_hash !== source.source_hash || old.revision !== source.revision))
            throw new MemoryError('version-conflict','Conflicting legacy fact source requires ledger review');
          this.db.prepare('INSERT OR IGNORE INTO memory_fact_sources VALUES(?,?,?)').run(source.id,source.source_hash,source.revision);
        }
        for (const job of data.jobs) {
          const status = ['done','conflict','review'].includes(job.status) ? job.status : 'review';
          const old = this.db.prepare('SELECT source_hash,status,detail FROM memory_fact_jobs WHERE id=?').get(job.id) as {source_hash:string;status:string;detail:string} | undefined;
          if (old && (old.source_hash !== job.source_hash || old.status !== status || old.detail !== job.detail))
            throw new MemoryError('version-conflict','Conflicting legacy fact task requires ledger review');
          this.db.prepare('INSERT OR IGNORE INTO memory_fact_jobs VALUES(?,?,?,NULL,?)').run(job.id,job.source_hash,status,job.detail);
        }
        for (const suppression of data.suppressions) {
          if (this.db.prepare('SELECT 1 FROM protected_memory_records WHERE filename=? AND deleted=0').get(suppression.filename))
            throw new MemoryError('version-conflict','Legacy tombstone conflicts with a selected memory');
          this.db.prepare('INSERT OR IGNORE INTO memory_fact_suppressed_derivations VALUES(?)').run(suppression.filename);
        }
        for (const link of data.derivations) {
          const target = this.db.prepare('SELECT record FROM protected_memory_records WHERE filename=? AND deleted=0').get(link.filename) as {record:string} | undefined;
          if (!target || FactJournal.contentHash(JSON.parse(target.record) as MemoryRecord) !== link.content_hash) continue;
          if (link.invalidated || this.db.prepare('SELECT 1 FROM memory_fact_suppressed_derivations WHERE filename=?').get(link.filename))
            throw new MemoryError('version-conflict','Invalidated legacy derivation conflicts with a selected memory');
          const sources = JSON.parse(link.sources) as Array<{filename:string;updatedAt:string}>;
          if (!Array.isArray(sources) || sources.some(source => {
            const row = this.db.prepare('SELECT record FROM protected_memory_records WHERE filename=? AND deleted=0').get(source.filename) as {record:string} | undefined;
            return !row || (JSON.parse(row.record) as MemoryRecord).frontmatter.updatedAt !== source.updatedAt;
          })) throw new MemoryError('version-conflict','Legacy derivation sources require review');
          const old = this.db.prepare('SELECT sources,invalidated FROM memory_fact_derivations WHERE filename=? AND content_hash=?').get(link.filename,link.content_hash) as {sources:string;invalidated:number} | undefined;
          if (old && (old.sources !== link.sources || old.invalidated !== link.invalidated))
            throw new MemoryError('version-conflict','Conflicting legacy derivation requires ledger review');
          this.db.prepare('INSERT OR IGNORE INTO memory_fact_derivations VALUES(?,?,?,?)').run(link.filename,link.content_hash,link.sources,link.invalidated);
        }
      }
      const result = this.db.prepare('UPDATE protected_memory_control SET migrated=1 WHERE id=1 AND migrated=0 AND EXISTS (SELECT 1 FROM protected_migration WHERE id=1 AND manifest=?) AND NOT EXISTS (SELECT 1 FROM protected_migration_conflicts WHERE state=\'pending\')').run(expectedManifest);
      if (!result.changes) throw new MemoryError('version-conflict', 'Migration state changed');
      initialize?.(this.db,this.scope);
      this.check();
    }).immediate();
  }

  async resolveConflict(input: { id: number; expectedManifest: string; expectedRevision: number;
    decision: 'keep-current' | 'import'; allowRestoreDeleted?: boolean }): Promise<void> {
    const status = await this.scanLegacyChanges();
    if (status.manifest !== input.expectedManifest) throw new MemoryError('version-conflict', 'Legacy memory changed');
    this.db.transaction(() => {
      this.check();
      const migration = this.db.prepare('SELECT manifest FROM protected_migration WHERE id=1').get() as {manifest:string};
      const control = this.db.prepare('SELECT revision,migrated FROM protected_memory_control WHERE id=1').get() as {revision:number;migrated:number};
      if (migration.manifest !== input.expectedManifest || control.revision !== input.expectedRevision)
        throw new MemoryError('version-conflict', 'Memory changed during review');
      const conflict = this.db.prepare("SELECT id,root,filename,before,after,state FROM protected_migration_conflicts WHERE id=? AND state='pending'").get(input.id) as ConflictRow | undefined;
      if (!conflict) throw new MemoryError('version-conflict', 'Conflict already resolved');
      if (conflict.filename === CONTROL_SNAPSHOT && input.decision !== 'keep-current')
        throw new MemoryError('not-ready', 'Legacy control database cannot be imported as a memory');
      if (input.decision === 'import') {
        if (conflict.filename === CONTROL_SNAPSHOT || conflict.filename.includes(path.sep) || !parseFilename(conflict.filename))
          throw new MemoryError('invalid-filename', 'This archived change cannot be imported as a memory');
        if (this.db.prepare('SELECT 1 FROM protected_migration_redacted_names WHERE filename=?').get(conflict.filename))
          throw new MemoryError('not-ready','A forgotten or corrected legacy memory cannot be imported from its old copy');
        const newer = this.db.prepare("SELECT 1 FROM protected_migration_conflicts WHERE root=? AND filename=? AND id>? AND state='pending'").get(conflict.root, conflict.filename, conflict.id);
        if (newer) throw new MemoryError('version-conflict', 'A newer change requires review first');
        if (this.db.prepare('SELECT 1 FROM protected_memory_visibility WHERE target=? LIMIT 1').get(conflict.filename))
          throw new MemoryError('version-conflict','Unmerge this memory before importing a legacy change');
        this.db.prepare('DELETE FROM protected_memory_visibility WHERE filename=?').run(conflict.filename);
        const current = this.db.prepare('SELECT record,deleted FROM protected_memory_records WHERE filename=?').get(conflict.filename) as {record:string|null;deleted:number} | undefined;
        const journal = new FactJournal(this.db);
        if (conflict.after) {
          if (current?.deleted && !input.allowRestoreDeleted) throw new MemoryError('version-conflict', 'Explicit consent is required to restore deleted memory');
          const record = decodeRecord(conflict.filename, conflict.after);
          this.db.prepare('INSERT INTO protected_memory_records(filename,record,deleted) VALUES(?,?,0) ON CONFLICT(filename) DO UPDATE SET record=excluded.record,deleted=0').run(conflict.filename, JSON.stringify(record));
          this.db.prepare('DELETE FROM protected_memory_tombstones WHERE filename=?').run(conflict.filename);
        } else {
          if (current?.record) journal.suppressIfDerived(JSON.parse(current.record) as MemoryRecord);
          this.db.prepare('INSERT INTO protected_memory_records(filename,record,deleted) VALUES(?,NULL,1) ON CONFLICT(filename) DO UPDATE SET record=NULL,deleted=1').run(conflict.filename);
          this.db.prepare("INSERT INTO protected_memory_tombstones VALUES(?,'user') ON CONFLICT(filename) DO UPDATE SET reason='user'").run(conflict.filename);
        }
        journal.bump();
        journal.invalidateSources([conflict.filename]);
        journal.cancelPending();
        this.db.prepare('DELETE FROM protected_fact_turns').run();
        this.db.prepare("UPDATE memory_fact_jobs SET status=CASE WHEN status IN ('pending','preparing','analyzing','applying') THEN 'conflict' ELSE status END,payload=NULL,detail=CASE WHEN status IN ('pending','preparing','analyzing','applying') THEN 'user-mutation' ELSE '' END").run();
        const affected = new Set([conflict.filename]);
        for (const link of journal.derivations()) {
          if (!link.invalidated) continue;
          this.db.prepare('DELETE FROM protected_memory_visibility WHERE target=?').run(link.filename);
          const derived = this.db.prepare('SELECT record FROM protected_memory_records WHERE filename=? AND deleted=0').get(link.filename) as {record:string} | undefined;
          if (derived && FactJournal.contentHash(JSON.parse(derived.record) as MemoryRecord) === link.content_hash) {
            this.db.prepare('UPDATE protected_memory_records SET record=NULL,deleted=1 WHERE filename=?').run(link.filename);
            this.db.prepare("INSERT INTO protected_memory_tombstones VALUES(?,'user') ON CONFLICT(filename) DO UPDATE SET reason='user'").run(link.filename);
            affected.add(link.filename);
          }
        }
        const histories = this.db.prepare('SELECT filename,derivations FROM protected_memory_history').all() as Array<{filename:string;derivations:string}>;
        const links = [...journal.derivations(), ...histories.flatMap(item =>
          (JSON.parse(item.derivations) as Array<{sources:string}>).map(link => ({filename:item.filename,sources:link.sources})))];
        let expanded = true;
        while (expanded) {
          expanded = false;
          for (const link of links) {
            const sources = JSON.parse(link.sources) as Array<{filename:string}>;
            if (!affected.has(link.filename) && sources.some(source => affected.has(source.filename))) {
              affected.add(link.filename);
              expanded = true;
            }
          }
        }
        const eraseHistory = this.db.prepare('DELETE FROM protected_memory_history WHERE filename=?');
        for (const filename of affected) eraseHistory.run(filename);
        if (control.migrated || current?.record) eraseMigrationCopies(this.db,affected);
        if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_fts'").get()) {
          const eraseIndex = this.db.prepare('DELETE FROM memory_fts WHERE filename=?');
          for (const filename of affected) eraseIndex.run(filename);
        }
        this.db.prepare('UPDATE protected_memory_control SET revision=revision+1 WHERE id=1').run();
      }
      this.db.prepare('UPDATE protected_migration_conflicts SET state=? WHERE id=?').run(input.decision === 'import' ? 'imported' : 'kept', input.id);
      this.check();
    }).immediate();
  }

  /** Closing is the caller's responsibility; this handle is the staged database. */
  database(): Database.Database { this.check(); return this.db; }
  close(): void { this.db.close(); }
}
