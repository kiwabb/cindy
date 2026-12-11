import { createHash } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { withBlobLifecycleLock } from '../cindy-media/blobLifecycleLock.js';
import { blobUrl, openBlobFile } from '../cindy-media/blobStore.desktop.js';
import { assertCompanionCompletion } from '../companion-state/nativeTurns.js';
import type { CompletedTurn } from '../companion-state/types.js';
import { captureDataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { parseAgentMetaRecord } from '../localDb/messageMutations.js';
import { isDbTransportOutcomeUnknown } from '../localDb/client/DbTransport.js';
import { broadcastMessageAgentMetaUpdate } from '../localDb/ipc/messages.js';
import { botProfiles, botSessionLinks, mediaBlobs, mediaRefs, messages, sessions } from '../localDb/schema.js';
import type { CompanionVoiceResult } from '../localDb/worker/opHandlers/companionVoiceTx.js';
import { withBotProfileLocks } from '../maker-ipc/botProfileLock.js';
import { getSessionRewindGeneration, withSendToSessionLock } from '../maker-ipc/sendToSessionLock.js';

/** Unregistered host API. Bind in the trusted completion observer before starting synthesis. */
export async function bindCompletedCompanionVoice(
  proof: CompletedTurn,
  hasAssetGrant: (assetId: string, jobId: string) => boolean,
) {
  assertCompanionCompletion(proof);
  const snapshot = getCurrentDbClientSnapshot();
  const owner = getActiveAppSession();
  const generation = getSessionRewindGeneration(proof.sessionId);
  const broadcastScope = captureDataOwnerBroadcastScope();
  function current(signal?: AbortSignal): boolean {
    if (!snapshot || signal?.aborted || isAppSessionBoundaryPending() ||
        getCurrentDbClientSnapshot() !== snapshot || activeOwnerScopeKey() !== proof.ownerEpoch ||
        getActiveAppSession().generation !== owner.generation || owner.dataOwnerId !== proof.ownerId ||
        getSessionRewindGeneration(proof.sessionId) !== generation) return false;
    try {
      assertCompanionCompletion(proof);
      return true;
    } catch { return false; }
  }
  if (!snapshot || !current()) return;
  const { client } = snapshot;
  const [row] = await client.drizzle.select({
    id: messages.id, content: messages.content, clearBoundary: sessions.clearedAt,
    profileVersion: botSessionLinks.profileVersion,
  }).from(messages)
    .innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .innerJoin(botProfiles, and(eq(botProfiles.canonicalSessionId, sessions.id),
      eq(botProfiles.id, proof.botId), eq(botProfiles.status, 'active'), isNull(botProfiles.hiddenAt)))
    .innerJoin(botSessionLinks, and(eq(botSessionLinks.botId, botProfiles.id),
      eq(botSessionLinks.sessionId, sessions.id), eq(botSessionLinks.role, 'canonical'),
      isNull(botSessionLinks.archivedAt), eq(botSessionLinks.profileVersion, botProfiles.currentVersion)))
    .where(and(eq(sessions.id, proof.sessionId), eq(sessions.source, 'bot'), eq(sessions.status, 'active'),
      eq(messages.clientId, proof.assistantMessageId), eq(messages.role, 'assistant'), isNull(messages.rewindAt)))
    .limit(1);
  if (!row || !current()) return;
  const target = row;
  const bodyDigest = createHash('sha256').update(target.content).digest('hex');

  async function apply(readOnly: boolean, assetId: string, jobId: string, signal?: AbortSignal): Promise<CompanionVoiceResult> {
    if (!current(signal) || !/^[0-9a-f]{64}$/.test(assetId)) return 'stale';
    return withBotProfileLocks([proof.botId], () => withSendToSessionLock(proof.sessionId, () =>
      withBlobLifecycleLock(assetId, async () => {
        if (!current(signal) || (!readOnly && !hasAssetGrant(assetId, jobId))) return 'stale';
        const args = {
          sessionId: proof.sessionId, messageId: target.id, clientId: proof.assistantMessageId, botId: proof.botId,
          profileVersion: target.profileVersion, bodyDigest, clearBoundary: target.clearBoundary,
          assetId, jobId, now: Date.now(),
        };
        if (!readOnly) {
          const [blob] = await client.drizzle.select({ ext: mediaBlobs.ext, bytes: mediaBlobs.bytes })
            .from(mediaBlobs).where(and(eq(mediaBlobs.hash, assetId), eq(mediaBlobs.isCache, false))).limit(1);
          if (!blob) return 'stale';
          try {
            const opened = await openBlobFile(blobUrl(assetId, blob.ext));
            await opened.file.close();
            if (opened.totalSize !== blob.bytes) return 'stale';
          } catch { return 'stale'; }
          if (!current(signal) || !hasAssetGrant(assetId, jobId)) return 'stale';
        }
        let result: CompanionVoiceResult;
        let recoveredWrite = false;
        try {
          result = await client.tx('companionVoice.attach', { ...args, readOnly });
        } catch (error) {
          if (!isDbTransportOutcomeUnknown(error)) throw error;
          if (!current(signal)) return 'unknown';
          try {
            result = await client.tx('companionVoice.attach', { ...args, readOnly: true });
            recoveredWrite = !readOnly && result === 'existing';
          } catch { return 'unknown'; }
        }
        if ((result === 'committed' || recoveredWrite) && current(signal)) {
          await broadcastMessageAgentMetaUpdate(proof.sessionId, proof.assistantMessageId, broadcastScope).catch(() => undefined);
        }
        return result;
      })));
  }
  return {
    bodyDigest,
    commit: (assetId: string, jobId: string, signal?: AbortSignal) => apply(false, assetId, jobId, signal),
    recover: (assetId: string, jobId: string, signal?: AbortSignal) => apply(true, assetId, jobId, signal),
  };
}

/** For authorized history/sync callers. A metadata field alone cannot grant playback. */
export async function readCompanionVoiceProjection(input: {
  sessionId: string;
  clientId: string;
  isCurrent(): boolean;
  authorizeAttachment(): boolean;
}): Promise<{ messageId: string; url: string; mimeType: string; size: number; receipt: string } | undefined> {
  const snapshot = getCurrentDbClientSnapshot();
  const current = () => snapshot && getCurrentDbClientSnapshot() === snapshot &&
    !isAppSessionBoundaryPending() && input.isCurrent() && input.authorizeAttachment();
  if (!snapshot || !current()) return;
  const [row] = await snapshot.client.drizzle.select({
    id: messages.id, content: messages.content, metadata: messages.agentMeta,
    hash: mediaRefs.hash, jobId: mediaRefs.originId, digest: mediaRefs.label,
    ext: mediaBlobs.ext, mimeType: mediaBlobs.mimeType, size: mediaBlobs.bytes,
  }).from(messages).innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .innerJoin(botProfiles, and(eq(botProfiles.canonicalSessionId, sessions.id),
      eq(botProfiles.status, 'active'), isNull(botProfiles.hiddenAt)))
    .innerJoin(botSessionLinks, and(eq(botSessionLinks.botId, botProfiles.id),
      eq(botSessionLinks.sessionId, sessions.id), eq(botSessionLinks.role, 'canonical'),
      isNull(botSessionLinks.archivedAt), eq(botSessionLinks.profileVersion, botProfiles.currentVersion)))
    .innerJoin(mediaRefs, and(sql`${mediaRefs.id} = 'companion-voice:' || ${messages.id}`,
      eq(mediaRefs.refKind, 'message'), eq(mediaRefs.refId, messages.id), eq(mediaRefs.originSessionId, sessions.id),
      eq(mediaRefs.originKind, 'tool')))
    .innerJoin(mediaBlobs, eq(mediaBlobs.hash, mediaRefs.hash))
    .where(and(eq(messages.clientId, input.clientId), eq(sessions.id, input.sessionId), eq(messages.role, 'assistant'),
      isNull(messages.rewindAt), sql`(${sessions.clearedAt} IS NULL OR ${messages.createdAt} > ${sessions.clearedAt})`,
      eq(sessions.source, 'bot'), eq(sessions.status, 'active'), eq(mediaBlobs.isCache, false))).limit(1);
  if (!row || !current()) return;
  const voice = parseAgentMetaRecord(row.metadata)?.companionVoice as
    { version?: unknown; assetId?: unknown; jobId?: unknown } | undefined;
  if (!/^[0-9a-f]{64}$/.test(row.hash) || voice?.version !== 1 || voice.assetId !== row.hash || voice.jobId !== row.jobId ||
      createHash('sha256').update(row.content).digest('hex') !== row.digest ||
      !['audio/mpeg', 'audio/ogg', 'audio/mp4', 'audio/wav'].includes(row.mimeType)) return;
  if (row.size <= 0 || !Number.isSafeInteger(row.size)) return;
  const receipt = JSON.stringify([row.id, row.jobId, row.hash, row.digest]);
  return { messageId: row.id, url: blobUrl(row.hash, row.ext), mimeType: row.mimeType, size: row.size, receipt };
}
