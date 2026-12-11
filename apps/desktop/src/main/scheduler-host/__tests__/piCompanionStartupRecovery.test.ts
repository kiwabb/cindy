import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Maker } from '@cindy/maker-core';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { dataOwnerStorageKey } from '../../dataOwnerPath.js';
import { createPiCompanionAdoptionStore, type PiCompanionCandidate } from '../piCompanionAdoption.js';
import { createPiCompanionSnapshotCleanup, createPiCompanionStartupRecovery, getPiCompanionRuntimeClaim, withPiCompanionWriterExclusion } from '../piCompanionStartupRecovery.js';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const lines = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

it('schedules one snapshot cleanup per owner epoch and aborts it when the owner changes', async () => {
  let invalidate: (() => void) | undefined;
  const tasks: Array<() => void> = [];
  const finished = Promise.withResolvers<void>();
  let current = true;
  const cleanup = vi.fn(async (options: { ownerRoot: string; assertCurrent(): void; signal: AbortSignal }) => {
    options.assertCurrent();
    await finished.promise;
    options.assertCurrent();
    return { removed: 0, retained: 0 };
  });
  const onError = vi.fn();
  const schedule = createPiCompanionSnapshotCleanup(
    listener => { invalidate = listener; return () => {}; }, onError, cleanup,
    task => { tasks.push(task); return () => {}; },
    ownerRoot => path.join(ownerRoot, 'pi-companion-private'),
  );
  const stages = vi.fn(async () => {});
  const first = { ownerRoot: '/owner-a', ownerKey: 'owner-a-1', piSessionsRoot: '/native-sessions',
    sweepStages: stages, isCurrent: () => current };
  schedule(first);
  schedule(first);
  expect(tasks).toHaveLength(1);
  tasks[0]!();
  expect(cleanup).toHaveBeenCalledOnce();
  expect(cleanup.mock.calls[0]![0].ownerRoot).toBe('/owner-a/pi-companion-private');
  current = false;
  invalidate!();
  expect(cleanup.mock.calls[0]![0].signal.aborted).toBe(true);
  finished.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(stages).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
  schedule({ ownerRoot: '/owner-b', ownerKey: 'owner-b-1', piSessionsRoot: '/native-sessions', isCurrent: () => true });
  expect(tasks).toHaveLength(2);
});

it('skips both cleanup scans without creating the missing private directory', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'pi-private-absent-')));
  roots.push(root);
  const tasks: Array<() => void> = [];
  const snapshots = vi.fn(async () => ({ removed: 0, retained: 0 }));
  const stages = vi.fn(async () => {});
  const errors = vi.fn();
  const schedule = createPiCompanionSnapshotCleanup(
    () => () => {}, errors, snapshots, task => { tasks.push(task); return () => {}; },
  );
  schedule({ ownerRoot: root, ownerKey: 'owner', piSessionsRoot: path.join(root, 'native'), sweepStages: stages, isCurrent: () => true });
  tasks[0]!();
  await Promise.resolve();
  expect(snapshots).not.toHaveBeenCalled();
  expect(stages).not.toHaveBeenCalled();
  expect(errors).not.toHaveBeenCalled();
  await expect(fs.stat(path.join(root, 'pi-companion-private'))).rejects.toMatchObject({ code: 'ENOENT' });
  const missingOwner = path.join(root, 'missing-owner');
  schedule({ ownerRoot: missingOwner, ownerKey: 'new-owner', piSessionsRoot: path.join(root, 'native'), sweepStages: stages, isCurrent: () => true });
  tasks[1]!();
  await Promise.resolve();
  expect(errors).not.toHaveBeenCalled();
  await expect(fs.stat(missingOwner)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('cleans snapshots and stage directories inside the validated private root', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'pi-private-present-')));
  roots.push(root);
  const privateRoot = path.join(root, 'pi-companion-private');
  await fs.mkdir(privateRoot, { mode: 0o700 });
  const tasks: Array<() => void> = [];
  const snapshots = vi.fn(async () => ({ removed: 0, retained: 0 }));
  const swept = Promise.withResolvers<void>();
  const stages = vi.fn(async (_root: string, _native: string, guard: { assertCurrent(): void; signal: AbortSignal }) => {
    guard.assertCurrent();
    swept.resolve();
  });
  const schedule = createPiCompanionSnapshotCleanup(
    () => () => {}, swept.reject, snapshots, task => { tasks.push(task); return () => {}; },
  );
  const native = path.join(root, 'native');
  schedule({ ownerRoot: root, ownerKey: 'owner', piSessionsRoot: native, sweepStages: stages, isCurrent: () => true });
  tasks[0]!();
  await swept.promise;
  expect(snapshots).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ownerRoot: privateRoot }));
  expect(stages).toHaveBeenCalledExactlyOnceWith(privateRoot, native, expect.objectContaining({ signal: expect.any(AbortSignal) }));
});

