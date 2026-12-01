import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type FeedReply = { status: number; body: string } | { error: string } | 'silent';
const fixture = vi.hoisted(() => ({ root: '', replies: [] as FeedReply[], aborts: 0 }));
// A stand-in for Electron's ClientRequest: one queued reply per request, delivered after `end()`. The body
// events follow every status, as the real response keeps emitting after the reader has given up.
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  const request = () => {
    const outgoing = Object.assign(new EventEmitter(), {
      abort: () => { fixture.aborts += 1; },
      end: () => queueMicrotask(() => {
        const reply = fixture.replies.shift() ?? { error: 'net::ERR_FAILED' };
        if (reply === 'silent') return;
        if ('error' in reply) { outgoing.emit('error', new Error(reply.error)); return; }
        const response = Object.assign(new EventEmitter(), { statusCode: reply.status });
        outgoing.emit('response', response);
        response.emit('data', Buffer.from(reply.body));
        response.emit('end');
      }),
    });
    return outgoing;
  };
  return { app: { isPackaged: true, getPath: (name: string) => name === 'exe'
    ? path.join(fixture.root, 'install', 'Cindy.exe') : path.join(fixture.root, 'user-data') }, net: { request }, utilityProcess: {} };
});
import { checkPersonalManifest, personalUpdateContext, readPreparedPersonalUpdate, notePersonalRendererCommitted, notePersonalStorageOpened,
  reconcileWindowsPersonalUpdate } from '../runtime';

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const originalArch = Object.getOwnPropertyDescriptor(process, 'arch')!;
const originalResources = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
const identity = { schemaVersion: 1, repository: 'kiwabb/cindy', channel: 'personal-windows-x64', revision: 42,
  sourceCommit: 'a'.repeat(40), platform: 'win32', arch: 'x64', region: 'global', bundleIdentifier: 'com.xd.cindy', storageIdentity: 'b'.repeat(64) };
const optIn = () => path.join(fixture.root, 'user-data', 'personal-app-update.json');
const root = () => path.join(fixture.root, 'user-data', 'personal-app-updates');
const touch = (name: string, value = '{}') => fs.writeFileSync(path.join(root(), name), value);
const exists = (name: string) => fs.existsSync(path.join(root(), name));

beforeAll(() => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-personal-windows-test-'));
  Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
  Object.defineProperty(process, 'arch', { configurable: true, value: 'x64' });
  Object.defineProperty(process, 'resourcesPath', { configurable: true, value: path.join(fixture.root, 'install', 'resources') });
  fs.mkdirSync(path.join(fixture.root, 'install', 'resources'), { recursive: true });
  fs.writeFileSync(path.join(fixture.root, 'install', 'resources', 'cindy-source.json'), JSON.stringify({ sourceCommit: identity.sourceCommit, personalUpdate: identity }));
});
beforeEach(() => {
  fs.rmSync(path.join(fixture.root, 'user-data'), { recursive: true, force: true });
  fs.mkdirSync(root(), { recursive: true });
});
afterAll(() => {
  Object.defineProperty(process, 'platform', originalPlatform); Object.defineProperty(process, 'arch', originalArch);
  if (originalResources) Object.defineProperty(process, 'resourcesPath', originalResources);
  else Reflect.deleteProperty(process, 'resourcesPath');
  fs.rmSync(fixture.root, { recursive: true, force: true });
});

describe('Windows personal update context', () => {
  it('requires the explicit opt-in file and reports a writable install directory', () => {
    expect(personalUpdateContext()).toBeNull();
    fs.writeFileSync(optIn(), '{"enabled":true,"extra":1}');
    expect(personalUpdateContext()).toBeNull();
    fs.writeFileSync(optIn(), '{"enabled":true}');
    const context = personalUpdateContext();
    expect(context).toMatchObject({ identity: { revision: 42, platform: 'win32' }, root: root() });
    expect(context?.installDirWritable).toBe(true);
    expect(fs.readdirSync(path.join(fixture.root, 'install')).filter(name => name.startsWith('.cindy-write-probe'))).toEqual([]);
  });

  it('accepts a prepared Windows update only without a team identity', () => {
    fs.writeFileSync(optIn(), '{"enabled":true}');
    const zip = path.join(root(), 'personal-43.zip');
    fs.writeFileSync(zip, 'zip');
    const prepared = { path: zip, sha256: 'c'.repeat(64), size: 3, identity: { ...identity, revision: 43 } };
    touch('ready.json', JSON.stringify(prepared));
    expect(readPreparedPersonalUpdate()).toEqual(prepared);
    touch('ready.json', JSON.stringify({ ...prepared, teamId: 'ABCDEFGHIJ' }));
    expect(readPreparedPersonalUpdate()).toBeNull();
  });
});

