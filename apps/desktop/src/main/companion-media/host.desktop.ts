import { and, eq, exists, isNull, sql } from 'drizzle-orm';
import { COMPANION_MEDIA_CLIENT_PREFIX } from '../../shared/companionMediaReceipt.js';
import { getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { withBlobLifecycleLock } from '../cindy-media/blobLifecycleLock.js';
import { blobUrl, openBlobFile } from '../cindy-media/blobStore.desktop.js';
import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
} from '../device-link/broadcast-tap.js';
import { getDbClient } from '../localDb/client/current.js';
import { createMessage } from '../localDb/ipc/messages.js';
import { botProfiles, botProfileVersions, botSessionLinks, mediaBlobs, mediaRefs, sessions } from '../localDb/schema.js';
import { botProfileDir } from '../maker-ipc/botProfileFolder.js';
import { createCompanionLifeDayReader, createCompanionLifeScheduleReader } from '../maker-ipc/companionLifeSchedule.js';
import type { ReadCompanionScheduleScene } from '../companion-life-context/scheduleAdapter.js';
import { withBotProfileLocks } from '../maker-ipc/botProfileLock.js';
import { getSessionRewindGeneration, withSendToSessionLock } from '../maker-ipc/sendToSessionLock.js';
import { createCompanionPhotoRows } from './photoRows.js';
import type { CompanionLifeSlot } from './index.js';
import { createNativeCompanionMedia, type NativeTarget } from './nativeHost.js';

interface DesktopMediaBinding {
  botId: string;
  sessionId: string;
  /** Host-owned selection/operation fence. Must invalidate on partner switches. */
  isCurrent(): boolean;
  /** Grant from a trusted selected asset or producer receipt. Never from model/renderer input. */
  hasAssetGrant(input: { assetId: string; jobId: string; purpose: 'reference' | 'reply' | 'generated' }): boolean;
  /** The verified schedule reader on the integration branch. Omit to disable life-plan input. */
  createLifeScheduleReader?(input: {
    ownerRoot: string; botHome: string; isCurrent(): boolean; now(): Date;
    readScene?: ReadCompanionScheduleScene;
  }): (soul: string) => Promise<CompanionLifeSlot | undefined>;
  /** Same Main-owned optional scene port used by the schedule reader. */
  readScene?: ReadCompanionScheduleScene;
}

const HASH = /^[0-9a-f]{64}$/;

