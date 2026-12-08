import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  createPiCompanionAdoption, createPiCompanionAdoptionStore,
  type PiCompanionAdoptionPorts, type PiCompanionCandidate, type PiCompanionNativeVersion,
} from '../piCompanionAdoption.js';

// Production entry and private on-disk journal: user-visible delivery must not
// overwrite new input or duplicate after unknown switch/SQLite outcomes.
// Existing outreach tests cover one-shot publication, not Pi native adoption.
// Minimal inputs are one changed queue/authority token or an operation that
// commits then loses its reply; unit tier uses a unique private temporary root.
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'pi-adoption-')));
  roots.push(root);
  const candidate: PiCompanionCandidate & { source: PiCompanionNativeVersion } = {
    ownerId: 'owner', botId: 'bot', sessionId: 'session', attemptId: 'attempt', clientId: 'client',
    runtimeInstanceId: 'runtime', authorityToken: 'authority-1', inputToken: 'input-1',
    hostPid: 1001, nativePid: 1002,
    triggerEntryId: 'trigger-entry', assistantEntryId: 'assistant-entry',
    source: { path: path.join(root, 'source.jsonl'), leaf: 'source-leaf', version: 'a'.repeat(64) },
    fork: { path: path.join(root, 'fork.jsonl'), leaf: 'fork-leaf', version: 'b'.repeat(64) },
    responseHash: createHash('sha256').update('Hello from the companion').digest('hex'),
  };
  const state = {
    authority: { ownerId: 'owner', botId: 'bot', sessionId: 'session', runtimeInstanceId: 'runtime',
      authorityToken: 'authority-1', inputToken: 'input-1', authorized: true, idle: true },
    native: candidate.source, settled: true, receipt: 'absent' as 'committed' | 'absent' | 'unknown' | 'conflict',
    switchCount: 0, commitCount: 0, failSwitchAfterChange: false, failCommitAfterWrite: false,
    oldWriterExited: true, oldDbWorkerExited: false, producerExited: true, dbPointer: 'source' as 'empty' | 'source' | 'fork' | 'other' | 'unknown',
    noActiveWriter: true,
    sourceFile: candidate.source, forkFile: candidate.fork, forkContentVerified: true, restoreCount: 0,
    liveResponse: 'Hello from the companion' as string | undefined,
    failRestoreAfterChange: false, committedRuntime: '',
    queuedInputs: ['user input'],
    onSwitch: undefined as (() => void) | undefined,
  };
  let tail: Promise<void> = Promise.resolve();
  const store = () => createPiCompanionAdoptionStore({ ownerRoot: root, ownerId: 'owner', assertCurrent() {} });
  const ports: PiCompanionAdoptionPorts = {
    store: store(),
    async withLock(_sessionId, run) {
      const previous = tail;
      const { promise, resolve } = Promise.withResolvers<void>();
      tail = promise;
      await previous;
      try { return await run(); } finally { resolve(); }
    },
    async readAuthority() { return { ...state.authority }; },
    async observeNative() { return { runtimeInstanceId: state.authority.runtimeInstanceId, native: state.native, settled: state.settled }; },
    async switchSession() {
      state.switchCount++;
      state.native = candidate.fork;
      state.onSwitch?.();
      if (state.failSwitchAfterChange) throw Error('reply lost');
    },
    async readRecovery() {
      if (state.dbPointer === 'empty') return null;
      return {
        ownerId: state.authority.ownerId, botId: state.authority.botId, sessionId: state.authority.sessionId,
        runtimeInstanceId: state.authority.runtimeInstanceId, oldWriterExited: state.oldWriterExited,
        oldDbWorkerExited: state.oldDbWorkerExited,
        dbPointer: state.dbPointer, source: state.sourceFile, fork: state.forkFile,
        forkContentVerified: state.forkContentVerified,
        native: state.native, settled: state.settled,
        authority: state.authority.authorized && state.authority.authorityToken === candidate.authorityToken ? 'valid' : 'invalid',
        input: state.authority.inputToken === candidate.inputToken ? 'valid' : 'invalid',
      };
    },
    async readColdRecovery(input) {
      return {
        ownerId: state.authority.ownerId, botId: state.authority.botId, sessionId: state.authority.sessionId,
        oldWriterExited: state.oldWriterExited, oldDbWorkerExited: state.oldDbWorkerExited,
        noActiveWriter: state.noActiveWriter, dbPointer: state.dbPointer, receipt: state.receipt,
        source: input.source === null ? null : state.sourceFile, fork: state.forkFile, forkContentVerified: state.forkContentVerified,
      };
    },
    async readEmptyRecovery() {
      if (state.dbPointer === 'source') return null;
      return {
        ownerId: state.authority.ownerId, botId: state.authority.botId, sessionId: state.authority.sessionId,
        producerExited: state.producerExited, oldDbWorkerExited: state.oldDbWorkerExited,
        noActiveWriter: state.noActiveWriter, dbPointer: state.dbPointer, receipt: state.receipt,
        fork: state.forkFile, forkContentVerified: state.forkContentVerified,
        authority: state.authority.authorized && state.authority.authorityToken === candidate.authorityToken ? 'valid' : 'invalid',
        input: state.authority.inputToken === candidate.inputToken ? 'valid' : 'invalid',
      };
    },
    async restoreSource(_candidate, runtimeInstanceId) {
      if (runtimeInstanceId !== state.authority.runtimeInstanceId || state.native.path !== candidate.fork.path) throw Error('stale runtime');
      state.restoreCount++;
      state.native = candidate.source;
      if (state.failRestoreAfterChange) throw Error('reply lost');
    },
    readLiveResponse() { return state.liveResponse; },
    async commit(_candidate, runtimeInstanceId) {
      state.commitCount++;
      state.dbPointer = 'fork';
      state.committedRuntime = runtimeInstanceId;
      state.receipt = 'committed';
      if (state.failCommitAfterWrite) throw Error('reply lost');
    },
    async readReceipt() { return state.receipt; },
  };
  return { candidate, state, ports, reopen: () => createPiCompanionAdoption({ ...ports, store: store() }) };
}

