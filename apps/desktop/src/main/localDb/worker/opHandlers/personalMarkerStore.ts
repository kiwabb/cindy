import type Database from 'better-sqlite3';
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { ownerScopedPath } from '../../../dataOwnerPath.js';

export type PersonalMarkerState = 'migrating' | 'protected' | 'retired';
export interface PersonalMarker {
  state: PersonalMarkerState;
  authorityId: string;
  revision: number;
  createdAt: number;
  updatedAt: number;
}
export type PersonalMarkerRead = { kind: 'store-missing' } | { kind: 'marker-missing' } | { kind: 'marker'; marker: PersonalMarker };
export type PersonalMarkerFailure = 'inconsistent' | 'corrupt' | 'unavailable' | 'replaced' | 'conflict';
export class PersonalMarkerError extends Error {
  constructor(public readonly kind: PersonalMarkerFailure, options?: { cause?: unknown }) {
    super(`PERSONAL_MARKER_${kind.toUpperCase()}`, options);
    this.name = 'PersonalMarkerError';
  }
}
/** All fields are supplied by the host's authenticated owner/session resolver, never the renderer. */
export interface PersonalMarkerScope { ownerId: string; botId: string; assertCurrent(): void }
export interface AttachedPersonalMarkers {
  read(): PersonalMarkerRead;
  initialize(marker: PersonalMarker): PersonalMarker;
  compareAndSwap(expected: Pick<PersonalMarker, 'revision' | 'authorityId'>,
    next: Pick<PersonalMarker, 'state' | 'authorityId' | 'updatedAt'>): PersonalMarker;
  assertCurrent(): void;
  close(): void;
}
export interface PersonalMarkerStore {
  read(): PersonalMarkerRead;
  ensureStore(): void;
  initialize(marker: PersonalMarker): PersonalMarker;
  compareAndSwap(expected: Pick<PersonalMarker, 'revision' | 'authorityId'>,
    next: Pick<PersonalMarker, 'state' | 'authorityId' | 'updatedAt'>): PersonalMarker;
  assertCurrent(): void;
  attach(db: Database.Database): AttachedPersonalMarkers;
  close(): void;
}
export interface PersonalMarkerStoreOptions {
  /** Trusted, canonical process configuration; never a renderer-provided path. */
  userDataDir: string;
  scope: PersonalMarkerScope;
  openDatabase(filename: string, options: { fileMustExist: true; timeout: number }): Database.Database;
}

const schema = `
  CREATE TABLE marker_store (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, owner_id TEXT NOT NULL);
  CREATE TABLE markers (bot_id TEXT PRIMARY KEY NOT NULL, state TEXT NOT NULL CHECK(state IN ('migrating','protected','retired')),
    authority_id TEXT NOT NULL CHECK(length(authority_id)>0), revision INTEGER NOT NULL CHECK(revision>=0),
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
`;
function fail(error: unknown): never {
  if (error instanceof PersonalMarkerError) throw error;
  const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : '';
  if (/^SQLITE_(CORRUPT|NOTADB|FORMAT)/.test(code)) throw new PersonalMarkerError('corrupt', { cause: error });
  if (code === 'SQLITE_ERROR' || code.startsWith('SQLITE_SCHEMA') || code.startsWith('SQLITE_CONSTRAINT'))
    throw new PersonalMarkerError('inconsistent', { cause: error });
  throw new PersonalMarkerError('unavailable', { cause: error });
}
function assertMarker(marker: PersonalMarker): void {
  if (!marker || !['migrating', 'protected', 'retired'].includes(marker.state) || typeof marker.authorityId !== 'string' || !marker.authorityId ||
      !Number.isSafeInteger(marker.revision) || marker.revision < 0 || !Number.isSafeInteger(marker.createdAt) || marker.createdAt < 0 ||
      !Number.isSafeInteger(marker.updatedAt) || marker.updatedAt < marker.createdAt) throw new PersonalMarkerError('inconsistent');
}

/**
 * This store supplies local evidence, not an unprotected verdict. The caller must jointly
 * inspect published 0157 markers and authority files, failing closed on disagreement or
 * an orphan. Only their joint absence may use the existing 0157 orphan-check policy.
 * Keep the store and any attachment open throughout the operation and close attachments
 * before the store. No transaction here promises atomicity with another SQLite database.
 */
