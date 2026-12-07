import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { validateFactSelection, type FactRoute } from '@cindy/maker-core';

export interface PersonalLegacySelectionStore {
  bind(botId: string, canonicalSessionId: string, previewRevision: string, route: FactRoute): string;
  assert(botId: string, canonicalSessionId: string, generation: string, route: FactRoute): void;
  assertActive(botId: string, canonicalSessionId: string): string;
  revoke(botId: string, canonicalSessionId: string, previewRevision: string, route: FactRoute, reason: 'route' | 'selection'): void;
  retireBot(botId: string): void;
  close(): void;
}

interface SelectionRow { session_id: string; preview_revision: string; generation: string; route: string; active: number }

/** Private owner-only authorization; callers hold the owner database write fence. */
export function createPersonalLegacySelectionStore(input: {
  ownerRoot: string;
  ownerId: string;
  openDatabase(filename: string, options: Database.Options): Database.Database;
  allowCompanionState?: boolean;
  assertCurrent(): void;
}): PersonalLegacySelectionStore {
  const dir = path.join(input.ownerRoot, 'personal-memory-selection');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const folder = lstatSync(dir);
  if (!folder.isDirectory() || folder.isSymbolicLink() || realpathSync(dir) !== dir ||
      (process.platform !== 'win32' && (folder.mode & 0o077) !== 0)) throw Error('COMPANION_PRIVATE_STORE_REQUIRED');
  const filename = path.join(dir, 'selection.db');
  let fresh = false;
  try { const fd = openSync(filename, 'wx', 0o600); closeSync(fd); fresh = true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const file = lstatSync(filename);
  if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1 || realpathSync(filename) !== filename)
    throw Error('COMPANION_PRIVATE_STORE_REQUIRED');
  const db = input.openDatabase(filename, { fileMustExist: true, timeout: 0 });
  try {
    if (fresh) db.transaction(() => {
      db.exec(`CREATE TABLE selection_store (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, owner_id TEXT NOT NULL);
        CREATE TABLE selections (bot_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, preview_revision TEXT NOT NULL,
          generation TEXT NOT NULL, route TEXT NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1,2,3)));`);
      db.prepare('INSERT INTO selection_store VALUES(1,3,?)').run(input.ownerId);
    }).immediate();
    const meta = db.prepare('SELECT version,owner_id FROM selection_store WHERE id=1').get() as { version: unknown; owner_id: unknown } | undefined;
    if (!meta || meta.version !== 3 || meta.owner_id !== input.ownerId) throw Error('COMPANION_SELECTION_INVALID');
    const check = db.pragma('quick_check') as Array<{ quick_check: string }>;
    if (check.length !== 1 || check[0].quick_check !== 'ok') throw Error('COMPANION_SELECTION_INVALID');
  } catch (error) { db.close(); throw error; }

  const assertFile = () => {
    input.assertCurrent();
    const current = lstatSync(filename);
    if (!db.open || !current.isFile() || current.isSymbolicLink() || current.nlink !== 1 ||
        current.dev !== file.dev || current.ino !== file.ino || realpathSync(filename) !== filename)
      throw Error('COMPANION_SELECTION_CHANGED');
  };
  const preview = (botId: string, sessionId: string, generation: string, route: FactRoute) => {
    assertFile();
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(botId) || !/^[a-zA-Z0-9_-]{1,128}$/.test(generation)) throw Error('COMPANION_SELECTION_INVALID');
    const candidate = path.join(input.ownerRoot, 'bots', botId, 'companion-memory-preview.json');
    const stat = lstatSync(candidate);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 8192 || realpathSync(candidate) !== candidate)
      throw Error('COMPANION_SELECTION_INVALID');
    const fd = openSync(candidate, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let text: string;
    try {
      const opened = fstatSync(fd);
      if (opened.dev !== stat.dev || opened.ino !== stat.ino || !opened.isFile() || opened.size > 8192)
        throw Error('COMPANION_SELECTION_CHANGED');
      text = readFileSync(fd, 'utf8');
    } finally { closeSync(fd); }
    const value = JSON.parse(text) as { schema?: unknown; enabled?: unknown; revision?: unknown;
      selection?: { ownerId?: unknown; botId?: unknown; sessionId?: unknown; companionState?: unknown; route?: FactRoute } };
    if (value.schema !== 1 || value.enabled !== true || value.revision !== generation || value.selection?.ownerId !== input.ownerId ||
        value.selection.botId !== botId || value.selection.sessionId !== sessionId ||
        (value.selection.companionState !== undefined && typeof value.selection.companionState !== 'boolean') ||
        (value.selection.companionState === true && !input.allowCompanionState) || !value.selection.route)
      throw Error('COMPANION_SELECTION_CHANGED');
    validateFactSelection(value.selection.route, route);
    assertFile();
  };
  const read = (botId: string): SelectionRow | undefined => db.prepare(
    'SELECT session_id,preview_revision,generation,route,active FROM selections WHERE bot_id=?').get(botId) as SelectionRow | undefined;
  const check = (botId: string, sessionId: string, generation: string, route: FactRoute) => {
    assertFile();
    const row = read(botId);
    if (!row || row.active !== 1 || row.session_id !== sessionId || row.generation !== generation)
      throw Error('COMPANION_SELECTION_CHANGED');
    preview(botId, sessionId, row.preview_revision, route);
    validateFactSelection(JSON.parse(row.route) as FactRoute, route);
    assertFile();
  };
  return {
    bind(botId, sessionId, previewRevision, route) {
      preview(botId, sessionId, previewRevision, route);
      const generation = db.transaction(() => {
        const row = read(botId);
        if (row?.active === 2) throw Error('COMPANION_SELECTION_RETIRED');
        if (row?.active === 1) {
          if (row.session_id !== sessionId || row.preview_revision !== previewRevision) throw Error('COMPANION_SELECTION_CHANGED');
          validateFactSelection(JSON.parse(row.route) as FactRoute, route);
          assertFile();
          return row.generation;
        }
        if (row?.active === 3 && row.preview_revision === previewRevision) throw Error('COMPANION_SELECTION_REVOKED');
        if (row && row.active !== 0 && row.active !== 3) throw Error('COMPANION_SELECTION_CHANGED');
        const next = randomUUID();
        db.prepare(`INSERT INTO selections VALUES(?,?,?,?,?,1)
          ON CONFLICT(bot_id) DO UPDATE SET session_id=excluded.session_id,preview_revision=excluded.preview_revision,
            generation=excluded.generation,route=excluded.route,active=1`)
          .run(botId, sessionId, previewRevision, next, JSON.stringify(route));
        assertFile();
        return next;
      }).immediate();
      check(botId, sessionId, generation, route);
      return generation;
    },
    assert: check,
    assertActive(botId, sessionId) {
      assertFile();
      const row = read(botId);
      if (!row || row.active !== 1 || row.session_id !== sessionId) throw Error('COMPANION_SELECTION_CHANGED');
      check(botId, sessionId, row.generation, JSON.parse(row.route) as FactRoute);
      return row.generation;
    },
    revoke(botId, sessionId, previewRevision, route, reason) {
      if (reason !== 'route' && reason !== 'selection') throw Error('COMPANION_SELECTION_INVALID');
      preview(botId, sessionId, previewRevision, route);
      db.transaction(() => {
        const row = read(botId);
        if (row?.active === 2) return;
        if (row && ![0, 1, 3].includes(row.active)) throw Error('COMPANION_SELECTION_CHANGED');
        if (row?.active === 1 && (row.session_id !== sessionId || row.preview_revision !== previewRevision))
          throw Error('COMPANION_SELECTION_CHANGED');
        if (row?.preview_revision === previewRevision) {
          if (row.session_id !== sessionId) throw Error('COMPANION_SELECTION_CHANGED');
          validateFactSelection(JSON.parse(row.route) as FactRoute, route);
        }
        if (reason === 'selection') {
          db.prepare(`INSERT INTO selections VALUES(?,?,?,?,?,3)
            ON CONFLICT(bot_id) DO UPDATE SET session_id=excluded.session_id,preview_revision=excluded.preview_revision,
              generation=excluded.generation,route=excluded.route,active=3`)
            .run(botId, sessionId, previewRevision, randomUUID(), JSON.stringify(route));
        } else if (row?.active === 1) {
          db.prepare('UPDATE selections SET active=0 WHERE bot_id=? AND active=1').run(botId);
        }
        assertFile();
      }).immediate();
    },
    retireBot(botId) {
      assertFile();
      db.transaction(() => {
        db.prepare(`INSERT INTO selections VALUES(?, '', '', '', '{}', 2)
          ON CONFLICT(bot_id) DO UPDATE SET active=2`).run(botId);
        assertFile();
      }).immediate();
    },
    close() { db.close(); },
  };
}
