import { createHash } from 'node:crypto';
import type { DbClient } from '../localDb/client/DbClient.js';
import {
  createPiCompanionAdoption, createPiCompanionAdoptionStore, createPiCompanionColdRecovery,
  type PiCompanionAdoptionPorts, type PiCompanionCandidate, type PiCompanionNativeVersion,
} from './piCompanionAdoption.js';
import { PiTranscriptProofError, readPiCompanionNativeVersion, readPiCompanionTranscriptProof, readPiCompanionEmptyTranscriptProof } from './piCompanionTranscript.js';

/** Main-owned, in-memory authority for the exact attempt; never reconstructed from a journal. */
export interface PiCompanionLiveAttempt {
  attemptId: string;
  ownerId: string;
  botId: string;
  sessionId: string;
  runtimeInstanceId: string;
  authorityToken: string;
  inputToken: string;
  authorized: boolean;
  idle: boolean;
  response: string;
}

export interface PiCompanionColdBridgeOptions {
  ownerRoot: string;
  ownerId: string;
  /** Captured owner-bound client, never a newly selected global client. */
  db: DbClient;
  /** Verify captured owner/DB epoch and the held live or cold Session lease. */
  assertCurrent(): void;
  /** Verify both paths belong to this owner's trusted local Pi session storage. */
  assertTrustedCandidate(candidate: PiCompanionCandidate): void;
  /** Same non-bailing owner/profile/session fence used by input dispatch. */
  withLock<T>(sessionId: string, run: () => Promise<T>): Promise<T>;
  /** True only when this attempt never sent a DB commit, or its DB work is conclusively settled,
   * not outcome-unknown, with no possible late retry. */
  isCommitQuiesced(candidate: PiCompanionCandidate): boolean;
  /** Under the cold lease, prove no active, starting, in-flight or cleanup native writer exists. */
  coldWriterAbsent(candidate: PiCompanionCandidate): Promise<boolean>;
}

export interface PiCompanionBridgeOptions extends PiCompanionColdBridgeOptions {
  /** Null after process restart, cancellation, or whenever authority cannot be proved. */
  currentAttempt(candidate: PiCompanionCandidate): PiCompanionLiveAttempt | null;
  /** Actual handle observation; settled covers all outstanding switches/restores for this attempt. */
  observe(candidate: PiCompanionCandidate): Promise<{
    runtimeInstanceId: string; path: string; leafId: string | null; settled: boolean;
  } | null>;
  /** Must conditionally switch only the exact expected runtime, source path and leaf. */
  switchSession(candidate: PiCompanionCandidate): Promise<void>;
  /** Must conditionally switch only this runtime from the exact fork back to source. */
  restoreSource(candidate: PiCompanionCandidate, runtimeInstanceId: string): Promise<void>;
  /** Atomic SQLite source-pointer CAS, final authority/input fence and unique assistant receipt. */
  commit(candidate: PiCompanionCandidate, runtimeInstanceId: string, response: string): Promise<void>;
}

interface ReceiptRow {
  sdkSessionId: string | null;
  sessionAgentKind: string | null;
  messageId: string | null;
  role: string | null;
  agentKind: string | null;
  content: string | null;
}

