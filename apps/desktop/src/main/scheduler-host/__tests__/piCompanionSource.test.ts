import { chmod, lstat, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentStartupCleanupPendingError, PI_COMPANION_OFFLINE_SOURCE } from '@cindy/maker-core';
import type { Maker, Session } from '@cindy/maker-core';

const cold = vi.hoisted(() => ({ sourcePath: null as string | null }));
vi.mock('../../maker-host/companionOfflineContext.js', () => ({
  prepareColdPiCompanionOptions: async () => ({ agentKind: 'pi', workingDir: '/project', botProfilePrompt: 'identity', resumeSessionId: cold.sourcePath ?? undefined }),
}));
import { openPiCompanionSource } from '../piCompanionSource.js';

let root: string;
let sourcePath: string;
let signal: AbortSignal;
let active: Session | undefined;
let leased: boolean;
let closeFails: boolean;
let opened: Record<string | symbol, any>;
let nativePath: string;
let discard: ReturnType<typeof vi.fn>;
let close: ReturnType<typeof vi.fn>;
let maker: Maker;
const assertCurrent = vi.fn();

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-source-')));
  sourcePath = path.join(root, 'original.jsonl');
  await writeFile(sourcePath, 'original');
  signal = new AbortController().signal;
  active = undefined; leased = false; closeFails = false;
  assertCurrent.mockReset();
  discard = vi.fn(async () => {});
  close = vi.fn(async () => { if (closeFails) throw Error('close failed'); });
  const stage = () => ({ sourcePid: 42, sourcePath, sourceLeafId: 'a', forkPath: '/fork', forkLeafId: 'b', triggerEntryId: 't', assistantEntryId: 'a', text: 'hello', discard });
  maker = {
    getSession: () => active,
    tryAcquireColdPiCommit: () => {
      if (active || leased) return null;
      leased = true;
      return { release: () => { leased = false; } };
    },
    stageEmptyPiCompanion: async (_options: unknown, input: { tempRoot: string; beforeDispatch?: () => Promise<void> }) => {
      expect(input.tempRoot).toBe(path.join(root, 'pi-companion-private'));
      await input.beforeDispatch?.();
      return { ...stage(), sourcePath: null, sourceLeafId: null, producerPid: 42 };
    },
    openPiCompanionOfflineSource: async (options: Record<string | symbol, any>) => {
      opened = options; nativePath = options.resumeSessionId;
      await options.onPiCompanionWriterSpawned(process.pid);
      return {
        close,
        stageCompanionProactive: async (input: { tempRoot: string; beforeDispatch?: () => Promise<void> }) => {
          expect(input.tempRoot).toBe(path.join(root, 'pi-companion-private'));
          await input.beforeDispatch?.();
          return stage();
        },
        observeCompanionNative: async () => ({ path: nativePath, leafId: 'a', settled: true }),
        switchCompanionNative: async (input: { expectedPath: string; targetPath: string }) => {
          expect(input.expectedPath).toBe(opened.resumeSessionId); nativePath = input.targetPath;
        },
        restoreCompanionNative: async (input: { targetPath: string }) => { nativePath = input.targetPath; },
        confirmCompanionNative: async () => {},
      };
    },
  } as unknown as Maker;
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
const open = (source: string | null = sourcePath) => {
  cold.sourcePath = source;
  return openPiCompanionSource({ maker, sessionId: 'business', ownerRoot: root, sourcePath: source, assertCurrent, signal });
};

it('uses an active session without closing it and verifies its native source', async () => {
  const stage = vi.fn(async () => ({ sourcePid: 42, sourcePath, sourceLeafId: null, forkPath: '/fork', forkLeafId: 'b', triggerEntryId: 't', assistantEntryId: 'a', text: 'hello', discard }));
  const release = vi.fn();
  active = { stageCompanionProactive: stage, tryAcquireCompanionTurnLease: () => release } as unknown as Session;
  const controller = await open();
  expect(controller?.kind).toBe('live');
  if (!controller || controller.kind !== 'live') throw Error('wrong source');
  await controller.stage('prompt', signal);
  expect(await controller.tryAcquire()).toBe(true);
  await controller.close();
  expect(release).toHaveBeenCalledOnce();
  expect(close).not.toHaveBeenCalled();
});

