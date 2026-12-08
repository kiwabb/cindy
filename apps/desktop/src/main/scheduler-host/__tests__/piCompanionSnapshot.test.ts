import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanupPiCompanionSnapshots, createPiCompanionSnapshot } from '../piCompanionSnapshot.js';

// The shared cross-process lock has its own tests; keep this file's real I/O
// focused on snapshot safety without spawning an OS identity probe per worker.
vi.mock('../../device-link/crossProcessLock.js', () => ({
  withSecurityBoundaryLock: async (_path: string, _options: unknown, run: (status: { held: true }) => Promise<unknown>) => run({ held: true }),
}));

// A cold Pi source may be changed or redirected while staging. These unit tests
// exercise the production file boundary, not the journal fakes, using only
// private temporary files; the minimal failures are a changed inode/content,
// owner cancellation, or a supposedly dead host with unexpected directory data.
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'pi-snapshot-test-')));
  roots.push(root);
  const sourcePath = path.join(root, 'native.jsonl');
  const content = '{"type":"session","id":"fake"}\n';
  await fs.writeFile(sourcePath, content, { mode: 0o600 });
  const controller = new AbortController();
  let current = true;
  const options = { ownerRoot: root, sourcePath, signal: controller.signal, assertCurrent() { if (!current) throw Error('owner changed'); } };
  return { root, sourcePath, content, controller, options, revoke() { current = false; } };
}

it('copies bytes to a private independent inode, verifies both files and disposes idempotently', async () => {
  const f = await fixture();
  const snapshot = await createPiCompanionSnapshot(f.options);
  expect(await fs.readFile(snapshot.path, 'utf8')).toBe(f.content);
  expect(snapshot.sourceVersion).toBe(createHash('sha256').update(f.content).digest('hex'));
  const [source, copy, directory] = await Promise.all([fs.stat(f.sourcePath), fs.stat(snapshot.path), fs.stat(path.dirname(snapshot.path))]);
  expect([source.dev, source.ino]).not.toEqual([copy.dev, copy.ino]);
  if (process.platform !== 'win32') {
    expect(copy.mode & 0o777).toBe(0o600);
    expect(directory.mode & 0o777).toBe(0o700);
  }
  await snapshot.assertUnchanged();
  await snapshot.dispose();
  await snapshot.dispose();
  await expect(fs.stat(snapshot.path)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('persists starting before use, binds only a live writer, and cleans after cancellation and owner turnover', async () => {
  const f = await fixture();
  const snapshot = await createPiCompanionSnapshot(f.options);
  const state = path.join(path.dirname(snapshot.path), 'writer.json');
  expect(JSON.parse(await fs.readFile(state, 'utf8'))).toEqual({ state: 'starting' });
  const originalKill = process.kill.bind(process);
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid === 999999991) throw Object.assign(Error('gone'), { code: 'ESRCH' });
    return originalKill(pid, signal);
  });
  await expect(snapshot.bindWriter(999999991)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  expect(JSON.parse(await fs.readFile(state, 'utf8'))).toEqual({ state: 'starting' });
  await snapshot.bindWriter(process.pid);
  expect(JSON.parse(await fs.readFile(state, 'utf8'))).toEqual({ state: 'bound', nativePid: process.pid });
  f.controller.abort();
  f.revoke();
  await expect(snapshot.assertUnchanged()).rejects.toMatchObject({ code: 'CANCELLED' });
  await snapshot.dispose();
  await snapshot.dispose();
  await expect(fs.stat(snapshot.path)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('keeps starting and removes its temporary file when binding cannot be flushed', async () => {
  const f = await fixture();
  const snapshot = await createPiCompanionSnapshot(f.options);
  const original = fs.open.bind(fs);
  vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const handle = await original(...args);
    if (path.basename(String(args[0])).startsWith('.writer-')) {
      vi.spyOn(handle, 'sync').mockRejectedValueOnce(Error('fake flush failure'));
    }
    return handle;
  });
  await expect(snapshot.bindWriter(process.pid)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  const dir = path.dirname(snapshot.path);
  expect(JSON.parse(await fs.readFile(path.join(dir, 'writer.json'), 'utf8'))).toEqual({ state: 'starting' });
  expect((await fs.readdir(dir)).sort()).toEqual(['source.jsonl', 'writer.json']);
  await snapshot.dispose();
});

it.each(['source', 'snapshot'])('detects an independently changed %s', async which => {
  const f = await fixture();
  const snapshot = await createPiCompanionSnapshot(f.options);
  await fs.appendFile(which === 'source' ? f.sourcePath : snapshot.path, 'changed');
  await expect(snapshot.assertUnchanged()).rejects.toMatchObject({ code: 'CHANGED' });
  await snapshot.dispose();
});

it('rejects a symbolic source path', async ctx => {
  const f = await fixture();
  const link = path.join(f.root, 'link.jsonl');
  try { await fs.symlink(f.sourcePath, link); } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) return ctx.skip();
    throw error;
  }
  await expect(createPiCompanionSnapshot({ ...f.options, sourcePath: link })).rejects.toMatchObject({ code: 'INVALID_PATH' });
});

it('rejects a multiply linked source file', async ctx => {
  const f = await fixture();
  try { await fs.link(f.sourcePath, path.join(f.root, 'hard.jsonl')); } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) return ctx.skip();
    throw error;
  }
  await expect(createPiCompanionSnapshot(f.options)).rejects.toMatchObject({ code: 'INVALID_PATH' });
});