it('starts a preallocated local Pi session for a new owner without changing parent permissions', async () => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'pi-new-owner-')));
  roots.push(base);
  const ownerRoot = path.join(base, 'owners', dataOwnerStorageKey('owner'));
  const before = await fs.stat(base);
  const db = { queryOne: async () => undefined } as unknown as DbClient;
  const guard = createPiCompanionStartupRecovery(() => ({
    ownerRoot, userDataRoot: base, ownerId: 'owner', ownerKey: 'owner-epoch', db,
    maker: {} as Maker, piSessionsRoot: path.join(base, 'native'), isCurrent: () => true,
  }));
  const writer = await guard('preallocated-session', true);
  expect(writer).not.toBeNull();
  expect((await fs.stat(base)).mode & 0o777).toBe(before.mode & 0o777);
  expect((await fs.stat(ownerRoot)).isDirectory()).toBe(true);
  await writer!.release();
  await expect(fs.stat(path.join(ownerRoot, 'pi-companion-private'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it.runIf(process.platform !== 'win32')('does not create an owner namespace through a redirected owners directory', async () => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'pi-redirect-owner-')));
  const other = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'pi-redirect-target-')));
  roots.push(base, other);
  await fs.symlink(other, path.join(base, 'owners'), 'dir');
  const ownerRoot = path.join(base, 'owners', dataOwnerStorageKey('owner'));
  const db = { queryOne: async () => undefined } as unknown as DbClient;
  const guard = createPiCompanionStartupRecovery(() => ({
    ownerRoot, userDataRoot: base, ownerId: 'owner', ownerKey: 'owner-epoch', db,
    maker: {} as Maker, piSessionsRoot: path.join(base, 'native'), isCurrent: () => true,
  }));
  await expect(guard('preallocated-session', true)).rejects.toThrow('PI_ADOPTION_PRIVATE_ROOT_REDIRECTED');
  await expect(fs.stat(path.join(other, dataOwnerStorageKey('owner')))).rejects.toMatchObject({ code: 'ENOENT' });
});

