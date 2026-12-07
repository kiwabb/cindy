import { promises as fs, lstatSync, realpathSync, mkdtempSync, mkdirSync, linkSync, unlinkSync, rmdirSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { buildBotMemoryScopeKey, createConsoleLogger, memoryScopeDirName, getProtectedSelection, setProtectedSelection,
  type ProtectedBatch, type ProtectedMutation, type ProtectedMemoryFacade, type FactSource, type FactRoute } from '@cindy/maker-core';
import { ownerScopedPath } from '../../../dataOwnerPath.js';
import { ownerDatabasePath } from '../../modelDefaultsProfile.js';
import { projectProtectedMemoryReview } from '../../../maker-ipc/protectedMemoryProjection.js';
import { createProtectedMemoryHost } from './protectedMemoryHost.js';
import { assertPersonalSchemaSnapshot, personalSchemaSnapshotFor, type PersonalSchemaSnapshot } from './personalSchemaVerifier.js';
export { assertPersonalSchema, assertPersonalSharedSchema155, assertPersonalSchemaSnapshot, personalSchemaSnapshotFor } from './personalSchemaVerifier.js';
export { capturePersonalSqlGuard, type PersonalSqlGuard } from './personalSqlGuard.js';
import { createPersonalMarkerStore, type AttachedPersonalMarkers, type PersonalMarkerStore } from './personalMarkerStore.js';
import { readNightlyMemoryAuthorization, revokeNightlyMemoryAuthorization,
  type NightlyMemoryConfiguration, type NightlyMemoryTicket } from '../../../companion-state/nightlyMemoryAuthorization.js';
import { createPersonalLegacySelectionStore } from '../../../companion-state/personalLegacySelection.js';

interface OwnerEnvelope { botId:string; ownerId:string; ownerEpoch:string; clientEpoch:number; privateSelectionGeneration?:string;
  nightlyIndependent?:boolean; nightlyGeneration?:string }
export type ProtectedMemoryWorkerRequest = OwnerEnvelope & (
  | { op:'markerStatus' }
  | { op:'selectionStatus' }
  | { op:'revokeSelection'; expectedGeneration:string }
  | { op:'nightlyStatus' }
  | { op:'nightlySet'; expectedRevision:string; configuration:null }
  | ({canonicalSessionId:string} & (
      | { op:'status' | 'stagedStatus' | 'stage' | 'selection' }
      | { op:'confirm'; manifest:string }
      | { op:'restartReview'; expectedManifest:string; expectedRevision:number }
      | { op:'reviewLedger'; ledgerId:string; fingerprint:string; decision:'include'|'exclude'; expectedManifest:string; expectedRevision:number }
      | { op:'resolve'; id:number; expectedManifest:string; expectedRevision:number; decision:'keep-current'|'import'; allowRestoreDeleted?:boolean }
      | { op:'setSelection'; expectedGeneration:string; active:boolean }
      | { op:'stagingArchives' }
      | { op:'discardStagingArchive'; archiveId:string }
      | { op:'userVisibleSnapshot' }
      | { op:'userRead'; filename:string }
      | { op:'userSearch'; query:string; options?:Parameters<ProtectedMemoryFacade<unknown>['search']>[1] }
      | { op:'userWrite'; opts:Parameters<ProtectedMemoryFacade<unknown>['write']>[0] }
      | { op:'userUpdate'; filename:string; expectedUpdatedAt:string; changes:Parameters<ProtectedMemoryFacade<unknown>['update']>[2] }
      | { op:'userDelete'; filename:string; expectedUpdatedAt:string }
      | { op:'userArchived' }
      | { op:'userRestoreArchive'; filename:string; expectedRevision:number; operationId:string }
      | { op:'snapshot'; selectionGeneration:string }
      | { op:'visibleSnapshot'; selectionGeneration:string }
      | { op:'read'; selectionGeneration:string; filename:string }
      | { op:'update'; selectionGeneration:string; filename:string; expectedUpdatedAt:string; changes:Parameters<ProtectedMemoryFacade<unknown>['update']>[2] }
      | { op:'delete'; selectionGeneration:string; filename:string; expectedUpdatedAt:string }
      | { op:'search'; selectionGeneration:string; query:string; options?:Parameters<ProtectedMemoryFacade<unknown>['search']>[1] }
      | { op:'scanPage'; selectionGeneration:string; maxBytes:number }
      | { op:'archived'; selectionGeneration:string }
      | { op:'restoreArchive'; selectionGeneration:string; filename:string; expectedRevision:number; operationId:string }
      | { op:'commit'; selectionGeneration:string; batch:ProtectedBatch<NightlyMemoryTicket> }
      | { op:'userCommit'; selectionGeneration:string; expectedRevision:number; jobId:string; mutations:ProtectedMutation[] }
      | { op:'factPrepare'; selectionGeneration:string; source:FactSource; route:FactRoute }
      | { op:'factFinish'; selectionGeneration:string; token:string; generation:number; outcome:'completed'|'failed'|'cancelled'; assistantReply?:string }
      | { op:'factClaim'; selectionGeneration:string; route:FactRoute }
      | { op:'factComplete'; selectionGeneration:string; jobId:string; revision:number; route:FactRoute; changes:unknown }
      | { op:'factFail'; selectionGeneration:string; jobId:string; reason:'conflict'|'review' }
      | { op:'nightlySet'; selectionGeneration:string; expectedRevision:string; configuration:NightlyMemoryConfiguration }
      | { op:'nightlyReserve'; selectionGeneration:string; jobId:string }
      | { op:'nightlyClaim' | 'nightlyVerify'; selectionGeneration:string; ticket:NightlyMemoryTicket }
    ))
);

type DatabaseConstructor = new (filename:string,options?:Database.Options) => Database.Database;
/**
 * Verify the protected 155 authority while the caller holds the owner database's
 * write transaction. This is evidence for the private selection ledger only;
 * it does not establish any cross-database atomic commit.
 */
export function assertProtectedSelectionAuthority(ownerDb:Database.Database, scope:{
  userDataDir:string; ownerId:string; botId:string; canonicalSessionId:string|null; drizzleDir:string; allowRetired?:boolean;
}, openDatabase?: (filename:string, options:Database.Options) => Database.Database):void {
  if (!ownerDb.inTransaction) throw new Error('COMPANION_OWNER_TRANSACTION_REQUIRED');
  const databasePath = ownerDatabasePath(scope.userDataDir,scope.ownerId);
  const actual = (ownerDb.pragma('database_list') as Array<{name:string;file:string}>).find(item => item.name === 'main')?.file;
  if (actual !== databasePath) throw new Error('COMPANION_OWNER_MISMATCH');
  const snapshot = personalSchemaSnapshotFor(ownerDb,databasePath,scope.drizzleDir,155);
  const before = lstatSync(databasePath);
  const checkOwner = () => {
    const now = lstatSync(databasePath);
    if (!ownerDb.inTransaction || !now.isFile() || now.isSymbolicLink() || now.nlink !== 1 ||
        now.dev !== before.dev || now.ino !== before.ino || realpathSync(databasePath) !== databasePath)
      throw new Error('COMPANION_OWNER_DATABASE_CHANGED');
    assertPersonalSchemaSnapshot(ownerDb,snapshot);
    if (!ownerDb.prepare('SELECT 1 FROM bot_profiles WHERE id=?').get(scope.botId))
      throw new Error('COMPANION_CANONICAL_CHANGED');
  };
  checkOwner();
  const DatabaseCtor = ownerDb.constructor as DatabaseConstructor;
  const open = openDatabase ?? ((filename:string,options:Database.Options) => new DatabaseCtor(filename,options));
  const markers = createPersonalMarkerStore({userDataDir:scope.userDataDir,
    scope:{ownerId:scope.ownerId,botId:scope.botId,assertCurrent:checkOwner},
    openDatabase:(filename,options) => open(filename,options)});
  try {
    const marker = markers.read();
    if (marker.kind !== 'marker' || (marker.marker.state !== 'protected' && !(scope.allowRetired && marker.marker.state === 'retired')))
      throw new Error('COMPANION_PROTECTED_AUTHORITY_REQUIRED');
    const authorityPath = path.join(ownerScopedPath(scope.userDataDir,scope.ownerId),'bots',scope.botId,'private-memory','authority.db');
    const authorityBefore = lstatSync(authorityPath);
    if (!authorityBefore.isFile() || authorityBefore.isSymbolicLink() || authorityBefore.nlink !== 1 ||
        realpathSync(authorityPath) !== authorityPath) throw new Error('COMPANION_PRIVATE_STORE_REQUIRED');
    const authority = open(authorityPath,{fileMustExist:true,readonly:true,timeout:0});
    try {
      const control = authority.prepare('SELECT scope,authority_id,migrated FROM protected_memory_control WHERE id=1').get() as
        {scope:string;authority_id:string;migrated:number} | undefined;
      const authorityAfter = lstatSync(authorityPath);
      if (!authorityAfter.isFile() || authorityAfter.isSymbolicLink() || authorityAfter.nlink !== 1 ||
          authorityAfter.dev !== authorityBefore.dev || authorityAfter.ino !== authorityBefore.ino ||
          realpathSync(authorityPath) !== authorityPath || !control ||
          control.scope !== JSON.stringify([scope.ownerId,scope.botId]) ||
          control.authority_id !== marker.marker.authorityId || control.migrated !== 1)
        throw new Error('COMPANION_AUTHORITY_MARKER_CHANGED');
      checkOwner();
      const current = markers.read();
      if (current.kind !== 'marker' || current.marker.state !== marker.marker.state ||
          current.marker.authorityId !== marker.marker.authorityId || current.marker.revision !== marker.marker.revision)
        throw new Error('COMPANION_AUTHORITY_MARKER_CHANGED');
    } finally { authority.close(); }
  } finally { markers.close(); }
}
const protectedLanes = new WeakMap<Database.Database,Map<string,Promise<unknown>>>();

/** Serializes each bot's worker operations, including asynchronous backups and restart. */
export function runProtectedMemoryRpc(ownerDb:Database.Database,raw:unknown,personalSharedSchema155 = false,drizzleDir?:string,
  openDatabase?: (filename:string,options:Database.Options) => Database.Database):Promise<unknown> {
  const key = raw && typeof raw === 'object' && typeof (raw as {botId?:unknown}).botId === 'string'
    ? (raw as {botId:string}).botId : '';
  let lanes = protectedLanes.get(ownerDb);
  if (!lanes) { lanes = new Map(); protectedLanes.set(ownerDb,lanes); }
  const previous = lanes.get(key) ?? Promise.resolve();
  const task = previous.catch(() => {}).then(() => runProtectedMemoryRpcInLane(ownerDb,raw,personalSharedSchema155,drizzleDir,openDatabase));
  lanes.set(key,task);
  void task.finally(() => { if (lanes!.get(key) === task) lanes!.delete(key); }).catch(() => {});
  return task;
}


/** Runs only in the existing DbClient worker, never on Electron Main. */
async function runProtectedMemoryRpcInLane(ownerDb:Database.Database, raw:unknown, personalSharedSchema155:boolean, drizzleDir?:string,
  openDatabase?: (filename:string,options:Database.Options) => Database.Database): Promise<unknown> {
  if (!raw || typeof raw !== 'object') throw new Error('COMPANION_REQUEST_INVALID');
  const input = raw as ProtectedMemoryWorkerRequest;
  if (typeof input.botId !== 'string' || !input.botId || path.basename(input.botId) !== input.botId ||
      typeof input.ownerId !== 'string' || !input.ownerId || typeof input.ownerEpoch !== 'string' || !input.ownerEpoch ||
      !Number.isSafeInteger(input.clientEpoch) || typeof input.op !== 'string')
    throw new Error('COMPANION_REQUEST_INVALID');
  const dbs = ownerDb.pragma('database_list') as Array<{name:string;file:string}>;
  const databasePath = dbs.find(item => item.name === 'main')?.file;
  if (!databasePath || !path.isAbsolute(databasePath)) throw new Error('COMPANION_OWNER_DATABASE_REQUIRED');
  if (personalSharedSchema155 && !drizzleDir) throw new Error('COMPANION_SHARED_SCHEMA_UNVERIFIED');
  const userDataDir = path.dirname(databasePath);
  if (ownerDatabasePath(userDataDir,input.ownerId) !== databasePath) throw new Error('COMPANION_OWNER_MISMATCH');
  const schemaSnapshot = personalSharedSchema155 ? personalSchemaSnapshotFor(ownerDb,databasePath,drizzleDir!,155) : undefined;
  const ownerStat = lstatSync(databasePath);
  if (!ownerStat.isFile() || ownerStat.isSymbolicLink() || ownerStat.nlink !== 1 || realpathSync(databasePath) !== databasePath)
    throw new Error('COMPANION_OWNER_DATABASE_CHANGED');
  const assertOwnerFile = () => {
    const now = lstatSync(databasePath);
    if (!ownerDb.open || !now.isFile() || now.isSymbolicLink() || now.nlink !== 1 || now.dev !== ownerStat.dev ||
        now.ino !== ownerStat.ino || realpathSync(databasePath) !== databasePath) throw new Error('COMPANION_OWNER_DATABASE_CHANGED');
    if (schemaSnapshot && ownerDb.inTransaction) assertPersonalSchemaSnapshot(ownerDb,schemaSnapshot);
  };
  const DatabaseCtor = ownerDb.constructor as DatabaseConstructor;
  const open = openDatabase ?? ((filename:string,options:Database.Options) => new DatabaseCtor(filename,options));
  const sidecar = createPersonalMarkerStore({userDataDir,scope:{ownerId:input.ownerId,botId:input.botId,assertCurrent:assertOwnerFile},
    openDatabase:(filename,options) => open(filename,options)});
  try {
    return await runProtectedMemoryRpcWithMarker(ownerDb,input,personalSharedSchema155,sidecar,assertOwnerFile,open,drizzleDir,schemaSnapshot);
  } finally { sidecar.close(); }
}

type MarkerRow = {state:'migrating'|'protected'|'retired';authority_id:string;revision:number};
interface MarkerBinding { read(): MarkerRow | undefined; close(): void }
async function runProtectedMemoryRpcWithMarker(ownerDb:Database.Database, input:ProtectedMemoryWorkerRequest, personalSharedSchema155:boolean,
  sidecar:PersonalMarkerStore, assertOwnerFile:()=>void, openDatabase:(filename:string,options:Database.Options)=>Database.Database,
  drizzleDir?:string, schemaSnapshot?:PersonalSchemaSnapshot): Promise<unknown> {
  const databasePath = (ownerDb.pragma('database_list') as Array<{name:string;file:string}>).find(item => item.name === 'main')!.file;
  const userDataDir = path.dirname(databasePath);
  const ownerRoot = ownerScopedPath(userDataDir,input.ownerId);
  function readMarker(connection:Database.Database = ownerDb, attached?:AttachedPersonalMarkers): MarkerRow | undefined {
    assertOwnerFile();
    const prefix = connection === ownerDb ? 'main' : 'canonical_owner';
    const table = connection.prepare(`SELECT 1 FROM ${prefix}.sqlite_master WHERE type='table' AND name='protected_memory_markers'`).get();
    if (personalSharedSchema155 ? !!table : !table) throw new Error('COMPANION_SHARED_SCHEMA_UNVERIFIED');
    const published = table ? connection.prepare(`SELECT state,authority_id,revision FROM ${prefix}.protected_memory_markers WHERE bot_id=?`)
      .get(input.botId) as MarkerRow | undefined : undefined;
    const local = attached ? attached.read() : sidecar.read();
    const privateRow = local.kind === 'marker' ? local.marker : undefined;
    if (published && (!['migrating','protected','retired'].includes(published.state) ||
        typeof published.authority_id !== 'string' || !published.authority_id || !Number.isSafeInteger(published.revision) || published.revision < 0))
      throw new Error('COMPANION_MARKER_INVALID');
    if (!personalSharedSchema155 && privateRow)
      throw new Error('COMPANION_MARKER_RECONCILIATION_REQUIRED');
    if (personalSharedSchema155 && privateRow) return {state:privateRow.state,authority_id:privateRow.authorityId,revision:privateRow.revision};
    return published;
  }
  function bindMarker(connection:Database.Database): MarkerBinding {
    const current = sidecar.read();
    const attachment = current.kind === 'store-missing' ? undefined : sidecar.attach(connection);
    return {
      read() {
        if (!attachment && sidecar.read().kind !== 'store-missing') throw new Error('COMPANION_AUTHORITY_MARKER_CHANGED');
        return readMarker(connection,attachment);
      },
      close() { attachment?.close(); },
    };
  }
  const authorityPath = path.join(ownerRoot,'bots',input.botId,'private-memory','authority.db');
  const assertNoOrphanAuthority = async () => {
    const exists = await fs.lstat(authorityPath).then(() => true,error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    });
    if (exists) throw new Error('COMPANION_AUTHORITY_MARKER_MISSING');
  };
  if (input.op === 'markerStatus') {
    let row = readMarker();
    if (!row) { await assertNoOrphanAuthority(); row = readMarker(); }
    if (row && !['migrating','protected','retired'].includes(row.state)) throw new Error('COMPANION_MARKER_INVALID');
    const restart = row?.state === 'migrating' ? /^restart:[0-9a-f-]+:[0-9a-f]{64}:(\d+):([0-9a-f]{64})$/.exec(row.authority_id) : null;
    return {marked:!!row,state:row?.state ?? null,
      restart:restart ? {expectedRevision:Number(restart[1]),expectedManifest:restart[2]} : null};
  }
  if (input.op === 'nightlyStatus' || input.op === 'selectionStatus' || input.op === 'revokeSelection' || (input.op === 'nightlySet' && input.configuration === null)) {
    const authorityPath = path.join(ownerRoot,'bots',input.botId,'private-memory','authority.db');
    const ownerBefore = await fs.lstat(databasePath);
    if (!ownerBefore.isFile() || ownerBefore.isSymbolicLink() || ownerBefore.nlink !== 1 || await fs.realpath(databasePath) !== databasePath)
      throw new Error('COMPANION_OWNER_DATABASE_CHANGED');
    const before = await fs.lstat(authorityPath);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || await fs.realpath(authorityPath) !== authorityPath)
      throw new Error('COMPANION_PRIVATE_STORE_REQUIRED');
    let markerBinding: MarkerBinding | undefined;
    const authority = openDatabase(authorityPath,{fileMustExist:true});
    const assertOwner = () => {
      const now = lstatSync(authorityPath);
      const ownerNow = lstatSync(databasePath);
      if (!ownerNow.isFile() || ownerNow.isSymbolicLink() || ownerNow.nlink !== 1 || ownerNow.dev !== ownerBefore.dev ||
          ownerNow.ino !== ownerBefore.ino || realpathSync(databasePath) !== databasePath)
        throw new Error('COMPANION_OWNER_DATABASE_CHANGED');
      if (!now.isFile() || now.isSymbolicLink() || now.nlink !== 1 || now.dev !== before.dev || now.ino !== before.ino ||
          realpathSync(authorityPath) !== authorityPath || !ownerDb.open)
        throw new Error('COMPANION_OWNER_CHANGED');
      if (schemaSnapshot) assertPersonalSchemaSnapshot(authority,schemaSnapshot,'canonical_owner');
      const marker = markerBinding?.read();
      const control = authority.prepare('SELECT authority_id FROM protected_memory_control WHERE id=1').get() as {authority_id:string} | undefined;
      if (!marker || !control || marker.authority_id !== control.authority_id || !['migrating','protected','retired'].includes(marker.state))
        throw new Error('COMPANION_AUTHORITY_MARKER_CHANGED');
    };
    try {
      authority.prepare('ATTACH DATABASE ? AS canonical_owner').run(databasePath);
      markerBinding = bindMarker(authority);
      const scope = {ownerId:input.ownerId,botId:input.botId};
      if (input.op === 'selectionStatus') return getProtectedSelection(authority,scope,assertOwner);
      if (input.op === 'revokeSelection') {
        if (typeof input.expectedGeneration !== 'string' || !input.expectedGeneration) throw new Error('COMPANION_REQUEST_INVALID');
        return setProtectedSelection(authority,scope,assertOwner,input.expectedGeneration,false,
          {ownerEpoch:input.ownerEpoch,clientEpoch:input.clientEpoch,canonicalSessionId:''});
      }
      return input.op === 'nightlyStatus'
        ? readNightlyMemoryAuthorization(authority,scope,assertOwner)
        : revokeNightlyMemoryAuthorization(authority,scope,input.expectedRevision,assertOwner);
    } finally { markerBinding?.close(); authority.close(); }
  }
  if (!('canonicalSessionId' in input) || typeof input.canonicalSessionId !== 'string' || !input.canonicalSessionId)
    throw new Error('COMPANION_CANONICAL_REQUIRED');
  const home = path.join(ownerRoot,'bots',input.botId,'memories');
  const old = path.join(ownerRoot,'maker-memory',memoryScopeDirName(buildBotMemoryScopeKey(input.botId)));
  const roots = [home,old];
  const databases:string[] = [];
  for (const dir of roots) {
    try {
      const stat = await fs.lstat(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('COMPANION_LEGACY_DIRECTORY_INVALID');
      const file = path.join(dir,'fts.db');
      try {
        const database = await fs.lstat(file);
        if (!database.isFile() || database.isSymbolicLink()) throw new Error('COMPANION_LEGACY_DATABASE_REVIEW_REQUIRED');
        databases.push(file);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const assertCurrent = () => {
    assertOwnerFile();
    const canonical = ownerDb.prepare(`SELECT s.id FROM bot_session_links l JOIN sessions s ON s.id=l.session_id
      JOIN bot_profiles b ON b.id=l.bot_id WHERE l.bot_id=? AND l.role='canonical' AND l.archived_at IS NULL
      AND s.id=? AND s.source='bot' AND s.status='active' AND b.status='active' AND b.canonical_session_id=s.id`)
      .get(input.botId,input.canonicalSessionId);
    if (!canonical) throw new Error('COMPANION_CANONICAL_CHANGED');
  };
  async function withLegacyCaptureFence<T>(work:()=>Promise<T>): Promise<T> {
    assertCurrent();
    const fence = openDatabase(databasePath,{fileMustExist:true,timeout:0});
    try {
      fence.exec('BEGIN IMMEDIATE');
      assertCurrent();
      assertPersonalSchemaSnapshot(fence,schemaSnapshot!);
      const result = await work();
      assertCurrent();
      assertPersonalSchemaSnapshot(fence,schemaSnapshot!);
      return result;
    } finally {
      try { if (fence.inTransaction) fence.exec('ROLLBACK'); }
      finally { fence.close(); }
    }
  }
  assertCurrent();
  let marker = readMarker();
  const statOrMissing = (filename:string) => {
    try { return lstatSync(filename); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  };
  if (!marker) await assertNoOrphanAuthority();
  if (!marker && input.op === 'stage') {
    if (personalSharedSchema155) {
      sidecar.ensureStore();
      const attached = sidecar.attach(ownerDb);
      try {
        marker = ownerDb.transaction(() => {
          assertCurrent();
          const existing = attached.read();
          if (existing.kind === 'marker') return {state:existing.marker.state,authority_id:existing.marker.authorityId,revision:existing.marker.revision};
          const now = Date.now();
          const initial = {state:'migrating' as const,authorityId:randomUUID(),revision:0,createdAt:now,updatedAt:now};
          attached.initialize(initial);
          assertCurrent();
          return {state:initial.state,authority_id:initial.authorityId,revision:0};
        }).immediate();
      } finally { attached.close(); }
    } else {
      marker = ownerDb.transaction(() => {
        assertCurrent();
        const existing = readMarker();
        if (existing) return existing;
        const now = Date.now();
        const authorityId = randomUUID();
        ownerDb.prepare("INSERT INTO protected_memory_markers(bot_id,state,authority_id,revision,created_at,updated_at) VALUES(?,'migrating',?,0,?,?)")
          .run(input.botId,authorityId,now,now);
        assertCurrent();
        return {state:'migrating' as const,authority_id:authorityId,revision:0};
      }).immediate();
    }
  }
  if (!marker) {
    if (input.op === 'status') return {state:'not-staged'};
    throw new Error('COMPANION_MIGRATION_NOT_STAGED');
  }
  if (input.op === 'restartReview') {
    if (marker.state !== 'migrating' || !/^[a-f0-9]{64}$/.test(input.expectedManifest) ||
        !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0)
      throw new Error('COMPANION_REQUEST_INVALID');
    const directory = path.join(ownerRoot,'bots',input.botId,'private-memory');
    const folder = await fs.lstat(directory);
    if (!folder.isDirectory() || folder.isSymbolicLink() || await fs.realpath(directory) !== directory ||
        (process.platform !== 'win32' && (folder.mode & 0o077) !== 0)) throw new Error('COMPANION_PRIVATE_STORE_REQUIRED');
    const authorityPath = path.join(directory,'authority.db');
    const markerPattern = /^restart:([0-9a-f-]+):([0-9a-f]{64}):(\d+):([0-9a-f]{64})$/;
    let restart = markerPattern.exec(marker.authority_id);
    if (restart && (restart[3] !== String(input.expectedRevision) || restart[4] !== input.expectedManifest)) restart = null;
    const preserveInterrupted = async () => {
      const preserve = async () => {
        const failed = mkdtempSync(path.join(directory,'interrupted-review-'));
        for (const suffix of ['', '-wal', '-shm', '-journal']) {
          const source = authorityPath + suffix;
          const stat = statOrMissing(source);
          if (!stat) continue;
          if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('COMPANION_PRIVATE_STORE_REQUIRED');
          linkSync(source,path.join(failed,`authority.db${suffix}`));
          unlinkSync(source);
        }
      };
      if (personalSharedSchema155) await withLegacyCaptureFence(preserve); else await preserve();
    };
    const existing = await fs.lstat(authorityPath).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (existing && (!existing.isFile() || existing.isSymbolicLink() || await fs.realpath(authorityPath) !== authorityPath))
      throw new Error('COMPANION_PRIVATE_STORE_REQUIRED');
    let oldId:string | null = null;
    if (existing) {
      let old:Database.Database | undefined;
      let interrupted = false;
      try {
        old = openDatabase(authorityPath,{fileMustExist:true});
        const control = old.prepare('SELECT scope,authority_id,migrated,revision FROM protected_memory_control WHERE id=1').get() as
          {scope:string;authority_id:string;migrated:number;revision:number} | undefined;
        const migration = old.prepare('SELECT manifest FROM protected_migration WHERE id=1').get() as {manifest:string} | undefined;
        if (!control || !migration || control.scope !== JSON.stringify([input.ownerId,input.botId]) || control.migrated ||
            (!restart && (control.authority_id !== marker.authority_id || control.revision !== input.expectedRevision || migration.manifest !== input.expectedManifest)))
          throw new Error('COMPANION_MIGRATION_REVIEW_CHANGED');
        if (restart && control.authority_id === marker.authority_id)
          return await runProtectedMemoryRpcInLane(ownerDb,{...input,op:'status'},personalSharedSchema155,drizzleDir,openDatabase);
        oldId = control.authority_id;
        if (restart && createHash('sha256').update(oldId).digest('hex') !== restart[2])
          throw new Error('COMPANION_MIGRATION_REVIEW_CHANGED');
        const checkpoint = old.pragma('wal_checkpoint(TRUNCATE)') as Array<{busy:number}>;
        if (checkpoint.some(row => row.busy !== 0)) throw new Error('COMPANION_MIGRATION_BUSY');
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        const code = (error as {code?:string})?.code;
        const prior = restart && await fs.lstat(path.join(directory,`review-${restart[2]}`,'authority.db')).catch(() => null);
        if (!prior || !(code === 'SQLITE_NOTADB' || code === 'SQLITE_CORRUPT' || /no such table: (protected_memory_control|protected_migration)/.test(message))) throw error;
        interrupted = true;
      } finally { old?.close(); }
      if (interrupted) {
        await preserveInterrupted();
        return await runProtectedMemoryRpcInLane(ownerDb,input,personalSharedSchema155,drizzleDir,openDatabase);
      }
    }
    if (!restart) {
      if (!oldId) throw new Error('COMPANION_AUTHORITY_MISSING');
      const archiveKey = createHash('sha256').update(oldId).digest('hex');
      const nextId = `restart:${randomUUID()}:${archiveKey}:${input.expectedRevision}:${input.expectedManifest}`;
      let attached: AttachedPersonalMarkers | undefined;
      let restartAttached = false;
      try {
        if (personalSharedSchema155) attached = sidecar.attach(ownerDb);
        ownerDb.prepare('ATTACH DATABASE ? AS protected_restart').run(authorityPath);
        restartAttached = true;
        ownerDb.transaction(() => {
          assertCurrent();
          const now = lstatSync(authorityPath);
          if (!existing || now.dev !== existing.dev || now.ino !== existing.ino || !now.isFile() || now.isSymbolicLink())
            throw new Error('COMPANION_AUTHORITY_CHANGED');
          const staged = ownerDb.prepare(`SELECT c.scope,c.authority_id,c.migrated,c.revision,m.manifest
            FROM protected_restart.protected_memory_control c JOIN protected_restart.protected_migration m ON m.id=c.id WHERE c.id=1`).get() as
            {scope:string;authority_id:string;migrated:number;revision:number;manifest:string} | undefined;
          if (!staged || staged.scope !== JSON.stringify([input.ownerId,input.botId]) || staged.authority_id !== oldId ||
              staged.migrated !== 0 || staged.revision !== input.expectedRevision || staged.manifest !== input.expectedManifest)
            throw new Error('COMPANION_MIGRATION_REVIEW_CHANGED');
          if (personalSharedSchema155) {
            attached!.compareAndSwap({authorityId:marker!.authority_id,revision:marker!.revision},
              {state:'migrating',authorityId:nextId,updatedAt:Date.now()});
          } else {
            const changed = ownerDb.prepare("UPDATE protected_memory_markers SET authority_id=?,revision=revision+1,updated_at=? WHERE bot_id=? AND state='migrating' AND authority_id=? AND revision=?")
              .run(nextId,Date.now(),input.botId,marker!.authority_id,marker!.revision);
            if (changed.changes !== 1) throw new Error('COMPANION_MIGRATION_REVIEW_CHANGED');
          }
          assertCurrent();
        }).immediate();
      } finally {
        try { if (restartAttached) ownerDb.exec('DETACH DATABASE protected_restart'); }
        finally { attached?.close(); }
      }
      restart = markerPattern.exec(nextId)!;
    }
    const archiveDir = path.join(directory,`review-${restart[2]}`);
    const archive = async () => {
      try { mkdirSync(archiveDir,{mode:0o700}); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      const archiveStat = lstatSync(archiveDir);
      if (!archiveStat.isDirectory() || archiveStat.isSymbolicLink() || realpathSync(archiveDir) !== archiveDir ||
          (process.platform !== 'win32' && (archiveStat.mode & 0o077) !== 0)) throw new Error('COMPANION_PRIVATE_STORE_REQUIRED');
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        const source = authorityPath + suffix;
        const target = path.join(archiveDir,`authority.db${suffix}`);
        const stat = statOrMissing(source);
        if (!stat) continue;
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('COMPANION_PRIVATE_STORE_REQUIRED');
        try { linkSync(source,target); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          const archived = lstatSync(target);
          if (archived.dev !== stat.dev || archived.ino !== stat.ino) throw new Error('COMPANION_MIGRATION_ARCHIVE_EXISTS');
        }
        unlinkSync(source);
      }
      if (!statOrMissing(path.join(archiveDir,'authority.db')))
        throw new Error('COMPANION_MIGRATION_ARCHIVE_MISSING');
      assertCurrent();
    };
    if (personalSharedSchema155) await withLegacyCaptureFence(archive); else await archive();
    try {
      return await runProtectedMemoryRpcInLane(ownerDb,{...input,op:'stage'},personalSharedSchema155,drizzleDir,openDatabase);
    } catch (error) {
      const partial = await fs.lstat(authorityPath).catch(cause => {
        if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw cause;
      });
      if (partial) {
        if (!partial.isFile() || partial.isSymbolicLink()) throw new Error('COMPANION_PRIVATE_STORE_REQUIRED');
        await preserveInterrupted();
      }
      throw error;
    }
  }
  if (marker.state === 'retired') throw new Error('COMPANION_AUTHORITY_RETIRED');
  if (input.op === 'stage' && marker.state !== 'migrating') throw new Error('COMPANION_MIGRATION_ALREADY_STAGED');
  if (!['status','stagedStatus','stage','confirm','resolve','reviewLedger'].includes(input.op) && marker.state !== 'protected')
    throw new Error('COMPANION_MIGRATION_NOT_CONFIRMED');
  const nightlyIndependent = input.nightlyIndependent === true;
  if (nightlyIndependent && (!personalSharedSchema155 || input.privateSelectionGeneration ||
      !['nightlySet','scanPage','commit','nightlyReserve','nightlyClaim','nightlyVerify'].includes(input.op)))
    throw new Error('NIGHTLY_REQUEST_INVALID');
  if (nightlyIndependent && input.op !== 'nightlySet' &&
      (typeof input.nightlyGeneration !== 'string' || !input.nightlyGeneration))
    throw new Error('NIGHTLY_AUTHORIZATION_CHANGED');
  const needsPrivateSelection = personalSharedSchema155 && !nightlyIndependent &&
    (('selectionGeneration' in input) || (input.op === 'setSelection' && input.active));
  if (needsPrivateSelection && (typeof input.privateSelectionGeneration !== 'string' || !input.privateSelectionGeneration))
    throw new Error('COMPANION_SELECTION_REQUIRED');
  const privateSelection = needsPrivateSelection ? createPersonalLegacySelectionStore({
    ownerRoot,ownerId:input.ownerId,allowCompanionState:true,assertCurrent,
    openDatabase,
  }) : undefined;
  const verifyPrivateSelection = privateSelection ? () => {
    if (privateSelection.assertActive(input.botId,input.canonicalSessionId) !== input.privateSelectionGeneration)
      throw new Error('COMPANION_SELECTION_CHANGED');
  } : undefined;
  const verifyNightly = nightlyIndependent && input.op !== 'nightlySet' ? (db:Database.Database) => {
    const row = db.prepare('SELECT scope,generation,enabled FROM protected_nightly_authorization WHERE id=1').get() as
      {scope:string;generation:string;enabled:number} | undefined;
    if (!row || row.scope !== JSON.stringify([input.ownerId,input.botId]) || row.enabled !== 1 ||
        row.generation !== input.nightlyGeneration) throw new Error('NIGHTLY_AUTHORIZATION_CHANGED');
  } : undefined;
  const host = createProtectedMemoryHost({
    resolve:async botId => {
      if (botId !== input.botId) throw new Error('COMPANION_SCOPE_MISMATCH');
      assertCurrent();
      return {ownerId:input.ownerId,ownerEpoch:input.ownerEpoch,clientEpoch:input.clientEpoch,botId,ownerRoot,ownerDatabasePath:databasePath,
        canonicalSessionId:input.canonicalSessionId,authorityId:marker!.authority_id,legacyDatabasePaths:databases,legacyDirectories:roots,assertCurrent,bindMarker,
        verifySchema:schemaSnapshot ? connection => assertPersonalSchemaSnapshot(connection,schemaSnapshot,'canonical_owner') : undefined,
        verifySelection:verifyPrivateSelection,
        verifyNightly,
        withLegacyCaptureFence:personalSharedSchema155 ? withLegacyCaptureFence : undefined};
    },
    openDatabase,
    logger:createConsoleLogger('protected-memory-worker'),
  });
  const nightlyOpen = async () => { await host.nightlyAuthorization(input.botId); return host.openUser(input.botId); };
  const archivePattern = /^(?:review-[a-f0-9]{64}|interrupted-review-[A-Za-z0-9]{6})$/;
  const privateDir = path.join(ownerRoot,'bots',input.botId,'private-memory');
  const assertArchiveOwner = () => {
    assertCurrent();
    const current = readMarker();
    if (!current || current.state !== 'protected' || current.authority_id !== marker!.authority_id)
      throw new Error('COMPANION_AUTHORITY_MARKER_CHANGED');
  };
  const listArchives = async () => {
    assertCurrent();
    const entries = await fs.readdir(privateDir,{withFileTypes:true});
    const result:Array<{id:string;kind:'review'|'interrupted'}> = [];
    for (const entry of entries) {
      if (!archivePattern.test(entry.name)) continue;
      if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('COMPANION_STAGING_ARCHIVE_INVALID');
      result.push({id:entry.name,kind:entry.name.startsWith('review-') ? 'review' : 'interrupted'});
    }
    assertCurrent();
    return result;
  };
  const requireClearedArchives = async () => {
    if ((await listArchives()).length)
      throw Object.assign(new Error('Review or explicitly discard retained temporary staging before changing or forgetting memories'),{code:'COMPANION_STAGING_REVIEW_REQUIRED'});
  };
  try {
    switch (input.op) {
      case 'stagingArchives': {
        await host.openUser(input.botId);
        return await listArchives();
      }
      case 'discardStagingArchive': {
        await host.openUser(input.botId);
        if (typeof input.archiveId !== 'string' || !archivePattern.test(input.archiveId)) throw new Error('COMPANION_REQUEST_INVALID');
        const matches = await listArchives();
        if (!matches.some(item => item.id === input.archiveId)) throw new Error('COMPANION_STAGING_ARCHIVE_MISSING');
        const archiveDir = path.join(privateDir,input.archiveId);
        const directoryStat = await fs.lstat(archiveDir);
        if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || await fs.realpath(archiveDir) !== archiveDir)
          throw new Error('COMPANION_STAGING_ARCHIVE_INVALID');
        const entries = await fs.readdir(archiveDir,{withFileTypes:true});
        for (const entry of entries) {
          if (!/^authority\.db(?:-wal|-shm|-journal)?$/.test(entry.name) || !entry.isFile() || entry.isSymbolicLink())
            throw new Error('COMPANION_STAGING_ARCHIVE_INVALID');
        }
        const remove = async () => {
          for (const entry of entries) {
            assertArchiveOwner();
            const current = lstatSync(archiveDir);
            if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== directoryStat.dev || current.ino !== directoryStat.ino ||
                realpathSync(archiveDir) !== archiveDir) throw new Error('COMPANION_STAGING_ARCHIVE_INVALID');
            unlinkSync(path.join(archiveDir,entry.name));
          }
          assertArchiveOwner();
          rmdirSync(archiveDir);
        };
        if (personalSharedSchema155) await withLegacyCaptureFence(remove); else await remove();
        return null;
      }
      case 'stagedStatus': {
        const status = await host.stagedStatus(input.botId);
        if (status.state === 'not-staged') throw new Error('COMPANION_AUTHORITY_MISSING');
        return projectProtectedMemoryReview(status);
      }
      case 'status': {
        const status = await host.status(input.botId);
        if (status.state === 'not-staged') throw new Error('COMPANION_AUTHORITY_MISSING');
        return projectProtectedMemoryReview(status);
      }
      case 'stage': return projectProtectedMemoryReview(await host.stage(input.botId));
      case 'confirm': {
        const current = await host.status(input.botId);
        if (current.state === 'not-staged') throw new Error('COMPANION_AUTHORITY_MISSING');
        const status = current.state === 'ready' ? current : await host.confirm(input.botId,input.manifest);
        if (status.manifest !== input.manifest || status.conflicts.length || status.ledgers.some(ledger => ledger.state === 'pending')) throw new Error('COMPANION_MIGRATION_REVIEW_REQUIRED');
        if (personalSharedSchema155) {
          const attached = sidecar.attach(ownerDb);
          try {
            ownerDb.transaction(() => {
              assertCurrent();
              if (marker!.state === 'migrating') attached.compareAndSwap({authorityId:marker!.authority_id,revision:marker!.revision},
                {state:'protected',authorityId:marker!.authority_id,updatedAt:Date.now()});
              else if (marker!.state !== 'protected') throw new Error('COMPANION_MARKER_CHANGED');
              assertCurrent();
            }).immediate();
          } finally { attached.close(); }
        } else {
          ownerDb.transaction(() => {
            assertCurrent();
            const result = ownerDb.prepare("UPDATE protected_memory_markers SET state='protected',revision=revision+1,updated_at=? WHERE bot_id=? AND authority_id=? AND state='migrating' AND revision=?")
              .run(Date.now(),input.botId,marker!.authority_id,marker!.revision);
            if (!result.changes) {
              const existing = ownerDb.prepare("SELECT 1 FROM protected_memory_markers WHERE bot_id=? AND authority_id=? AND state='protected' AND revision=?")
                .get(input.botId,marker!.authority_id,marker!.revision);
              if (!existing || marker!.state !== 'protected') throw new Error('COMPANION_MARKER_CHANGED');
            }
            assertCurrent();
          }).immediate();
        }
        return projectProtectedMemoryReview(status);
      }
      case 'resolve': {
        if (marker.state === 'protected' && input.decision === 'import') await requireClearedArchives();
        return projectProtectedMemoryReview(await host.resolveConflict(input.botId,input));
      }
      case 'reviewLedger': return projectProtectedMemoryReview(await host.reviewLedger(input.botId,input));
      case 'selection': return await host.selection(input.botId);
      case 'setSelection': return await host.setSelection(input.botId,input.expectedGeneration,input.active);
      case 'userVisibleSnapshot': return (await host.openUser(input.botId)).protectedVisibleSnapshot();
      case 'userRead': return await (await host.openUser(input.botId)).read(input.filename);
      case 'userSearch': return await (await host.openUser(input.botId)).search(input.query,input.options);
      case 'userWrite': {
        if (input.opts.mode && input.opts.mode !== 'create') await requireClearedArchives();
        return await (await host.openUser(input.botId)).write(input.opts);
      }
      case 'userUpdate': {
        await requireClearedArchives();
        return await (await host.openUser(input.botId)).update(input.filename,input.expectedUpdatedAt,input.changes);
      }
      case 'userDelete': {
        if (typeof input.expectedUpdatedAt !== 'string' || !input.expectedUpdatedAt) throw new Error('COMPANION_REQUEST_INVALID');
        await requireClearedArchives();
        return await (await host.openUser(input.botId)).delete(input.filename,input.expectedUpdatedAt);
      }
      case 'userArchived': return (await host.openUser(input.botId)).protectedArchived();
      case 'userRestoreArchive': {
        await requireClearedArchives();
        return (await host.openUser(input.botId)).restoreProtectedArchive(input.filename,input.expectedRevision,input.operationId);
      }
      case 'visibleSnapshot': return (await host.open(input.botId,input.selectionGeneration)).protectedVisibleSnapshot();
      case 'snapshot': return (await host.open(input.botId,input.selectionGeneration)).protectedSnapshot();
      case 'read': return await (await host.open(input.botId,input.selectionGeneration)).read(input.filename);
      case 'update': {
        await requireClearedArchives();
        return await (await host.open(input.botId,input.selectionGeneration)).update(input.filename,input.expectedUpdatedAt,input.changes);
      }
      case 'delete': {
        if (typeof input.expectedUpdatedAt !== 'string' || !input.expectedUpdatedAt) throw new Error('COMPANION_REQUEST_INVALID');
        await requireClearedArchives();
        return await (await host.open(input.botId,input.selectionGeneration)).delete(input.filename,input.expectedUpdatedAt);
      }
      case 'search': return await (await host.open(input.botId,input.selectionGeneration)).search(input.query,input.options);
      case 'scanPage': return (await (nightlyIndependent ? nightlyOpen() : host.open(input.botId,input.selectionGeneration))).protectedScanPage(input.maxBytes);
      case 'archived': return (await host.open(input.botId,input.selectionGeneration)).protectedArchived();
      case 'restoreArchive': {
        await requireClearedArchives();
        return (await host.open(input.botId,input.selectionGeneration)).restoreProtectedArchive(input.filename,input.expectedRevision,input.operationId);
      }
      case 'commit': return (await (nightlyIndependent ? nightlyOpen() : host.open(input.botId,input.selectionGeneration))).commitProtectedBatch(input.batch);
      case 'userCommit': {
        if (input.mutations.some(mutation => mutation.action === 'delete' || mutation.action === 'put')) await requireClearedArchives();
        const facade = await host.open(input.botId,input.selectionGeneration);
        return facade.commitProtectedUserBatch({expectedRevision:input.expectedRevision,jobId:input.jobId,mutations:input.mutations});
      }
      case 'factPrepare': return (await host.open(input.botId,input.selectionGeneration)).prepareFact(input.source,input.route);
      case 'factFinish': (await host.open(input.botId,input.selectionGeneration)).finishFact(input); return null;
      case 'factClaim': return (await host.open(input.botId,input.selectionGeneration)).claimFact(input.route);
      case 'factComplete': {
        await requireClearedArchives();
        (await host.open(input.botId,input.selectionGeneration)).completeFact(input);
        return null;
      }
      case 'factFail': (await host.open(input.botId,input.selectionGeneration)).failFact(input.jobId,input.reason); return null;
      case 'nightlySet': return (await (nightlyIndependent ? host.nightlyAuthorization(input.botId) : host.authorization(input.botId,input.selectionGeneration))).set(input.expectedRevision,input.configuration);
      case 'nightlyReserve': return (await (nightlyIndependent ? host.nightlyAuthorization(input.botId) : host.authorization(input.botId,input.selectionGeneration))).reserve(input.jobId);
      case 'nightlyClaim': (await (nightlyIndependent ? host.nightlyAuthorization(input.botId) : host.authorization(input.botId,input.selectionGeneration))).claim(input.ticket); return null;
      case 'nightlyVerify': {
        (await (nightlyIndependent ? host.nightlyAuthorization(input.botId) : host.authorization(input.botId,input.selectionGeneration))).verify(input.ticket);
        return null;
      }
      default: throw new Error('COMPANION_REQUEST_INVALID');
    }
  } finally { try { host.dispose(); } finally { privateSelection?.close(); } }
}
