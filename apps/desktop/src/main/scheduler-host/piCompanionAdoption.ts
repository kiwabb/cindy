import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, renameSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { withSecurityBoundaryLock } from '../device-link/crossProcessLock.js';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';

const id = z.string().min(1).max(512);
/** version is the SHA-256 of the complete native transcript, in lowercase hex. */
const nativeVersion = z.strictObject({
  path: z.string().min(1).max(32_768), leaf: id.nullable(), version: z.string().regex(/^[a-f0-9]{64}$/),
});
const candidateSchema = z.strictObject({
  attemptId: id, clientId: id, ownerId: id, botId: id, sessionId: id,
  runtimeInstanceId: id, authorityToken: id, inputToken: id,
  // Evidence references only; never signal or kill either process during recovery.
  hostPid: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  nativePid: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  source: nativeVersion.nullable(), fork: nativeVersion, triggerEntryId: id, assistantEntryId: id,
  responseHash: z.string().regex(/^[a-f0-9]{64}$/),
  // Optional for older journals: missing witness authorizes no system patch.
  systemPatchHash: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
});
const entrySchema = z.strictObject({
  candidate: candidateSchema,
  phase: z.enum(['prepared', 'switch-intent', 'suppressed', 'restore-intent', 'commit-restore-intent', 'commit-intent', 'committed', 'abandoned']),
});
const journalSchema = z.strictObject({
  schema: z.literal(1), ownerId: id, sessionId: id, entries: z.array(entrySchema),
});
export type PiCompanionCandidate = z.infer<typeof candidateSchema>;
type Entry = z.infer<typeof entrySchema>;
type Journal = z.infer<typeof journalSchema>;
export type PiCompanionNativeVersion = z.infer<typeof nativeVersion>;

export interface PiCompanionAdoptionJournal {
  read(): Promise<Journal>;
  write(value: Journal): Promise<void>;
}
export interface PiCompanionAdoptionStore {
  withSession<T>(sessionId: string, run: (journal: PiCompanionAdoptionJournal) => Promise<T>): Promise<T>;
}

const MAX_JOURNAL_BYTES = 4 * 1024 * 1024;
const MAX_TERMINAL_ENTRIES = 128;
const isPending = (entry: Entry) => entry.phase !== 'committed' && entry.phase !== 'abandoned';
const sameNative = (a: PiCompanionNativeVersion | null, b: PiCompanionNativeVersion | null) =>
  a === null || b === null ? a === b : a.path === b.path && a.leaf === b.leaf && a.version === b.version;
const sameCandidate = (a: PiCompanionCandidate, b: PiCompanionCandidate) =>
  JSON.stringify(a) === JSON.stringify(b);

