import { beforeEach, expect, it, vi } from 'vitest';
import { readCompanionPhotoPlayback, registerCompanionPhotoPlayback, serveCompanionPhotoPlayback } from '../photoPlayback.desktop.js';

const fixture = vi.hoisted(() => ({
  owner: true, visible: true, trusted: true, deviceLink: false, rewind: 0,
  epoch: 'owner-epoch', handler: undefined as ((...args: unknown[]) => unknown) | undefined,
  invalidate: undefined as (() => void) | undefined,
  close: vi.fn(), open: vi.fn(), range: vi.fn(), projection: vi.fn(),
}));
vi.mock('electron', () => ({ ipcMain: { handle: (_: string, handler: (...args: unknown[]) => unknown) => {
  fixture.handler = handler;
} } }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => fixture.epoch,
  onAppSessionInvalidated: (callback: () => void) => { fixture.invalidate = callback; },
}));
vi.mock('../../cindy-media/blobStore.desktop.js', () => ({
  openBlobFile: fixture.open,
}));
vi.mock('../../cindy-media/rangeResponse.js', () => ({
  buildRangedFileResponse: fixture.range,
}));
vi.mock('../../cindy-media/sharedBlobLifecycle.desktop.js', () => ({
  captureSharedBlobOwner: () => fixture.owner ? { isCurrent: () => fixture.owner } : undefined,
}));
vi.mock('../../device-link/invoke-context.js', () => ({ isDeviceLinkInvoke: () => fixture.deviceLink }));
vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientSnapshot: () => ({ clientEpoch: 7 }),
}));
vi.mock('../../maker-ipc/sendToSessionLock.js', () => ({
  getSessionRewindGeneration: () => fixture.rewind,
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: () => { if (!fixture.trusted) throw new Error('untrusted renderer'); },
}));
vi.mock('../photoProjection.desktop.js', () => ({ readCompanionPhotoProjection: fixture.projection }));

const hash = 'a'.repeat(64);
const projection = { messageId: 'message-row', url: `cindy-media://blobs/${hash}.png`,
  mimeType: 'image/png', size: 4, receipt: JSON.stringify(['message-row', 'job', hash, 'digest']) };

beforeEach(() => {
  vi.clearAllMocks();
  fixture.owner = true;
  fixture.visible = true;
  fixture.trusted = true;
  fixture.deviceLink = false;
  fixture.rewind = 0;
  fixture.epoch = 'owner-epoch';
  fixture.open.mockResolvedValue({ file: { close: fixture.close }, totalSize: 4, mimeType: 'image/png' });
  fixture.projection.mockImplementation(async () => fixture.visible ? projection : undefined);
  fixture.range.mockImplementation(async () => new Response(new Uint8Array([1, 2, 3, 4]), {
    headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
  }));
});

it('issues a signed locator only through trusted local renderer IPC, never exposing a blob ID', async () => {
  registerCompanionPhotoPlayback();
  expect(fixture.handler).toBeTypeOf('function');
  const signed = await fixture.handler!({}, 'canonical', 'client-id') as string;
  expect(signed).toMatch(/^cindy-media:\/\/companion-photo\/v1\/canonical\/client-id\/[0-9a-f]{64}$/);
  expect(signed).not.toContain(hash);
  fixture.deviceLink = true;
  expect(fixture.handler!({}, 'canonical', 'client-id')).toBeUndefined();
  await expect(readCompanionPhotoPlayback('canonical', 'client-id')).resolves.toBeUndefined();
  fixture.deviceLink = false;
  fixture.trusted = false;
  expect(() => fixture.handler!({}, 'canonical', 'client-id')).toThrow('untrusted renderer');
});

it('denies forged tokens, rewind, changed owner and removed message on playback', async () => {
  const signed = await readCompanionPhotoPlayback('canonical', 'client-id');
  expect(signed).toBeDefined();
  const forged = signed!.slice(0, -1) + (signed!.endsWith('0') ? '1' : '0');
  expect((await serveCompanionPhotoPlayback(new Request(forged))).status).toBe(403);
  fixture.rewind++;
  expect((await serveCompanionPhotoPlayback(new Request(signed!))).status).toBe(403);
  fixture.rewind = 0;
  fixture.visible = false;
  expect((await serveCompanionPhotoPlayback(new Request(signed!))).status).toBe(403);
  fixture.visible = true;
  fixture.owner = false;
  expect((await serveCompanionPhotoPlayback(new Request(signed!))).status).toBe(403);
  expect(fixture.range).not.toHaveBeenCalled();
});

it('rechecks the canonical photo when bytes are pulled after a clear', async () => {
  const signed = await readCompanionPhotoPlayback('canonical', 'client-id');
  const response = await serveCompanionPhotoPlayback(new Request(signed!, {
    headers: { Range: 'bytes=0-1' },
  }));
  expect(response.status).toBe(200);
  expect(fixture.range).toHaveBeenCalledWith(expect.objectContaining({ rangeHeader: 'bytes=0-1',
    cacheControl: 'private, no-store' }));
  fixture.visible = false;
  await expect(response.arrayBuffer()).rejects.toThrow('COMPANION_PHOTO_REVOKED');
});

it('terminates an issued byte stream when its owner is invalidated', async () => {
  registerCompanionPhotoPlayback();
  const signed = await readCompanionPhotoPlayback('canonical', 'client-id');
  const response = await serveCompanionPhotoPlayback(new Request(signed!));
  expect(response.status).toBe(200);
  fixture.invalidate?.();
  await expect(response.arrayBuffer()).rejects.toThrow();
});

it('closes a stale blob before any media response and invalidates issued links at account switch', async () => {
  const signed = await readCompanionPhotoPlayback('canonical', 'client-id');
  fixture.open.mockResolvedValueOnce({ file: { close: fixture.close }, totalSize: 3, mimeType: 'image/png' });
  expect((await serveCompanionPhotoPlayback(new Request(signed!))).status).toBe(403);
  expect(fixture.close).toHaveBeenCalledTimes(1);
  registerCompanionPhotoPlayback();
  fixture.invalidate?.();
  expect((await serveCompanionPhotoPlayback(new Request(signed!))).status).toBe(403);
});
