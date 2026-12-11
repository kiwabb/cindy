import { createHash } from 'node:crypto';
import { isScopedPeer } from '@cindy/device-link';
import { parseCompanionRemoteMediaUrl } from '@cindy/maker-shared/companion-remote-media';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { readCompanionPhotoProjection } from '../companion-media/photoProjection.desktop.js';
import { readCompanionVoiceProjection } from '../companion-media/voice.desktop.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { getSessionRewindGeneration } from '../maker-ipc/sendToSessionLock.js';
import { getDeviceLinkInvokeContext } from './invoke-context.js';

const MAX_COMPANION_MEDIA_BYTES = 64 * 1024 * 1024;

/** Only dedicated locators reach this path; the existing blob URL fetch remains unchanged. */
export async function authorizeCompanionRemoteMedia(rawUrl: string) {
  if (!rawUrl.startsWith('cindy-media://companion-remote')) return null;
  const locator = parseCompanionRemoteMediaUrl(rawUrl);
  const invoke = getDeviceLinkInvokeContext();
  if (!locator || !invoke || invoke.channel !== 'device-link:media:fetch' || !invoke.controllerDeviceId ||
      !invoke.isControllerAuthorized || !invoke.isControllerAuthorized() ||
      invoke.sharedTask || isScopedPeer(invoke.controllerDeviceId)) throw new Error('COMPANION_MEDIA_FORBIDDEN');
  const owner = getActiveAppSession();
  const scope = activeOwnerScopeKey();
  const snapshot = getCurrentDbClientSnapshot();
  const rewind = getSessionRewindGeneration(locator.sessionId);
  const isCurrent = () => !!snapshot && !!owner.dataOwnerId && !isAppSessionBoundaryPending() &&
    invoke.isControllerAuthorized?.() === true && getDeviceLinkInvokeContext() === invoke &&
    getCurrentDbClientSnapshot() === snapshot &&
    activeOwnerScopeKey() === scope && getActiveAppSession().generation === owner.generation &&
    getActiveAppSession().dataOwnerId === owner.dataOwnerId &&
    getSessionRewindGeneration(locator.sessionId) === rewind;
  if (!isCurrent()) throw new Error('COMPANION_MEDIA_FORBIDDEN');
  const read = () => locator.kind === 'photo'
    ? readCompanionPhotoProjection({ sessionId: locator.sessionId, clientId: locator.clientId,
      isCurrent, authorizeAttachment: isCurrent })
    : readCompanionVoiceProjection({ sessionId: locator.sessionId, clientId: locator.clientId,
      isCurrent, authorizeAttachment: isCurrent });
  const verified = async () => {
    if (!isCurrent()) throw new Error('COMPANION_MEDIA_REVOKED');
    const projection = await read();
    if (!projection || !isCurrent() || projection.size > MAX_COMPANION_MEDIA_BYTES) throw new Error('COMPANION_MEDIA_REVOKED');
    let receipt: unknown;
    try { receipt = JSON.parse(projection.receipt); } catch { throw new Error('COMPANION_MEDIA_REVOKED'); }
    if (!Array.isArray(receipt) || receipt[0] !== projection.messageId ||
        typeof receipt[1] !== 'string' || receipt[1].length === 0 || receipt[1].length > 256 ||
        createHash('sha256').update(projection.messageId).update('\0').update(receipt[1]).digest('hex') !== locator.revision) {
      throw new Error('COMPANION_MEDIA_REVOKED');
    }
    return projection;
  };
  const projection = await verified();
  return {
    url: projection.url,
    size: projection.size,
    mimeType: projection.mimeType,
    isCurrent,
    assertStillAuthorized: async () => {
      const latest = await verified();
      if (latest.receipt !== projection.receipt || latest.url !== projection.url || latest.size !== projection.size) {
        throw new Error('COMPANION_MEDIA_REVOKED');
      }
    },
  };
}
