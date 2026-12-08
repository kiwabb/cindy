import { createHash, randomBytes } from 'node:crypto';
import { constants, fstatSync, lstatSync, mkdirSync, realpathSync, renameSync, type BigIntStats } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { withSecurityBoundaryLock } from '../device-link/crossProcessLock.js';

const PREFIX = 'pi-companion-snapshot-';
const FILE = 'source.jsonl';
const STATE = 'writer.json';
const NAME = /^pi-companion-snapshot-([1-9][0-9]*)-([a-f0-9]{32})$/;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** Resolve only our private directory; recovery must not create it. */
export function resolvePiCompanionPrivateRoot(ownerRoot: string, create: boolean): string | null {
  const invalid = () => { throw new Error('Pi companion private directory is unavailable'); };
  if (!path.isAbsolute(ownerRoot) || path.normalize(ownerRoot) !== ownerRoot) return invalid();
  const parent = lstatSync(ownerRoot);
  if (!parent.isDirectory() || realpathSync(ownerRoot) !== ownerRoot ||
      (process.platform !== 'win32' && parent.uid !== process.getuid?.())) return invalid();
  const dir = path.join(ownerRoot, 'pi-companion-private');
  if (create) {
    try { mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  let child;
  try { child = lstatSync(dir); }
  catch (error) {
    if (!create && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const after = lstatSync(ownerRoot);
  if (!child.isDirectory() || realpathSync(dir) !== dir ||
      (process.platform !== 'win32' && (child.uid !== process.getuid?.() || (child.mode & 0o777) !== 0o700)) ||
      after.dev !== parent.dev || after.ino !== parent.ino) return invalid();
  return dir;
}

type Guard = () => void;
interface Identity { dev: bigint; ino: bigint }
interface OpenFile { handle: FileHandle; stat: BigIntStats; file: string }
export type PiCompanionSnapshotErrorCode = 'INVALID_PATH' | 'UNAVAILABLE' | 'CHANGED' | 'CANCELLED' | 'OWNER_CHANGED' | 'BUSY';
export class PiCompanionSnapshotError extends Error {
  constructor(readonly code: PiCompanionSnapshotErrorCode) {
    super(`Pi snapshot: ${code}`);
    this.name = 'PiCompanionSnapshotError';
  }
}
function fail(code: PiCompanionSnapshotErrorCode): never { throw new PiCompanionSnapshotError(code); }
function sameIdentity(a: Identity, b: Identity): boolean {
  return a.dev !== 0n && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}
function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.isFile() && b.isFile() && a.nlink === 1n && b.nlink === 1n && sameIdentity(a, b) &&
    a.mode === b.mode && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
function makeGuard(assertCurrent: () => void, signal?: AbortSignal): Guard {
  return () => {
    if (signal?.aborted) fail('CANCELLED');
    try { assertCurrent(); } catch { fail('OWNER_CHANGED'); }
  };
}
async function step<T>(guard: Guard, operation: () => Promise<T>): Promise<T> {
  guard();
  const value = await operation();
  guard();
  return value;
}
function privateMode(stat: BigIntStats, mode: bigint): boolean {
  return process.platform === 'win32' || (stat.mode & 0o777n) === mode;
}
async function rootIdentity(root: string, guard: Guard): Promise<BigIntStats> {
  if (!path.isAbsolute(root) || path.normalize(root) !== root) fail('INVALID_PATH');
  const real = await step(guard, () => fs.realpath(root));
  const stat = await step(guard, () => fs.lstat(root, { bigint: true }));
  if (real !== root || !stat.isDirectory() || stat.isSymbolicLink() || stat.dev === 0n || stat.ino === 0n ||
      (process.platform !== 'win32' && ((stat.mode & 0o022n) !== 0n ||
        (process.getuid && stat.uid !== BigInt(process.getuid()))))) fail('INVALID_PATH');
  return stat;
}
async function checkDirectory(dir: string, expected: BigIntStats, guard: Guard): Promise<void> {
  const real = await step(guard, () => fs.realpath(dir));
  const stat = await step(guard, () => fs.lstat(dir, { bigint: true }));
  if (real !== dir || !stat.isDirectory() || !sameIdentity(expected, stat) || stat.mode !== expected.mode || stat.uid !== expected.uid) fail('CHANGED');
}
async function openFile(file: string, guard: Guard, jsonl = true): Promise<OpenFile> {
  if (!path.isAbsolute(file) || path.normalize(file) !== file || (jsonl && path.extname(file) !== '.jsonl')) fail('INVALID_PATH');
  const real = await step(guard, () => fs.realpath(file));
  const before = await step(guard, () => fs.lstat(file, { bigint: true }));
  if (real !== file || !before.isFile() || before.nlink !== 1n) fail('INVALID_PATH');
  let handle: FileHandle | undefined;
  try {
    // Keep the handle even if the post-await owner check throws, so it is closed.
    guard();
    handle = await fs.open(file, READ_FLAGS);
    guard();
    const stat = await step(guard, () => handle!.stat({ bigint: true }));
    if (!sameFile(before, stat) || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) fail('CHANGED');
    return { handle, stat, file };
  } catch (error) {
    await handle?.close();
    throw error;
  }
}
async function checkFile(opened: OpenFile, guard: Guard): Promise<void> {
  const current = await step(guard, () => opened.handle.stat({ bigint: true }));
  const atPath = await step(guard, () => fs.lstat(opened.file, { bigint: true }));
  const real = await step(guard, () => fs.realpath(opened.file));
  if (real !== opened.file || !sameFile(opened.stat, current) || !sameFile(opened.stat, atPath)) fail('CHANGED');
}
async function hashFile(opened: OpenFile, guard: Guard, output?: FileHandle): Promise<string> {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  while (BigInt(position) < opened.stat.size) {
    const remaining = opened.stat.size - BigInt(position);
    const length = remaining < BigInt(buffer.length) ? Number(remaining) : buffer.length;
    const { bytesRead } = await step(guard, () => opened.handle.read(buffer, 0, length, position));
    if (!bytesRead) fail('CHANGED');
    hash.update(buffer.subarray(0, bytesRead));
    if (output) {
      let offset = 0;
      while (offset < bytesRead) {
        const { bytesWritten } = await step(guard, () => output.write(buffer, offset, bytesRead - offset, position + offset));
        if (!bytesWritten) fail('UNAVAILABLE');
        offset += bytesWritten;
      }
    }
    position += bytesRead;
  }
  await checkFile(opened, guard);
  return hash.digest('hex');
}

type WriterState = { state: 'starting' } | { state: 'bound'; nativePid: number };
async function readWriterState(file: string, guard: Guard): Promise<{ value: WriterState; stat: BigIntStats }> {
  const opened = await openFile(file, guard, false);
  try {
    if (!privateMode(opened.stat, 0o600n) || opened.stat.size > 1024n) fail('CHANGED');
    const buffer = Buffer.alloc(Number(opened.stat.size));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await step(guard, () => opened.handle.read(buffer, offset, buffer.length - offset, offset));
      if (!bytesRead) fail('CHANGED');
      offset += bytesRead;
    }
    await checkFile(opened, guard);
    let value: unknown;
    try { value = JSON.parse(buffer.toString('utf8')); } catch { fail('CHANGED'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('CHANGED');
    const record = value as Record<string, unknown>;
    if (record.state === 'starting' && Object.keys(record).length === 1) return { value: { state: 'starting' }, stat: opened.stat };
    if (record.state === 'bound' && Object.keys(record).length === 2 && typeof record.nativePid === 'number' &&
        Number.isInteger(record.nativePid) && record.nativePid > 0 && record.nativePid <= 2_147_483_647) {
      return { value: { state: 'bound', nativePid: record.nativePid }, stat: opened.stat };
    }
    fail('CHANGED');
  } finally { await opened.handle.close(); }
}

function processGone(pid: number): boolean {
  try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

function requireLiveProcess(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 2_147_483_647) fail('UNAVAILABLE');
  try { process.kill(pid, 0); } catch { fail('UNAVAILABLE'); }
}

async function syncDirectory(dir: string, guard: Guard): Promise<void> {
  if (process.platform === 'win32') return;
  let handle: FileHandle | undefined;
  try {
    guard();
    handle = await fs.open(dir, READ_FLAGS);
    guard();
    await step(guard, () => handle!.sync());
  } finally { await handle?.close(); }
}
async function withLock<T>(root: string, guard: Guard, run: () => Promise<T>): Promise<T> {
  guard();
  const result = await withSecurityBoundaryLock(path.join(root, `${PREFIX}lock`), { label: 'pi-companion-snapshot' }, async status => {
    guard();
    if (!status.held) fail('BUSY');
    const result = await run();
    guard();
    return result;
  });
  guard();
  return result;
}

/** Remove only files whose identities were captured in the private directory. */
async function removeOwned(root: string, rootStat: BigIntStats, dir: string, dirStat: BigIntStats, fileStat?: Identity, stateStat?: Identity, guard: Guard = () => {}, onRemoved?: () => void): Promise<boolean> {
  try {
    await checkDirectory(root, rootStat, guard);
    await checkDirectory(dir, dirStat, guard);
    const names = await step(guard, () => fs.readdir(dir));
    if (names.some(name => name !== FILE && name !== STATE)) return false;
    for (const name of names) {
      const file = path.join(dir, name);
      const stat = await step(guard, () => fs.lstat(file, { bigint: true }));
      const expected = name === FILE ? fileStat : stateStat;
      if (!expected || !stat.isFile() || stat.nlink !== 1n || !sameIdentity(stat, expected)) return false;
    }
    for (const name of names) {
      await checkDirectory(dir, dirStat, guard);
      await step(guard, () => fs.unlink(path.join(dir, name)));
    }
    await checkDirectory(root, rootStat, guard);
    await checkDirectory(dir, dirStat, guard);
    await step(guard, async () => { await fs.rmdir(dir); onRemoved?.(); });
    return true;
  } catch (error) {
    if (error instanceof PiCompanionSnapshotError && (error.code === 'CANCELLED' || error.code === 'OWNER_CHANGED')) throw error;
    return false;
  }
}

/** The caller must prove the snapshot's Pi writer has stopped before calling dispose. */
export async function createPiCompanionSnapshot(options: {
  ownerRoot: string; sourcePath: string; assertCurrent(): void; signal: AbortSignal;
}): Promise<{ path: string; sourceVersion: string; assertUnchanged(): Promise<void>; bindWriter(nativePid: number): Promise<void>; dispose(): Promise<void> }> {
  const guard = makeGuard(options.assertCurrent, options.signal);
  let dir: string | undefined;
  let rootStat: BigIntStats | undefined;
  let dirStat: BigIntStats | undefined;
  let createdStat: BigIntStats | undefined;
  let stateStat: BigIntStats | undefined;
  let source: OpenFile | undefined;
  let output: FileHandle | undefined;
  let stateOutput: FileHandle | undefined;
  let completed = false;
  try {
    rootStat = await rootIdentity(options.ownerRoot, guard);
    const result = await withLock(options.ownerRoot, guard, async () => {
      await checkDirectory(options.ownerRoot, rootStat!, guard);
      source = await openFile(options.sourcePath, guard);
      dir = path.join(options.ownerRoot, `${PREFIX}${process.pid}-${randomBytes(16).toString('hex')}`);
      guard();
      mkdirSync(dir, { mode: 0o700 });
      dirStat = lstatSync(dir, { bigint: true });
      guard();
      if (!dirStat.isDirectory() || !privateMode(dirStat, 0o700n)) fail('INVALID_PATH');
      await checkDirectory(dir, dirStat, guard);
      const destination = path.join(dir, FILE);
      guard();
      output = await fs.open(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
      createdStat = fstatSync(output.fd, { bigint: true });
      guard();
      if (!createdStat.isFile() || createdStat.nlink !== 1n || !privateMode(createdStat, 0o600n) || sameIdentity(source.stat, createdStat)) fail('INVALID_PATH');
      const version = await hashFile(source, guard, output);
      await step(guard, () => output!.sync());
      await step(guard, () => output!.close());
      output = undefined;
      const snapshot = await openFile(destination, guard);
      try {
        if (!sameIdentity(createdStat, snapshot.stat) || await hashFile(snapshot, guard) !== version ||
            await hashFile(source, guard) !== version) fail('CHANGED');
        await checkFile(snapshot, guard);
        await checkDirectory(options.ownerRoot, rootStat!, guard);
        await checkDirectory(dir, dirStat, guard);
        const sourceStat = source.stat;
        const snapshotStat = snapshot.stat;
        await step(guard, () => snapshot.handle.close());
        await step(guard, () => source!.handle.close());
        source = undefined;
        const statePath = path.join(dir, STATE);
        guard();
        stateOutput = await fs.open(statePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
        stateStat = fstatSync(stateOutput.fd, { bigint: true });
        guard();
        if (!stateStat.isFile() || stateStat.nlink !== 1n || !privateMode(stateStat, 0o600n)) fail('INVALID_PATH');
        await step(guard, () => stateOutput!.writeFile('{\"state\":\"starting\"}'));
        await step(guard, () => stateOutput!.sync());
        await step(guard, () => stateOutput!.close());
        stateOutput = undefined;
        await syncDirectory(dir, guard);
        await syncDirectory(options.ownerRoot, guard);
        let disposed = false;
        return {
          path: destination,
          sourceVersion: version,
          async assertUnchanged() {
            guard();
            if (disposed) fail('UNAVAILABLE');
            let currentSource: OpenFile | undefined;
            let currentSnapshot: OpenFile | undefined;
            try {
              await checkDirectory(options.ownerRoot, rootStat!, guard);
              await checkDirectory(dir!, dirStat!, guard);
              currentSource = await openFile(options.sourcePath, guard);
              currentSnapshot = await openFile(destination, guard);
              if (!sameFile(sourceStat, currentSource.stat) || !sameFile(snapshotStat, currentSnapshot.stat) ||
                  await hashFile(currentSource, guard) !== version || await hashFile(currentSnapshot, guard) !== version) fail('CHANGED');
              await checkFile(currentSource, guard);
              await checkFile(currentSnapshot, guard);
              await checkDirectory(dir!, dirStat!, guard);
              await checkDirectory(options.ownerRoot, rootStat!, guard);
            } catch (error) {
              if (error instanceof PiCompanionSnapshotError) throw error;
              fail('CHANGED');
            } finally {
              await currentSource?.handle.close();
              await currentSnapshot?.handle.close();
            }
          },
          async bindWriter(nativePid: number) {
            guard();
            if (disposed) fail('UNAVAILABLE');
            requireLiveProcess(nativePid);
            try {
              await withLock(options.ownerRoot, guard, async () => {
                if (disposed) fail('UNAVAILABLE');
                await checkDirectory(options.ownerRoot, rootStat!, guard);
                await checkDirectory(dir!, dirStat!, guard);
                const previous = await readWriterState(statePath, guard);
                if (!stateStat || !sameIdentity(stateStat, previous.stat)) fail('CHANGED');
                if (previous.value.state === 'bound') {
                  if (previous.value.nativePid !== nativePid) fail('CHANGED');
                  requireLiveProcess(nativePid);
                  return;
                }
                const temporary = path.join(dir!, `.writer-${randomBytes(16).toString('hex')}.tmp`);
                let tempStat: BigIntStats | undefined;
                let tempHandle: FileHandle | undefined;
                let published = false;
                try {
                  guard();
                  tempHandle = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
                  tempStat = fstatSync(tempHandle.fd, { bigint: true });
                  guard();
                  if (!tempStat.isFile() || tempStat.nlink !== 1n || !privateMode(tempStat, 0o600n)) fail('INVALID_PATH');
                  await step(guard, () => tempHandle!.writeFile(JSON.stringify({ state: 'bound', nativePid })));
                  await step(guard, () => tempHandle!.sync());
                  await step(guard, () => tempHandle!.close());
                  tempHandle = undefined;
                  const current = await readWriterState(statePath, guard);
                  if (current.value.state !== 'starting' || !sameFile(previous.stat, current.stat)) fail('CHANGED');
                  await checkDirectory(dir!, dirStat!, guard);
                  requireLiveProcess(nativePid);
                  guard();
                  renameSync(temporary, statePath);
                  stateStat = tempStat;
                  published = true;
                  guard();
                  await syncDirectory(dir!, guard);
                } finally {
                  await tempHandle?.close().catch(() => {});
                  if (!published && tempStat) {
                    try {
                      await checkDirectory(options.ownerRoot, rootStat!, () => {});
                      await checkDirectory(dir!, dirStat!, () => {});
                      const current = await fs.lstat(temporary, { bigint: true });
                      if (current.isFile() && current.nlink === 1n && sameIdentity(current, tempStat)) await fs.unlink(temporary);
                    } catch { /* Preserve uncertain data. */ }
                  }
                }
              });
            } catch (error) {
              if (error instanceof PiCompanionSnapshotError) throw error;
              fail('UNAVAILABLE');
            }
          },
          async dispose() {
            if (disposed) return;
            // Cleanup is allowed after cancellation/owner turnover, but only for
            // this captured private root and the exact inode created above.
            const cleanupGuard = () => {
              try {
                const current = lstatSync(options.ownerRoot, { bigint: true });
                if (realpathSync(options.ownerRoot) !== options.ownerRoot || !current.isDirectory() ||
                    !sameIdentity(rootStat!, current) || current.mode !== rootStat!.mode || current.uid !== rootStat!.uid) fail('CHANGED');
              } catch (error) {
                if (error instanceof PiCompanionSnapshotError) throw error;
                fail('CHANGED');
              }
            };
            await withLock(options.ownerRoot, cleanupGuard, async () => {
              if (disposed) return;
              if (!await removeOwned(options.ownerRoot, rootStat!, dir!, dirStat!, snapshotStat, stateStat, cleanupGuard, () => { disposed = true; })) fail('CHANGED');
            });
          },
        };
      } finally { await snapshot.handle.close().catch(() => {}); }
    });
    completed = true;
    return result;
  } catch (error) {
    if (error instanceof PiCompanionSnapshotError) throw error;
    return fail('UNAVAILABLE');
  } finally {
    await stateOutput?.close().catch(() => {});
    await output?.close().catch(() => {});
    await source?.handle.close().catch(() => {});
    if (!completed && rootStat && dir && dirStat) await removeOwned(options.ownerRoot, rootStat, dir, dirStat, createdStat, stateStat);
  }
}

/** Reaps only exact private snapshots after both the host and bound Pi have exited. */
export async function cleanupPiCompanionSnapshots(options: {
  ownerRoot: string; assertCurrent(): void; signal: AbortSignal;
}): Promise<{ removed: number; retained: number }> {
  const guard = makeGuard(options.assertCurrent, options.signal);
  try {
    const root = await rootIdentity(options.ownerRoot, guard);
    return await withLock(options.ownerRoot, guard, async () => {
      await checkDirectory(options.ownerRoot, root, guard);
      const names = await step(guard, () => fs.readdir(options.ownerRoot));
      let removed = 0;
      let retained = 0;
      for (const name of names) {
        const match = NAME.exec(name);
        if (!match) continue;
        const pid = Number(match[1]);
        if (!Number.isInteger(pid) || pid <= 0 || pid > 2_147_483_647 || !processGone(pid)) { retained++; continue; }
        const dir = path.join(options.ownerRoot, name);
        try {
          const stat = await step(guard, () => fs.lstat(dir, { bigint: true }));
          if (!stat.isDirectory() || !privateMode(stat, 0o700n) || (process.platform !== 'win32' && stat.uid !== root.uid)) { retained++; continue; }
          await checkDirectory(dir, stat, guard);
          const children = await step(guard, () => fs.readdir(dir));
          if (children.length !== 2 || !children.includes(FILE) || !children.includes(STATE)) { retained++; continue; }
          const fileStat = await step(guard, () => fs.lstat(path.join(dir, FILE), { bigint: true }));
          if (!fileStat.isFile() || fileStat.nlink !== 1n || !privateMode(fileStat, 0o600n) ||
              (process.platform !== 'win32' && fileStat.uid !== root.uid)) { retained++; continue; }
          const writer = await readWriterState(path.join(dir, STATE), guard);
          if ((process.platform !== 'win32' && writer.stat.uid !== root.uid) || writer.value.state !== 'bound' ||
              !processGone(writer.value.nativePid) || !processGone(pid)) { retained++; continue; }
          guard();
          if (await removeOwned(options.ownerRoot, root, dir, stat, fileStat, writer.stat, guard)) removed++;
          else retained++;
          guard();
        } catch (error) {
          if (error instanceof PiCompanionSnapshotError && (error.code === 'CANCELLED' || error.code === 'OWNER_CHANGED')) throw error;
          retained++;
        }
      }
      return { removed, retained };
    });
  } catch (error) {
    if (error instanceof PiCompanionSnapshotError) throw error;
    fail('UNAVAILABLE');
  }
}
