import { and, desc, eq, exists, gte, gt, isNull, like, lt, or, sql } from 'drizzle-orm';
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
import { messageToCamel } from '../localDb/mapper.js';
import { botProfiles, botProfileVersions, botSessionLinks, mediaBlobs, mediaRefs, messages, sessions } from '../localDb/schema.js';
import { botProfileDir } from '../maker-ipc/botProfileFolder.js';
import { withBotProfileLocks } from '../maker-ipc/botProfileLock.js';
import { getSessionRewindGeneration, withSendToSessionLock } from '../maker-ipc/sendToSessionLock.js';
import type { CompanionLifeSlot } from './index.js';
import {
  createNativeCompanionMedia, type NativeMediaRow,
} from './nativeHost.js';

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
  }): (soul: string) => Promise<CompanionLifeSlot | undefined>;
}

const HASH = /^[0-9a-f]{64}$/;
type MessageRow = typeof messages.$inferSelect;

function mediaRow(row: MessageRow | undefined): NativeMediaRow | undefined {
  if (row?.role !== 'assistant' || row.rewindAt !== null) return;
  const message = messageToCamel(row);
  const receipt = message.agentMeta?.companionMedia;
  if (typeof message.content !== 'string' || receipt?.version !== 1 || !HASH.test(receipt.assetId)) return;
  return {
    id: row.id, clientId: row.clientId, role: 'assistant', content: message.content,
    createdAt: row.createdAt, agentMeta: { companionMedia: receipt },
  };
}

/** Main-process adapter only. No caller, provider, IPC, schedule or UI registration. */
export function bindDesktopCompanionMedia(binding: DesktopMediaBinding) {
  const owner = getActiveAppSession();
  const ownerId = owner.dataOwnerId;
  if (!ownerId || isAppSessionBoundaryPending() || !binding.isCurrent()) return;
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
  const visible = and(
    eq(messages.sessionId, sessionId), isNull(messages.rewindAt), eq(messages.role, 'assistant'),
    gt(messages.createdAt, sql<number>`coalesce((select cleared_at from sessions where id = ${sessionId}), -1)`),
  );

  const host = createNativeCompanionMedia({
    isCurrent,
    now: () => new Date(),
    async readTarget() {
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
          eq(botProfiles.canonicalSessionId, sessionId), eq(sessions.id, sessionId),
          eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt),
          eq(sessions.source, 'bot'), eq(sessions.status, 'active')))
        .limit(1);
      if (!row || row.remoteHostId || row.agentDeviceId || !isCurrent()) return;
      const { generation, soul, clearBoundary, agentKind } = row;
      if (agentKind !== 'cc' && agentKind !== 'codex' && agentKind !== 'pi') return;
      return { ownerId, botId, sessionId, generation, soul, clearBoundary, agentKind,
        rewindGeneration: getSessionRewindGeneration(sessionId) };
    },
    async readLifeSchedule(soul, at) {
      return binding.createLifeScheduleReader?.({
        ownerRoot, botHome: botProfileDir(ownerRoot, botId), isCurrent, now: () => at,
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
    async readRow(clientId) {
      const [row] = await db.select().from(messages)
        .where(and(visible, eq(messages.clientId, clientId))).limit(1);
      return mediaRow(row);
    },
    async listRows(page) {
      const before = page.before;
      const rows = await db.select().from(messages)
        .where(and(visible, like(messages.clientId, COMPANION_MEDIA_CLIENT_PREFIX + '%'),
          sql`case when json_valid(${messages.agentMeta}) then
            json_extract(${messages.agentMeta}, '$.companionMedia.kind') in ('selfie', 'candid')
            else 0 end`,
          page.visibleSince === undefined ? undefined : gte(messages.createdAt, page.visibleSince),
          before ? or(lt(messages.createdAt, before.createdAt),
            and(eq(messages.createdAt, before.createdAt), lt(messages.id, before.messageId))) : undefined))
        .orderBy(desc(messages.createdAt), desc(messages.id)).limit(page.limit);
      return rows.flatMap(row => {
        const media = mediaRow(row);
        return media ? [media] : [];
      });
    },
    async write(body, check, target, signal, newAssetId) {
      if (signal?.aborted || !isCurrent() || getDbClient() !== client) throw new Error('COMPANION_MEDIA_STALE');
      const saved = await createMessage(sessionId, { ...body, agentKind: target.agentKind }, {
        beforePublish: check,
        deferMediaRefs: true,
        ...(newAssetId ? { companionMedia: { hash: newAssetId, botId, profileVersion: target.generation,
          clearBoundary: target.clearBoundary } } : {}),
        broadcastOwnerScope: broadcastScope,
        shouldBroadcast: () => !signal?.aborted && isCurrent(),
      });
      const [row] = await db.select().from(messages).where(and(visible, eq(messages.id, saved.id))).limit(1);
      const committed = isCurrent() ? mediaRow(row) : undefined;
      if (!committed) throw new Error('COMPANION_MEDIA_RECEIPT_MISMATCH');
      return committed;
    },
  });

  return {
    prepare: host.prepare,
    readLifeState: host.readLifeState,
    readAlbum: host.readAlbum,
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