/** Private, owner-scoped journal. The callback holds the cross-process lock until it settles. */
export function createPiCompanionAdoptionStore(options: {
  ownerRoot: string;
  ownerId: string;
  assertCurrent(): void;
}): PiCompanionAdoptionStore {
  const ownerId = id.parse(options.ownerId);
  const root = path.resolve(options.ownerRoot);
  if (!path.isAbsolute(options.ownerRoot) || root !== options.ownerRoot) throw Error('PI_ADOPTION_PRIVATE_ROOT_REQUIRED');
  const directory = path.join(root, 'pi-companion-adoption');

  return {
    async withSession<T>(sessionId: string, run: (journal: PiCompanionAdoptionJournal) => Promise<T>): Promise<T> {
      id.parse(sessionId);
      options.assertCurrent();
      if (realpathSync(root) !== root) throw Error('PI_ADOPTION_PRIVATE_ROOT_REDIRECTED');
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      if (await fs.realpath(directory) !== directory) throw Error('PI_ADOPTION_PRIVATE_ROOT_REDIRECTED');
      const key = createHash('sha256').update(JSON.stringify([ownerId, sessionId])).digest('hex');
      const file = path.join(directory, `${key}.json`);
      return withSecurityBoundaryLock(`${file}.lock`, { label: 'pi-companion-adoption' }, async lock => {
        if (!lock.held) throw Error('PI_ADOPTION_JOURNAL_BUSY');
        const check = () => {
          options.assertCurrent();
          if (realpathSync(root) !== root || realpathSync(directory) !== directory) throw Error('PI_ADOPTION_PRIVATE_ROOT_REDIRECTED');
        };
        const validate = (value: unknown): Journal => {
          const parsed = journalSchema.parse(value);
          if (parsed.ownerId !== ownerId || parsed.sessionId !== sessionId || parsed.entries.some(entry =>
            entry.candidate.ownerId !== ownerId || entry.candidate.sessionId !== sessionId ||
            (entry.candidate.source !== null && !path.isAbsolute(entry.candidate.source.path)) || !path.isAbsolute(entry.candidate.fork.path))) {
            throw Error('PI_ADOPTION_JOURNAL_INVALID');
          }
          if (new Set(parsed.entries.map(entry => entry.candidate.attemptId)).size !== parsed.entries.length ||
              new Set(parsed.entries.map(entry => entry.candidate.clientId)).size !== parsed.entries.length ||
              parsed.entries.filter(isPending).length > 1) throw Error('PI_ADOPTION_JOURNAL_INVALID');
          return parsed;
        };
        const read = async () => {
          check();
          try {
            const stat = await fs.lstat(file);
            if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw Error('PI_ADOPTION_JOURNAL_INVALID');
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
              check();
              return { schema: 1 as const, ownerId, sessionId, entries: [] };
            }
            throw error;
          }
          const bytes = await readBoundedFileNoFollow(file, MAX_JOURNAL_BYTES, {
            containWithin: directory, nonBlocking: true, rejectHardLinks: true,
          });
          if (!bytes) throw Error('PI_ADOPTION_JOURNAL_INVALID');
          const value = validate(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
          check();
          return value;
        };
        const write = async (value: Journal) => {
          check();
          const persisted = validate(value);
          let excess = persisted.entries.filter(entry => !isPending(entry)).length - MAX_TERMINAL_ENTRIES;
          // Pending transactions are never evicted. Older terminal entries can be
          // forgotten because SQLite's clientId uniqueness and source CAS remain
          // the long-term idempotency authority.
          if (excess > 0) {
            persisted.entries = persisted.entries.filter(entry => {
              if (!isPending(entry) && excess > 0) { excess--; return false; }
              return true;
            });
          }
          const bytes = JSON.stringify(persisted);
          if (Buffer.byteLength(bytes) > MAX_JOURNAL_BYTES) throw Error('PI_ADOPTION_JOURNAL_FULL');
          const temp = `${file}.${randomUUID()}.tmp`;
          try {
            const handle = await fs.open(temp, 'wx', 0o600);
            try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
            check();
            renameSync(temp, file);
            // Windows does not support opening directories for fsync.
            if (process.platform !== 'win32') {
              const dir = await fs.open(directory, 'r');
              try { await dir.sync(); } finally { await dir.close(); }
            }
          } finally { await fs.rm(temp, { force: true }); }
        };
        return run({ read, write });
      });
    },
  };
}

/** Host-attested recovery evidence; never derived by copying the journal values. */
export interface PiCompanionRecoveryEvidence {
  ownerId: string;
  botId: string;
  sessionId: string;
  /** Globally unique runtime incarnation, never reused after process restart. */
  runtimeInstanceId: string;
  oldWriterExited: boolean;
  /** Old host exited, or same-process commit never started/is conclusively settled with no late retry. */
  oldDbWorkerExited: boolean;
  dbPointer: 'source' | 'fork' | 'other' | 'unknown';
  source: PiCompanionNativeVersion;
  fork: PiCompanionNativeVersion;
  /** Independently verified assistant entry/text and hidden trigger in effective context. */
  forkContentVerified: boolean;
  native: PiCompanionNativeVersion;
  /** No earlier switch or restore for this attempt can still complete. */
  settled: boolean;
  /** Durable snapshot comparison, including cancellation and revocation. */
  authority: 'valid' | 'invalid' | 'unknown';
  input: 'valid' | 'invalid' | 'unknown';
}