it.each(['live', 'offline', 'empty'] as const)('honors the final dispatch authorization for %s', async kind => {
  if (kind === 'live') active = {
    stageCompanionProactive: async (input: { tempRoot: string; beforeDispatch?: () => Promise<void> }) => {
      expect(input.tempRoot).toBe(path.join(root, 'pi-companion-private'));
      await input.beforeDispatch?.();
      throw Error('unexpected dispatch');
    },
  } as unknown as Session;
  const controller = await open(kind === 'empty' ? null : sourcePath);
  if (!controller) throw Error('missing source');
  const beforeDispatch = vi.fn(async () => { throw Error('authorization changed'); });
  await expect(controller.stage('prompt', signal, undefined, beforeDispatch)).rejects.toThrow('authorization changed');
  expect(beforeDispatch).toHaveBeenCalledOnce();
  await controller.close();
});

it('stages against a private snapshot and maps native source operations', async () => {
  const controller = await open();
  if (!controller || controller.kind !== 'offline') throw Error('wrong source');
  expect(opened.sessionId).toBe('business');
  expect(opened[PI_COMPANION_OFFLINE_SOURCE]).toEqual({ sourcePath, tempRoot: path.join(root, 'pi-companion-private') });
  expect(await readFile(controller.snapshotPath, 'utf8')).toBe('original');
  expect((await controller.stage('prompt', signal)).sourcePath).toBe(sourcePath);
  expect((await controller.observe()).path).toBe(sourcePath);
  expect(await controller.tryAcquire()).toBe(true);
  await controller.switch({ expectedPath: sourcePath, expectedLeafId: 'a', targetPath: '/fork', targetLeafId: 'b' });
  expect((await controller.observe()).path).toBe('/fork');
  await controller.restore({ expectedPath: '/fork', expectedLeafId: 'b', targetPath: sourcePath, targetLeafId: 'a' });
  expect((await controller.observe()).path).toBe(sourcePath);
  await controller.close();
  expect(leased).toBe(false);
  await expect(readFile(controller.snapshotPath)).rejects.toThrow();
  expect(await readFile(sourcePath, 'utf8')).toBe('original');
});

it('does not acquire a cold commit if an ordinary session starts during generation', async () => {
  const controller = await open();
  if (!controller || controller.kind !== 'offline') throw Error('wrong source');
  await controller.stage('prompt', signal);
  active = {} as Session;
  expect(await controller.tryAcquire()).toBe(false);
  await controller.close();
});

it.each(['source', 'snapshot'])('rejects a changed %s before acquiring', async changed => {
  const controller = await open();
  if (!controller || controller.kind !== 'offline') throw Error('wrong source');
  await writeFile(changed === 'source' ? sourcePath : controller.snapshotPath, 'changed');
  await expect(controller.tryAcquire()).rejects.toThrow();
  expect(leased).toBe(true);
  await controller.close();
});

it('retains its snapshot and lease until native close succeeds', async () => {
  const controller = await open();
  if (!controller || controller.kind !== 'offline') throw Error('wrong source');
  expect(await controller.tryAcquire()).toBe(true);
  closeFails = true;
  await expect(controller.close()).rejects.toThrow();
  expect(leased).toBe(true);
  expect(await readFile(controller.snapshotPath, 'utf8')).toBe('original');
  closeFails = false;
  await controller.close();
  expect(leased).toBe(false);
  await expect(readFile(controller.snapshotPath)).rejects.toThrow();
});

it('stages empty without a cold lease and rejects acquisition after an ordinary start', async () => {
  const controller = await open(null);
  if (!controller || controller.kind !== 'empty') throw Error('wrong source');
  const result = await controller.stage('prompt', signal);
  expect(result.sourcePath).toBeNull();
  expect(leased).toBe(false);
  active = {} as Session;
  expect(await controller.tryAcquire()).toBe(false);
  await controller.close();
});

