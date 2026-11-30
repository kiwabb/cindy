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
import { readCompanionVoiceProjection } from './voice.desktop.js';

const host = 'companion-voice';
const secret = randomBytes(32);
let ownerAbort = new AbortController();
const validId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 &&
  value.length <= 256 && !/[\s/\\%?#]/.test(value) && value !== '.' && value !== '..';
const denied = () => new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store' } });

async function proof(sessionId: string, clientId: string) {
  const fixed = captureSharedBlobOwner();
  const snapshot = getCurrentDbClientSnapshot();
  const epoch = activeOwnerScopeKey();
  const generation = getSessionRewindGeneration(sessionId);
  const ownerSignal = ownerAbort.signal;
  const current = () => fixed?.isCurrent() === true && !ownerSignal.aborted &&
    getSessionRewindGeneration(sessionId) === generation;
  if (!fixed || !snapshot || !current()) return;
  const voice = await readCompanionVoiceProjection({
    sessionId, clientId, isCurrent: current, authorizeAttachment: current,
  });
  if (!voice || !current()) return;
  const signature = createHmac('sha256', secret)
    .update(JSON.stringify([snapshot.clientEpoch, epoch, generation, sessionId, clientId, voice.receipt])).digest('hex');
  return { voice, signature, current, ownerSignal };
}

/** Local renderer only. The returned locator carries no raw asset ID or host path. */
export async function readCompanionVoicePlayback(sessionId: string, clientId: string): Promise<string | undefined> {
  if (!validId(sessionId) || !validId(clientId)) return;
  const verified = await proof(sessionId, clientId);
  if (!verified) return;
  return 'cindy-media://' + host + '/v1/' + encodeURIComponent(sessionId) + '/' +
    encodeURIComponent(clientId) + '/' + verified.signature;
}

export function registerCompanionVoicePlayback(): void {
  onAppSessionInvalidated(() => {
    ownerAbort.abort();
    ownerAbort = new AbortController();
  });
  ipcMain.handle('local-db:messages:companion-voice', (event, sessionId: unknown, clientId: unknown) => {
    if (isDeviceLinkInvoke() || !validId(sessionId) || !validId(clientId)) return;
    assertTrustedAppRendererEvent(event);
    return readCompanionVoicePlayback(sessionId, clientId);
  });
}

export function isCompanionVoicePlaybackUrl(value: string): boolean {
  return new URL(value).hostname === host;
}

export async function serveCompanionVoicePlayback(request: Request): Promise<Response> {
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

    const opened = await openBlobFile(verified.voice.url);
    let finalProof: Awaited<ReturnType<typeof proof>>;
    try { finalProof = await proof(sessionId, clientId); }
    catch { await opened.file.close(); return denied(); }
    if (!verified.current() || !finalProof?.current() || finalProof.signature !== verified.signature ||
        request.signal.aborted || opened.totalSize !== verified.voice.size || opened.mimeType !== verified.voice.mimeType) {
      await opened.file.close();
      return denied();
    }
    return await buildRangedFileResponse({
      ...opened, rangeHeader: request.headers.get('range'), cacheControl: 'private, no-store',
      signal: AbortSignal.any([request.signal, verified.ownerSignal]),
    });
  } catch {
    return denied();
  }
}
