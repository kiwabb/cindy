import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import type Database from 'better-sqlite3';
import { createMigrationRuntimeManifest, migrationRuntimeManifestPath, type MigrationRuntimeManifest } from '../../migrationRunner.js';

interface FileIdentity { readonly dev:number; readonly ino:number; readonly size:number; readonly mtimeMs:number; readonly ctimeMs:number }
export interface PersonalSchemaSnapshot {
  readonly dbPath:string;
  readonly drizzleDir:string;
  readonly version:155|157;
  readonly database:FileIdentity;
  readonly manifest:FileIdentity;
  readonly history:readonly {readonly seq:number;readonly fileName:string;readonly sqlHash:string}[];
}
const snapshots = new WeakMap<Database.Database, PersonalSchemaSnapshot>();
function fileIdentity(filename:string): FileIdentity {
  const stat = lstatSync(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || realpathSync(filename) !== filename)
    throw new Error('COMPANION_OWNER_DATABASE_CHANGED');
  return {dev:stat.dev,ino:stat.ino,size:stat.size,mtimeMs:stat.mtimeMs,ctimeMs:stat.ctimeMs};
}
/** Initialize once from the verified startup worker, never from renderer input. */
export function capturePersonalSchemaSnapshot(db:Database.Database, dbPath:string, drizzleDir:string, version:155|157): PersonalSchemaSnapshot {
  const actual = (db.pragma('database_list') as Array<{name:string;file:string}>).find(item => item.name === 'main')?.file;
  if (actual !== dbPath) throw new Error('COMPANION_OWNER_DATABASE_CHANGED');
  const database = fileIdentity(dbPath);
  const manifestPath = migrationRuntimeManifestPath(dbPath);
  const before = fileIdentity(manifestPath);
  const manifest = JSON.parse(readFileSync(manifestPath,'utf8')) as MigrationRuntimeManifest;
  const expected = createMigrationRuntimeManifest(drizzleDir);
  const after = fileIdentity(manifestPath);
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
      manifest.version !== 1 || !Number.isSafeInteger(manifest.legacyBaselineVersion) || !Array.isArray(manifest.migrations) ||
      expected.migrations.at(-1)?.seq !== version || manifest.migrations.length !== expected.migrations.length ||
      expected.migrations.some((wanted,index) => {
        const entry = manifest.migrations[index];
        return !entry || entry.seq !== wanted.seq || entry.fileName !== wanted.fileName || entry.sqlHash !== wanted.sqlHash || entry.scriptHash !== wanted.scriptHash;
      })) throw new Error('COMPANION_SHARED_SCHEMA_UNVERIFIED');
  const history = Object.freeze(expected.migrations.map(item => Object.freeze({seq:item.seq,fileName:item.fileName,sqlHash:item.sqlHash})));
  const snapshot = Object.freeze({dbPath,drizzleDir,version,database:Object.freeze(database),manifest:Object.freeze(after),history});
  assertPersonalSchemaSnapshot(db,snapshot);
  snapshots.set(db,snapshot);
  return snapshot;
}
function assertSnapshotFiles(snapshot:PersonalSchemaSnapshot): void {
  const database = fileIdentity(snapshot.dbPath);
  const manifest = fileIdentity(migrationRuntimeManifestPath(snapshot.dbPath));
  if (database.dev !== snapshot.database.dev || database.ino !== snapshot.database.ino ||
      manifest.dev !== snapshot.manifest.dev || manifest.ino !== snapshot.manifest.ino || manifest.size !== snapshot.manifest.size ||
      manifest.mtimeMs !== snapshot.manifest.mtimeMs || manifest.ctimeMs !== snapshot.manifest.ctimeMs)
    throw new Error('COMPANION_SHARED_SCHEMA_UNVERIFIED');
}
/** Check the real locked SQLite connection without re-hashing packaged migrations. */
export function assertPersonalSchemaSnapshot(db:Database.Database, snapshot:PersonalSchemaSnapshot,
  schema:'main'|'canonical_owner' = 'main'): void {
  const actual = (db.pragma('database_list') as Array<{name:string;file:string}>).find(item => item.name === schema)?.file;
  if (actual !== snapshot.dbPath) throw new Error('COMPANION_OWNER_DATABASE_CHANGED');
  assertSnapshotFiles(snapshot);
  const version = db.prepare(`SELECT value FROM ${schema}.migration_meta WHERE key='schema_version'`).get() as {value:unknown} | undefined;
  const history = db.prepare(`SELECT seq,file_name,content_hash FROM ${schema}.migration_history ORDER BY seq`).all() as
    Array<{seq:number;file_name:string;content_hash:string}>;
  if (version?.value !== String(snapshot.version) || history.length !== snapshot.history.length || snapshot.history.some((wanted,index) => {
    const applied = history[index];
    return !applied || applied.seq !== wanted.seq || applied.file_name !== wanted.fileName || applied.content_hash !== wanted.sqlHash;
  })) throw new Error('COMPANION_SHARED_SCHEMA_UNVERIFIED');
  assertSnapshotFiles(snapshot);
}
/** Obtain only an identity initialized for this exact worker connection and trusted startup options. */
export function personalSchemaSnapshotFor(db:Database.Database, dbPath:string, drizzleDir:string, version:155|157):PersonalSchemaSnapshot {
  const snapshot = snapshots.get(db);
  if (!snapshot || snapshot.dbPath !== dbPath || snapshot.drizzleDir !== drizzleDir || snapshot.version !== version)
    throw new Error('COMPANION_SHARED_SCHEMA_UNVERIFIED');
  return snapshot;
}
export function assertPersonalSchema(db:Database.Database, dbPath:string, drizzleDir:string, version:155|157):void {
  capturePersonalSchemaSnapshot(db,dbPath,drizzleDir,version);
}
export function assertPersonalSharedSchema155(db:Database.Database, dbPath:string, drizzleDir:string):void {
  assertPersonalSchema(db,dbPath,drizzleDir,155);
}
