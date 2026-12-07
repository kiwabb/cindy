import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ownerScopedPath } from '../../../../dataOwnerPath.js';
import { createPersonalMarkerStore, type PersonalMarkerStore } from '../personalMarkerStore.js';

let root: string;
let stores: PersonalMarkerStore[];
const initial = { state: 'migrating' as const, authorityId: 'authority-a', revision: 0, createdAt: 10, updatedAt: 10 };
const open = (ownerId = 'owner', botId = 'bot', assertCurrent = () => {}) => {
  const store = createPersonalMarkerStore({ userDataDir: root, scope: { ownerId, botId, assertCurrent },
    openDatabase: (filename, options) => new Database(filename, options) });
  stores.push(store);
  return store;
};
const file = (owner = 'owner') => ownerScopedPath(root, owner, 'personal-marker', 'markers.db');
const failure = (kind: string) => expect.objectContaining({ name: 'PersonalMarkerError', kind });
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'personal-markers-'))); stores = []; });
afterEach(() => { for (const store of stores) store.close(); fs.rmSync(root, { recursive: true, force: true }); });

it('persists markers across restart and isolates owner and bot scopes', () => {
  const first = open();
  expect(first.read()).toEqual({ kind: 'store-missing' });
  expect(first.initialize(initial)).toEqual(initial);
  expect(open('other').read()).toEqual({ kind: 'store-missing' });
  const otherBot = open('owner', 'other-bot');
  expect(otherBot.read()).toEqual({ kind: 'marker-missing' });
  otherBot.initialize({ ...initial, authorityId: 'other' });
  open('other').initialize({ ...initial, authorityId: 'owner-other' });
  first.close();
  expect(open().read()).toEqual({ kind: 'marker', marker: initial });
  expect(otherBot.read()).toMatchObject({ marker: { authorityId: 'other' } });
  expect(open('other').read()).toMatchObject({ marker: { authorityId: 'owner-other' } });
});

it('serializes two connections and rejects stale revision or authority', () => {
  const first = open(), second = open();
  first.initialize(initial);
  expect(second.read()).toEqual({ kind: 'marker', marker: initial });
  const next = first.compareAndSwap(initial, { state: 'protected', authorityId: 'authority-b', updatedAt: 11 });
  expect(next).toEqual({ ...initial, state: 'protected', authorityId: 'authority-b', revision: 1, updatedAt: 11 });
  expect(() => second.compareAndSwap(initial, { state: 'retired', authorityId: 'authority-a', updatedAt: 12 })).toThrow(failure('conflict'));
  expect(() => second.compareAndSwap({ revision: 1, authorityId: 'authority-a' }, { state: 'retired', authorityId: 'authority-b', updatedAt: 12 })).toThrow(failure('conflict'));
  expect(() => second.initialize(initial)).toThrow(failure('conflict'));
  expect(second.read()).toEqual({ kind: 'marker', marker: next });
});

it('preserves retired tombstones and refuses reinitialization after restart', () => {
  const store = open(); store.initialize(initial);
  const retired = store.compareAndSwap(initial, { state: 'retired', authorityId: initial.authorityId, updatedAt: 11 });
  expect(() => store.compareAndSwap(retired, { state: 'migrating', authorityId: 'new', updatedAt: 12 })).toThrow(failure('inconsistent'));
  expect(() => store.compareAndSwap(retired, { state: 'retired', authorityId: 'new', updatedAt: 12 })).toThrow(failure('inconsistent'));
  store.close();
  expect(open().read()).toEqual({ kind: 'marker', marker: retired });
  expect(() => open().initialize(initial)).toThrow(failure('conflict'));
});

it('supports same-connection reads and writes under the caller transaction and rolls back on error', () => {
  const store = open(); store.ensureStore();
  const authority = new Database(path.join(root, 'authority.db'));
  authority.exec('CREATE TABLE control (id INTEGER PRIMARY KEY); INSERT INTO control VALUES(1)');
  const attachment = store.attach(authority);
  try {
    expect(attachment.read()).toEqual({ kind: 'marker-missing' });
    expect(() => attachment.initialize(initial)).toThrow(failure('inconsistent'));
    expect(() => authority.transaction(() => { attachment.initialize(initial); throw new Error('rollback'); }).immediate()).toThrow('rollback');
    expect(attachment.read()).toEqual({ kind: 'marker-missing' });
    authority.transaction(() => attachment.initialize(initial)).immediate();
    authority.transaction(() => attachment.compareAndSwap(initial, { state: 'protected', authorityId: 'authority-a', updatedAt: 11 })).immediate();
    expect(store.read()).toMatchObject({ marker: { state: 'protected', revision: 1 } });
    expect(() => store.close()).toThrow(failure('unavailable'));
  } finally { attachment.close(); authority.close(); }
});

it('fails closed on file replacement, corrupt SQLite, incomplete stores and I/O errors', () => {
  const store = open(); store.initialize(initial);
  const replacement = open('other'); replacement.initialize(initial); replacement.close();
  fs.renameSync(file(), `${file()}.old`); fs.copyFileSync(file('other'), file());
  expect(() => store.read()).toThrow(failure('replaced'));
  expect(() => open().read()).toThrow(failure('inconsistent'));
  fs.unlinkSync(file()); fs.writeFileSync(file(), 'not sqlite');
  expect(() => open().read()).toThrow(failure('corrupt'));
  fs.unlinkSync(file());
  const raw = new Database(file()); raw.exec('CREATE TABLE unrelated (id INTEGER)'); raw.close();
  expect(() => open().read()).toThrow(failure('inconsistent'));
  fs.unlinkSync(file()); fs.rmSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(path.dirname(file()), 'not a directory');
  expect(() => open().read()).toThrow(failure('unavailable'));
});

it('checks host authorization before all reads and writes', () => {
  let active = true;
  const store = open('owner', 'bot', () => { if (!active) throw new Error('OWNER_CHANGED'); });
  store.initialize(initial); active = false;
  expect(() => store.read()).toThrow();
  expect(() => store.compareAndSwap(initial, { state: 'protected', authorityId: 'authority-a', updatedAt: 11 })).toThrow();
});