it.each(['input', 'revocation'] as const)('does not switch or publish when %s changes after generation', async change => {
  const h = await fixture();
  if (change === 'input') h.state.authority.inputToken = 'input-2';
  else h.state.authority.authorized = false;
  const adoption = h.reopen();
  expect(await adoption.attempt(h.candidate)).toEqual({ status: 'abandoned' });
  expect(h.state.native).toEqual(h.candidate.source);
  expect(h.state.receipt).toBe('absent');
  expect(h.state.switchCount).toBe(0);
  expect(await adoption.sessionBlocked(h.candidate.sessionId)).toBe(false);
});

it('restores the source without publishing when authority is revoked after switching', async () => {
  const h = await fixture();
  h.state.onSwitch = () => { h.state.authority.authorized = false; };
  const adoption = h.reopen();
  expect(await adoption.attempt(h.candidate)).toEqual({ status: 'abandoned' });
  expect(h.state.receipt).toBe('absent');
  expect(h.state.native).toEqual(h.candidate.source);
  expect(h.state.queuedInputs).toEqual(['user input']);
  expect(await adoption.sessionBlocked(h.candidate.sessionId)).toBe(false);
  expect(h.state.commitCount).toBe(0);
});

it('reconciles a committed SQLite write with a lost reply and repeated calls', async () => {
  const h = await fixture();
  h.state.failCommitAfterWrite = true;
  const adoption = h.reopen();
  expect(await adoption.attempt(h.candidate)).toEqual({ status: 'committed' });
  expect(await h.reopen().attempt(h.candidate)).toEqual({ status: 'committed' });
  expect(await h.reopen().recover('session', 'attempt')).toEqual({ status: 'committed' });
  expect(h.state.commitCount).toBe(1);
  expect(h.state.switchCount).toBe(1);
  expect(await adoption.sessionBlocked('session')).toBe(false);
});