async function fixture(customDirectory = false) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'pi-start-recovery-')));
  roots.push(root);
  const sessions = path.join(root, 'sessions');
  await fs.mkdir(sessions);
  const nativeDirectory = customDirectory ? path.join(root, 'custom-transcripts') : sessions;
  if (customDirectory) await fs.mkdir(nativeDirectory);
  const sourcePath = path.join(nativeDirectory, 'source.jsonl');
  const forkPath = path.join(nativeDirectory, 'cindy-companion-11111111111141118111111111111111.jsonl');
  const base = { type: 'message', id: 'base', parentId: null, message: { role: 'user', content: 'prior' } };
  const source = lines([{ type: 'session', version: 3, id: 'source' }, base]);
  const fork = lines([
    { type: 'session', version: 3, id: 'fork', parentSession: sourcePath }, base,
    { type: 'message', id: 'trigger', parentId: 'base', message: { role: 'user', content: 'hidden trigger' } },
    { type: 'message', id: 'assistant', parentId: 'trigger', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Hello' }] } },
    { type: 'context_edit', id: 'edit', parentId: 'assistant', targetId: 'trigger', replacement: null },
  ]);
  await Promise.all([fs.writeFile(sourcePath, source), fs.writeFile(forkPath, fork)]);
  const candidate: PiCompanionCandidate = {
    ownerId: 'owner', botId: 'bot', sessionId: 'session', attemptId: 'attempt', clientId: 'client',
    runtimeInstanceId: 'runtime', authorityToken: 'authority', inputToken: 'input', hostPid: 1001, nativePid: 1002,
    source: { path: sourcePath, leaf: 'base', version: hash(source) },
    fork: { path: forkPath, leaf: 'edit', version: hash(fork) },
    triggerEntryId: 'trigger', assistantEntryId: 'assistant', responseHash: hash('Hello'),
  };
  const state = { current: true, busy: false, writerAlive: false, targetActive: true, leases: 0,
    sdkSessionId: sourcePath as string | null, receiptCommitted: false, source: 'bot' as string | null,
    remoteHostId: null as string | null, agentDeviceId: null as string | null };
  const db = { queryOne: async (sql: string) => sql.startsWith('SELECT source,')
    ? (state.source === null ? undefined : { source: state.source, remoteHostId: state.remoteHostId, agentDeviceId: state.agentDeviceId })
    : sql.includes('bot_session_links')
      ? (state.targetActive ? { botId: 'bot', sdkSessionId: state.sdkSessionId, profileVersion: 1, currentVersion: 1 } : undefined)
      : { sdkSessionId: state.sdkSessionId, sessionAgentKind: 'pi', messageId: state.receiptCommitted ? 'message' : null,
          role: state.receiptCommitted ? 'assistant' : null, agentKind: state.receiptCommitted ? 'pi' : null,
          content: state.receiptCommitted ? 'Hello' : null },
  } as unknown as DbClient;
  const maker = { tryAcquireColdPiCommit: () => {
    if (state.busy) return null;
    state.leases++;
    return { release: () => { state.leases--; } };
  } } as unknown as Maker;
  const scheduled: Array<() => Promise<void>> = [];
  const onRecovered = vi.fn();
  const guard = createPiCompanionStartupRecovery(() => ({
    ownerRoot: root, ownerId: 'owner', ownerKey: 'owner-epoch', db, maker, piSessionsRoot: sessions,
    isCurrent: () => state.current,
    onRecovered,
  }), run => { scheduled.push(run); });
  const store = createPiCompanionAdoptionStore({ ownerRoot: root, ownerId: 'owner', assertCurrent() {} });
  const setPending = async () => store.withSession('session', async journal => {
    const value = await journal.read();
    value.entries.push({ candidate, phase: 'commit-intent' });
    await journal.write(value);
  });
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (signal === 0 && (pid === 1001 || pid === 1002) && !state.writerAlive) {
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    }
    return true;
  });
  return { root, sessions, sourcePath, candidate, state, guard, setPending, store, onRecovered, tick: async () => { await scheduled.shift()?.(); } };
}

