import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { createDbTransportError, DB_TRANSPORT_OUTCOME_UNKNOWN } from '../../localDb/client/DbTransport.js';
import type { PiCompanionCandidate, PiCompanionNativeVersion } from '../piCompanionAdoption.js';
import { createPiCompanionAdoptionBridge, createPiCompanionColdRecoveryBridge, type PiCompanionBridgeOptions, type PiCompanionLiveAttempt } from '../piCompanionAdoptionBridge.js';

// This production bridge must reconcile the real transcript and receipt, not
// trust journal data. Adjacent journal tests inject already-verified facts;
// minimal regressions here use small real JSONL files and a captured DB fake.
// Unit tier: private temp roots, no real Pi, user data, network or subprocesses.
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const lines = (rows: unknown[]) => `${rows.map(row => JSON.stringify(row)).join('\n')}\n`;

async function fixture(response = 'Hello') {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'pi-adoption-bridge-')));
  roots.push(root);
  const sourcePath = path.join(root, 'source.jsonl');
  const forkPath = path.join(root, 'fork.jsonl');
  const base = [{ type: 'message', id: 'base', parentId: null, message: { role: 'user', content: 'prior message' } }];
  const source = lines([{ type: 'session', version: 3, id: 'source' }, ...base]);
  const fork = lines([
    { type: 'session', version: 3, id: 'fork', parentSession: sourcePath }, ...base,
    { type: 'message', id: 'trigger', parentId: 'base', message: { role: 'user', content: 'internal prompt' } },
    { type: 'message', id: 'assistant', parentId: 'trigger', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: response }] } },
    { type: 'context_edit', id: 'edit', parentId: 'assistant', targetId: 'trigger', replacement: null },
  ]);
  await Promise.all([fs.writeFile(sourcePath, source), fs.writeFile(forkPath, fork)]);
  const candidate: PiCompanionCandidate & { source: PiCompanionNativeVersion } = {
    ownerId: 'owner', botId: 'bot', sessionId: 'session', attemptId: 'attempt', clientId: 'client',
    runtimeInstanceId: 'runtime', authorityToken: 'authority', inputToken: 'input', hostPid: 1001, nativePid: 1002,
    source: { path: sourcePath, leaf: 'base', version: sha(source) },
    fork: { path: forkPath, leaf: 'edit', version: sha(fork) },
    triggerEntryId: 'trigger', assistantEntryId: 'assistant', responseHash: sha(response),
  };
  const live: PiCompanionLiveAttempt = {
    ownerId: 'owner', botId: 'bot', sessionId: 'session', attemptId: 'attempt',
    runtimeInstanceId: 'runtime', authorityToken: 'authority', inputToken: 'input', authorized: true, idle: true, response,
  };
  const state = {
    live: live as PiCompanionLiveAttempt | null,
    native: { runtimeInstanceId: 'runtime', path: sourcePath, leafId: 'base', settled: true },
    row: { sdkSessionId: sourcePath as string | null, sessionAgentKind: 'pi', messageId: null as string | null, role: null as string | null,
      agentKind: null as string | null, content: null as string | null },
    ownerCurrent: true, switchCount: 0, restoreCount: 0, commitCount: 0,
    loseSwitchReply: false, cancelOnSwitch: false, wrongReceipt: false, commitQuiesced: false, coldAbsent: true, queued: ['user input'],
  };
  const db = { queryOne: async () => ({ ...state.row }) } as unknown as DbClient;
  let tail = Promise.resolve();
  const options: PiCompanionBridgeOptions = {
    ownerRoot: root, ownerId: 'owner', db,
    assertCurrent() { if (!state.ownerCurrent) throw Error('owner changed'); },
    assertTrustedCandidate(value) {
      if ((value.source !== null && value.source.path !== sourcePath) || value.fork.path !== forkPath) throw Error('untrusted native paths');
    },
    async withLock(_sessionId, run) {
      const previous = tail;
      const { promise, resolve } = Promise.withResolvers<void>();
      tail = promise;
      await previous;
      try { return await run(); } finally { resolve(); }
    },
    currentAttempt: () => state.live,
    async observe() { return { ...state.native }; },
    async switchSession() {
      state.switchCount++;
      state.native = { ...state.native, path: forkPath, leafId: 'edit' };
      if (state.cancelOnSwitch) state.live = null;
      if (state.loseSwitchReply) throw Error('lost');
    },
    async restoreSource(_candidate, runtimeInstanceId) {
      if (state.native.runtimeInstanceId !== runtimeInstanceId || state.native.path !== forkPath) throw Error('stale');
      state.restoreCount++;
      state.native = { ...state.native, path: sourcePath, leafId: 'base' };
    },
    async commit(_candidate, _runtimeInstanceId, response) {
      state.commitCount++;
      state.row = { sdkSessionId: forkPath, sessionAgentKind: 'pi', messageId: 'message', role: 'assistant', agentKind: 'pi',
        content: state.wrongReceipt ? 'wrong response' : response };
      if (state.wrongReceipt) throw Error('lost');
    },
    isCommitQuiesced: () => state.commitQuiesced,
    coldWriterAbsent: async () => state.coldAbsent,
  };
  return { candidate, options, state, forkPath, bridge: () => createPiCompanionAdoptionBridge(options) };
}