/** Cold proof contains no invented native runtime state. */
export interface PiCompanionColdRecoveryEvidence {
  ownerId: string;
  botId: string;
  sessionId: string;
  oldWriterExited: boolean;
  /** Old host exited, or same-process commit never started/is conclusively settled with no late retry. */
  oldDbWorkerExited: boolean;
  noActiveWriter: boolean;
  dbPointer: 'empty' | 'source' | 'fork' | 'other' | 'unknown';
  receipt: 'committed' | 'absent' | 'unknown' | 'conflict';
  source: PiCompanionNativeVersion | null;
  fork: PiCompanionNativeVersion;
  forkContentVerified: boolean;
}

/** Independent cold evidence for a first message with no native source file. */
export interface PiCompanionEmptyRecoveryEvidence {
  ownerId: string;
  botId: string;
  sessionId: string;
  producerExited: boolean;
  noActiveWriter: boolean;
  oldDbWorkerExited: boolean;
  dbPointer: 'empty' | 'fork' | 'other' | 'unknown';
  receipt: 'committed' | 'absent' | 'unknown' | 'conflict';
  fork: PiCompanionNativeVersion;
  forkContentVerified: boolean;
  authority: 'valid' | 'invalid' | 'unknown';
  input: 'valid' | 'invalid' | 'unknown';
}

export interface PiCompanionAdoptionPorts {
  store: PiCompanionAdoptionStore;
  /** Non-bailing session fence, shared with input dispatch and profile/authority changes. */
  withLock<T>(sessionId: string, run: () => Promise<T>): Promise<T>;
  readAuthority(candidate: PiCompanionCandidate): Promise<{
    ownerId: string; botId: string; sessionId: string; runtimeInstanceId: string;
    authorityToken: string; inputToken: string; authorized: boolean; idle: boolean;
  }>;
  /** Real native state; settled proves every earlier switch for this attempt has stopped. */
  observeNative(candidate: PiCompanionCandidate): Promise<{
    runtimeInstanceId: string; native: PiCompanionNativeVersion; settled: boolean;
  } | null>;
  /** Switch this exact active runtime only; never retry an uncertain invocation. */
  switchSession(candidate: PiCompanionCandidate): Promise<void>;
  /**
   * Independent owner/DB/runtime and on-disk transcript verification. A new
   * runtime may be used only when the old writer has definitely exited.
   */
  readRecovery(candidate: PiCompanionCandidate): Promise<PiCompanionRecoveryEvidence | null>;
  /** Cold lease proof; both old processes must be independently known dead. */
  readColdRecovery(candidate: PiCompanionCandidate): Promise<PiCompanionColdRecoveryEvidence | null>;
  /** Fresh-session cold lease proof with no synthetic source or native handle. */
  readEmptyRecovery(candidate: PiCompanionCandidate): Promise<PiCompanionEmptyRecoveryEvidence | null>;
  /** Conditional native fork -> source switch for the supplied active runtime. */
  restoreSource(candidate: PiCompanionCandidate, runtimeInstanceId: string): Promise<void>;
  /** Current attempt's plaintext is memory-only and unavailable after restart. */
  readLiveResponse(candidate: PiCompanionCandidate): string | undefined;
  /** One SQLite transaction: source pointer CAS + final user activity guard + assistant receipt. */
  commit(candidate: PiCompanionCandidate, runtimeInstanceId: string, response: string): Promise<void>;
  /** Read actual committed row and session pointer, not an in-memory acknowledgement. */
  readReceipt(candidate: PiCompanionCandidate): Promise<'committed' | 'absent' | 'unknown' | 'conflict'>;
}

