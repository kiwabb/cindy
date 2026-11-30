/**
 * Explicit local integration run. The production recycler, ledger and file lock share one isolated
 * root in two Node children. Minimum repro: A has an old zero-ref blob row, B has a live ref to
 * those same bytes. Single-ledger/lock-only tests cannot detect the cross-owner deletion.
 * Run from the repo with node apps/desktop/src/main/cindy-media/__tests__/sharedBlobFence.isolated.mts.
 */
import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { build } from 'esbuild';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-shared-blob-test-'));
const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYz8AAAAASUVORK5CYII=', 'base64');
const hash = createHash('sha256').update(picture).digest('hex');
const file = path.join(root, 'cindy-media', 'blobs', hash.slice(0, 2), hash + '.png');
const children: Array<{ child: ChildProcess; done: Promise<unknown[]> }> = [];
let request = 0;

function dbPath(owner: 'a' | 'b') {
  return path.join(root, owner + '.sqlite');
}
function count(owner: 'a' | 'b', table: 'media_refs' | 'media_blobs'): number {
  const db = new Database(dbPath(owner), { readonly: true, fileMustExist: true });
  try {
    return (db.prepare('SELECT count(*) AS n FROM ' + table).get() as { n: number }).n;
  } finally {
    db.close();
  }
}
async function exists() {
  return fs.access(file).then(() => true, () => false);
}
function receive(child: ChildProcess, id: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    function cleanup() {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('exit', onExit);
    }
    function onExit() {
      cleanup();
      reject(new Error('child exited before replying'));
    }
    function onMessage(reply: { id?: number; error?: string; value?: unknown }) {
      if (reply.id !== id) return;
      cleanup();
      if (reply.error) reject(new Error(reply.error));
      else resolve(reply.value);
    }
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('child reply timeout'));
    }, 5000);
    child.on('message', onMessage);
    child.once('exit', onExit);
  });
}
function issue(child: ChildProcess, action: string, options: Record<string, unknown> = {}) {
  const id = ++request;
  const result = receive(child, id);
  child.send({ id, action, ...options });
  return { id, result };
}