it('cleans an offline snapshot after cancellation once the writer has stopped', async () => {
  const abort = new AbortController(); signal = abort.signal;
  const controller = await open();
  if (!controller || controller.kind !== 'offline') throw Error('wrong source');
  abort.abort();
  await controller.close();
  expect(close).toHaveBeenCalledOnce();
  await expect(readFile(controller.snapshotPath)).rejects.toThrow();
});

it('discards an unadopted empty candidate if ownership changes while staging', async () => {
  const pending = Promise.withResolvers<void>();
  Object.assign(maker, { stageEmptyPiCompanion: async () => {
    await pending.promise;
    return { sourcePath: null, sourceLeafId: null, producerPid: 42, forkPath: '/fork', forkLeafId: 'b',
      triggerEntryId: 't', assistantEntryId: 'a', text: 'hello', discard };
  } });
  const controller = await open(null);
  if (!controller || controller.kind !== 'empty') throw Error('wrong source');
  const staging = controller.stage('prompt', signal);
  assertCurrent.mockImplementation(() => { throw Error('owner changed'); });
  pending.resolve();
  await expect(staging).rejects.toThrow('owner changed');
  expect(discard).toHaveBeenCalledOnce();
  await controller.close();
});

it('retains a snapshot after unconfirmed startup cleanup until the writer stops', async () => {
  const stopped = Promise.withResolvers<void>();
  let snapshotPath = '';
  const failure = new AgentStartupCleanupPendingError('pending', { cause: Error('close failed'), whenStopped: stopped.promise });
  Object.assign(maker, { openPiCompanionOfflineSource: async (options: Record<string, any>) => {
    snapshotPath = options.resumeSessionId;
    await options.onPiCompanionWriterSpawned(process.pid);
    throw failure;
  } });
  await expect(open()).rejects.toBe(failure);
  expect(await readFile(snapshotPath, 'utf8')).toBe('original');
  stopped.resolve();
  await stopped.promise;
  // Wait for the snapshot directory and its cross-process lock to be released,
  // not just for the source file to disappear mid-cleanup.
  const snapshotDir = path.dirname(snapshotPath);
  const lockPath = path.join(path.dirname(snapshotDir), 'pi-companion-snapshot-lock');
  await vi.waitFor(async () => {
    await expect(lstat(snapshotDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

it('observes and restores an offline switch after cancellation', async () => {
  const abort = new AbortController(); signal = abort.signal;
  const controller = await open();
  if (!controller || controller.kind !== 'offline') throw Error('wrong source');
  expect(await controller.tryAcquire()).toBe(true);
  await controller.switch({ expectedPath: sourcePath, expectedLeafId: 'a', targetPath: '/fork', targetLeafId: 'b' });
  abort.abort();
  expect((await controller.observe()).path).toBe('/fork');
  await controller.restore({ expectedPath: '/fork', expectedLeafId: 'b', targetPath: sourcePath, targetLeafId: 'a' });
  expect((await controller.observe()).path).toBe(sourcePath);
  await controller.close();
});

it('creates a private staging directory without changing a 0755 owner root', async () => {
  await chmod(root, 0o755);
  const controller = await open();
  if (!controller || controller.kind !== 'offline') throw Error('wrong source');
  expect((await lstat(root)).mode & 0o777).toBe(0o755);
  expect((await lstat(path.join(root, 'pi-companion-private'))).mode & 0o777).toBe(0o700);
  expect(controller.snapshotPath.startsWith(path.join(root, 'pi-companion-private') + path.sep)).toBe(true);
  await controller.close();
});

it('refuses a symlink in place of the private staging directory', async () => {
  await symlink(root, path.join(root, 'pi-companion-private'));
  await expect(open()).rejects.toThrow();
  expect(await readFile(sourcePath, 'utf8')).toBe('original');
});