type AdoptionResult = { status: 'committed' | 'abandoned' | 'blocked' };

export interface PiCompanionColdRecoveryPorts {
  store: PiCompanionAdoptionStore;
  withLock<T>(sessionId: string, run: () => Promise<T>): Promise<T>;
  readColdRecovery(candidate: PiCompanionCandidate): Promise<PiCompanionColdRecoveryEvidence | null>;
}

/** Cold-only entry: no runtime, model or write callbacks are required. */
export function createPiCompanionColdRecovery(ports: PiCompanionColdRecoveryPorts) {
  const locked = <T>(sessionId: string, run: (disk: PiCompanionAdoptionJournal) => Promise<T>) =>
    ports.withLock(sessionId, () => ports.store.withSession(sessionId, run));
  return {
    async pendingAttempt(sessionId: string): Promise<string | null> {
      return locked(sessionId, async disk => (await disk.read()).entries.find(isPending)?.candidate.attemptId ?? null);
    },
    async assertReadyUnderHostLock(sessionId: string): Promise<void> {
      await ports.store.withSession(sessionId, async disk => {
        if ((await disk.read()).entries.some(isPending)) throw Error('PI_ADOPTION_RECOVERY_REQUIRED');
      });
    },
    async recoverCold(sessionId: string, attemptId: string): Promise<AdoptionResult> {
      return locked(sessionId, async disk => {
        const journal = await disk.read();
        const entry = journal.entries.find(item => item.candidate.attemptId === attemptId);
        if (!entry) throw Error('PI_ADOPTION_ATTEMPT_NOT_FOUND');
        const candidate = entry.candidate;
        const evidence = await ports.readColdRecovery(candidate);
        if (!evidence || evidence.ownerId !== candidate.ownerId || evidence.botId !== candidate.botId ||
            evidence.sessionId !== candidate.sessionId || !evidence.oldWriterExited || !evidence.oldDbWorkerExited ||
            !evidence.noActiveWriter || !evidence.forkContentVerified ||
            !sameNative(evidence.source, candidate.source) || !sameNative(evidence.fork, candidate.fork)) return { status: 'blocked' };
        const sourcePointer = candidate.source === null ? 'empty' : 'source';
        const target = evidence.dbPointer === sourcePointer && evidence.receipt === 'absent' ? 'abandoned'
          : evidence.dbPointer === 'fork' && evidence.receipt === 'committed' ? 'committed' : null;
        if (!target || (entry.phase === 'committed' && target !== 'committed') ||
            (entry.phase === 'abandoned' && target !== 'abandoned')) return { status: 'blocked' };
        if (entry.phase !== target) {
          entry.phase = target;
          await disk.write(journal);
        }
        return { status: target };
      });
    },
  };
}