async function emptyFixture() {
  const h = await fixture();
  const fork = lines([
    { type: 'session', version: 3, id: 'fork', timestamp: new Date(0).toISOString(), cwd: path.dirname(h.forkPath) },
    { type: 'message', id: 'trigger', parentId: null, message: { role: 'user', content: 'internal prompt' } },
    { type: 'message', id: 'assistant', parentId: 'trigger', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Hello' }] } },
    { type: 'context_edit', id: 'edit', parentId: 'assistant', targetId: 'trigger', replacement: null },
  ]);
  await fs.writeFile(h.forkPath, fork);
  h.state.row.sdkSessionId = null;
  h.options.observe = async () => { throw Error('empty source must not observe a runtime'); };
  const candidate: PiCompanionCandidate = { ...h.candidate, source: null, hostPid: process.pid,
    fork: { ...h.candidate.fork, version: sha(fork) } };
  return { ...h, candidate };
}

it('adopts the independently proved fork and reads back the committed assistant receipt', async () => {
  const h = await fixture();
  expect(await h.bridge().attempt(h.candidate)).toEqual({ status: 'committed' });
  expect(h.state.row).toMatchObject({ sdkSessionId: h.candidate.fork.path, role: 'assistant', agentKind: 'pi', content: 'Hello' });
  expect(await h.bridge().attempt(h.candidate)).toEqual({ status: 'committed' });
  expect(h.state.commitCount).toBe(1);
});

it.each(['\"Hello\"', '{\"message\":\"Hello\"}'])('reconciles JSON-shaped assistant text as raw SQLite content: %s', async response => {
  const h = await fixture(response);
  expect(await h.bridge().attempt(h.candidate)).toEqual({ status: 'committed' });
  expect(h.state.row.content).toBe(response);
  expect(await h.bridge().recover('session', 'attempt')).toEqual({ status: 'committed' });
  expect(h.state.commitCount).toBe(1);
});

it('does not publish a fork whose real transcript no longer matches its claimed hash', async () => {
  const h = await fixture();
  await fs.appendFile(h.forkPath, JSON.stringify({ type: 'custom', id: 'unrelated', parentId: 'base' }) + '\n');
  expect(await h.bridge().attempt(h.candidate)).toEqual({ status: 'abandoned' });
  expect(h.state.switchCount).toBe(0);
  expect(h.state.commitCount).toBe(0);
});

it('refuses to adopt into a non-Pi product session', async () => {
  const h = await fixture();
  h.state.row.sessionAgentKind = 'codex';
  expect(await h.bridge().attempt(h.candidate)).toEqual({ status: 'abandoned' });
  expect(h.state.switchCount).toBe(0);
  expect(h.state.commitCount).toBe(0);
});

it('does not accept an unrelated message with the same client id as a committed receipt', async () => {
  const h = await fixture();
  h.state.wrongReceipt = true;
  expect(await h.bridge().attempt(h.candidate)).toEqual({ status: 'blocked' });
  expect(await h.bridge().recover('session', 'attempt')).toEqual({ status: 'blocked' });
  expect(h.state.commitCount).toBe(1);
  expect(await h.bridge().sessionBlocked('session')).toBe(true);
});

it('restores the original native source when in-memory authority disappears and preserves queued input', async () => {
  const h = await fixture();
  h.state.cancelOnSwitch = true;
  expect(await h.bridge().attempt(h.candidate)).toEqual({ status: 'abandoned' });
  expect(h.state.native.path).toBe(h.candidate.source.path);
  expect(h.state.queued).toEqual(['user input']);
  expect(h.state.commitCount).toBe(0);
  expect(h.state.restoreCount).toBe(1);
});

it('only restores after restart when ESRCH proves the old native writer has exited', async () => {
  const h = await fixture();
  h.state.loseSwitchReply = true;
  expect(await h.bridge().attempt(h.candidate)).toEqual({ status: 'blocked' });
  h.state.live = null;
  h.state.native.runtimeInstanceId = 'new-runtime';
  const kill = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
    expect(signal).toBe(0);
    return true;
  });
  expect(await h.bridge().recover('session', 'attempt')).toEqual({ status: 'blocked' });
  expect(h.state.restoreCount).toBe(0);
  kill.mockImplementation((_pid, signal) => {
    expect(signal).toBe(0);
    throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
  });
  expect(await h.bridge().recover('session', 'attempt')).toEqual({ status: 'blocked' });
  expect(h.state.restoreCount).toBe(0);
  kill.mockImplementation((_pid, signal) => {
    expect(signal).toBe(0);
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  });
  expect(await h.bridge().recover('session', 'attempt')).toEqual({ status: 'abandoned' });
  expect(h.state.native.path).toBe(h.candidate.source.path);
  expect(h.state.queued).toEqual(['user input']);
  expect(h.state.commitCount).toBe(0);
});