it('uses a read-only fast path without a journal for non-Pi startup', async () => {
  const h = await fixture();
  await expect(h.guard('session', false)).resolves.toBeNull();
  await expect(fs.stat(path.join(h.root, 'pi-companion-adoption'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.stat(path.join(h.root, 'pi-companion-writers'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('does not claim ordinary or remotely hosted Pi sessions', async () => {
  const h = await fixture();
  h.state.source = 'desktop';
  await expect(h.guard('session', true)).resolves.toBeNull();
  h.state.source = 'bot';
  h.state.agentDeviceId = 'other-device';
  await expect(h.guard('session', true)).resolves.toBeNull();
  h.state.agentDeviceId = null;
  h.state.remoteHostId = 'ssh-host';
  await expect(h.guard('session', true)).resolves.toBeNull();
  await expect(fs.stat(path.join(h.root, 'pi-companion-writers'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('claims bot sessions before canonical relinking, including the first start after atomic creation', async () => {
  const h = await fixture();
  h.state.targetActive = false;
  const writer = await h.guard('session', true);
  expect(writer).not.toBeNull();
  await writer!.setNativePid(process.pid);
  h.state.targetActive = true;
  await expect(withPiCompanionWriterExclusion(h.root, 'owner', 'session', null, async () => 'published'))
    .rejects.toThrow('PI_ADOPTION_WRITER_BUSY');
  await writer!.release();
});

it('claims a preallocated Pi session before its first row exists and releases it on close', async () => {
  const h = await fixture();
  h.state.source = null;
  const writer = await h.guard('session', true);
  expect(writer).not.toBeNull();
  await writer!.setNativePid(process.pid);
  expect(getPiCompanionRuntimeClaim(h.root, 'owner', 'session')).not.toBeNull();
  h.state.source = 'desktop';
  await writer!.release();
  expect(getPiCompanionRuntimeClaim(h.root, 'owner', 'session')).toBeNull();
  await expect(withPiCompanionWriterExclusion(h.root, 'owner', 'session', null, async () => 'available')).resolves.toBe('available');
});

it('blocks pending startups before Pi can open, then permits a later startup after cold recovery', async () => {
  const h = await fixture();
  await h.setPending();
  const before = await Promise.all([fs.readFile(h.sourcePath), fs.readFile(h.candidate.fork.path)]);
  h.state.busy = true;
  const startPi = vi.fn();
  await expect(h.guard('session', true).then(startPi)).rejects.toThrow('PI_ADOPTION_RECOVERY_PENDING');
  expect(startPi).not.toHaveBeenCalled();
  await h.tick();
  expect(h.onRecovered).not.toHaveBeenCalled();
  await expect(h.guard('session', true)).rejects.toThrow('PI_ADOPTION_RECOVERY_PENDING');
  h.state.busy = false;
  await h.tick();
  expect(h.onRecovered).toHaveBeenCalledExactlyOnceWith('session');
  expect(await Promise.all([fs.readFile(h.sourcePath), fs.readFile(h.candidate.fork.path)])).toEqual(before);
  const writer = await h.guard('session', true);
  expect(writer).not.toBeNull();
  await writer!.release();
});

// Tier: unit. A journal written by the adoption store with a new witness must
// pass the read-only startup parser and reconcile through real native-file proof.
it.each([null, 'native-patch'] as const)('recovers a persisted pending Pi journal with system patch witness %s', async witness => {
  const h = await fixture();
  h.candidate.systemPatchHash = null;
  if (witness) {
    const rows = (await fs.readFile(h.candidate.fork.path, 'utf8')).trimEnd().split('\n').map(row => JSON.parse(row));
    const patch = { type: 'message', id: 'native-patch', parentId: 'base', message: {
      role: 'system', content: '', sections: { preamble: 'Pi identity' }, timestamp: 1740000000000,
    } };
    rows.splice(2, 0, patch);
    rows[3].parentId = patch.id;
    const fork = lines(rows);
    await fs.writeFile(h.candidate.fork.path, fork);
    h.candidate.fork.version = hash(fork);
    h.candidate.systemPatchHash = hash(JSON.stringify(patch.message));
  }
  await h.setPending();
  await expect(h.guard('session', true)).rejects.toThrow('PI_ADOPTION_RECOVERY_PENDING');
  await h.tick();
  expect(h.onRecovered).toHaveBeenCalledExactlyOnceWith('session');
  await expect(h.guard('session', false)).resolves.toBeNull();
});

it.each(['source', 'fork'] as const)('recovers a custom-directory transcript when the DB points to its %s', async pointer => {
  const h = await fixture(true);
  if (pointer === 'fork') {
    h.state.sdkSessionId = h.candidate.fork.path;
    h.state.receiptCommitted = true;
  }
  const before = await Promise.all([fs.readFile(h.sourcePath), fs.readFile(h.candidate.fork.path)]);
  await h.setPending();
  await expect(h.guard('session', true)).rejects.toThrow('PI_ADOPTION_RECOVERY_PENDING');
  await h.tick();
  expect(h.onRecovered).toHaveBeenCalledExactlyOnceWith('session');
  await expect(h.guard('session', false)).resolves.toBeNull();
  expect(await Promise.all([fs.readFile(h.sourcePath), fs.readFile(h.candidate.fork.path)])).toEqual(before);
});

it('does not read a custom transcript when neither candidate path matches the DB pointer', async () => {
  const h = await fixture(true);
  h.state.sdkSessionId = path.join(path.dirname(h.sourcePath), 'unrelated.jsonl');
  await h.setPending();
  const open = vi.spyOn(fs, 'open');
  await expect(h.guard('session', true)).rejects.toThrow('PI_ADOPTION_RECOVERY_PENDING');
  await h.tick();
  expect(open.mock.calls.some(([file]) => file === h.sourcePath || file === h.candidate.fork.path)).toBe(false);
  await expect(h.guard('session', true)).rejects.toThrow('PI_ADOPTION_RECOVERY_PENDING');
  h.state.current = false;
});

it('does not open a journal-supplied source unless the DB fork names that exact parent', async () => {
  const h = await fixture(true);
  const unrelated = path.join(path.dirname(h.sourcePath), 'unrelated.jsonl');
  await fs.writeFile(unrelated, 'private');
  h.state.sdkSessionId = h.candidate.fork.path;
  h.state.receiptCommitted = true;
  h.candidate.source!.path = unrelated;
  await h.setPending();
  const open = vi.spyOn(fs, 'open');
  await expect(h.guard('session', true)).rejects.toThrow('PI_ADOPTION_RECOVERY_PENDING');
  await h.tick();
  expect(open.mock.calls.some(([file]) => file === unrelated)).toBe(false);
  await expect(h.guard('session', true)).rejects.toThrow('PI_ADOPTION_RECOVERY_PENDING');
  h.state.current = false;
});

it('rejects a journal-supplied ordinary sibling instead of treating it as a managed fork', async () => {
  const h = await fixture(true);
  const unrelated = path.join(path.dirname(h.sourcePath), 'private.jsonl');
  await fs.writeFile(unrelated, 'private');
  h.candidate.fork.path = unrelated;
  await h.setPending();
  const open = vi.spyOn(fs, 'open');
  await expect(h.guard('session', true)).rejects.toThrow('PI_ADOPTION_RECOVERY_PENDING');
  await h.tick();
  expect(open.mock.calls.some(([file]) => file === unrelated)).toBe(false);
  await expect(h.guard('session', true)).rejects.toThrow('PI_ADOPTION_RECOVERY_PENDING');
  h.state.current = false;
});

it('blocks concurrent startups while recovery is pending', async () => {
  const h = await fixture();
  await h.setPending();
  h.state.busy = true;
  const results = await Promise.allSettled([h.guard('session', true), h.guard('session', true)]);
  expect(results.every(result => result.status === 'rejected')).toBe(true);
  h.state.current = false;
});

it('retains a pending journal while an old writer is alive and stops on owner change', async () => {
  const h = await fixture();
  await h.setPending();
  h.state.writerAlive = true;
  await expect(h.guard('session', true)).rejects.toThrow('PI_ADOPTION_RECOVERY_PENDING');
  await h.tick();
  expect(h.onRecovered).not.toHaveBeenCalled();
  await expect(h.guard('session', true)).rejects.toThrow('PI_ADOPTION_RECOVERY_PENDING');
  h.state.current = false;
  await expect(h.guard('session', true)).rejects.toThrow('PI_ADOPTION_OWNER_CHANGED');
  await h.tick();
  h.state.current = true;
  h.state.writerAlive = false;
  await expect(h.guard('session', false)).rejects.toThrow('PI_ADOPTION_RECOVERY_PENDING');
  await h.tick();
  await expect(h.guard('session', false)).resolves.toBeNull();
});

it('does not treat a terminal journal as authority after a bot is unlinked, deleted, or converted', async () => {
  const h = await fixture();
  await h.setPending();
  await expect(h.guard('session', true)).rejects.toThrow('PI_ADOPTION_RECOVERY_PENDING');
  await h.tick();
  h.state.targetActive = false;
  const unlinked = await h.guard('session', true);
  await unlinked!.release();
  h.state.source = null;
  const deleted = await h.guard('session', true);
  await deleted!.release();
  h.state.source = 'desktop';
  await expect(h.guard('session', true)).resolves.toBeNull();
  await expect(h.guard('session', false)).resolves.toBeNull();
});

it('permits a newly bound bot when older terminal entries belong to another bot', async () => {
  const h = await fixture();
  await h.setPending();
  await expect(h.guard('session', true)).rejects.toThrow('PI_ADOPTION_RECOVERY_PENDING');
  await h.tick();
  await h.store.withSession('session', async journal => {
    const value = await journal.read();
    value.entries.push({ phase: 'abandoned', candidate: {
      ...h.candidate, botId: 'new-bot', attemptId: 'new-attempt', clientId: 'new-client',
    } });
    await journal.write(value);
  });
  const writer = await h.guard('session', true);
  expect(writer).not.toBeNull();
  await writer!.release();
});

it('keeps a deleted bot blocked without touching its native files', async () => {
  const h = await fixture();
  await h.setPending();
  const before = await fs.readFile(h.sourcePath);
  h.state.targetActive = false;
  await expect(h.guard('session', true)).rejects.toThrow('PI_ADOPTION_RECOVERY_PENDING');
  await h.tick();
  await expect(h.guard('session', true)).rejects.toThrow('PI_ADOPTION_RECOVERY_PENDING');
  expect(await fs.readFile(h.sourcePath)).toEqual(before);
  h.state.current = false;
});

it('never reads a journal-supplied fork outside the trusted Pi session directory', async () => {
  const h = await fixture();
  const outside = path.join(h.root, 'cindy-companion-22222222222242228222222222222222.jsonl');
  await fs.writeFile(outside, 'private');
  h.candidate.fork.path = outside;
  await h.setPending();
  const open = vi.spyOn(fs, 'open');
  await expect(h.guard('session', true)).rejects.toThrow('PI_ADOPTION_RECOVERY_PENDING');
  await h.tick();
  await expect(h.guard('session', true)).rejects.toThrow('PI_ADOPTION_RECOVERY_PENDING');
  expect(open.mock.calls.some(([file]) => file === outside)).toBe(false);
  h.state.current = false;
});

it('does not permit publication past another normal writer and can release after the gate', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'pi-writer-gate-')));
  roots.push(root);
  const db = { queryOne: async () => ({ source: 'bot', remoteHostId: null, agentDeviceId: null }) } as unknown as DbClient;
  const guard = createPiCompanionStartupRecovery(() => ({
    ownerRoot: root, ownerId: 'owner', ownerKey: 'owner-epoch', db,
    maker: {} as Maker, piSessionsRoot: root, isCurrent: () => true,
  }));
  const first = await guard('session', true);
  const firstClaim = getPiCompanionRuntimeClaim(root, 'owner', 'session');
  const file = path.join(root, 'pi-companion-writers', `${hash(JSON.stringify(['owner', 'session']))}.json`);
  const existing = JSON.parse(await fs.readFile(file, 'utf8')) as Array<{ token: string; pid: number; nativePid: number | null }>;
  existing[0]!.nativePid = process.pid;
  // A separately persisted writer claim is enough to exercise the real gate
  // without registering and durably releasing a redundant second fixture.
  await fs.writeFile(file, JSON.stringify([...existing, {
    token: '22222222-2222-4222-8222-222222222222', pid: 12345, nativePid: null,
  }]));
  await expect(withPiCompanionWriterExclusion(root, 'owner', 'session', firstClaim, async () => {}))
    .rejects.toThrow('PI_ADOPTION_WRITER_BUSY');
  await fs.writeFile(file, JSON.stringify(existing));
  let closeRelease: Promise<void> | undefined;
  await withPiCompanionWriterExclusion(root, 'owner', 'session', firstClaim, async () => {
    // Maker onClose is fire-and-forget; its release waits until this gate exits.
    closeRelease = first!.release();
  });
  await closeRelease;
});

it('only reclaims a foreign writer when both recorded processes are certainly gone', async () => {
  const h = await fixture();
  const directory = path.join(h.root, 'pi-companion-writers');
  await fs.mkdir(directory);
  const key = hash(JSON.stringify(['owner', 'session']));
  const file = path.join(directory, `${key}.json`);
  const claim = { token: '11111111-1111-4111-8111-111111111111', pid: 1001, nativePid: null as number | null };
  await fs.writeFile(file, JSON.stringify([claim]));
  const publish = () => withPiCompanionWriterExclusion(h.root, 'owner', 'session', null, async () => 'published');
  await expect(publish()).rejects.toThrow('PI_ADOPTION_WRITER_BUSY');
  claim.nativePid = 1002;
  await fs.writeFile(file, JSON.stringify([claim]));
  h.state.writerAlive = true;
  await expect(publish()).rejects.toThrow('PI_ADOPTION_WRITER_BUSY');
  h.state.writerAlive = false;
  await expect(publish()).resolves.toBe('published');
});
