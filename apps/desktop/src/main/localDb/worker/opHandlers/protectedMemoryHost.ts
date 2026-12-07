import { promises as fs, lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import {
  buildBotMemoryScopeKey, ProtectedMemoryFacade, ProtectedMemoryMigration,
  getProtectedSelection, setProtectedSelection, stageProtectedMemoryMigration, type ProtectedMigrationStatus, type ProtectedSelection, type Logger,
} from '@cindy/maker-core';
import { assertNightlyTicket, createNightlyMemoryAuthorization, initializeNightlyMemoryAuthorization, type NightlyMemoryTicket } from '../../../companion-state/nightlyMemoryAuthorization.js';

/** Supplied only by a host resolver that has checked owner, bot and canonical-session identity. */
export interface ProtectedMemoryOwner {
  ownerId: string;
  ownerEpoch: string;
  clientEpoch: number;
  botId: string;
  ownerRoot: string;
  ownerDatabasePath: string;
  canonicalSessionId: string;
  authorityId: string;
  bindMarker?(db: Database.Database): { read(): {state:string; authority_id:string} | undefined; close(): void };
  verifySchema?(db: Database.Database): void;
  verifySelection?(): void;
  verifyNightly?(db: Database.Database): void;
  withLegacyCaptureFence?<T>(work: () => Promise<T>): Promise<T>;
  legacyDatabasePaths: readonly string[];
  legacyDirectories: readonly string[];
  assertCurrent(): void;
}
export interface ProtectedMemoryHostDeps {
  resolve(botId: string): Promise<ProtectedMemoryOwner>;
  openDatabase(filename: string, options: { readonly: boolean; fileMustExist: boolean }): Database.Database;
  logger: Logger;
}
export type ProtectedHostStatus = { state: 'not-staged' } | ProtectedMigrationStatus;
interface Opened {
  owner: ProtectedMemoryOwner;
  legacy: Database.Database;
  additionalLegacy: Array<{root:string;db:Database.Database}>;
  migration: ProtectedMemoryMigration;
  markerBinding?: { read(): {state:string; authority_id:string} | undefined; close(): void };
  guard(): void;
  facade?: ProtectedMemoryFacade<NightlyMemoryTicket>;
  facadeGeneration?: string;
}

/** Explicit migration entry point. Merely reading status never creates or stages a store. */
export function createProtectedMemoryHost(deps: ProtectedMemoryHostDeps) {
  const opened = new Map<string, Opened>();
  const pending = new Map<string, Promise<Opened>>();
  function storage(owner: ProtectedMemoryOwner): {directory:string;database:string} {
    if (!owner.ownerId || !owner.botId || path.basename(owner.botId) !== owner.botId || !path.isAbsolute(owner.ownerRoot))
      throw new Error('COMPANION_PRIVATE_STORE_REQUIRED');
    const directory = path.join(owner.ownerRoot,'bots',owner.botId,'private-memory');
    return {directory,database:path.join(directory,'authority.db')};
  }
  async function ownerFor(botId:string): Promise<ProtectedMemoryOwner> {
    const owner = await deps.resolve(botId);
    owner.assertCurrent();
    if (owner.botId !== botId || !owner.canonicalSessionId || !owner.legacyDirectories.length) throw new Error('COMPANION_PRIVATE_STORE_REQUIRED');
    if (await fs.realpath(owner.ownerRoot) !== owner.ownerRoot) throw new Error('COMPANION_PRIVATE_STORE_REQUIRED');
    owner.assertCurrent();
    return owner;
  }
  async function attach(owner:ProtectedMemoryOwner, create:boolean): Promise<Opened> {
    owner.assertCurrent();
    const key = JSON.stringify([owner.ownerId,owner.botId]);
    const cached = opened.get(key);
    if (cached) {
      cached.guard(); owner.assertCurrent();
      if (cached.owner.canonicalSessionId !== owner.canonicalSessionId || cached.owner.ownerDatabasePath !== owner.ownerDatabasePath ||
          cached.owner.ownerEpoch !== owner.ownerEpoch || cached.owner.clientEpoch !== owner.clientEpoch)
        throw new Error('COMPANION_CANONICAL_CHANGED');
      return cached;
    }
    const inFlight = pending.get(key);
    if (inFlight) return inFlight;
    const task = (async () => {
      const location = storage(owner);
      if (create) await fs.mkdir(location.directory,{recursive:true,mode:0o700});
      if (await fs.realpath(location.directory) !== location.directory) throw new Error('COMPANION_PRIVATE_STORE_REQUIRED');
      const folder = await fs.stat(location.directory);
      if (!folder.isDirectory() || (process.platform !== 'win32' && (folder.mode & 0o077) !== 0))
        throw new Error('COMPANION_PRIVATE_STORE_PERMISSIONS');
      for (const name of await fs.readdir(location.directory)) {
        if (/^authority\.db\.\d+\.[0-9a-f]{16}\.capture(?:-wal|-shm|-journal)?$/.test(name)) {
          try { await fs.unlink(path.join(location.directory,name)); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        }
      }
      owner.assertCurrent();
      for (const legacyPath of owner.legacyDatabasePaths) {
        const legacyStat = await fs.lstat(legacyPath);
        if (!legacyStat.isFile() || legacyStat.isSymbolicLink() || legacyStat.nlink !== 1 ||
            await fs.realpath(legacyPath) !== legacyPath)
          throw new Error('COMPANION_PRIVATE_STORE_REQUIRED');
      }
      const ownerStat = await fs.lstat(owner.ownerDatabasePath);
      if (!ownerStat.isFile() || ownerStat.isSymbolicLink() || ownerStat.nlink !== 1 ||
          await fs.realpath(owner.ownerDatabasePath) !== owner.ownerDatabasePath)
        throw new Error('COMPANION_PRIVATE_STORE_REQUIRED');
      const legacy = owner.legacyDatabasePaths[0]
        ? deps.openDatabase(owner.legacyDatabasePaths[0],{readonly:true,fileMustExist:true})
        : deps.openDatabase(':memory:',{readonly:false,fileMustExist:false});
      const additionalLegacy: Array<{root:string;db:Database.Database}> = [];
      let migration:ProtectedMemoryMigration | undefined;
      let authorityDb: Database.Database | undefined;
      let authorityStat: {dev:number;ino:number} | undefined;
      let markerBinding: Opened['markerBinding'];
      const guard = () => {
        owner.assertCurrent();
        const current = lstatSync(owner.ownerDatabasePath);
        if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1 || current.dev !== ownerStat.dev ||
            current.ino !== ownerStat.ino || realpathSync(owner.ownerDatabasePath) !== owner.ownerDatabasePath)
          throw new Error('COMPANION_OWNER_DATABASE_CHANGED');
        if (!authorityDb) return;
        const currentAuthority = lstatSync(location.database);
        if (!authorityStat || !currentAuthority.isFile() || currentAuthority.isSymbolicLink() || currentAuthority.nlink !== 1 ||
            currentAuthority.dev !== authorityStat.dev || currentAuthority.ino !== authorityStat.ino ||
            realpathSync(location.database) !== location.database) throw new Error('COMPANION_AUTHORITY_CHANGED');
        owner.verifySchema?.(authorityDb);
        const canonical = authorityDb.prepare(`SELECT s.id FROM canonical_owner.bot_session_links l
          JOIN canonical_owner.sessions s ON s.id=l.session_id
          JOIN canonical_owner.bot_profiles b ON b.id=l.bot_id
          WHERE l.bot_id=? AND l.role='canonical' AND l.archived_at IS NULL
            AND s.id=? AND s.source='bot' AND s.status='active' AND b.status='active'
            AND b.canonical_session_id=s.id`).get(owner.botId,owner.canonicalSessionId);
        const marker = markerBinding ? markerBinding.read() : authorityDb.prepare('SELECT state,authority_id FROM canonical_owner.protected_memory_markers WHERE bot_id=?').get(owner.botId) as {state:string;authority_id:string} | undefined;
        if (!marker || marker.authority_id !== owner.authorityId || !['migrating','protected'].includes(marker.state))
          throw new Error('COMPANION_AUTHORITY_MARKER_CHANGED');
        owner.verifySelection?.();
        owner.verifyNightly?.(authorityDb);
        if (!canonical) throw new Error('COMPANION_CANONICAL_CHANGED');
        owner.assertCurrent();
      };
      try {
        owner.assertCurrent();
        for (const filename of owner.legacyDatabasePaths.slice(1))
          additionalLegacy.push({root:path.dirname(filename),db:deps.openDatabase(filename,{readonly:true,fileMustExist:true})});
        const legacyRoot = owner.legacyDatabasePaths[0] ? path.dirname(owner.legacyDatabasePaths[0]) : owner.legacyDirectories[0];
        const openSnapshot = (filename:string) => {
          const db = deps.openDatabase(filename,{readonly:false,fileMustExist:true});
          if (filename === location.database) {
            try {
              const stat = lstatSync(location.database);
              if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || realpathSync(location.database) !== location.database)
                throw new Error('COMPANION_AUTHORITY_CHANGED');
              authorityStat = {dev:stat.dev,ino:stat.ino};
              db.prepare('ATTACH DATABASE ? AS canonical_owner').run(owner.ownerDatabasePath);
              markerBinding = owner.bindMarker?.(db);
              authorityDb = db;
            } catch (error) { markerBinding?.close(); db.close(); throw error; }
          }
          return db;
        };
        if (create) {
          migration = await stageProtectedMemoryMigration({legacyDb:legacy,backupPath:location.database,
            openDatabase:openSnapshot,legacyDbRoot:legacyRoot,additionalLegacyDbs:additionalLegacy,
            legacyDirs:owner.legacyDirectories,authorityId:owner.authorityId,scope:{ownerId:owner.ownerId,botId:owner.botId},
            assertAuthorized:guard,withLegacyCaptureFence:owner.withLegacyCaptureFence});
        } else {
          const dbStat = await fs.lstat(location.database);
          if (!dbStat.isFile() || dbStat.isSymbolicLink() || dbStat.nlink !== 1 || await fs.realpath(location.database) !== location.database)
            throw new Error('COMPANION_PRIVATE_STORE_REQUIRED');
          authorityStat = {dev:dbStat.dev,ino:dbStat.ino};
          const db = deps.openDatabase(location.database,{readonly:false,fileMustExist:true});
          try { migration = new ProtectedMemoryMigration(db,location.database,{ownerId:owner.ownerId,botId:owner.botId},guard,legacy,owner.authorityId,legacyRoot,additionalLegacy,openSnapshot,owner.withLegacyCaptureFence); }
          catch (error) { db.close(); throw error; }
        }
        const authorityNow = lstatSync(location.database);
        if (!authorityNow.isFile() || authorityNow.isSymbolicLink() || authorityNow.nlink !== 1 ||
            realpathSync(location.database) !== location.database ||
            (authorityStat && (authorityNow.dev !== authorityStat.dev || authorityNow.ino !== authorityStat.ino)))
          throw new Error('COMPANION_AUTHORITY_CHANGED');
        authorityStat = {dev:authorityNow.dev,ino:authorityNow.ino};
        if (!authorityDb) {
          authorityDb = migration.database();
          authorityDb.prepare('ATTACH DATABASE ? AS canonical_owner').run(owner.ownerDatabasePath);
          markerBinding = owner.bindMarker?.(authorityDb);
        }
        guard();
        const result:Opened = {owner,legacy,additionalLegacy,migration,guard,markerBinding};
        opened.set(key,result);
        return result;
      } catch (error) {
        markerBinding?.close();
        if (migration) migration.close();
        for (const item of additionalLegacy) item.db.close();
        legacy.close();
        throw error;
      }
    })();
    pending.set(key,task);
    try { return await task; } finally { pending.delete(key); }
  }
  async function existing(owner:ProtectedMemoryOwner): Promise<Opened | null> {
    const location = storage(owner);
    try { await fs.lstat(location.database); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    return attach(owner,false);
  }
  return {
    async status(botId:string): Promise<ProtectedHostStatus> {
      const owner = await ownerFor(botId);
      const entry = await existing(owner);
      if (!entry) return {state:'not-staged'};
      return entry.migration.scanLegacyChanges();
    },
    async stagedStatus(botId:string): Promise<ProtectedHostStatus> {
      const owner = await ownerFor(botId);
      const entry = await existing(owner);
      return entry ? entry.migration.status() : {state:'not-staged'};
    },
    async stage(botId:string): Promise<ProtectedMigrationStatus> {
      const owner = await ownerFor(botId);
      if (await existing(owner)) throw new Error('COMPANION_MIGRATION_ALREADY_STAGED');
      return (await attach(owner,true)).migration.status();
    },
    async confirm(botId:string,manifest:string): Promise<ProtectedMigrationStatus> {
      const owner = await ownerFor(botId);
      const entry = await existing(owner);
      if (!entry) throw new Error('COMPANION_MIGRATION_NOT_STAGED');
      await entry.migration.confirm(manifest,initializeNightlyMemoryAuthorization);
      owner.assertCurrent();
      return entry.migration.status();
    },
    async reviewLedger(botId:string,input:Parameters<ProtectedMemoryMigration['reviewLedger']>[0]):Promise<ProtectedMigrationStatus> {
      const owner = await ownerFor(botId);
      const entry = await existing(owner);
      if (!entry) throw new Error('COMPANION_MIGRATION_NOT_STAGED');
      await entry.migration.reviewLedger(input);
      owner.assertCurrent();
      return entry.migration.status();
    },
    async resolveConflict(botId:string,input:Parameters<ProtectedMemoryMigration['resolveConflict']>[0]): Promise<ProtectedMigrationStatus> {
      const owner = await ownerFor(botId);
      const entry = await existing(owner);
      if (!entry) throw new Error('COMPANION_MIGRATION_NOT_STAGED');
      await entry.migration.resolveConflict(input);
      owner.assertCurrent();
      return entry.migration.status();
    },
    async selection(botId:string): Promise<ProtectedSelection> {
      const owner = await ownerFor(botId);
      const entry = await existing(owner);
      if (!entry) throw new Error('COMPANION_MIGRATION_NOT_STAGED');
      return getProtectedSelection(entry.migration.database(),{ownerId:owner.ownerId,botId:owner.botId},entry.guard);
    },
    async setSelection(botId:string,expectedGeneration:string,active:boolean): Promise<ProtectedSelection> {
      const owner = await ownerFor(botId);
      const entry = await existing(owner);
      if (!entry) throw new Error('COMPANION_MIGRATION_NOT_STAGED');
      if (active) {
        const status = await entry.migration.scanLegacyChanges();
        if (status.state !== 'ready' || status.conflicts.length || status.ledgers.some(ledger => ledger.state === 'pending')) throw new Error('COMPANION_MIGRATION_REVIEW_REQUIRED');
      }
      const result = setProtectedSelection(entry.migration.database(),{ownerId:owner.ownerId,botId:owner.botId},entry.guard,expectedGeneration,active,
        {ownerEpoch:owner.ownerEpoch,clientEpoch:owner.clientEpoch,canonicalSessionId:owner.canonicalSessionId});
      entry.facadeGeneration = undefined;
      entry.facade = undefined;
      return result;
    },
    async authorization(botId:string,selectionGeneration:string) {
      const owner = await ownerFor(botId);
      const entry = await existing(owner);
      if (!entry) throw new Error('COMPANION_MIGRATION_NOT_STAGED');
      const status = await entry.migration.scanLegacyChanges();
      if (status.state !== 'ready' || status.conflicts.length || status.ledgers.some(ledger => ledger.state === 'pending')) throw new Error('COMPANION_MIGRATION_REVIEW_REQUIRED');
      owner.assertCurrent();
      const check = () => {
        entry.guard();
        const selection = getProtectedSelection(entry.migration.database(),{ownerId:owner.ownerId,botId:owner.botId},entry.guard);
        if (!selection.active || selection.generation !== selectionGeneration || selection.binding?.ownerEpoch !== owner.ownerEpoch ||
            selection.binding.clientEpoch !== owner.clientEpoch || selection.binding.canonicalSessionId !== owner.canonicalSessionId)
          throw new Error('COMPANION_SELECTION_CHANGED');
      };
      return createNightlyMemoryAuthorization({db:entry.migration.database(),scope:{ownerId:owner.ownerId,botId:owner.botId},assertCurrent:check});
    },
    async nightlyAuthorization(botId:string) {
      const owner = await ownerFor(botId);
      const entry = await existing(owner);
      if (!entry) throw new Error('COMPANION_MIGRATION_NOT_STAGED');
      const status = await entry.migration.scanLegacyChanges();
      if (status.state !== 'ready' || status.conflicts.length || status.ledgers.some(ledger => ledger.state === 'pending'))
        throw new Error('COMPANION_MIGRATION_REVIEW_REQUIRED');
      return createNightlyMemoryAuthorization({db:entry.migration.database(),
        scope:{ownerId:owner.ownerId,botId:owner.botId},assertCurrent:entry.guard});
    },
    async openUser(botId:string): Promise<ProtectedMemoryFacade<NightlyMemoryTicket>> {
      const owner = await ownerFor(botId);
      const entry = await existing(owner);
      if (!entry || entry.migration.status().state !== 'ready') throw new Error('COMPANION_MIGRATION_NOT_CONFIRMED');
      const db = entry.migration.database();
      const guard = () => {
        entry.guard();
        const marker = entry.markerBinding ? entry.markerBinding.read() : db.prepare('SELECT state,authority_id FROM canonical_owner.protected_memory_markers WHERE bot_id=?').get(botId) as {state:string;authority_id:string} | undefined;
        if (!marker || marker.state !== 'protected' || marker.authority_id !== owner.authorityId)
          throw new Error('COMPANION_AUTHORITY_MARKER_CHANGED');
      };
      guard();
      const location = storage(owner);
      return new ProtectedMemoryFacade({storageDir:location.directory,absWorkdir:buildBotMemoryScopeKey(botId),db,logger:deps.logger,scopeCheck:guard},
        {ownerId:owner.ownerId,botId:owner.botId},guard,assertNightlyTicket,null,
        {ownerEpoch:owner.ownerEpoch,clientEpoch:owner.clientEpoch,canonicalSessionId:owner.canonicalSessionId});
    },
    async open(botId:string,selectionGeneration:string): Promise<ProtectedMemoryFacade<NightlyMemoryTicket>> {
      const owner = await ownerFor(botId);
      const entry = await existing(owner);
      if (!entry) throw new Error('COMPANION_MIGRATION_NOT_STAGED');
      const status = await entry.migration.scanLegacyChanges();
      if (status.state !== 'ready' || status.conflicts.length || status.ledgers.some(ledger => ledger.state === 'pending')) throw new Error('COMPANION_MIGRATION_REVIEW_REQUIRED');
      owner.assertCurrent();
      const selection = getProtectedSelection(entry.migration.database(),{ownerId:owner.ownerId,botId:owner.botId},entry.guard);
      if (!selection.active || selection.generation !== selectionGeneration || selection.binding?.ownerEpoch !== owner.ownerEpoch ||
          selection.binding.clientEpoch !== owner.clientEpoch || selection.binding.canonicalSessionId !== owner.canonicalSessionId)
        throw new Error('COMPANION_SELECTION_CHANGED');
      if (entry.facadeGeneration !== selectionGeneration) entry.facade = undefined;
      if (!entry.facade) {
        const location = storage(owner);
        const guard = entry.guard;
        entry.facade = new ProtectedMemoryFacade({storageDir:location.directory,absWorkdir:buildBotMemoryScopeKey(botId),
          db:entry.migration.database(),logger:deps.logger,scopeCheck:guard},
          {ownerId:owner.ownerId,botId:owner.botId},guard,assertNightlyTicket,selectionGeneration,
          {ownerEpoch:owner.ownerEpoch,clientEpoch:owner.clientEpoch,canonicalSessionId:owner.canonicalSessionId});
        entry.facadeGeneration = selectionGeneration;
      }
      owner.assertCurrent();
      return entry.facade;
    },
    dispose(): void {
      for (const entry of opened.values()) { entry.markerBinding?.close(); entry.migration.close(); entry.legacy.close(); for (const item of entry.additionalLegacy) item.db.close(); }
      opened.clear();
    },
  };
}