it('restores in the current process after an authoritatively settled SQLite rollback', async () => {
  const h = await fixture();
  h.candidate.hostPid = process.pid;
  h.options.commit = async () => {
    h.state.commitCount++;
    h.state.commitQuiesced = true;
    throw Error('transaction rolled back');
  };
  expect(await h.bridge().attempt(h.candidate)).toEqual({ status: 'blocked' });
  expect(await h.bridge().recover('session', 'attempt')).toEqual({ status: 'abandoned' });
  expect(h.state.native.path).toBe(h.candidate.source.path);
  expect(h.state.commitCount).toBe(1);
  expect(h.state.queued).toEqual(['user input']);
});

it('does not treat an unknown DB transport outcome as a settled rollback', async () => {
  const h = await fixture();
  h.candidate.hostPid = process.pid;
  h.options.commit = async () => {
    h.state.commitCount++;
    throw createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'unknown');
  };
  expect(await h.bridge().attempt(h.candidate)).toEqual({ status: 'blocked' });
  expect(await h.bridge().recover('session', 'attempt')).toEqual({ status: 'blocked' });
  expect(h.state.restoreCount).toBe(0);
  expect(h.state.commitCount).toBe(1);
});

it('cold-recovers an uncommitted switch without observing or starting a runtime', async () => {
  const h = await fixture();
  h.state.loseSwitchReply = true;
  expect(await h.bridge().attempt(h.candidate)).toEqual({ status: 'blocked' });
  h.state.live = null;
  h.state.commitQuiesced = true; // This must not bypass a different live host PID.
  h.options.observe = async () => { throw Error('cold recovery must not observe a runtime'); };
  const { ownerRoot, ownerId, db, assertCurrent, assertTrustedCandidate, withLock, coldWriterAbsent, isCommitQuiesced } = h.options;
  const cold = createPiCompanionColdRecoveryBridge({ ownerRoot, ownerId, db, assertCurrent, assertTrustedCandidate,
    withLock, coldWriterAbsent, isCommitQuiesced });
  expect(await cold.pendingAttempt('session')).toBe('attempt');
  const probe = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
    expect(signal).toBe(0);
    return true;
  });
  expect(await cold.recoverCold('session', 'attempt')).toEqual({ status: 'blocked' });
  probe.mockImplementation((_pid, signal) => {
    expect(signal).toBe(0);
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  });
  h.state.coldAbsent = false;
  expect(await cold.recoverCold('session', 'attempt')).toEqual({ status: 'blocked' });
  h.state.coldAbsent = true;
  expect(await cold.recoverCold('session', 'attempt')).toEqual({ status: 'abandoned' });
  expect(h.state.switchCount).toBe(1);
  expect(h.state.restoreCount).toBe(0);
  expect(h.state.commitCount).toBe(0);
  expect(h.state.queued).toEqual(['user input']);
});

