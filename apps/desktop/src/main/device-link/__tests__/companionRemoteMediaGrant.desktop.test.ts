import { createHash } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { companionRemoteMediaUrl } from '@cindy/maker-shared/companion-remote-media';
import { runDeviceLinkInvokeContext } from '../invoke-context.js';
import { authorizeCompanionRemoteMedia } from '../companionRemoteMediaGrant.desktop.js';

const h = vi.hoisted(() => ({ scope: 'owner-a', generation: 1, rewind: 0, authorized: true,
  snapshot: { client: {} }, photo: vi.fn(), voice: vi.fn() }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => h.scope,
  getActiveAppSession: () => ({ dataOwnerId: 'owner', generation: h.generation }),
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => h.snapshot }));
vi.mock('../../maker-ipc/sendToSessionLock.js', () => ({ getSessionRewindGeneration: () => h.rewind }));
vi.mock('../../companion-media/photoProjection.desktop.js', () => ({ readCompanionPhotoProjection: h.photo }));
vi.mock('../../companion-media/voice.desktop.js', () => ({ readCompanionVoiceProjection: h.voice }));

const hash = 'a'.repeat(64);
const row = { messageId: 'row', url: `cindy-media://blobs/${hash}.png`, mimeType: 'image/png', size: 42,
  receipt: JSON.stringify(['row', 'job', hash, 'digest']) };
const revision = createHash('sha256').update('row').update('\0').update('job').digest('hex');
const url = companionRemoteMediaUrl({ sessionId: 'session', clientId: 'reply', kind: 'photo', revision })!;
const invoke = <T>(fn: () => T, sharedTask?: object) => runDeviceLinkInvokeContext({
  controllerDeviceId: 'owner-phone', channel: 'device-link:media:fetch',
  isControllerAuthorized: () => h.authorized,
  ...(sharedTask ? { sharedTask: sharedTask as never } : {}),
}, fn);

beforeEach(() => {
  vi.clearAllMocks(); h.scope = 'owner-a'; h.generation = 1; h.rewind = 0; h.authorized = true;
  h.photo.mockResolvedValue(row);
  h.voice.mockResolvedValue(undefined);
});

// Tier: behavior. A message revision is only a hint: the same canonical row,
// receipt, account and device-link permission must still hold at each fetch.
it('allows a current same-account row but revokes an old receipt before byte transfer', async () => {
  await invoke(async () => {
    const grant = await authorizeCompanionRemoteMedia(url);
    expect(grant).toMatchObject({ url: row.url, mimeType: 'image/png', size: 42 });
    await grant?.assertStillAuthorized();
    h.photo.mockResolvedValue({ ...row, receipt: JSON.stringify(['row', 'new-job', hash, 'digest']) });
    await expect(grant?.assertStillAuthorized()).rejects.toThrow('COMPANION_MEDIA_REVOKED');
  });
  expect(h.photo).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session', clientId: 'reply' }));
});

it('rejects a stale revision, a switched owner, shared guests and local playback hosts', async () => {
  await expect(invoke(() => authorizeCompanionRemoteMedia(url.replace(revision, 'b'.repeat(64)))))
    .rejects.toThrow('COMPANION_MEDIA_REVOKED');
  await invoke(async () => {
    const grant = await authorizeCompanionRemoteMedia(url);
    h.scope = 'owner-b';
    await expect(grant?.assertStillAuthorized()).rejects.toThrow('COMPANION_MEDIA_REVOKED');
  });
  h.scope = 'owner-a';
  await expect(invoke(() => authorizeCompanionRemoteMedia(url), {})).rejects.toThrow('COMPANION_MEDIA_FORBIDDEN');
  expect(await invoke(() => authorizeCompanionRemoteMedia(url.replace('companion-remote', 'companion-photo')))).toBeNull();
});

it('requires an authenticated media invoke and stops an in-flight grant after controller revocation', async () => {
  await expect(runDeviceLinkInvokeContext({ controllerDeviceId: 'owner-phone',
    channel: 'device-link:media:fetch' }, () => authorizeCompanionRemoteMedia(url)))
    .rejects.toThrow('COMPANION_MEDIA_FORBIDDEN');
  await invoke(async () => {
    const grant = await authorizeCompanionRemoteMedia(url);
    h.authorized = false;
    expect(grant?.isCurrent()).toBe(false);
    await expect(grant?.assertStillAuthorized()).rejects.toThrow('COMPANION_MEDIA_REVOKED');
  });
});
