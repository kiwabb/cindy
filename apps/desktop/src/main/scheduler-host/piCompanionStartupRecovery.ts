import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Maker } from '@cindy/maker-core';
import type { DbClient } from '../localDb/client/DbClient.js';
import { dataOwnerStorageKey } from '../dataOwnerPath.js';
import { withBotProfileLocks } from '../maker-ipc/botProfileLock.js';
import { withCompanionAdoptionLock } from '../maker-ipc/sendToSessionLock.js';
import { withSecurityBoundaryLock } from '../device-link/crossProcessLock.js';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import { createPiCompanionColdRecoveryBridge } from './piCompanionAdoptionBridge.js';
import { cleanupPiCompanionSnapshots, resolvePiCompanionPrivateRoot } from './piCompanionSnapshot.js';
import type { PiCompanionCandidate } from './piCompanionAdoption.js';

const MAX_JOURNAL_BYTES = 4 * 1024 * 1024;
const id = z.string().min(1).max(512);
const nativeVersion = z.strictObject({
  path: z.string().min(1).max(32_768), leaf: id.nullable(), version: z.string().regex(/^[a-f0-9]{64}$/),
});
const journalSchema = z.strictObject({
  schema: z.literal(1), ownerId: id, sessionId: id,
  entries: z.array(z.strictObject({
    phase: z.enum(['prepared', 'switch-intent', 'suppressed', 'restore-intent', 'commit-restore-intent', 'commit-intent', 'committed', 'abandoned']),
    candidate: z.strictObject({
      attemptId: id, clientId: id, ownerId: id, botId: id, sessionId: id, runtimeInstanceId: id,
      authorityToken: id, inputToken: id, hostPid: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      nativePid: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), source: nativeVersion.nullable(),
      fork: nativeVersion, triggerEntryId: id, assistantEntryId: id, responseHash: z.string().regex(/^[a-f0-9]{64}$/),
      // Legacy journals omit the witness; both absent and explicit null authorize no patch.
      systemPatchHash: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
    }),
  })),
});
/** Atomic journal replacements can be inspected without creating a lock or any directory. */
async function readJournalState(ownerRoot: string, ownerId: string, sessionId: string): Promise<{ pending: boolean; botId: string } | null> {
  const directory = path.join(ownerRoot, 'pi-companion-adoption');
  const key = createHash('sha256').update(JSON.stringify([ownerId, sessionId])).digest('hex');
  const file = path.join(directory, `${key}.json`);
  try {
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('PI_ADOPTION_JOURNAL_INVALID');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (await fs.realpath(ownerRoot) !== ownerRoot || await fs.realpath(directory) !== directory) {
    throw Error('PI_ADOPTION_JOURNAL_INVALID');
  }
  try { await fs.lstat(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const bytes = await readBoundedFileNoFollow(file, MAX_JOURNAL_BYTES, {
    containWithin: directory, nonBlocking: true, rejectHardLinks: true,
  });
  if (!bytes) throw Error('PI_ADOPTION_JOURNAL_INVALID');
  const value = journalSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  if (value.ownerId !== ownerId || value.sessionId !== sessionId || value.entries.some(({ candidate }) =>
    candidate.ownerId !== ownerId || candidate.sessionId !== sessionId ||
    (candidate.source !== null && !path.isAbsolute(candidate.source.path)) || !path.isAbsolute(candidate.fork.path))) {
    throw Error('PI_ADOPTION_JOURNAL_INVALID');
  }
  const pending = value.entries.filter(entry => entry.phase !== 'committed' && entry.phase !== 'abandoned');
  if (pending.length > 1 || new Set(value.entries.map(entry => entry.candidate.attemptId)).size !== value.entries.length ||
      new Set(value.entries.map(entry => entry.candidate.clientId)).size !== value.entries.length) throw Error('PI_ADOPTION_JOURNAL_INVALID');
  const botId = (pending[0] ?? value.entries[value.entries.length - 1])?.candidate.botId;
  return botId ? { pending: pending.length !== 0, botId } : null;
}

interface WriterClaim { token: string; pid: number; nativePid: number | null }
const localClaims = new Map<string, Set<string>>();
const claimKey = (ownerRoot: string, ownerId: string, sessionId: string) => JSON.stringify([ownerRoot, ownerId, sessionId]);

async function withWriterGate<T>(ownerRoot: string, ownerId: string, sessionId: string,
  run: (claims: WriterClaim[], save: (claims: WriterClaim[]) => Promise<void>) => Promise<T>): Promise<T> {
  if (!path.isAbsolute(ownerRoot) || path.normalize(ownerRoot) !== ownerRoot || await fs.realpath(ownerRoot) !== ownerRoot) {
    throw Error('PI_ADOPTION_PRIVATE_ROOT_REQUIRED');
  }
  const directory = path.join(ownerRoot, 'pi-companion-writers');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  if (await fs.realpath(directory) !== directory) throw Error('PI_ADOPTION_PRIVATE_ROOT_REDIRECTED');
  const key = createHash('sha256').update(JSON.stringify([ownerId, sessionId])).digest('hex');
  const file = path.join(directory, `${key}.json`);
  return withSecurityBoundaryLock(`${file}.lock`, { label: 'pi-companion-writer' }, async status => {
    if (!status.held) throw Error('PI_ADOPTION_WRITER_BUSY');
    if (await fs.realpath(ownerRoot) !== ownerRoot || await fs.realpath(directory) !== directory) throw Error('PI_ADOPTION_PRIVATE_ROOT_REDIRECTED');
    let present = true;
    try { await fs.lstat(file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      present = false;
    }
    let claims: WriterClaim[] = [];
    if (present) {
      const bytes = await readBoundedFileNoFollow(file, 1024 * 1024, { containWithin: directory, nonBlocking: true, rejectHardLinks: true });
      if (!bytes) throw Error('PI_ADOPTION_WRITER_INVALID');
      const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (!Array.isArray(value) || value.some(item => !item || typeof item !== 'object' ||
          typeof item.token !== 'string' || !/^[0-9a-f-]{36}$/.test(item.token) ||
          !Number.isSafeInteger(item.pid) || item.pid <= 0 ||
          (item.nativePid !== null && (!Number.isSafeInteger(item.nativePid) || item.nativePid <= 0))) ||
          new Set(value.map(item => item.token)).size !== value.length) throw Error('PI_ADOPTION_WRITER_INVALID');
      claims = value;
    }
    const save = async (next: WriterClaim[]) => {
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        const handle = await fs.open(temp, 'wx', 0o600);
        try { await handle.writeFile(JSON.stringify(next)); await handle.sync(); } finally { await handle.close(); }
        if (await fs.realpath(directory) !== directory || await fs.realpath(ownerRoot) !== ownerRoot) throw Error('PI_ADOPTION_PRIVATE_ROOT_REDIRECTED');
        await fs.rename(temp, file);
        if (process.platform !== 'win32') {
          const dir = await fs.open(directory, 'r');
          try { await dir.sync(); } finally { await dir.close(); }
        }
      } finally { await fs.rm(temp, { force: true }); }
    };
    return run(claims, save);
  });
}

/** Older app versions do not register claims; mixed-version processes cannot be proven safe. */
export function getPiCompanionRuntimeClaim(ownerRoot: string, ownerId: string, sessionId: string): string | null {
  const claims = localClaims.get(claimKey(ownerRoot, ownerId, sessionId));
  return claims?.size === 1 ? claims.values().next().value ?? null : null;
}

/** Hold the startup registration gate throughout native switching and the SQLite CAS. */
export async function withPiCompanionWriterExclusion<T>(
  ownerRoot: string, ownerId: string, sessionId: string, currentRuntimeClaim: string | null, action: () => Promise<T>,
): Promise<T> {
  return withWriterGate(ownerRoot, ownerId, sessionId, async (claims, save) => {
    if (currentRuntimeClaim !== null && !localClaims.get(claimKey(ownerRoot, ownerId, sessionId))?.has(currentRuntimeClaim)) {
      throw Error('PI_ADOPTION_WRITER_CHANGED');
    }
    const exited = (pid: number) => {
      if (pid === process.pid) return false;
      try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
    };
    const remaining = claims.filter(claim => claim.token === currentRuntimeClaim ||
      claim.nativePid === null || !exited(claim.pid) || !exited(claim.nativePid));
    if (remaining.length !== claims.length) await save(remaining);
    if (remaining.some(claim => claim.token !== currentRuntimeClaim) ||
        (currentRuntimeClaim !== null && !remaining.some(claim =>
          claim.token === currentRuntimeClaim && claim.pid === process.pid && claim.nativePid !== null))) {
      throw Error('PI_ADOPTION_WRITER_BUSY');
    }
    return action();
  });
}

async function ensureWriterOwnerRoot(context: Context): Promise<void> {
  const check = () => { if (!context.isCurrent()) throw Error('PI_ADOPTION_OWNER_CHANGED'); };
  check();
  try {
    await fs.lstat(context.ownerRoot);
    check();
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const base = context.userDataRoot;
  if (!base || !path.isAbsolute(base) || path.normalize(base) !== base ||
      context.ownerRoot !== path.join(base, 'owners', dataOwnerStorageKey(context.ownerId))) {
    throw Error('PI_ADOPTION_PRIVATE_ROOT_REQUIRED');
  }
  const verify = async (directory: string) => {
    check();
    const stat = await fs.lstat(directory, { bigint: true });
    check();
    if (!stat.isDirectory() || stat.isSymbolicLink() ||
        (process.platform !== 'win32' && stat.uid !== BigInt(process.getuid!())) ||
        await fs.realpath(directory) !== directory) throw Error('PI_ADOPTION_PRIVATE_ROOT_REDIRECTED');
    check();
    return stat;
  };
  const same = (a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }) =>
    a.dev !== 0n && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
  const baseBefore = await verify(base);
  const owners = path.join(base, 'owners');
  try { await fs.mkdir(owners, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  check();
  const ownersBefore = await verify(owners);
  if (!same(baseBefore, await verify(base))) throw Error('PI_ADOPTION_PRIVATE_ROOT_REDIRECTED');
  try { await fs.mkdir(context.ownerRoot, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  check();
  await verify(context.ownerRoot);
  if (!same(ownersBefore, await verify(owners)) || !same(baseBefore, await verify(base))) {
    throw Error('PI_ADOPTION_PRIVATE_ROOT_REDIRECTED');
  }
}

interface RegisteredWriter { setNativePid(pid: number): Promise<void>; release(): Promise<void> }
async function registerWriter(context: Context, sessionId: string, initiallyMissing: boolean): Promise<RegisteredWriter | null> {
  const { ownerRoot, ownerId } = context;
  const token = randomUUID();
  const key = claimKey(ownerRoot, ownerId, sessionId);
  await ensureWriterOwnerRoot(context);
  const registered = await withWriterGate(ownerRoot, ownerId, sessionId, async (claims, save) => {
    if (!context.isCurrent()) throw Error('PI_ADOPTION_OWNER_CHANGED');
    const journal = await readJournalState(ownerRoot, ownerId, sessionId);
    if (journal?.pending) throw Error('PI_ADOPTION_RECOVERY_PENDING');
    if (!context.isCurrent()) throw Error('PI_ADOPTION_OWNER_CHANGED');
    const session = await context.db.queryOne<{ source: string; remoteHostId: string | null; agentDeviceId: string | null }>(
      'SELECT source, remote_host_id AS remoteHostId, agent_device_id AS agentDeviceId FROM sessions WHERE id = ?', [sessionId],
    );
    if (!context.isCurrent()) throw Error('PI_ADOPTION_OWNER_CHANGED');
    if (session?.remoteHostId || session?.agentDeviceId) return false;
    if (session && session.source !== 'bot' && !initiallyMissing) throw Error('PI_ADOPTION_TARGET_CHANGED');
    await save([...claims, { token, pid: process.pid, nativePid: null }]);
    return true;
  });
  if (!registered) return null;
  let local = localClaims.get(key);
  if (!local) { local = new Set(); localClaims.set(key, local); }
  local.add(token);
  let released = false;
  return {
    async setNativePid(pid) {
      if (!Number.isSafeInteger(pid) || pid <= 0) throw Error('PI_ADOPTION_WRITER_INVALID');
      await withWriterGate(ownerRoot, ownerId, sessionId, async (claims, save) => {
        if (!context.isCurrent()) throw Error('PI_ADOPTION_OWNER_CHANGED');
        const claim = claims.find(value => value.token === token && value.pid === process.pid);
        if (!claim || claim.nativePid !== null) throw Error('PI_ADOPTION_WRITER_CHANGED');
        claim.nativePid = pid;
        await save(claims);
      });
    },
    async release() {
      if (released) return;
      await withWriterGate(ownerRoot, ownerId, sessionId, async (claims, save) => {
        if (claims.some(claim => claim.token === token && claim.pid !== process.pid)) throw Error('PI_ADOPTION_WRITER_CHANGED');
        await save(claims.filter(claim => claim.token !== token));
      });
      released = true;
      local!.delete(token);
      if (!local!.size && localClaims.get(key) === local) localClaims.delete(key);
    },
  };
}

type Target = { botId: string; sdkSessionId: string | null; profileVersion: number; currentVersion: number };
type Context = {
  ownerRoot: string;
  userDataRoot?: string;
  ownerId: string;
  ownerKey: string;
  db: DbClient;
  maker: Maker;
  piSessionsRoot: string;
  isCurrent(): boolean;
  sweepStages?(tempRoot: string, nativeSessionsDirectory: string, guard: { assertCurrent(): void; signal: AbortSignal }): Promise<void>;
  onRecovered?(sessionId: string): void;
};

/** One owner-bound cleanup per epoch; never retain a polling task. */
export function createPiCompanionSnapshotCleanup(
  subscribe: (onInvalidated: () => void) => () => void,
  onError: (error: unknown) => void,
  cleanup = cleanupPiCompanionSnapshots,
  enqueue = (run: () => void) => {
    const timer = setTimeout(run, 1_000);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
  resolveRoot = (ownerRoot: string) => resolvePiCompanionPrivateRoot(ownerRoot, false),
) {
  let owner: string | null = null;
  return (context: Pick<Context, 'ownerRoot' | 'ownerKey' | 'isCurrent' | 'piSessionsRoot' | 'sweepStages'>) => {
    if (owner === context.ownerKey) return;
    owner = context.ownerKey;
    const controller = new AbortController();
    let cancel = () => {};
    const unsubscribe = subscribe(() => {
      controller.abort();
      cancel();
      unsubscribe();
      if (owner === context.ownerKey) owner = null;
    });
    cancel = enqueue(() => {
      const assertCurrent = () => {
        controller.signal.throwIfAborted();
        if (!context.isCurrent()) throw Error('PI_ADOPTION_OWNER_CHANGED');
      };
      void (async () => {
        assertCurrent();
        let privateRoot: string | null;
        try { privateRoot = resolveRoot(context.ownerRoot); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          assertCurrent();
          return;
        }
        assertCurrent();
        if (!privateRoot) return;
        try {
          await cleanup({ ownerRoot: privateRoot, signal: controller.signal, assertCurrent });
        } catch (error) {
          assertCurrent();
          onError(error);
        }
        assertCurrent();
        await context.sweepStages?.(privateRoot, context.piSessionsRoot, { signal: controller.signal, assertCurrent });
      })().catch(error => {
        if (controller.signal.aborted) return;
        if (!context.isCurrent() && owner === context.ownerKey) owner = null;
        else onError(error);
      }).finally(unsubscribe);
    });
  };
}

async function readTarget(db: DbClient, sessionId: string, requireLocalPi = false): Promise<Target | undefined> {
  return db.queryOne<Target>(
    `SELECT b.id AS botId, s.sdk_session_id AS sdkSessionId, l.profile_version AS profileVersion, b.current_version AS currentVersion
       FROM sessions s JOIN bot_session_links l ON l.session_id = s.id
       JOIN bot_profiles b ON b.id = l.bot_id
      WHERE s.id = ? AND s.status = 'active' AND s.source = 'bot'
        AND l.role = 'canonical' AND l.archived_at IS NULL AND b.status = 'active'
        ${requireLocalPi ? "AND s.agent_kind = 'pi' AND s.remote_host_id IS NULL AND s.agent_device_id IS NULL AND b.current_version = l.profile_version" : ''}`, [sessionId],
  );
}

async function assertTerminalTarget(context: Context, sessionId: string, botId: string): Promise<void> {
  const target = await readTarget(context.db, sessionId);
  if (!context.isCurrent() || !target || target.botId !== botId) throw Error('PI_ADOPTION_TARGET_CHANGED');
}

function assertTrustedCandidate(candidate: PiCompanionCandidate, context: Context, sessionId: string, target: Target): void {
  if (candidate.ownerId !== context.ownerId || candidate.sessionId !== sessionId || candidate.botId !== target.botId ||
      (target.sdkSessionId !== (candidate.source?.path ?? null) && target.sdkSessionId !== candidate.fork.path)) {
    throw Error('PI_ADOPTION_CANDIDATE_UNTRUSTED');
  }
  if (!/^cindy-companion-[0-9a-f]{32}\.jsonl$/.test(path.basename(candidate.fork.path))) {
    throw Error('PI_ADOPTION_CANDIDATE_UNTRUSTED');
  }
  const files = candidate.source ? [candidate.source.path, candidate.fork.path] : [candidate.fork.path];
  if (candidate.source) {
    // A nonempty source is bound to the captured DB pointer; its native fork is
    // published alongside it, including for explicit Pi resumes outside our home.
    if (path.dirname(candidate.source.path) !== path.dirname(candidate.fork.path)) throw Error('PI_ADOPTION_CANDIDATE_UNTRUSTED');
  } else {
    const root = context.piSessionsRoot;
    if (!path.isAbsolute(root) || path.normalize(root) !== root || realpathSync(root) !== root ||
        path.dirname(candidate.fork.path) !== root) throw Error('PI_ADOPTION_CANDIDATE_UNTRUSTED');
  }
  for (const file of files) {
    if (!path.isAbsolute(file) || path.normalize(file) !== file || path.extname(file) !== '.jsonl' ||
        realpathSync(file) !== file) throw Error('PI_ADOPTION_CANDIDATE_UNTRUSTED');
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw Error('PI_ADOPTION_CANDIDATE_UNTRUSTED');
  }
}

/** One deferred worker per owner/session; ordinary startup never waits for a cold lease. */
export function createPiCompanionStartupRecovery(capture: () => Context, scheduleJob = (run: () => Promise<void>, delay: number) => {
  const timer = setTimeout(() => { void run(); }, delay);
  timer.unref?.();
}) {
  const jobs = new Map<string, object>();
  function schedule(context: Context, sessionId: string): void {
    const key = JSON.stringify([context.ownerKey, sessionId]);
    if (jobs.has(key)) return;
    const job = {};
    jobs.set(key, job);
    let delay = 1_000;
    const later = () => {
      scheduleJob(run, delay);
      delay = Math.min(delay * 2, 30_000);
    };
    const run = async () => {
      if (jobs.get(key) !== job) return;
      if (!context.isCurrent()) { jobs.delete(key); return; }
      try {
        let lease: { release(): void } | null = null;
        let target: Target | undefined;
        const assertCurrent = () => {
          if (!context.isCurrent() || !lease || !target) throw Error('PI_ADOPTION_OWNER_CHANGED');
        };
        const bridge = createPiCompanionColdRecoveryBridge({
          ownerRoot: context.ownerRoot, ownerId: context.ownerId, db: context.db,
          assertCurrent,
          assertTrustedCandidate: candidate => { assertCurrent(); assertTrustedCandidate(candidate, context, sessionId, target!); },
          withLock: async <T>(id: string, action: () => Promise<T>): Promise<T> => {
            if (id !== sessionId || !context.isCurrent()) throw Error('PI_ADOPTION_OWNER_CHANGED');
            const initial = await readTarget(context.db, sessionId, true);
            if (!initial || !context.isCurrent()) throw Error('PI_ADOPTION_TARGET_CHANGED');
            return withBotProfileLocks([initial.botId], () => withCompanionAdoptionLock(sessionId, async () => {
              if (!context.isCurrent()) throw Error('PI_ADOPTION_OWNER_CHANGED');
              target = await readTarget(context.db, sessionId, true);
              if (!target || JSON.stringify(target) !== JSON.stringify(initial) || !context.isCurrent()) throw Error('PI_ADOPTION_TARGET_CHANGED');
              lease = context.maker.tryAcquireColdPiCommit(sessionId);
              if (!lease) throw Error('PI_ADOPTION_SESSION_BUSY');
              try {
                assertCurrent();
                return await withPiCompanionWriterExclusion(context.ownerRoot, context.ownerId, sessionId, null, action);
              }
              finally { lease.release(); lease = null; target = undefined; }
            }));
          },
          coldWriterAbsent: async () => { assertCurrent(); return true; },
          isCommitQuiesced: () => false,
        });
        const attempt = await bridge.pendingAttempt(sessionId);
        if (!attempt || (await bridge.recoverCold(sessionId, attempt)).status !== 'blocked') {
          const journal = await readJournalState(context.ownerRoot, context.ownerId, sessionId);
          if (!journal || journal.pending) throw Error('PI_ADOPTION_RECOVERY_REQUIRED');
          await assertTerminalTarget(context, sessionId, journal.botId);
          if (context.isCurrent()) context.onRecovered?.(sessionId);
          if (jobs.get(key) === job) jobs.delete(key);
          return;
        }
      } catch {
        // Uncertain evidence, a busy writer, or a deleted profile must never release the journal.
      }
      if (!context.isCurrent()) { jobs.delete(key); return; }
      later();
    };
    later();
  }
  return async function guardPiCompanionStartup(sessionId: string, claimWriter: boolean): Promise<RegisteredWriter | null> {
    const context = capture();
    if (!context.isCurrent()) throw Error('PI_ADOPTION_OWNER_CHANGED');
    const journal = await readJournalState(context.ownerRoot, context.ownerId, sessionId);
    if (!context.isCurrent()) throw Error('PI_ADOPTION_OWNER_CHANGED');
    if (journal?.pending) {
      schedule(context, sessionId);
      throw Error('PI_ADOPTION_RECOVERY_PENDING');
    }
    if (!claimWriter) return null;
    const session = await context.db.queryOne<{ source: string; remoteHostId: string | null; agentDeviceId: string | null }>(
      'SELECT source, remote_host_id AS remoteHostId, agent_device_id AS agentDeviceId FROM sessions WHERE id = ?', [sessionId],
    );
    if (!context.isCurrent()) throw Error('PI_ADOPTION_OWNER_CHANGED');
    if (session && (session.source !== 'bot' || session.remoteHostId || session.agentDeviceId)) return null;
    try {
      return await registerWriter(context, sessionId, !session);
    } catch (error) {
      if (error instanceof Error && error.message === 'PI_ADOPTION_RECOVERY_PENDING') schedule(context, sessionId);
      throw error;
    }
  };
}
