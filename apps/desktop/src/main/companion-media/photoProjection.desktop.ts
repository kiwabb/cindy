import { createHash } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { blobUrl, mimeForExt } from '../cindy-media/blobStore.desktop.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { parseAgentMetaRecord } from '../localDb/messageMutations.js';
import { botProfiles, botSessionLinks, mediaBlobs, mediaRefs, messages, sessions } from '../localDb/schema.js';

/** The caller supplies its owner and attachment authorization; metadata cannot grant itself playback. */
export async function readCompanionPhotoProjection(input: {
  sessionId: string;
  clientId: string;
  isCurrent(): boolean;
  authorizeAttachment(): boolean;
}): Promise<{ messageId: string; url: string; mimeType: string; size: number; receipt: string } | undefined> {
  const snapshot = getCurrentDbClientSnapshot();
  const current = () => !!snapshot && getCurrentDbClientSnapshot() === snapshot &&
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
    .innerJoin(mediaRefs, and(sql`${mediaRefs.id} = 'companion-photo:' || ${messages.id}`,
      eq(mediaRefs.refKind, 'message'), eq(mediaRefs.refId, messages.id),
      eq(mediaRefs.originSessionId, sessions.id), eq(mediaRefs.originKind, 'tool')))
    .innerJoin(mediaBlobs, eq(mediaBlobs.hash, mediaRefs.hash))
    .where(and(eq(messages.clientId, input.clientId), eq(sessions.id, input.sessionId),
      eq(messages.role, 'assistant'), isNull(messages.rewindAt),
      sql`(${sessions.clearedAt} IS NULL OR ${messages.createdAt} > ${sessions.clearedAt})`,
      eq(sessions.source, 'bot'), eq(sessions.status, 'active'), eq(mediaBlobs.isCache, false)))
    .limit(1);
  if (!row || !current()) return;
  const photo = parseAgentMetaRecord(row.metadata)?.companionPhoto as
    { version?: unknown; assetId?: unknown; jobId?: unknown } | undefined;
  if (!/^[0-9a-f]{64}$/.test(row.hash) || photo?.version !== 1 ||
      photo.assetId !== row.hash || photo.jobId !== row.jobId ||
      typeof row.jobId !== 'string' || row.jobId.length === 0 ||
      createHash('sha256').update(row.content).digest('hex') !== row.digest ||
      !['image/png', 'image/jpeg', 'image/webp'].includes(row.mimeType) ||
      mimeForExt(row.ext) !== row.mimeType || !Number.isSafeInteger(row.size) || row.size <= 0) return;
  const receipt = JSON.stringify([row.id, row.jobId, row.hash, row.digest]);
  return { messageId: row.id, url: blobUrl(row.hash, row.ext), mimeType: row.mimeType, size: row.size, receipt };
}