describe('Windows personal update feed check', () => {
  const feed = (revision: number, storageIdentity: string) => JSON.stringify({ ...identity, revision, storageIdentity,
    asset: { url: `https://github.com/kiwabb/cindy/releases/download/personal-windows-x64-r${revision}/app.zip`, sha256: 'c'.repeat(64), size: 100 } });
  const serve = (text: string) => { fixture.replies.push({ status: 200, body: text }); };

  it('offers a manual install for a newer release with another storage identity, and nothing for an older one', async () => {
    fs.writeFileSync(optIn(), '{"enabled":true}');
    serve(feed(43, identity.storageIdentity));
    await expect(checkPersonalManifest()).resolves.toMatchObject({ kind: 'install', manifest: { revision: 43 } });
    serve(feed(43, 'd'.repeat(64)));
    await expect(checkPersonalManifest()).resolves.toMatchObject({ kind: 'manual', manifest: { revision: 43 } });
    // The revision test comes first: an equal or older release is no update whatever its storage identity.
    serve(feed(42, 'd'.repeat(64)));
    await expect(checkPersonalManifest()).resolves.toBeNull();
    serve(feed(41, 'd'.repeat(64)));
    await expect(checkPersonalManifest()).resolves.toBeNull();
  });

  // Regression (2026-12-01, personal Mac): a feed reply whose status Electron's own fetch cannot represent
  // (outside 200-599) threw inside Electron's response event and quit the app twice. Every feed failure
  // must instead reject this check, which the updater logs before trying again at the next poll.
  it.each([
    ['a status below 200', { status: 103, body: '' }, 'PERSONAL_UPDATE_FEED_UNAVAILABLE'],
    ['a status above 599', { status: 999, body: 'blocked' }, 'PERSONAL_UPDATE_FEED_UNAVAILABLE'],
    ['a missing asset', { status: 404, body: 'Not Found' }, 'PERSONAL_UPDATE_FEED_UNAVAILABLE'],
    ['a feed over 32 KB', { status: 200, body: 'x'.repeat(32 * 1024 + 1) }, 'PERSONAL_UPDATE_FEED_TOO_LARGE'],
    ['a network error', { error: 'net::ERR_NAME_NOT_RESOLVED' }, 'net::ERR_NAME_NOT_RESOLVED'],
  ] as const)('rejects the check instead of throwing elsewhere for %s', async (_label, reply, message) => {
    fs.writeFileSync(optIn(), '{"enabled":true}');
    fixture.replies.push(reply);
    await expect(checkPersonalManifest()).rejects.toThrow(message);
    // The same process keeps checking: the next poll reads a healthy feed.
    serve(feed(43, identity.storageIdentity));
    await expect(checkPersonalManifest()).resolves.toMatchObject({ kind: 'install' });
  });

  it('gives up on a feed that never answers and aborts the request', async () => {
    fs.writeFileSync(optIn(), '{"enabled":true}');
    vi.useFakeTimers();
    try {
      fixture.replies.push('silent');
      const aborts = fixture.aborts;
      const check = expect(checkPersonalManifest()).rejects.toThrow('PERSONAL_UPDATE_FEED_TIMEOUT');
      await vi.advanceTimersByTimeAsync(15_000);
      await check;
      expect(fixture.aborts).toBe(aborts + 1);
    } finally { vi.useRealTimers(); }
  });

  // Regression: a revision with a failure marker used to come back as "no update", so the user saw nothing.
  // It is still never retried (kind 'skipped', not 'install'), but now carries a reason. Markers written by
  // older clients have no `reason`, and the macOS transaction copies its whole journal into the marker.
  it.each([
    ['a marker with a known reason', { revision: 43, phase: 'preparation-failed', reason: 'PERSONAL_UPDATE_HELPER_SIGNATURE' }, 'PERSONAL_UPDATE_HELPER_SIGNATURE'],
    ['an older preparation marker', { revision: 43, phase: 'preparation-failed' }, 'PERSONAL_UPDATE_PREPARATION_FAILED'],
    ['an older Windows apply marker', { revision: 43, phase: 'windows-apply-failed' }, 'PERSONAL_UPDATE_APPLY_FAILED'],
    ['a copied macOS transaction journal', { phase: 'failed', failedFromPhase: 'swapping', failureReason: 'transaction_command_failed', zip: '/x/personal-43.zip' }, 'PERSONAL_UPDATE_APPLY_FAILED'],
    ['an unknown reason, which is not echoed', { revision: 43, reason: 'codesign failed: /Users/someone/Cindy.app' }, 'PERSONAL_UPDATE_PREPARATION_FAILED'],
    ['an unreadable marker', 'not json', 'PERSONAL_UPDATE_PREPARATION_FAILED'],
  ] as const)('reports a failed newer revision as skipped with a reason (%s)', async (_label, marker, reason) => {
    fs.writeFileSync(optIn(), '{"enabled":true}');
    touch('failed-43.json', typeof marker === 'string' ? marker : JSON.stringify(marker));
    serve(feed(43, identity.storageIdentity));
    await expect(checkPersonalManifest()).resolves.toEqual(expect.objectContaining({ kind: 'skipped', reason, manifest: expect.objectContaining({ revision: 43 }) }));
  });

  // Regression (2026-11-25, personal Mac): the old app's Crashpad handler outlived a normal quit, the wait
  // before the exchange timed out, and the verified, signed package was skipped forever. That case now gets
  // exactly one more automatic attempt; a second exit-wait failure is skipped with its real reason.
  it('retries an exit-wait failure once, then skips it with the exit-timeout reason', async () => {
    fs.writeFileSync(optIn(), '{"enabled":true}');
    const exitTimeout = JSON.stringify({ phase: 'failed', failedFromPhase: 'waiting-for-exit', failureReason: 'old_bundle_exit_timeout' });
    touch('failed-43.json', exitTimeout);
    serve(feed(43, identity.storageIdentity));
    // A read-only caller (the Agent's status query) sees the skip and leaves the marker alone.
    await expect(checkPersonalManifest()).resolves.toEqual(expect.objectContaining({ kind: 'skipped', reason: 'PERSONAL_UPDATE_OLD_APP_EXIT_TIMEOUT' }));
    serve(feed(43, identity.storageIdentity));
    await expect(checkPersonalManifest({ releaseRetryable: true })).resolves.toEqual(expect.objectContaining({ kind: 'install' }));
    touch('failed-43.json', exitTimeout);
    serve(feed(43, identity.storageIdentity));
    await expect(checkPersonalManifest({ releaseRetryable: true })).resolves.toEqual(expect.objectContaining({ kind: 'skipped', reason: 'PERSONAL_UPDATE_OLD_APP_EXIT_TIMEOUT' }));
  });
});

