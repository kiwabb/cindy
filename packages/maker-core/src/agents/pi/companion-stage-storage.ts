import { constants, promises as fs, type BigIntStats } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

const PREFIX = 'cindy-companion-stage-';
const MARKER = '.cindy-companion-owner.json';
const DIRECTORY_NAME = /^cindy-companion-stage-[A-Za-z0-9]{6}$/;
const MAX_SCAN_ENTRIES = 64;
const MAX_MARKER_BYTES = 8192;

type Identity = { dev: bigint; ino: bigint };
type Marker = {
  version: 1;
  state: 'starting' | 'active';
  hostPid: number;
  producerPid: number | null;
  rootDev: string;
  rootIno: string;
  dirDev: string;
  dirIno: string;
};

export interface PiCompanionStageDirectory {
  directory: string;
  bindProducer(pid: number): Promise<void>;
  cleanup(): Promise<void>;
}

export interface PiCompanionStageSweepGuard {
  assertCurrent(): void;
  signal: AbortSignal;
}

function assertSweepGuard(guard?: PiCompanionStageSweepGuard): void {
  guard?.signal.throwIfAborted();
  guard?.assertCurrent();
}

function sameIdentity(stat: BigIntStats, expected: Identity): boolean {
  return stat.dev === expected.dev && stat.ino === expected.ino;
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function confirmedGone(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

async function syncDirectory(directory: string): Promise<void> {
  // Node cannot open directory handles for fsync on Windows. A missing or
  // rolled-back marker remains unknown and is never eligible for sweeping.
  if (process.platform === 'win32') return;
  const fd = await fs.open(directory, constants.O_RDONLY);
  try { await fd.sync(); } finally { await fd.close(); }
}

async function verifyRoot(root: string, expected?: Identity): Promise<BigIntStats> {
  const stat = await fs.lstat(root, { bigint: true });
  if (!stat.isDirectory() || (expected && !sameIdentity(stat, expected))) {
    throw new Error('Pi companion temporary root changed');
  }
  if (process.platform !== 'win32'
      && ((stat.mode & 0o077n) !== 0n || (process.getuid && stat.uid !== BigInt(process.getuid())))) {
    throw new Error('Pi companion temporary root is not private to the host owner');
  }
  return stat;
}

async function readMarker(file: string, guard?: PiCompanionStageSweepGuard): Promise<unknown> {
  assertSweepGuard(guard);
  const entry = await fs.lstat(file, { bigint: true });
  assertSweepGuard(guard);
  if (!entry.isFile()) return undefined;
  const fd = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    assertSweepGuard(guard);
    const stat = await fd.stat({ bigint: true });
    assertSweepGuard(guard);
    if (!stat.isFile() || !sameIdentity(stat, entry) || stat.size > BigInt(MAX_MARKER_BYTES)) return undefined;
    const content = await fd.readFile('utf8');
    assertSweepGuard(guard);
    return JSON.parse(content) as unknown;
  } finally {
    await fd.close();
  }
}

async function sweepStale(root: string, rootIdentity: Identity, guard?: PiCompanionStageSweepGuard): Promise<void> {
  assertSweepGuard(guard);
  const iterator = await fs.opendir(root);
  try {
    assertSweepGuard(guard);
    await verifyRoot(root, rootIdentity);
    assertSweepGuard(guard);
  } catch (error) { await iterator.close(); throw error; }
  let visited = 0;
  for await (const entry of iterator) {
    assertSweepGuard(guard);
    if (++visited > MAX_SCAN_ENTRIES) break;
    if (!entry.isDirectory() || !DIRECTORY_NAME.test(entry.name)) continue;
    const directory = path.join(root, entry.name);
    try {
      await verifyRoot(root, rootIdentity);
      assertSweepGuard(guard);
      const stat = await fs.lstat(directory, { bigint: true });
      assertSweepGuard(guard);
      if (!stat.isDirectory()) continue;
      const raw = await readMarker(path.join(directory, MARKER), guard);
      assertSweepGuard(guard);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const marker = raw as Partial<Marker>;
      if (marker.version !== 1 || marker.state !== 'active'
          || marker.rootDev !== String(rootIdentity.dev) || marker.rootIno !== String(rootIdentity.ino)
          || marker.dirDev !== String(stat.dev) || marker.dirIno !== String(stat.ino)
          || !confirmedGone(marker.hostPid) || !confirmedGone(marker.producerPid)) continue;
      await verifyRoot(root, rootIdentity);
      assertSweepGuard(guard);
      const latest = await fs.lstat(directory, { bigint: true });
      assertSweepGuard(guard);
      if (!latest.isDirectory() || !sameIdentity(latest, stat)) continue;
      await fs.rm(directory, { recursive: true, force: true });
      assertSweepGuard(guard);
    } catch (error) {
      assertSweepGuard(guard);
      // Invalid or vanished ownership cannot authorize deletion; real I/O
      // failures propagate so the host can report and retry cleanup.
      const code = (error as NodeJS.ErrnoException)?.code;
      if (error instanceof SyntaxError || code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') continue;
      throw error;
    }
  }
  assertSweepGuard(guard);
}

async function stageRootIdentity(
  tempRoot: string,
  nativeSessionsDirectory: string,
  guard?: PiCompanionStageSweepGuard,
): Promise<{ root: string; rootIdentity: Identity }> {
  assertSweepGuard(guard);
  if (!path.isAbsolute(tempRoot) || !path.isAbsolute(nativeSessionsDirectory)) {
    throw new Error('Pi companion temporary root must be an absolute owner-scoped directory');
  }
  const root = path.resolve(tempRoot);
  const sessions = path.resolve(nativeSessionsDirectory);
  const canonical = await fs.realpath(root);
  assertSweepGuard(guard);
  if (isWithin(root, sessions) || isWithin(sessions, root) || canonical !== root) {
    throw new Error('Pi companion temporary root must be canonical and separate from native sessions');
  }
  const rootStat = await verifyRoot(root);
  assertSweepGuard(guard);
  const rootIdentity = { dev: rootStat.dev, ino: rootStat.ino };
  return { root, rootIdentity };
}

/** Recover only stage directories whose original host and producer are both gone. */
export async function sweepPiCompanionStageDirectories(
  tempRoot: string,
  nativeSessionsDirectory: string,
  guard?: PiCompanionStageSweepGuard,
): Promise<void> {
  try {
    const { root, rootIdentity } = await stageRootIdentity(tempRoot, nativeSessionsDirectory, guard);
    await sweepStale(root, rootIdentity, guard);
  } catch (error) {
    assertSweepGuard(guard);
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

export async function createPiCompanionStageDirectory(
  tempRoot: string,
  nativeSessionsDirectory: string,
  guard?: PiCompanionStageSweepGuard,
): Promise<PiCompanionStageDirectory> {
  const { root, rootIdentity } = await stageRootIdentity(tempRoot, nativeSessionsDirectory, guard);
  assertSweepGuard(guard);
  await verifyRoot(root, rootIdentity);
  assertSweepGuard(guard);
  const directory = await fs.mkdtemp(path.join(root, PREFIX));
  const dirStat = await fs.lstat(directory, { bigint: true });
  const dirIdentity = { dev: dirStat.dev, ino: dirStat.ino };
  const marker: Marker = {
    version: 1, state: 'starting', hostPid: process.pid, producerPid: null,
    rootDev: String(rootIdentity.dev), rootIno: String(rootIdentity.ino),
    dirDev: String(dirIdentity.dev), dirIno: String(dirIdentity.ino),
  };
  const cleanup = async (): Promise<void> => {
    await verifyRoot(root, rootIdentity);
    let current: BigIntStats;
    try { current = await fs.lstat(directory, { bigint: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    if (!current.isDirectory() || !sameIdentity(current, dirIdentity)) {
      throw new Error('Pi companion temporary directory ownership changed');
    }
    await fs.rm(directory, { recursive: true, force: true });
  };
  try {
    const fd = await fs.open(path.join(directory, MARKER), 'wx', 0o600);
    try { await fd.writeFile(JSON.stringify(marker)); await fd.sync(); } finally { await fd.close(); }
    await syncDirectory(directory);
    await syncDirectory(root);
  } catch (error) {
    await cleanup();
    throw error;
  }
  return {
    directory,
    async bindProducer(pid) {
      if (marker.state !== 'starting' || !Number.isSafeInteger(pid) || pid <= 0) {
        throw new Error('Invalid Pi companion producer identity');
      }
      await verifyRoot(root, rootIdentity);
      const current = await fs.lstat(directory, { bigint: true });
      if (!current.isDirectory() || !sameIdentity(current, dirIdentity)) {
        throw new Error('Pi companion temporary directory ownership changed');
      }
      const temporary = path.join(directory, `.cindy-owner-${randomBytes(16).toString('hex')}.tmp`);
      try {
        const fd = await fs.open(temporary, 'wx', 0o600);
        try {
          await fd.writeFile(JSON.stringify({ ...marker, state: 'active', producerPid: pid }));
          await fd.sync();
        } finally { await fd.close(); }
        await fs.rename(temporary, path.join(directory, MARKER));
        await syncDirectory(directory);
        marker.state = 'active';
        marker.producerPid = pid;
      } finally {
        await fs.rm(temporary, { force: true });
      }
    },
    cleanup,
  };
}