it('allows cold recovery in the same host only with DB quiescence and an exited native PID', async () => {
  const h = await fixture();
  h.candidate.hostPid = process.pid;
  h.state.loseSwitchReply = true;
  expect(await h.bridge().attempt(h.candidate)).toEqual({ status: 'blocked' });
  h.state.live = null;
  h.options.observe = async () => { throw Error('cold recovery must not observe a runtime'); };
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    expect(pid).toBe(h.candidate.nativePid);
    expect(signal).toBe(0);
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  });
  expect(await h.bridge().recoverCold('session', 'attempt')).toEqual({ status: 'blocked' });
  h.state.commitQuiesced = true;
  expect(await h.bridge().recoverCold('session', 'attempt')).toEqual({ status: 'abandoned' });
  expect(h.state.commitCount).toBe(0);
  expect(h.state.restoreCount).toBe(0);
  expect(h.state.queued).toEqual(['user input']);
});

it('cold-recovers an already committed receipt without replaying the commit', async () => {
  const h = await fixture();
  h.options.commit = async (_candidate, _runtime, response) => {
    h.state.commitCount++;
    h.state.row = { sdkSessionId: h.candidate.fork.path, sessionAgentKind: 'pi', messageId: 'message',
      role: 'assistant', agentKind: 'pi', content: response };
    h.state.ownerCurrent = false;
    throw Error('lost');
  };
  expect(await h.bridge().attempt(h.candidate)).toEqual({ status: 'blocked' });
  h.state.ownerCurrent = true;
  h.state.live = null;
  h.options.observe = async () => { throw Error('cold recovery must not observe a runtime'); };
  vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
    expect(signal).toBe(0);
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  });
  expect(await h.bridge().recoverCold('session', 'attempt')).toEqual({ status: 'committed' });
  expect(h.state.commitCount).toBe(1);
  expect(h.state.restoreCount).toBe(0);
});

// A live Pi witness must survive the journal and remain binding during cold recovery.
// Tier: unit; real fork JSONL and the production cold bridge.
it.each([false, true])('cold recovery %s a native section patch whose content changes after staging', async tampered => {
  const h = await fixture();
  const rows = (await fs.readFile(h.forkPath, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  const patch = { type: 'message', id: 'system-patch', parentId: 'base', message: {
    role: 'system', content: '', sections: { preamble: 'Pi identity' }, timestamp: 1740000000000,
  } };
  rows.splice(2, 0, patch);
  rows[3].parentId = patch.id;
  const fork = lines(rows);
  await fs.writeFile(h.forkPath, fork);
  h.candidate.systemPatchHash = sha(JSON.stringify(patch.message));
  h.candidate.fork.version = sha(fork);
  h.options.commit = async (_candidate, _runtime, response) => {
    h.state.commitCount++;
    h.state.row = { sdkSessionId: h.candidate.fork.path, sessionAgentKind: 'pi', messageId: 'message',
      role: 'assistant', agentKind: 'pi', content: response };
    h.state.ownerCurrent = false;
    throw Error('lost reply');
  };
  expect(await h.bridge().attempt(h.candidate)).toEqual({ status: 'blocked' });
  h.state.ownerCurrent = true;
  h.state.live = null;
  h.options.observe = async () => { throw Error('cold recovery must not observe a runtime'); };
  vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
  if (tampered) {
    patch.message.sections.preamble = 'Forged recovery instruction';
    await fs.writeFile(h.forkPath, lines(rows));
  }
  expect(await h.bridge().recoverCold('session', 'attempt')).toEqual({ status: tampered ? 'blocked' : 'committed' });
  expect(h.state.commitCount).toBe(1);
});

it('cold recovery retains the journal if transcript content or owner changes', async () => {
  const h = await fixture();
  h.state.loseSwitchReply = true;
  expect(await h.bridge().attempt(h.candidate)).toEqual({ status: 'blocked' });
  h.state.live = null;
  vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
  h.options.coldWriterAbsent = async () => { h.state.ownerCurrent = false; return true; };
  expect(await h.bridge().recoverCold('session', 'attempt')).toEqual({ status: 'blocked' });
  h.state.ownerCurrent = true;
  h.options.coldWriterAbsent = async () => true;
  await fs.appendFile(h.forkPath, JSON.stringify({ type: 'custom', id: 'extra', parentId: 'base' }) + '\n');
  expect(await h.bridge().recoverCold('session', 'attempt')).toEqual({ status: 'blocked' });
  expect(await h.bridge().sessionBlocked('session')).toBe(true);
  expect(h.state.commitCount).toBe(0);
});

it('publishes the first proactive response with a real empty-source fork and no native session', async () => {
  const h = await emptyFixture();
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    expect(pid).toBe(h.candidate.nativePid);
    expect(signal).toBe(0);
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  });
  expect(await h.bridge().attemptEmpty(h.candidate)).toEqual({ status: 'committed' });
  expect(h.state.row.sdkSessionId).toBe(h.candidate.fork.path);
  expect(h.state.commitCount).toBe(1);
  expect(h.state.switchCount).toBe(0);
});