describe('Windows personal update startup and health', () => {
  it('records a never-started target as failed and keeps a target that is not newer than the running revision', () => {
    fs.writeFileSync(optIn(), '{"enabled":true}');
    touch('applying-43.json'); touch('applying-42.json'); touch('ready.json'); touch('personal-43.zip');
    reconcileWindowsPersonalUpdate(personalUpdateContext()!);
    expect(JSON.parse(fs.readFileSync(path.join(root(), 'failed-43.json'), 'utf8'))).toEqual({ revision: 43, phase: 'windows-apply-failed' });
    expect([exists('applying-43.json'), exists('ready.json'), exists('personal-43.zip')]).toEqual([false, false, false]);
    expect(exists('applying-42.json')).toBe(true);
    expect(exists('failed-42.json')).toBe(false);
  });

  it('clears applying markers and obsolete staging once storage and the renderer agree', () => {
    fs.writeFileSync(optIn(), '{"enabled":true}');
    touch('applying-42.json'); touch('personal-42.zip'); touch('incoming-41.zip'); touch('personal-43.zip'); touch('applying-43.json');
    touch('ready.json', JSON.stringify({ identity }));
    notePersonalStorageOpened('owner', 'cloud', 7);
    expect(exists('applying-42.json')).toBe(true);
    notePersonalRendererCommitted('owner', 'cloud', 7);
    expect([exists('applying-42.json'), exists('personal-42.zip'), exists('incoming-41.zip'), exists('ready.json')]).toEqual([false, false, false, false]);
    expect([exists('personal-43.zip'), exists('applying-43.json')]).toEqual([true, true]);
  });
});