it('after a lost switch reply recovers the exact fork without repeating the switch', async () => {
  const h = await fixture();
  h.state.failSwitchAfterChange = true;
  expect(await h.reopen().attempt(h.candidate)).toEqual({ status: 'blocked' });
  h.state.settled = false;
  expect(await h.reopen().recover('session', 'attempt')).toEqual({ status: 'blocked' });

  expect(h.state.receipt).toBe('absent');
  h.state.settled = true;
  expect(await h.reopen().recover('session', 'attempt')).toEqual({ status: 'committed' });
  expect(h.state.switchCount).toBe(1);
  expect(h.state.commitCount).toBe(1);
});

it('after restart safely abandons a settled switch that left the source untouched', async () => {
  const h = await fixture();
  h.ports.switchSession = async () => { h.state.switchCount++; throw Error('reply lost'); };
  expect(await h.reopen().attempt(h.candidate)).toEqual({ status: 'blocked' });
  h.state.authority.runtimeInstanceId = 'new-runtime';
  expect(await h.reopen().recover('session', 'attempt')).toEqual({ status: 'abandoned' });
  expect(h.state.native).toEqual(h.candidate.source);
  expect(h.state.receipt).toBe('absent');
  expect(h.state.switchCount).toBe(1);
  expect(await h.reopen().sessionBlocked('session')).toBe(false);
});
it('restores the source when cancelled and never publishes the result', async () => {
  const h = await fixture();
  const controller = new AbortController();
  h.state.onSwitch = () => controller.abort();
  expect(await h.reopen().attempt(h.candidate, controller.signal)).toEqual({ status: 'abandoned' });
  expect(h.state.commitCount).toBe(0);
  expect(h.state.native).toEqual(h.candidate.source);
  expect(await h.reopen().pendingAttempt('session')).toBeNull();
  expect(h.state.queuedInputs).toEqual(['user input']);
});

it('recovers the fork with a new runtime only after the old writer is proven gone', async () => {
  const h = await fixture();
  h.state.failSwitchAfterChange = true;
  expect(await h.reopen().attempt(h.candidate)).toEqual({ status: 'blocked' });
  h.state.authority.runtimeInstanceId = 'new-runtime';
  h.state.oldWriterExited = false;
  expect(await h.reopen().recover('session', 'attempt')).toEqual({ status: 'blocked' });
  expect(h.state.commitCount).toBe(0);
  h.state.oldWriterExited = true;
  expect(await h.reopen().recover('session', 'attempt')).toEqual({ status: 'committed' });
  expect(h.state.committedRuntime).toBe('new-runtime');
  expect(h.state.switchCount).toBe(1);
});

it('does not adopt or restore a fork if its independently read hash changed', async () => {
  const h = await fixture();
  h.state.failSwitchAfterChange = true;
  expect(await h.reopen().attempt(h.candidate)).toEqual({ status: 'blocked' });
  h.state.authority.runtimeInstanceId = 'new-runtime';
  h.state.forkFile = { ...h.candidate.fork, version: 'c'.repeat(64) };
  expect(await h.reopen().recover('session', 'attempt')).toEqual({ status: 'blocked' });
  expect(h.state.commitCount).toBe(0);
  expect(h.state.restoreCount).toBe(0);
  expect(h.state.queuedInputs).toEqual(['user input']);
});

it('never switches when the assistant entry or hidden trigger is unverified', async () => {
  const h = await fixture();
  h.state.forkContentVerified = false;
  expect(await h.reopen().attempt(h.candidate)).toEqual({ status: 'abandoned' });
  expect(h.state.switchCount).toBe(0);
  expect(h.state.receipt).toBe('absent');
});

it('restores rather than publishing if fork content cannot be verified after restart', async () => {
  const h = await fixture();
  h.state.failSwitchAfterChange = true;
  expect(await h.reopen().attempt(h.candidate)).toEqual({ status: 'blocked' });
  h.state.authority.runtimeInstanceId = 'new-runtime';
  h.state.forkContentVerified = false;
  expect(await h.reopen().recover('session', 'attempt')).toEqual({ status: 'abandoned' });
  expect(h.state.commitCount).toBe(0);
  expect(h.state.native).toEqual(h.candidate.source);
});