it('rejects relative paths and non-regular source files', async () => {
  const f = await fixture();
  await expect(createPiCompanionSnapshot({ ...f.options, sourcePath: 'relative.jsonl' })).rejects.toMatchObject({ code: 'INVALID_PATH' });
  const directory = path.join(f.root, 'folder.jsonl');
  await fs.mkdir(directory);
  await expect(createPiCompanionSnapshot({ ...f.options, sourcePath: directory })).rejects.toMatchObject({ code: 'INVALID_PATH' });
});

it.each(['write', 'abort', 'owner'])('cleans only its own partial snapshot after %s during creation', async scenario => {
  const f = await fixture();
  const original = fs.open.bind(fs);
  vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const handle = await original(...args);
    if (String(args[0]).endsWith(`${path.sep}source.jsonl`)) {
      if (scenario === 'write') await fs.appendFile(f.sourcePath, 'concurrent update');
      else if (scenario === 'abort') f.controller.abort();
      else f.revoke();
    }
    return handle;
  });
  await expect(createPiCompanionSnapshot(f.options)).rejects.toMatchObject({
    code: scenario === 'write' ? 'CHANGED' : scenario === 'abort' ? 'CANCELLED' : 'OWNER_CHANGED',
  });
  expect((await fs.readdir(f.root)).filter(name => /^pi-companion-snapshot-\d+-/.test(name))).toEqual([]);
  expect(await fs.readFile(f.sourcePath, 'utf8')).toContain(f.content);
});

it('reaps only after both host and native writer are absent and the layout is exact', async () => {
  const f = await fixture();
  const dead = 999999991;
  const deadNative = 999999990;
  const make = async (pid: number, token: string, state: object, extra = false) => {
    const dir = path.join(f.root, `pi-companion-snapshot-${pid}-${token.repeat(32)}`);
    await fs.mkdir(dir, { mode: 0o700 });
    await fs.writeFile(path.join(dir, 'source.jsonl'), 'fake', { mode: 0o600 });
    await fs.writeFile(path.join(dir, 'writer.json'), JSON.stringify(state), { mode: 0o600 });
    if (extra) await fs.writeFile(path.join(dir, 'unrelated'), 'keep');
    return dir;
  };
  const bound = { state: 'bound', nativePid: deadNative };
  const remove = await make(dead, 'a', bound);
  const unexpected = await make(dead, 'b', bound, true);
  const alive = await make(process.pid, 'c', bound);
  const starting = await make(dead, 'e', { state: 'starting' });
  const liveWriter = await make(dead, 'f', { state: 'bound', nativePid: process.pid });
  const unknownWriter = await make(dead, '1', { state: 'bound', nativePid: 999999989 });
  const unrelated = path.join(f.root, 'unrelated');
  await fs.mkdir(unrelated);
  const originalKill = process.kill.bind(process);
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid === dead || pid === deadNative) throw Object.assign(Error('gone'), { code: 'ESRCH' });
    if (pid === 999999989) throw Object.assign(Error('unknown'), { code: 'EPERM' });
    return originalKill(pid, signal);
  });
  expect(await cleanupPiCompanionSnapshots(f.options)).toEqual({ removed: 1, retained: 5 });
  await expect(fs.stat(remove)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await fs.readFile(path.join(unexpected, 'unrelated'), 'utf8')).toBe('keep');
  expect((await fs.stat(alive)).isDirectory()).toBe(true);
  expect((await fs.stat(starting)).isDirectory()).toBe(true);
  expect((await fs.stat(liveWriter)).isDirectory()).toBe(true);
  expect((await fs.stat(unknownWriter)).isDirectory()).toBe(true);
  expect((await fs.stat(unrelated)).isDirectory()).toBe(true);
});

it('retains a dead host directory whose snapshot file is a symlink', async ctx => {
  const f = await fixture();
  const dead = 999999991;
  const dir = path.join(f.root, `pi-companion-snapshot-${dead}-${'d'.repeat(32)}`);
  await fs.mkdir(dir, { mode: 0o700 });
  await fs.writeFile(path.join(dir, 'writer.json'), JSON.stringify({ state: 'bound', nativePid: dead }), { mode: 0o600 });
  try { await fs.symlink(f.sourcePath, path.join(dir, 'source.jsonl')); } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) return ctx.skip();
    throw error;
  }
  const originalKill = process.kill.bind(process);
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid === dead) throw Object.assign(Error('gone'), { code: 'ESRCH' });
    return originalKill(pid, signal);
  });
  expect(await cleanupPiCompanionSnapshots(f.options)).toEqual({ removed: 0, retained: 1 });
  expect(await fs.readFile(f.sourcePath, 'utf8')).toBe(f.content);
});
