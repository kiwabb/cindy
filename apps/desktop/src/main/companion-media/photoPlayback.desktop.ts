import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ipcMain } from 'electron';
import { activeOwnerScopeKey, onAppSessionInvalidated } from '../appSessionState.js';
import { openBlobFile } from '../cindy-media/blobStore.desktop.js';
import { buildRangedFileResponse } from '../cindy-media/rangeResponse.js';
import { captureSharedBlobOwner } from '../cindy-media/sharedBlobLifecycle.desktop.js';
import { isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { getSessionRewindGeneration } from '../maker-ipc/sendToSessionLock.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { readCompanionPhotoProjection } from './photoProjection.desktop.js';

const host = 'companion-photo';
const secret = randomBytes(32);
let ownerAbort = new AbortController();
let ownerGeneration = 0;
const validId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 &&
  value.length <= 256 && !/[\s/\\%?#]/.test(value) && value !== '.' && value !== '..';
const denied = () => new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store' } });

async function proof(sessionId: string, clientId: string) {
  const fixed = captureSharedBlobOwner();
  const snapshot = getCurrentDbClientSnapshot();
  const epoch = activeOwnerScopeKey();
  const generation = getSessionRewindGeneration(sessionId);
  const ownerSignal = ownerAbort.signal;
  const playbackGeneration = ownerGeneration;
  const current = () => fixed?.isCurrent() === true && !ownerSignal.aborted &&
    ownerGeneration === playbackGeneration && getSessionRewindGeneration(sessionId) === generation;
  if (!fixed || !snapshot || !current()) return;
  const photo = await readCompanionPhotoProjection({
    sessionId, clientId, isCurrent: current, authorizeAttachment: current,
  });
  if (!photo || !current()) return;
  const signature = createHmac('sha256', secret)
    .update(JSON.stringify([snapshot.clientEpoch, epoch, playbackGeneration, generation, sessionId, clientId, photo.receipt])).digest('hex');
  return { photo, signature, current, ownerSignal };
}

/** Trusted local renderer only; the signed locator contains no raw asset ID or disk path. */
export async function readCompanionPhotoPlayback(sessionId: string, clientId: string): Promise<string | undefined> {
  if (isDeviceLinkInvoke() || !validId(sessionId) || !validId(clientId)) return;
  const verified = await proof(sessionId, clientId);
  if (!verified) return;
  return 'cindy-media://' + host + '/v1/' + encodeURIComponent(sessionId) + '/' +
    encodeURIComponent(clientId) + '/' + verified.signature;
}

export function registerCompanionPhotoPlayback(): void {
  onAppSessionInvalidated(() => {
    ownerAbort.abort();
    ownerGeneration++;
    ownerAbort = new AbortController();
  });
  ipcMain.handle('local-db:messages:companion-photo', (event, sessionId: unknown, clientId: unknown) => {
    if (isDeviceLinkInvoke() || !validId(sessionId) || !validId(clientId)) return;
    assertTrustedAppRendererEvent(event);
    return readCompanionPhotoPlayback(sessionId, clientId);
  });
}

export function isCompanionPhotoPlaybackUrl(value: string): boolean {
  return new URL(value).hostname === host;
}

export async function serveCompanionPhotoPlayback(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.protocol !== 'cindy-media:' || url.hostname !== host ||
        url.username || url.password || url.port || url.search || url.hash) return denied();
    const parts = url.pathname.split('/');
    if (parts.length !== 5 || parts[1] !== 'v1' || !/^[0-9a-f]{64}$/.test(parts[4])) return denied();
    const [sessionId, clientId] = parts.slice(2, 4).map(decodeURIComponent);
    if (!validId(sessionId) || !validId(clientId)) return denied();
    const verified = await proof(sessionId, clientId);
    if (!verified || request.signal.aborted || !timingSafeEqual(
      Buffer.from(parts[4], 'hex'), Buffer.from(verified.signature, 'hex'))) return denied();

    const opened = await openBlobFile(verified.photo.url);
    let finalProof: { signature: string; current(): boolean } | undefined;
    try { finalProof = await proof(sessionId, clientId); }
    catch { await opened.file.close(); return denied(); }
    if (!verified.current() || !finalProof?.current() || finalProof.signature !== verified.signature ||
        request.signal.aborted || opened.totalSize !== verified.photo.size || opened.mimeType !== verified.photo.mimeType) {
      await opened.file.close();
      return denied();
    }
    const response = await buildRangedFileResponse({
      ...opened, rangeHeader: request.headers.get('range'), cacheControl: 'private, no-store',
      signal: AbortSignal.any([request.signal, verified.ownerSignal]),
    });
    if (!response.body) return response;
    const reader = response.body.getReader();
    const guarded = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (chunk.done) { controller.close(); return; }
          // Check the DB receipt and /clear visibility before every byte chunk, not only URL issuance.
          const fresh = await proof(sessionId, clientId);
          if (!fresh?.current() || fresh.signature !== verified.signature || request.signal.aborted) {
            await reader.cancel();
            controller.error(new Error('COMPANION_PHOTO_REVOKED'));
            return;
          }
          controller.enqueue(chunk.value);
        } catch (error) {
          await reader.cancel().catch(() => undefined);
          controller.error(error);
        }
      },
      cancel: reason => reader.cancel(reason),
    }, { highWaterMark: 0 });
    return new Response(guarded, { status: response.status, statusText: response.statusText, headers: response.headers });
  } catch {
    return denied();
  }
}