/** Main-process adapter only. No caller, provider, IPC, schedule or UI registration. */
export function bindDesktopCompanionMedia(binding: DesktopMediaBinding) {
  const owner = getActiveAppSession();
  const ownerId = owner.dataOwnerId;
  if (!ownerId || isAppSessionBoundaryPending() || !binding.isCurrent()) return;
  const currentOwnerId = ownerId;
  const { botId, sessionId } = binding;
  const ownerRoot = ownerScopedUserDataPath();
  const client = getDbClient();
  const db = client.drizzle;
  const broadcastScope = captureDataOwnerBroadcastScope();
  const isCurrent = () => {
    const active = getActiveAppSession();
    return active.dataOwnerId === ownerId && active.generation === owner.generation &&
      !isAppSessionBoundaryPending() && isDataOwnerBroadcastScopeCurrent(broadcastScope) && binding.isCurrent();
  };
  const photoRows = createCompanionPhotoRows(db, sessionId);

  async function readTarget(): Promise<NativeTarget | undefined> {
    const [row] = await db.select({
      generation: botProfileVersions.version, soul: botProfileVersions.identitySource,
      clearBoundary: sessions.clearedAt, agentKind: sessions.agentKind,
      agentDeviceId: sessions.agentDeviceId, remoteHostId: sessions.remoteHostId,
    }).from(botSessionLinks)
      .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
      .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
      .innerJoin(botProfileVersions, and(eq(botProfileVersions.botId, botProfiles.id),
        eq(botProfileVersions.version, botSessionLinks.profileVersion)))
      .where(and(eq(botProfiles.id, botId), eq(botProfiles.status, 'active'),
        isNull(botProfiles.hiddenAt), eq(botProfiles.canonicalSessionId, sessionId), eq(sessions.id, sessionId),
        eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt),
        eq(sessions.source, 'bot'), eq(sessions.status, 'active')))
      .limit(1);
    if (!row || row.remoteHostId || row.agentDeviceId || !isCurrent()) return;
    const { generation, soul, clearBoundary, agentKind } = row;
    if (agentKind !== 'cc' && agentKind !== 'codex' && agentKind !== 'pi') return;
    return { ownerId: currentOwnerId, botId, sessionId, generation, soul, clearBoundary, agentKind,
      rewindGeneration: getSessionRewindGeneration(sessionId) };
  }

  const host = createNativeCompanionMedia({
    isCurrent,
    now: () => new Date(),
    readTarget,
    async readLifeSchedule(soul, at) {
      const factory = binding.readScene ? createCompanionLifeScheduleReader : binding.createLifeScheduleReader;
      return factory?.({
        ownerRoot, botHome: botProfileDir(ownerRoot, botId), isCurrent, now: () => at, readScene: binding.readScene,
      })(soul);
    },
    async readAsset(_target, assetId, purpose, jobId, messageId) {
      const granted = () => purpose === 'album' || purpose === 'committed' ||
        (!!jobId && binding.hasAssetGrant({ assetId, jobId, purpose }));
      if (!HASH.test(assetId) || !isCurrent() || !granted()) return;
      const sessionRef = and(eq(mediaRefs.refKind, 'session-attachment'), eq(mediaRefs.refId, sessionId),
        eq(mediaRefs.originKind, purpose === 'reference' ? 'user' : 'tool'));
      const messageRef = jobId && messageId ? and(eq(mediaRefs.refKind, 'message'),
        eq(mediaRefs.refId, messageId), eq(mediaRefs.originId, COMPANION_MEDIA_CLIENT_PREFIX + jobId),
        eq(mediaRefs.originKind, 'tool')) : sql`0`;
      const ownership = purpose === 'committed' ? messageRef
        : sessionRef;
      const [asset] = await db.select({
        mime: mediaBlobs.mimeType, ext: mediaBlobs.ext, bytes: mediaBlobs.bytes,
      }).from(mediaBlobs)
        .where(and(eq(mediaBlobs.hash, assetId), eq(mediaBlobs.isCache, false),
          purpose === 'generated' ? undefined : exists(db.select({ one: sql`1` }).from(mediaRefs)
            .where(and(eq(mediaRefs.hash, assetId), eq(mediaRefs.originSessionId, sessionId), ownership)))))
        .limit(1);
      if (!asset || !isCurrent() || !granted()) return;
      try {
        const url = blobUrl(assetId, asset.ext);
        const { file, mimeType, totalSize } = await openBlobFile(url);
        await file.close();
        if (mimeType === asset.mime && totalSize === asset.bytes && isCurrent() && granted()) {
          return { id: assetId, mime: asset.mime, url };
        }
      } catch {
        // Deleted, unreadable or replaced storage is not a usable attachment.
      }
    },
    lock: (action, hash) => withBotProfileLocks([botId], () => withSendToSessionLock(sessionId,
      () => hash ? withBlobLifecycleLock(hash, action) : action())),
    ...photoRows,
    async write(body, check, target, signal, newAssetId, sceneWindow) {
      if (signal?.aborted || !isCurrent() || getDbClient() !== client) throw new Error('COMPANION_MEDIA_STALE');
      const saved = await createMessage(sessionId, { ...body, agentKind: target.agentKind }, {
        beforePublish: check,
        sceneWindow,
        deferMediaRefs: true,
        ...(newAssetId ? { companionMedia: { hash: newAssetId, botId, profileVersion: target.generation,
          clearBoundary: target.clearBoundary } } : {}),
        broadcastOwnerScope: broadcastScope,
        shouldBroadcast: () => !signal?.aborted && isCurrent(),
      });
      const committed = isCurrent() ? await photoRows.readRow(saved.clientId) : undefined;
      if (!committed || committed.id !== saved.id || !isCurrent()) throw new Error('COMPANION_MEDIA_RECEIPT_MISMATCH');
      return committed;
    },
  });

  return {
    prepare: host.prepare,
    readLifeState: host.readLifeState,
    async readLifeDay(signal?: AbortSignal) {
      signal?.throwIfAborted();
      const target = await readTarget();
      if (!target) return;
      const read = createCompanionLifeDayReader({
        ownerRoot, botHome: botProfileDir(ownerRoot, botId),
        isCurrent: () => !signal?.aborted && isCurrent(),
      });
      const plan = await read(target.soul);
      if (!plan) return;
      const latest = await readTarget();
      signal?.throwIfAborted();
      if (!latest || latest.generation !== target.generation || latest.soul !== target.soul) return;
      const today = new Intl.DateTimeFormat('sv-SE', { timeZone: plan.timezone }).format(new Date());
      if (today === plan.date && isCurrent()) return plan;
    },
    readAlbum: host.readAlbum,
    reopenAlbumPhoto: host.reopenAlbumPhoto,
    findPublishedPhoto: host.findPublishedPhoto,
    publish: (job: Parameters<typeof host.publish>[0], id: string, caption: string, signal?: AbortSignal) =>
      host.publish(job, id, caption, signal),
    /** Call after guarded ingestMedia(refs: [], isCache: false) and an exact job/asset grant.
     * On an unknown write outcome only query findPublishedPhoto; absence does not authorize a retry.
     */
    async publishGeneratedPhoto(job: Parameters<typeof host.publish>[0], id: string, caption: string, signal?: AbortSignal) {
      if (!HASH.test(id)) throw new Error('COMPANION_MEDIA_ASSET_UNAVAILABLE');
      return host.publish(job, id, caption, signal, true);
    },
  };
}