it('restores the source after restart when user input invalidated the candidate', async () => {
  const h = await fixture();
  h.state.failSwitchAfterChange = true;
  expect(await h.reopen().attempt(h.candidate)).toEqual({ status: 'blocked' });
  h.state.authority.runtimeInstanceId = 'new-runtime';
  h.state.authority.inputToken = 'input-2';
  expect(await h.reopen().recover('session', 'attempt')).toEqual({ status: 'abandoned' });
  expect(h.state.native).toEqual(h.candidate.source);
  expect(h.state.queuedInputs).toEqual(['user input']);
  expect(h.state.commitCount).toBe(0);
});

it('reconciles a lost restore reply without switching twice', async () => {
  const h = await fixture();
  h.state.onSwitch = () => { h.state.authority.authorized = false; };
  h.state.failRestoreAfterChange = true;
  expect(await h.reopen().attempt(h.candidate)).toEqual({ status: 'blocked' });
  expect(await h.reopen().recover('session', 'attempt')).toEqual({ status: 'abandoned' });
  expect(h.state.native).toEqual(h.candidate.source);
  expect(h.state.restoreCount).toBe(1);
  expect(h.state.receipt).toBe('absent');
});

it('recovers a crash before switch without changing the source or losing input', async () => {
  const h = await fixture();
  const read = h.ports.readAuthority;
  let reads = 0;
  h.ports.readAuthority = async candidate => {
    if (++reads === 2) throw Error('process interrupted');
    return read(candidate);
  };
  await expect(h.reopen().attempt(h.candidate)).rejects.toThrow('process interrupted');
  expect(await h.reopen().pendingAttempt('session')).toBe('attempt');
  expect(await h.reopen().recover('session', 'attempt')).toEqual({ status: 'abandoned' });
  expect(h.state.native).toEqual(h.candidate.source);
  expect(h.state.receipt).toBe('absent');
  expect(await h.reopen().sessionBlocked('session')).toBe(false);
});

it('rejects a different owner and changed data for the same attempt', async () => {
  const h = await fixture();
  await expect(h.reopen().attempt({ ...h.candidate, ownerId: 'other' })).rejects.toThrow('PI_ADOPTION_OWNER_MISMATCH');
  expect(await h.reopen().attempt(h.candidate)).toEqual({ status: 'committed' });
  await expect(h.reopen().attempt({ ...h.candidate, responseHash: 'c'.repeat(64) })).rejects.toThrow('PI_ADOPTION_ATTEMPT_MISMATCH');
  expect(h.state.commitCount).toBe(1);
});

it.each(['hostPid', 'nativePid'] as const)('requires a positive process identity for %s', async key => {
  const h = await fixture();
  await expect(h.reopen().attempt({ ...h.candidate, [key]: 0 })).rejects.toThrow();
  expect(h.state.switchCount).toBe(0);
  expect(h.state.commitCount).toBe(0);
});

it('does not repeat an uncertain SQLite commit, even after reopening the journal', async () => {
  const h = await fixture();
  h.ports.commit = async () => { h.state.commitCount++; throw Error('outcome unknown'); };
  h.state.receipt = 'unknown';
  expect(await h.reopen().attempt(h.candidate)).toEqual({ status: 'blocked' });
  h.state.receipt = 'absent';
  expect(await h.reopen().recover('session', 'attempt')).toEqual({ status: 'blocked' });
  expect(h.state.commitCount).toBe(1);
  expect(await h.reopen().sessionBlocked('session')).toBe(true);
  expect(await h.reopen().sessionBlocked('another-session')).toBe(false);
  let dispatched = false;
  await expect(h.reopen().withReadySession('session', async () => { dispatched = true; }))
    .rejects.toThrow('PI_ADOPTION_RECOVERY_REQUIRED');
  expect(dispatched).toBe(false);
  expect(await h.reopen().withReadySession('another-session', async () => 'ready')).toBe('ready');
  await expect(h.ports.withLock('session', () => h.reopen().assertReadyUnderHostLock('session')))
    .rejects.toThrow('PI_ADOPTION_RECOVERY_REQUIRED');
  await expect(h.ports.withLock('another-session', () => h.reopen().assertReadyUnderHostLock('another-session')))
    .resolves.toBeUndefined();
});