/** All methods must be wired into session startup/dispatch before enabling adoption. */
export function createPiCompanionAdoption(ports: PiCompanionAdoptionPorts) {
  const current = async (candidate: PiCompanionCandidate) => {
    const authority = await ports.readAuthority(candidate);
    return authority.authorized && authority.idle && authority.ownerId === candidate.ownerId &&
      authority.botId === candidate.botId && authority.sessionId === candidate.sessionId &&
      authority.runtimeInstanceId === candidate.runtimeInstanceId &&
      authority.authorityToken === candidate.authorityToken && authority.inputToken === candidate.inputToken;
  };
  const nativeIs = async (candidate: PiCompanionCandidate, expected: PiCompanionNativeVersion, original: boolean) => {
    const observed = await ports.observeNative(candidate);
    return !!observed && observed.settled && (!original || observed.runtimeInstanceId === candidate.runtimeInstanceId) &&
      sameNative(observed.native, expected);
  };
  const locked = <T>(sessionId: string, run: (journal: { read(): Promise<Journal>; write(value: Journal): Promise<void> }) => Promise<T>) =>
    ports.withLock(sessionId, () => ports.store.withSession(sessionId, run));

  async function recoveryEvidence(candidate: PiCompanionCandidate, dbPointer: 'source' | 'fork' = 'source') {
    const evidence = await ports.readRecovery(candidate);
    if (!evidence || !evidence.settled || !evidence.runtimeInstanceId ||
        evidence.ownerId !== candidate.ownerId || evidence.botId !== candidate.botId ||
        evidence.sessionId !== candidate.sessionId || evidence.dbPointer !== dbPointer ||
        (evidence.runtimeInstanceId !== candidate.runtimeInstanceId && !evidence.oldWriterExited) ||
        !sameNative(evidence.source, candidate.source) || !sameNative(evidence.fork, candidate.fork)) return null;
    if (!candidate.source) return null;
    return evidence;
  }

  async function readyNative(candidate: PiCompanionCandidate, expected: PiCompanionNativeVersion) {
    const evidence = await recoveryEvidence(candidate);
    return !!evidence && evidence.runtimeInstanceId === candidate.runtimeInstanceId &&
      evidence.forkContentVerified && evidence.authority === 'valid' && evidence.input === 'valid' &&
      sameNative(evidence.native, expected);
  }

  function liveResponse(candidate: PiCompanionCandidate) {
    const response = ports.readLiveResponse(candidate);
    return response && createHash('sha256').update(response).digest('hex') === candidate.responseHash ? response : undefined;
  }
  async function settle(journal: Journal, entry: Entry, disk: { write(value: Journal): Promise<void> }, phase: Entry['phase']): Promise<AdoptionResult> {
    entry.phase = phase;
    await disk.write(journal);
    return { status: phase === 'committed' ? 'committed' : phase === 'abandoned' ? 'abandoned' : 'blocked' };
  }
  async function finishCommit(journal: Journal, entry: Entry, disk: { write(value: Journal): Promise<void> }): Promise<AdoptionResult> {
    const candidate = entry.candidate;
    const receipt = await ports.readReceipt(candidate);
    const evidence = receipt === 'committed' ? await recoveryEvidence(candidate, 'fork') : null;
    if (!evidence?.forkContentVerified || !sameNative(evidence.native, candidate.fork)) return { status: 'blocked' };
    return settle(journal, entry, disk, 'committed');
  }
  async function commit(journal: Journal, entry: Entry, disk: PiCompanionAdoptionJournal, signal?: AbortSignal): Promise<AdoptionResult> {
    const candidate = entry.candidate;
    if (signal?.aborted || !await current(candidate)) return suppressAndRestore(journal, entry, disk);
    if (!await nativeIs(candidate, candidate.fork, true) || !await readyNative(candidate, candidate.fork)) return { status: 'blocked' };
    entry.phase = 'commit-intent';
    await disk.write(journal);
    if (signal?.aborted || !await current(candidate) || !await nativeIs(candidate, candidate.fork, true) ||
        !await readyNative(candidate, candidate.fork) || signal?.aborted) {
      return suppressAndRestore(journal, entry, disk);
    }
    const response = liveResponse(candidate);
    if (!response || signal?.aborted) return suppressAndRestore(journal, entry, disk);
    // The commit itself must recheck final admission in its SQLite transaction.
    // A thrown error is outcome-unknown: only a positive receipt can settle it.
    try { await ports.commit(candidate, candidate.runtimeInstanceId, response); } catch { /* reconciled below */ }
    return finishCommit(journal, entry, disk);
  }
  async function suppressAndRestore(
    journal: Journal, entry: Entry, disk: PiCompanionAdoptionJournal,
  ): Promise<AdoptionResult> {
    await settle(journal, entry, disk, 'suppressed');
    const evidence = await recoveryEvidence(entry.candidate);
    return evidence ? restore(journal, entry, disk, evidence) : { status: 'blocked' };
  }
  async function restore(
    journal: Journal, entry: Entry, disk: PiCompanionAdoptionJournal, evidence: PiCompanionRecoveryEvidence,
    fromCommit = false,
  ): Promise<AdoptionResult> {
    if (sameNative(evidence.native, entry.candidate.source)) return settle(journal, entry, disk, 'abandoned');
    if (!sameNative(evidence.native, entry.candidate.fork)) return { status: 'blocked' };
    entry.phase = fromCommit ? 'commit-restore-intent' : 'restore-intent';
    await disk.write(journal);
    const live = await recoveryEvidence(entry.candidate);
    if (!live || live.runtimeInstanceId !== evidence.runtimeInstanceId ||
        !sameNative(live.native, entry.candidate.fork)) return { status: 'blocked' };
    if (fromCommit && (!live.oldDbWorkerExited || await ports.readReceipt(entry.candidate) !== 'absent')) return { status: 'blocked' };
    try { await ports.restoreSource(entry.candidate, live.runtimeInstanceId); } catch { return { status: 'blocked' }; }
    const after = await recoveryEvidence(entry.candidate);
    if (!after || !sameNative(after.native, entry.candidate.source) ||
        (fromCommit && (!after.oldDbWorkerExited || await ports.readReceipt(entry.candidate) !== 'absent'))) return { status: 'blocked' };
    return settle(journal, entry, disk, 'abandoned');
  }
  async function commitRecovered(
    journal: Journal, entry: Entry, disk: PiCompanionAdoptionJournal, evidence: PiCompanionRecoveryEvidence,
  ): Promise<AdoptionResult> {
    entry.phase = 'commit-intent';
    await disk.write(journal);
    const live = await recoveryEvidence(entry.candidate);
    if (!live || live.runtimeInstanceId !== evidence.runtimeInstanceId ||
        !live.forkContentVerified || live.authority !== 'valid' || live.input !== 'valid' || !sameNative(live.native, entry.candidate.fork)) {
      // No SQLite call was made; preserve the ability to restore, not to publish.
      return settle(journal, entry, disk, 'suppressed');
    }
    const response = liveResponse(entry.candidate);
    if (!response) return suppressAndRestore(journal, entry, disk);
    try { await ports.commit(entry.candidate, live.runtimeInstanceId, response); } catch { /* reconciled below */ }
    return finishCommit(journal, entry, disk);
  }
  async function emptyEvidence(candidate: PiCompanionCandidate) {
    if (candidate.source !== null) return null;
    const evidence = await ports.readEmptyRecovery(candidate);
    if (!evidence || evidence.ownerId !== candidate.ownerId || evidence.botId !== candidate.botId ||
        evidence.sessionId !== candidate.sessionId || !evidence.producerExited || !evidence.noActiveWriter ||
        !evidence.forkContentVerified || !sameNative(evidence.fork, candidate.fork)) return null;
    return evidence;
  }
  async function finishEmpty(
    journal: Journal, entry: Entry, disk: PiCompanionAdoptionJournal,
  ): Promise<AdoptionResult> {
    const evidence = await emptyEvidence(entry.candidate);
    if (evidence?.dbPointer === 'fork' && evidence.receipt === 'committed') return settle(journal, entry, disk, 'committed');
    return { status: 'blocked' };
  }
  return {
    async attempt(input: PiCompanionCandidate, signal?: AbortSignal): Promise<AdoptionResult> {
      const candidate = candidateSchema.parse(input);
      const source = candidate.source;
      if (!source || !path.isAbsolute(source.path) || !path.isAbsolute(candidate.fork.path) ||
          source.path === candidate.fork.path) throw Error('PI_ADOPTION_INVALID_CANDIDATE');
      return locked(candidate.sessionId, async disk => {
        const journal = await disk.read();
        if (journal.ownerId !== candidate.ownerId) throw Error('PI_ADOPTION_OWNER_MISMATCH');
        const existing = journal.entries.find(item => item.candidate.attemptId === candidate.attemptId);
        if (existing) {
          if (!sameCandidate(existing.candidate, candidate)) throw Error('PI_ADOPTION_ATTEMPT_MISMATCH');
          return { status: existing.phase === 'committed' ? 'committed' : existing.phase === 'abandoned' ? 'abandoned' : 'blocked' };
        }
        if (journal.entries.some(item => item.candidate.clientId === candidate.clientId)) throw Error('PI_ADOPTION_CLIENT_ID_CONFLICT');
        if (journal.entries.some(isPending)) return { status: 'blocked' };
        if (signal?.aborted || !liveResponse(candidate) || !await current(candidate) || !await nativeIs(candidate, source, true) ||
            !await readyNative(candidate, source) || signal?.aborted || !liveResponse(candidate)) {
          journal.entries.push({ candidate, phase: 'abandoned' });
          await disk.write(journal);
          return { status: 'abandoned' };
        }
        const entry: Entry = { candidate, phase: 'prepared' };
        journal.entries.push(entry);
        await disk.write(journal);
        if (signal?.aborted || !await current(candidate) || !await nativeIs(candidate, source, true)) {
          return settle(journal, entry, disk, 'abandoned');
        }
        entry.phase = 'switch-intent';
        await disk.write(journal);
        if (signal?.aborted || !liveResponse(candidate) || !await current(candidate) || !await nativeIs(candidate, source, true) ||
            !await readyNative(candidate, source) || signal?.aborted || !liveResponse(candidate)) {
          return settle(journal, entry, disk, 'abandoned');
        }
        try {
          await ports.switchSession(candidate);
        } catch {
          if (signal?.aborted) return suppressAndRestore(journal, entry, disk);
          return { status: 'blocked' };
        }
        return commit(journal, entry, disk, signal);
      });
    },
    /** First proactive message: the product session has no native source. */
    async attemptEmpty(input: PiCompanionCandidate, signal?: AbortSignal): Promise<AdoptionResult> {
      const candidate = candidateSchema.parse(input);
      if (candidate.source !== null || !path.isAbsolute(candidate.fork.path)) throw Error('PI_ADOPTION_INVALID_CANDIDATE');
      return locked(candidate.sessionId, async disk => {
        const journal = await disk.read();
        if (journal.ownerId !== candidate.ownerId) throw Error('PI_ADOPTION_OWNER_MISMATCH');
        let entry = journal.entries.find(item => item.candidate.attemptId === candidate.attemptId);
        if (entry) {
          if (!sameCandidate(entry.candidate, candidate)) throw Error('PI_ADOPTION_ATTEMPT_MISMATCH');
          if (entry.phase !== 'prepared') return { status: entry.phase === 'committed' ? 'committed' : entry.phase === 'abandoned' ? 'abandoned' : 'blocked' };
        } else {
          if (journal.entries.some(item => item.candidate.clientId === candidate.clientId)) throw Error('PI_ADOPTION_CLIENT_ID_CONFLICT');
          if (journal.entries.some(isPending)) return { status: 'blocked' };
          entry = { candidate, phase: 'prepared' };
          journal.entries.push(entry);
          await disk.write(journal);
        }
        if (signal?.aborted || !liveResponse(candidate) || !await current(candidate)) return settle(journal, entry, disk, 'abandoned');
        let evidence = await emptyEvidence(candidate);
        if (!evidence) return { status: 'blocked' };
        if (evidence.authority === 'invalid' || evidence.input === 'invalid') return settle(journal, entry, disk, 'abandoned');
        if (evidence.authority !== 'valid' || evidence.input !== 'valid' || evidence.dbPointer !== 'empty' || evidence.receipt !== 'absent') return { status: 'blocked' };
        entry.phase = 'commit-intent';
        await disk.write(journal);
        if (signal?.aborted || !liveResponse(candidate) || !await current(candidate)) return settle(journal, entry, disk, 'abandoned');
        evidence = await emptyEvidence(candidate);
        if (!evidence || evidence.dbPointer !== 'empty' || evidence.receipt !== 'absent') return { status: 'blocked' };
        if (evidence.authority === 'invalid' || evidence.input === 'invalid') return settle(journal, entry, disk, 'abandoned');
        if (evidence.authority !== 'valid' || evidence.input !== 'valid') return { status: 'blocked' };
        const response = liveResponse(candidate);
        if (!response || signal?.aborted) return settle(journal, entry, disk, 'abandoned');
        try { await ports.commit(candidate, candidate.runtimeInstanceId, response); } catch { /* outcome requires a receipt */ }
        return finishEmpty(journal, entry, disk);
      });
    },
    async recover(sessionId: string, attemptId: string): Promise<AdoptionResult> {
      return locked(sessionId, async disk => {
        const journal = await disk.read();
        const entry = journal.entries.find(item => item.candidate.attemptId === attemptId);
        if (!entry) throw Error('PI_ADOPTION_ATTEMPT_NOT_FOUND');
        if (entry.phase === 'committed') return { status: 'committed' };
        if (entry.phase === 'abandoned') return { status: 'abandoned' };
        if (entry.candidate.source === null) {
          const evidence = await emptyEvidence(entry.candidate);
          if (!evidence) return { status: 'blocked' };
          if (evidence.dbPointer === 'fork' && evidence.receipt === 'committed') return settle(journal, entry, disk, 'committed');
          if (evidence.dbPointer === 'empty' && evidence.receipt === 'absent' &&
              (entry.phase === 'prepared' || (entry.phase === 'commit-intent' && evidence.oldDbWorkerExited))) {
            return settle(journal, entry, disk, 'abandoned');
          }
          return { status: 'blocked' };
        }
        if (entry.phase === 'prepared') return settle(journal, entry, disk, 'abandoned');
        if (entry.phase === 'commit-intent') {
          const receipt = await ports.readReceipt(entry.candidate);
          if (receipt === 'committed') return finishCommit(journal, entry, disk);
          if (receipt !== 'absent') return { status: 'blocked' };
          const evidence = await recoveryEvidence(entry.candidate);
          if (!evidence?.oldDbWorkerExited || await ports.readReceipt(entry.candidate) !== 'absent') return { status: 'blocked' };
          return restore(journal, entry, disk, evidence, true);
        }
        const evidence = await recoveryEvidence(entry.candidate);
        if (!evidence) return { status: 'blocked' };
        if (entry.phase === 'commit-restore-intent' &&
            (!evidence.oldDbWorkerExited || await ports.readReceipt(entry.candidate) !== 'absent')) return { status: 'blocked' };
        if (sameNative(evidence.native, entry.candidate.source)) return settle(journal, entry, disk, 'abandoned');
        // Never replay a restore whose outcome is unknown.
        if (entry.phase === 'restore-intent' || entry.phase === 'commit-restore-intent') return { status: 'blocked' };
        if (!sameNative(evidence.native, entry.candidate.fork)) return { status: 'blocked' };
        if (entry.phase === 'suppressed' || !liveResponse(entry.candidate) || !evidence.forkContentVerified ||
            evidence.authority === 'invalid' || evidence.input === 'invalid') {
          return restore(journal, entry, disk, evidence);
        }
        if (evidence.authority !== 'valid' || evidence.input !== 'valid') return { status: 'blocked' };
        return commitRecovered(journal, entry, disk, evidence);
      });
    },
    ...createPiCompanionColdRecovery(ports),
    /** Atomically fence dispatch admission against a new adoption intent. */
    async withReadySession<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
      return locked(sessionId, async disk => {
        if ((await disk.read()).entries.some(isPending)) throw Error('PI_ADOPTION_RECOVERY_REQUIRED');
        return run();
      });
    },
    /** Dispatch/startup must fail closed on errors and while this returns true. */
    async sessionBlocked(sessionId: string): Promise<boolean> {
      return locked(sessionId, async disk => (await disk.read()).entries.some(isPending));
    },
  };
}