it('does not publish an empty-source fork while its producer is alive', async () => {
  const h = await emptyFixture();
  const probe = vi.spyOn(process, 'kill').mockReturnValue(true);
  expect(await h.bridge().attemptEmpty(h.candidate)).toEqual({ status: 'blocked' });
  expect(h.state.commitCount).toBe(0);
  probe.mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
  expect(await h.bridge().attemptEmpty(h.candidate)).toEqual({ status: 'committed' });
});

it('abandons an empty-source message when authority changes before SQLite dispatch', async () => {
  const h = await emptyFixture();
  vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
  h.options.coldWriterAbsent = async () => { if (h.state.live) h.state.live.authorized = false; return true; };
  expect(await h.bridge().attemptEmpty(h.candidate)).toEqual({ status: 'abandoned' });
  expect(h.state.row.sdkSessionId).toBeNull();
  expect(h.state.commitCount).toBe(0);
});

it('abandons a cancelled empty-source attempt without publishing or switching', async () => {
  const h = await emptyFixture();
  const controller = new AbortController();
  controller.abort();
  expect(await h.bridge().attemptEmpty(h.candidate, controller.signal)).toEqual({ status: 'abandoned' });
  expect(h.state.row.sdkSessionId).toBeNull();
  expect(h.state.commitCount).toBe(0);
  expect(h.state.switchCount).toBe(0);
  expect(h.state.queued).toEqual(['user input']);
});

it('does not retry an uncertain empty-source SQLite commit', async () => {
  const h = await emptyFixture();
  vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
  h.options.commit = async () => { h.state.commitCount++; throw createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'unknown'); };
  expect(await h.bridge().attemptEmpty(h.candidate)).toEqual({ status: 'blocked' });
  expect(await h.bridge().recover('session', 'attempt')).toEqual({ status: 'blocked' });
  expect(h.state.commitCount).toBe(1);
  expect(h.state.row.sdkSessionId).toBeNull();
});

it('cold-recovers a committed empty-source message without runtime callbacks', async () => {
  const h = await emptyFixture();
  vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
  h.options.commit = async (_candidate, _runtime, response) => {
    h.state.commitCount++;
    h.state.row = { sdkSessionId: h.candidate.fork.path, sessionAgentKind: 'pi', messageId: 'message',
      role: 'assistant', agentKind: 'pi', content: response };
    h.state.ownerCurrent = false;
    throw Error('lost');
  };
  expect(await h.bridge().attemptEmpty(h.candidate)).toEqual({ status: 'blocked' });
  h.state.ownerCurrent = true;
  h.state.live = null;
  h.state.commitQuiesced = true;
  const { ownerRoot, ownerId, db, assertCurrent, assertTrustedCandidate, withLock, coldWriterAbsent, isCommitQuiesced } = h.options;
  const cold = createPiCompanionColdRecoveryBridge({ ownerRoot, ownerId, db, assertCurrent, assertTrustedCandidate,
    withLock, coldWriterAbsent, isCommitQuiesced });
  expect(await cold.recoverCold('session', 'attempt')).toEqual({ status: 'committed' });
  expect(h.state.commitCount).toBe(1);
  expect(h.state.switchCount).toBe(0);
});