it('restores source after an absent commit receipt only when the old DB worker is proven gone', async () => {
  const h = await fixture();
  h.ports.commit = async () => { h.state.commitCount++; throw Error('outcome unknown'); };
  expect(await h.reopen().attempt(h.candidate)).toEqual({ status: 'blocked' });
  h.state.authority.runtimeInstanceId = 'new-runtime';
  expect(await h.reopen().recover('session', 'attempt')).toEqual({ status: 'blocked' });
  expect(h.state.native).toEqual(h.candidate.fork);
  h.state.oldDbWorkerExited = true;
  h.state.sourceFile = { ...h.candidate.source, version: 'c'.repeat(64) };
  expect(await h.reopen().recover('session', 'attempt')).toEqual({ status: 'blocked' });
  expect(h.state.restoreCount).toBe(0);
  h.state.sourceFile = h.candidate.source;
  expect(await h.reopen().recover('session', 'attempt')).toEqual({ status: 'abandoned' });
  expect(h.state.native).toEqual(h.candidate.source);
  expect(h.state.queuedInputs).toEqual(['user input']);
  expect(h.state.commitCount).toBe(1);
  expect(h.state.restoreCount).toBe(1);
  expect(await h.reopen().sessionBlocked('session')).toBe(false);
});

it('reconciles an uncertain commit followed by a lost source-restore reply', async () => {
  const h = await fixture();
  h.ports.commit = async () => { h.state.commitCount++; throw Error('outcome unknown'); };
  expect(await h.reopen().attempt(h.candidate)).toEqual({ status: 'blocked' });
  h.state.authority.runtimeInstanceId = 'new-runtime';
  h.state.oldDbWorkerExited = true;
  h.state.failRestoreAfterChange = true;
  expect(await h.reopen().recover('session', 'attempt')).toEqual({ status: 'blocked' });
  expect(await h.reopen().recover('session', 'attempt')).toEqual({ status: 'abandoned' });
  expect(h.state.restoreCount).toBe(1);
  expect(h.state.commitCount).toBe(1);
  expect(h.state.receipt).toBe('absent');
});

it('does not adopt after process restart when the in-memory response is gone', async () => {
  const h = await fixture();
  h.state.failSwitchAfterChange = true;
  expect(await h.reopen().attempt(h.candidate)).toEqual({ status: 'blocked' });
  h.state.authority.runtimeInstanceId = 'new-runtime';
  h.state.liveResponse = undefined;
  expect(await h.reopen().recover('session', 'attempt')).toEqual({ status: 'abandoned' });
  expect(h.state.commitCount).toBe(0);
  expect(h.state.native).toEqual(h.candidate.source);
  expect(h.state.queuedInputs).toEqual(['user input']);
});

it('rejects an in-memory response whose hash does not match the native candidate', async () => {
  const h = await fixture();
  h.state.liveResponse = 'different response';
  expect(await h.reopen().attempt(h.candidate)).toEqual({ status: 'abandoned' });
  expect(h.state.switchCount).toBe(0);
  expect(h.state.commitCount).toBe(0);
});