export function createPersonalMarkerStore({ userDataDir, scope, openDatabase }: PersonalMarkerStoreOptions): PersonalMarkerStore {
  if (!path.isAbsolute(userDataDir) || !scope.ownerId || !scope.botId) throw new PersonalMarkerError('inconsistent');
  const directory = ownerScopedPath(userDataDir, scope.ownerId, 'personal-marker');
  const filename = path.join(directory, 'markers.db');
  let db: Database.Database | undefined;
  let identity: { dev: number; ino: number } | undefined;
  let closed = false;
  const attachments = new Set<AttachedPersonalMarkers>();
  function current() {
    scope.assertCurrent();
    if (closed) throw new PersonalMarkerError('unavailable');
  }
  function guard() {
    current();
    if (!identity || !db?.open) throw new PersonalMarkerError('unavailable');
    try {
      const stat = lstatSync(filename);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.dev !== identity.dev || stat.ino !== identity.ino ||
          realpathSync(filename) !== filename) throw new PersonalMarkerError('replaced');
    } catch (error) {
      if (error instanceof PersonalMarkerError) throw error;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new PersonalMarkerError('replaced', { cause: error });
      fail(error);
    }
    current();
  }
  function connect(): boolean {
    current();
    if (db) { guard(); return true; }
    try {
      let stat;
      try { stat = lstatSync(filename); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || realpathSync(filename) !== filename)
        throw new PersonalMarkerError('inconsistent');
      identity = { dev: stat.dev, ino: stat.ino };
      db = openDatabase(filename, { fileMustExist: true, timeout: 5000 });
      guard();
      const check = db.pragma('quick_check') as Array<{ quick_check: string }>;
      if (check.length !== 1 || check[0].quick_check !== 'ok') throw new PersonalMarkerError('corrupt');
      return true;
    } catch (error) {
      if (db) { db.close(); db = undefined; }
      identity = undefined;
      fail(error);
    }
  }
  function validateStore(connection: Database.Database, prefix: 'main' | 'personal_marker') {
    const row = connection.prepare(`SELECT version, owner_id AS ownerId FROM ${prefix}.marker_store WHERE id=1`).get() as
      { version: unknown; ownerId: unknown } | undefined;
    if (!row || row.version !== 1 || row.ownerId !== scope.ownerId) throw new PersonalMarkerError('inconsistent');
  }
  function readRow(connection: Database.Database, prefix: 'main' | 'personal_marker'): PersonalMarkerRead {
    const marker = connection.prepare(`SELECT state, authority_id AS authorityId, revision, created_at AS createdAt, updated_at AS updatedAt
      FROM ${prefix}.markers WHERE bot_id=?`).get(scope.botId) as PersonalMarker | undefined;
    if (!marker) return { kind: 'marker-missing' };
    assertMarker(marker);
    return { kind: 'marker', marker };
  }
  function operation<T>(fn: () => T): T {
    try { guard(); const result = fn(); guard(); return result; } catch (error) { fail(error); }
  }
  function initializeRow(connection: Database.Database, prefix: 'main' | 'personal_marker', marker: PersonalMarker): PersonalMarker {
    assertMarker(marker);
    if (readRow(connection, prefix).kind !== 'marker-missing') throw new PersonalMarkerError('conflict');
    connection.prepare(`INSERT INTO ${prefix}.markers VALUES(?,?,?,?,?,?)`)
      .run(scope.botId, marker.state, marker.authorityId, marker.revision, marker.createdAt, marker.updatedAt);
    return marker;
  }
  function updateRow(connection: Database.Database, prefix: 'main' | 'personal_marker',
    expected: Pick<PersonalMarker, 'revision' | 'authorityId'>,
    next: Pick<PersonalMarker, 'state' | 'authorityId' | 'updatedAt'>): PersonalMarker {
    if (!Number.isSafeInteger(expected.revision) || expected.revision < 0 || expected.revision >= Number.MAX_SAFE_INTEGER ||
        typeof expected.authorityId !== 'string' || !expected.authorityId) throw new PersonalMarkerError('inconsistent');
    const prior = readRow(connection, prefix);
    if (prior.kind !== 'marker' || prior.marker.revision !== expected.revision || prior.marker.authorityId !== expected.authorityId)
      throw new PersonalMarkerError('conflict');
    if ((prior.marker.state === 'retired' && (next.state !== 'retired' || next.authorityId !== prior.marker.authorityId)) ||
        (prior.marker.state === 'protected' && next.state === 'migrating')) throw new PersonalMarkerError('inconsistent');
    const marker = { ...prior.marker, ...next, revision: expected.revision + 1 };
    assertMarker(marker);
    const result = connection.prepare(`UPDATE ${prefix}.markers SET state=?, authority_id=?, revision=?, updated_at=?
      WHERE bot_id=? AND revision=? AND authority_id=?`).run(marker.state, marker.authorityId, marker.revision, marker.updatedAt,
        scope.botId, expected.revision, expected.authorityId);
    if (result.changes !== 1) throw new PersonalMarkerError('conflict');
    return marker;
  }
  function ensureStore(): void {
    try {
      let created = false;
      let createdIdentity: { dev: number; ino: number } | undefined;
      current();
      if (!db) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        if (realpathSync(directory) !== directory) throw new PersonalMarkerError('inconsistent');
        try {
          const fd = openSync(filename, 'wx', 0o600);
          try { createdIdentity = fstatSync(fd); created = true; } finally { closeSync(fd); }
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      }
      if (!connect()) throw new PersonalMarkerError('replaced');
      if (createdIdentity && (identity!.dev !== createdIdentity.dev || identity!.ino !== createdIdentity.ino))
        throw new PersonalMarkerError('replaced');
      operation(() => db!.transaction(() => {
        guard();
        if (created) {
          db!.exec(schema);
          db!.prepare('INSERT INTO marker_store VALUES(1,1,?)').run(scope.ownerId);
        } else validateStore(db!, 'main');
        guard();
      }).immediate());
    } catch (error) { fail(error); }
  }
  return {
    read() {
      try {
        if (!connect()) { current(); return { kind: 'store-missing' }; }
        return operation(() => { validateStore(db!, 'main'); return readRow(db!, 'main'); });
      } catch (error) { fail(error); }
    },
    ensureStore,
    initialize(marker) {
      assertMarker(marker);
      ensureStore();
      return operation(() => db!.transaction(() => {
        guard(); validateStore(db!, 'main');
        const result = initializeRow(db!, 'main', marker);
        guard(); return result;
      }).immediate());
    },
    compareAndSwap(expected, next) {
      try {
        if (!connect()) throw new PersonalMarkerError('conflict');
        return operation(() => db!.transaction(() => {
          guard(); validateStore(db!, 'main');
          const result = updateRow(db!, 'main', expected, next);
          guard(); return result;
        }).immediate());
      } catch (error) { fail(error); }
    },
    assertCurrent: guard,
    attach(connection) {
      try {
        if (!connect()) throw new PersonalMarkerError('inconsistent');
        guard(); validateStore(db!, 'main');
        connection.prepare('ATTACH DATABASE ? AS personal_marker').run(filename);
        let attached = true;
        const handle: AttachedPersonalMarkers = {
          assertCurrent() {
            guard();
            if (!attached || !connection.open) throw new PersonalMarkerError('unavailable');
            const databases = connection.pragma('database_list') as Array<{name:string;file:string}>;
            if (databases.find(item => item.name === 'personal_marker')?.file !== filename) throw new PersonalMarkerError('replaced');
            validateStore(connection, 'personal_marker');
            guard();
          },
          read() {
            try { handle.assertCurrent(); const result = readRow(connection, 'personal_marker'); handle.assertCurrent(); return result; }
            catch (error) { fail(error); }
          },
          initialize(marker) {
            try {
              if (!connection.inTransaction) throw new PersonalMarkerError('inconsistent');
              handle.assertCurrent();
              const result = initializeRow(connection, 'personal_marker', marker);
              handle.assertCurrent(); return result;
            } catch (error) { fail(error); }
          },
          compareAndSwap(expected, next) {
            try {
              if (!connection.inTransaction) throw new PersonalMarkerError('inconsistent');
              handle.assertCurrent();
              const result = updateRow(connection, 'personal_marker', expected, next);
              handle.assertCurrent(); return result;
            } catch (error) { fail(error); }
          },
          close() {
            if (!attached) return;
            if (connection.open) connection.exec('DETACH DATABASE personal_marker');
            attached = false;
            attachments.delete(handle);
          },
        };
        try { handle.assertCurrent(); }
        catch (error) { handle.close(); throw error; }
        attachments.add(handle);
        return handle;
      } catch (error) { fail(error); }
    },
    close() {
      if (closed) return;
      if (attachments.size) throw new PersonalMarkerError('unavailable');
      if (db) db.close();
      db = undefined; identity = undefined; closed = true;
    },
  };
}