try {
  const here = import.meta.dirname;
  const migration = await fs.readFile(path.resolve(here, '../../../../drizzle/0070_woozy_harpoon.sql'), 'utf8');
  // Only the two media tables and their real indexes. 0071 adds the nullable label.
  for (const owner of ['a', 'b'] as const) {
    const db = new Database(dbPath(owner));
    try {
      db.pragma('journal_mode = WAL');
      db.exec(migration);
      db.exec('ALTER TABLE media_refs ADD COLUMN label text');
      const old = Date.now() - 100 * 60 * 60 * 1000;
      db.prepare("INSERT INTO media_blobs VALUES (?, '.png', 'image/png', ?, 0, ?, ?)").run(hash, picture.length, old, old);
    } finally {
      db.close();
    }
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, picture);
  const bundle = path.join(root, 'worker.cjs');
  const stubs: Record<string, string> = {
    electron: 'exports.app = { getPath(name) { if (name !== "userData") throw new Error("unexpected path"); return process.argv[2]; } };',
    logger: 'exports.createLogger = () => ({ warn() {}, info() {}, error() {} });',
    current: 'exports.getDbClient = () => { throw new Error("fixture requires an explicit DB"); };',
  };
  await build({
    entryPoints: [path.join(here, 'fixtures/sharedBlobFence.worker.ts')],
    outfile: bundle, bundle: true, platform: 'node', format: 'cjs', external: ['better-sqlite3', 'drizzle-orm', 'drizzle-orm/*'],
    plugins: [{
      name: 'isolate-desktop-ports',
      setup(plugin) {
        plugin.onResolve({ filter: /^(electron|.*\/logger|.*\/localDb\/client\/current)$/ },
          args => ({ path: args.path.split('/').at(-1)!, namespace: 'injected' }));
        plugin.onLoad({ filter: /.*/, namespace: 'injected' }, args => ({ contents: stubs[args.path], loader: 'js' }));
      },
    }],
  });
  for (let i = 0; i < 2; i++) {
    const child = fork(bundle, [root, hash], {
      execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      env: { NODE_PATH: path.resolve(here, '../../../../../../node_modules') },
    });
    children.push({ child, done: once(child, 'exit') });
  }
  const [a, b] = children.map(entry => entry.child);
  assert.notEqual(a.pid, b.pid);
  assert.equal(await issue(b, 'add', { owner: 1 }).result, 'completed');
  assert.equal(count('b', 'media_refs'), 1);
  assert.deepEqual(await issue(a, 'legacy').result, { deleted: 1, freedBytes: picture.length, skipped: 0 });
  assert.equal(await exists(), false);
  assert.equal(count('b', 'media_refs'), 1);
  console.log('BASELINE misdelete verified: native recycler unlinked bytes while peer SQLite retained one live ref');

  async function restoreA() {
    const reset = new Database(dbPath('a'), { fileMustExist: true });
    try {
      const old = Date.now() - 100 * 60 * 60 * 1000;
      reset.prepare("INSERT INTO media_blobs VALUES (?, '.png', 'image/png', ?, 0, ?, ?)").run(hash, picture.length, old, old);
    } finally {
      reset.close();
    }
    await fs.writeFile(file, picture);
  }
  function resume(child: ChildProcess, id: number) {
    const result = receive(child, id);
    child.send({ id, action: 'resume' });
    return result;
  }
  await restoreA();
  assert.equal(await issue(b, 'logout').result, 'signed-out');
  assert.equal(await issue(a, 'collect').result, 'protected');
  assert.equal(await exists(), true);
  assert.equal(count('a', 'media_blobs'), 1);
  assert.deepEqual(await fs.readFile(file), picture);
  console.log('GUARDED logged-out peer: retained bytes and collector ledger with one live peer ref');

  const checkingOwner = issue(a, 'collect', { pause: true });
  assert.equal(await checkingOwner.result, 'reading-offline-owner');
  assert.equal(await issue(a, 'logout').result, 'signed-out');
  assert.equal(await issue(a, 'login').result, 'signed-in');
  // A returns to the same identity, but the earlier request is still revoked.
  assert.equal(await resume(a, checkingOwner.id), 'stale');
  assert.equal(await exists(), true);
  assert.equal(await issue(b, 'login').result, 'signed-in');
  assert.equal(await issue(b, 'remove', { owner: 1 }).result, 'completed');
  assert.equal(count('b', 'media_refs'), 0);
  const touched = new Database(dbPath('b'), { fileMustExist: true });
  try {
    const old = Date.now() - 100 * 60 * 60 * 1000;
    touched.prepare('UPDATE media_blobs SET last_access_at = ? WHERE hash = ?').run(Date.now(), hash);
    assert.equal(await issue(a, 'collect').result, 'protected');
    assert.equal(await exists(), true);
    touched.prepare('UPDATE media_blobs SET last_access_at = ? WHERE hash = ?').run(old, hash);
  } finally {
    touched.close();
  }
  console.log('GUARDED peer grace period: recent access protected bytes with zero durable refs');

  const stale = issue(a, 'collect', { pause: true });
  assert.equal(await stale.result, 'reading-offline-owner');
  assert.equal(await issue(a, 'logout').result, 'signed-out');
  assert.equal(await issue(a, 'login').result, 'signed-in');
  assert.equal(await resume(a, stale.id), 'stale');
  assert.equal(await exists(), true);
  console.log('GUARDED account switch: revoked in-flight collection left unreferenced bytes intact');

  assert.deepEqual(await issue(a, 'disabled-budget').result, {
    result: { status: 'skipped', reason: 'disabled' },
    state: { capacity: 'at-limit', retained: { disabled: 1 } },
  });
  assert.equal(await issue(a, 'collect', { incomplete: true }).result, 'inventory-unknown');
  assert.equal(await issue(a, 'collect', { incompatible: true }).result, 'protocol-unknown');
  assert.equal(count('a', 'media_blobs'), 1);
  assert.equal(await exists(), true);
  const offlineDb = path.join(root, 'b.offline');
  await fs.rename(dbPath('b'), offlineDb);
  try {
    assert.equal(await issue(a, 'collect').result, 'inventory-unknown');
    assert.equal(await exists(), true);
    assert.equal(count('a', 'media_blobs'), 1);
  } finally {
    await fs.rename(offlineDb, dbPath('b'));
  }
  assert.equal(await issue(a, 'collect', { aborted: true }).result, 'cancelled');
  console.log('GUARDED incomplete inventory, unknown protocol, unreadable peer SQLite and cancellation: kept bytes and ledger');

  const writer = issue(b, 'add', { owner: 1, pause: true, retain: true });
  assert.equal(await writer.result, 'inside-lock');
  assert.equal(count('b', 'media_refs'), 0);
  assert.equal(await issue(a, 'collect').result, 'busy');
  assert.equal(await exists(), true);
  assert.equal(await resume(b, writer.id), 'completed');
  assert.ok((await fs.stat(dbPath('b') + '-wal')).size > 32);
  assert.equal(count('b', 'media_refs'), 1);
  assert.equal(await issue(a, 'collect').result, 'protected');
  assert.equal(await exists(), true);
  console.log('GUARDED writer first: collector reported busy before commit, then read the peer ref while its SQLite WAL was still open');

  assert.equal(await issue(b, 'remove', { owner: 1 }).result, 'completed');
  assert.equal(count('b', 'media_refs'), 0);
  const collector = issue(a, 'collect', { pause: true });
  assert.equal(await collector.result, 'reading-offline-owner');
  assert.equal(await issue(b, 'add', { owner: 1 }).result, 'busy');
  assert.deepEqual(await resume(a, collector.id), { deleted: 1, freedBytes: picture.length, skipped: 0 });
  assert.equal(await exists(), false);
  assert.equal(await issue(b, 'add', { owner: 1 }).result, 'missing-bytes');
  assert.equal(count('b', 'media_refs'), 0);
  console.log('GUARDED collector first after last-ref removal: reclaimed once and writer could not link missing bytes');

  await restoreA();
  const interrupted = issue(b, 'add', { owner: 1, pause: true });
  assert.equal(await interrupted.result, 'inside-lock');
  assert.ok(b.kill('SIGKILL'));
  assert.deepEqual(await children[1].done, [null, 'SIGKILL']);
  assert.equal(await issue(a, 'collect').result, 'busy');
  assert.equal(await exists(), true);
  assert.equal(count('a', 'media_blobs'), 1);
  assert.equal(count('b', 'media_refs'), 0);
  console.log('GUARDED interrupted child: retained bytes and ledger while the real lock record was still fresh');

  // Advance only this synthetic lock timestamp. The native stale-owner probe checks the dead PID.
  const warehouse = path.join(root, 'cindy-media');
  const locks = (await fs.readdir(warehouse)).filter(name => name.startsWith('.shared-ref-') && name.endsWith('.lock'));
  assert.equal(locks.length, 1);
  const lock = path.join(warehouse, locks[0]);
  const staleLockTime = new Date(Date.now() - 60_000);
  await fs.utimes(lock, staleLockTime, staleLockTime);
  assert.deepEqual(await issue(a, 'collect').result, { deleted: 1, freedBytes: picture.length, skipped: 0 });
  assert.equal(await exists(), false);
  assert.equal(count('a', 'media_blobs'), 0);
  assert.equal(count('b', 'media_refs'), 0);
  assert.equal(count('b', 'media_blobs'), 1);
  console.log('GUARDED stale lock recovery: zero refs in both DBs; reclaimed bytes and A row, retained B zero-ref metadata');
  a.disconnect();
  assert.deepEqual(await children[0].done, [0, null]);
} finally {
  for (const { child } of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  const outcomes = await Promise.all(children.map(entry => entry.done));
  await fs.rm(root, { recursive: true, force: true });
  await assert.rejects(fs.stat(root), { code: 'ENOENT' });
  console.log('CLEANUP verified', JSON.stringify({ childExits: outcomes, isolatedRootAbsent: true }));
}