it('retains pending adoption while pruning old terminal entries and never journals response text', async () => {
  const h = await fixture();
  const saved = await h.ports.store.withSession('session', async disk => {
    const journal = await disk.read();
    journal.entries.push({ phase: 'switch-intent', candidate: h.candidate });
    for (let index = 0; index < 129; index++) {
      journal.entries.push({
        phase: 'abandoned',
        candidate: { ...h.candidate, attemptId: `attempt-${index}`, clientId: `client-${index}` },
      });
    }
    await disk.write(journal);
    return disk.read();
  });
  expect(saved.entries).toHaveLength(129);
  expect(saved.entries[0]?.candidate.attemptId).toBe('attempt');
  expect(saved.entries[1]?.candidate.attemptId).toBe('attempt-1');
  expect(JSON.stringify(saved)).not.toContain('Hello from the companion');
  expect(saved.entries[0]?.phase).toBe('switch-intent');
  expect(await h.reopen().sessionBlocked('session')).toBe(true);
});

it('publishes a first proactive message without switching or observing a native session', async () => {
  const h = await fixture();
  h.state.dbPointer = 'empty';
  const candidate = { ...h.candidate, source: null };
  h.ports.observeNative = async () => { throw Error('unexpected native observe'); };
  expect(await h.reopen().attemptEmpty(candidate)).toEqual({ status: 'committed' });
  expect(h.state.commitCount).toBe(1);
  expect(h.state.switchCount).toBe(0);
  expect(h.state.restoreCount).toBe(0);
});

it('waits for the empty-source producer to exit before publishing', async () => {
  const h = await fixture();
  h.state.dbPointer = 'empty';
  h.state.producerExited = false;
  const candidate = { ...h.candidate, source: null };
  expect(await h.reopen().attemptEmpty(candidate)).toEqual({ status: 'blocked' });
  expect(h.state.commitCount).toBe(0);
  h.state.producerExited = true;
  expect(await h.reopen().attemptEmpty(candidate)).toEqual({ status: 'committed' });
});

it.each(['cancel', 'permission', 'input'] as const)('abandons an empty-source attempt on %s before commit', async change => {
  const h = await fixture();
  h.state.dbPointer = 'empty';
  const candidate = { ...h.candidate, source: null };
  const controller = new AbortController();
  const read = h.ports.readEmptyRecovery;
  h.ports.readEmptyRecovery = async input => {
    const evidence = await read(input);
    if (change === 'cancel') controller.abort();
    if (change === 'permission') h.state.authority.authorized = false;
    if (change === 'input') h.state.authority.inputToken = 'input-2';
    return evidence;
  };
  expect(await h.reopen().attemptEmpty(candidate, controller.signal)).toEqual({ status: 'abandoned' });
  expect(h.state.commitCount).toBe(0);
  expect(h.state.queuedInputs).toEqual(['user input']);
});

it('never replays an uncertain empty-source SQLite commit', async () => {
  const h = await fixture();
  h.state.dbPointer = 'empty';
  const candidate = { ...h.candidate, source: null };
  h.ports.commit = async () => { h.state.commitCount++; throw Error('outcome unknown'); };
  expect(await h.reopen().attemptEmpty(candidate)).toEqual({ status: 'blocked' });
  expect(await h.reopen().recover('session', 'attempt')).toEqual({ status: 'blocked' });
  h.state.oldDbWorkerExited = true;
  expect(await h.reopen().recoverCold('session', 'attempt')).toEqual({ status: 'abandoned' });
  expect(h.state.commitCount).toBe(1);
  expect(h.state.switchCount).toBe(0);
});

it('cold-reconciles an empty-source commit using only its actual receipt', async () => {
  const h = await fixture();
  h.state.dbPointer = 'empty';
  const candidate = { ...h.candidate, source: null };
  h.ports.commit = async () => {
    h.state.commitCount++;
    h.state.dbPointer = 'fork';
    h.state.receipt = 'unknown';
    throw Error('reply lost');
  };
  expect(await h.reopen().attemptEmpty(candidate)).toEqual({ status: 'blocked' });
  h.state.liveResponse = undefined;
  h.state.oldDbWorkerExited = true;
  h.state.receipt = 'committed';
  expect(await h.reopen().recoverCold('session', 'attempt')).toEqual({ status: 'committed' });
  expect(h.state.commitCount).toBe(1);
  expect(h.state.switchCount).toBe(0);
});