function processExited(pid: number): boolean {
  if (pid === process.pid) return false;
  try { process.kill(pid, 0); return false; } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function createColdDependencies(options: PiCompanionColdBridgeOptions) {
  const store = createPiCompanionAdoptionStore({
    ownerRoot: options.ownerRoot, ownerId: options.ownerId, assertCurrent: options.assertCurrent,
  });
  function check(candidate: PiCompanionCandidate) {
    options.assertCurrent();
    if (candidate.ownerId !== options.ownerId) throw Error('PI_ADOPTION_OWNER_MISMATCH');
    options.assertTrustedCandidate(candidate);
    options.assertCurrent();
  }
  function dbCommitQuiesced(candidate: PiCompanionCandidate): boolean {
    return candidate.hostPid === process.pid
      ? options.isCommitQuiesced(candidate) : processExited(candidate.hostPid);
  }
  async function row(candidate: PiCompanionCandidate): Promise<ReceiptRow | undefined> {
    check(candidate);
    // One statement observes the pointer and unique (session, client) receipt together.
    const result = await options.db.queryOne<ReceiptRow>(
      'SELECT s.sdk_session_id AS sdkSessionId, s.agent_kind AS sessionAgentKind, m.id AS messageId, m.role AS role, m.agent_kind AS agentKind, m.content AS content FROM sessions s LEFT JOIN messages m ON m.session_id = s.id AND m.client_id = ? WHERE s.id = ?',
      [candidate.clientId, candidate.sessionId],
    );
    check(candidate);
    return result;
  }
  function pointer(candidate: PiCompanionCandidate, value: ReceiptRow | undefined): 'empty' | 'source' | 'fork' | 'other' | 'unknown' {
    if (!value) return 'unknown';
    if (value.sessionAgentKind !== 'pi') return 'other';
    if (candidate.source === null && value.sdkSessionId === null) return 'empty';
    if (candidate.source !== null && value.sdkSessionId === candidate.source.path) return 'source';
    if (value.sdkSessionId === candidate.fork.path) return 'fork';
    return 'other';
  }
  function receipt(candidate: PiCompanionCandidate, value: ReceiptRow | undefined): 'committed' | 'absent' | 'unknown' | 'conflict' {
    if (!value) return 'unknown';
    const state = pointer(candidate, value);
    if (value.messageId === null) return state === 'source' || state === 'empty' ? 'absent' : 'conflict';
    if (state !== 'fork' || value.role !== 'assistant' || value.agentKind !== 'pi' || typeof value.content !== 'string') return 'conflict';
    // messageCreateToRow preserves string content verbatim; parsing JSON would
    // misread ordinary replies (and alter replies that happen to look like JSON).
    return createHash('sha256').update(value.content, 'utf8').digest('hex') === candidate.responseHash
      ? 'committed' : 'conflict';
  }
  async function coldSnapshot(candidate: PiCompanionCandidate, requireDbQuiesced: boolean) {
    try {
      check(candidate);
      if ((requireDbQuiesced && !dbCommitQuiesced(candidate)) || !processExited(candidate.nativePid) ||
          !await options.coldWriterAbsent(candidate) || !candidate.fork.leaf) return null;
      check(candidate);
      const before = await row(candidate);
      const args = {
        forkPath: candidate.fork.path, forkLeafId: candidate.fork.leaf,
        triggerEntryId: candidate.triggerEntryId, assistantEntryId: candidate.assistantEntryId,
        responseHash: candidate.responseHash, systemPatchHash: candidate.systemPatchHash,
      };
      const proof = candidate.source
        ? await readPiCompanionTranscriptProof({ ...args, sourcePath: candidate.source.path, sourceLeafId: candidate.source.leaf })
        : { source: null, ...await readPiCompanionEmptyTranscriptProof(args) };
      const after = await row(candidate);
      if (JSON.stringify(before) !== JSON.stringify(after) || !await options.coldWriterAbsent(candidate) ||
          (requireDbQuiesced && !dbCommitQuiesced(candidate)) || !processExited(candidate.nativePid)) return null;
      check(candidate);
      return {
        ownerId: options.ownerId, botId: candidate.botId, sessionId: candidate.sessionId,
        oldWriterExited: true, oldDbWorkerExited: dbCommitQuiesced(candidate), noActiveWriter: true,
        dbPointer: pointer(candidate, after), receipt: receipt(candidate, after), ...proof,
      };
    } catch { return null; }
  }
  return { store, check, row, pointer, receipt, dbCommitQuiesced, coldSnapshot };
}

/** Cold startup recovery does not require or construct any Pi runtime callbacks. */
export function createPiCompanionColdRecoveryBridge(options: PiCompanionColdBridgeOptions) {
  const cold = createColdDependencies(options);
  return createPiCompanionColdRecovery({
    store: cold.store, withLock: options.withLock,
    readColdRecovery: candidate => cold.coldSnapshot(candidate, true),
  });
}

/** Main-only adapter; callers must install its guard on every target-session dispatch. */
export function createPiCompanionAdoptionBridge(options: PiCompanionBridgeOptions) {
  const { store, check, row, pointer, receipt, dbCommitQuiesced, coldSnapshot } = createColdDependencies(options);
  function attempt(candidate: PiCompanionCandidate): PiCompanionLiveAttempt | null {
    check(candidate);
    const value = options.currentAttempt(candidate);
    check(candidate);
    if (!value || value.attemptId !== candidate.attemptId || value.ownerId !== candidate.ownerId ||
        value.botId !== candidate.botId || value.sessionId !== candidate.sessionId) return null;
    return value;
  }
  async function observed(candidate: PiCompanionCandidate) {
    check(candidate);
    const value = await options.observe(candidate);
    check(candidate);
    return value;
  }
  const ports: PiCompanionAdoptionPorts = {
    store,
    withLock: options.withLock,
    async readAuthority(candidate) {
      const live = attempt(candidate);
      return live ?? {
        ownerId: options.ownerId, botId: candidate.botId, sessionId: candidate.sessionId,
        runtimeInstanceId: '', authorityToken: '', inputToken: '', authorized: false, idle: false,
      };
    },
    async observeNative(candidate) {
      const before = await observed(candidate);
      if (!candidate.source || !before || !before.settled || (before.path !== candidate.source.path && before.path !== candidate.fork.path)) return null;
      const native = await readPiCompanionNativeVersion({ path: before.path, leaf: before.leafId });
      const after = await observed(candidate);
      if (!after || !after.settled || after.runtimeInstanceId !== before.runtimeInstanceId ||
          after.path !== before.path || after.leafId !== before.leafId) return null;
      return { runtimeInstanceId: before.runtimeInstanceId, native, settled: true };
    },
    async switchSession(candidate) {
      const live = attempt(candidate);
      if (!live?.authorized || !live.idle || live.runtimeInstanceId !== candidate.runtimeInstanceId ||
          live.authorityToken !== candidate.authorityToken || live.inputToken !== candidate.inputToken) throw Error('PI_ADOPTION_AUTHORITY_CHANGED');
      await options.switchSession(candidate);
      check(candidate);
    },
    async readRecovery(candidate) {
      try {
        check(candidate);
        if (!candidate.source) return null;
        const beforeRow = await row(candidate);
        const before = await observed(candidate);
        if (!before?.settled || (before.path !== candidate.source.path && before.path !== candidate.fork.path)) return null;
        let source: PiCompanionNativeVersion, fork: PiCompanionNativeVersion, forkContentVerified: boolean;
        try {
          if (!candidate.fork.leaf) return null;
          const proof = await readPiCompanionTranscriptProof({
            sourcePath: candidate.source.path, forkPath: candidate.fork.path,
            sourceLeafId: candidate.source.leaf, forkLeafId: candidate.fork.leaf,
            triggerEntryId: candidate.triggerEntryId, assistantEntryId: candidate.assistantEntryId,
            responseHash: candidate.responseHash, systemPatchHash: candidate.systemPatchHash,
          });
          ({ source, fork, forkContentVerified } = proof);
        } catch (error) {
          // An unchanged but semantically unverified branch may only be restored,
          // never adopted. All other proof failures remain unknown.
          if (!(error instanceof PiTranscriptProofError) || error.code !== 'UNVERIFIED') return null;
          [source, fork] = await Promise.all([
            readPiCompanionNativeVersion(candidate.source), readPiCompanionNativeVersion(candidate.fork),
          ]);
          forkContentVerified = false;
        }
        const after = await observed(candidate);
        const afterRow = await row(candidate);
        if (!after?.settled || before.runtimeInstanceId !== after.runtimeInstanceId || before.path !== after.path ||
            before.leafId !== after.leafId || JSON.stringify(beforeRow) !== JSON.stringify(afterRow)) return null;
        const native = before.path === source.path && before.leafId === source.leaf ? source
          : before.path === fork.path && before.leafId === fork.leaf ? fork : null;
        if (!native) return null;
        const live = attempt(candidate);
        const sameRuntime = !!live && live.runtimeInstanceId === before.runtimeInstanceId;
        const authority = live && sameRuntime && live.authorized && live.idle && live.authorityToken === candidate.authorityToken ? 'valid' : 'invalid';
        const input = live && sameRuntime && live.inputToken === candidate.inputToken ? 'valid' : 'invalid';
        const dbPointer = pointer(candidate, afterRow);
        if (dbPointer === 'empty') return null;
        check(candidate);
        return {
          ownerId: options.ownerId, botId: candidate.botId, sessionId: candidate.sessionId,
          runtimeInstanceId: before.runtimeInstanceId,
          oldWriterExited: processExited(candidate.nativePid),
          // This field also accepts a conclusive same-process DB quiescence proof.
          oldDbWorkerExited: dbCommitQuiesced(candidate),
          dbPointer, source, fork, forkContentVerified, native, settled: true,
          authority, input,
        };
      } catch { return null; }
    },
    readColdRecovery: candidate => coldSnapshot(candidate, true),
    async readEmptyRecovery(candidate) {
      if (candidate.source !== null) return null;
      const evidence = await coldSnapshot(candidate, false);
      if (!evidence || evidence.dbPointer === 'source') return null;
      const live = attempt(candidate);
      const valid = !!live && live.runtimeInstanceId === candidate.runtimeInstanceId;
      return {
        ownerId: evidence.ownerId, botId: evidence.botId, sessionId: evidence.sessionId,
        producerExited: evidence.oldWriterExited, noActiveWriter: evidence.noActiveWriter,
        oldDbWorkerExited: evidence.oldDbWorkerExited, dbPointer: evidence.dbPointer,
        receipt: evidence.receipt, fork: evidence.fork, forkContentVerified: evidence.forkContentVerified,
        authority: live && valid && live.authorized && live.idle && live.authorityToken === candidate.authorityToken ? 'valid' : 'invalid',
        input: live && valid && live.inputToken === candidate.inputToken ? 'valid' : 'invalid',
      };
    },
    async restoreSource(candidate, runtimeInstanceId) {
      check(candidate);
      await options.restoreSource(candidate, runtimeInstanceId);
      check(candidate);
    },
    readLiveResponse(candidate) {
      const live = attempt(candidate);
      if (!live?.authorized || !live.idle || live.authorityToken !== candidate.authorityToken || live.inputToken !== candidate.inputToken) return undefined;
      return live.response;
    },
    async commit(candidate, runtimeInstanceId, response) {
      const live = attempt(candidate);
      if (!live?.authorized || !live.idle || live.runtimeInstanceId !== runtimeInstanceId ||
          live.authorityToken !== candidate.authorityToken || live.inputToken !== candidate.inputToken || live.response !== response) {
        throw Error('PI_ADOPTION_AUTHORITY_CHANGED');
      }
      await options.commit(candidate, runtimeInstanceId, response);
      check(candidate);
    },
    async readReceipt(candidate) {
      try { return receipt(candidate, await row(candidate)); } catch { return 'unknown'; }
    },
  };
  return createPiCompanionAdoption(ports);
}
