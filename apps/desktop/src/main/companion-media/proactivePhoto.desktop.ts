import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { and, eq, isNull } from 'drizzle-orm';
import type { AgentKind } from '@cindy/model-providers';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { withBlobLifecycleLock } from '../cindy-media/blobLifecycleLock.js';
import { openBlobFile } from '../cindy-media/blobStore.desktop.js';
import { callCindyMedia } from '../cindy-media/invocationService.js';
import { captureDataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';
import { isDbTransportOutcomeUnknown } from '../localDb/client/DbTransport.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { broadcastMessageAgentMetaUpdate } from '../localDb/ipc/messages.js';
import { botProfiles, botSessionLinks, mediaBlobs, messages, sessions } from '../localDb/schema.js';
import type { CompanionPhotoArgs, CompanionPhotoResult } from '../localDb/worker/opHandlers/companionPhotoTx.js';
import { withBotProfileLocks } from '../maker-ipc/botProfileLock.js';
import { getSessionRewindGeneration, withSendToSessionLock } from '../maker-ipc/sendToSessionLock.js';

export interface ProactivePhotoInput {
  botId: string;
  profileVersion: number;
  sessionId: string;
  clientId: string;
  messageId: string;
  model: { providerId: string; modelId: string; sourceAgent?: AgentKind };
  prompt: string;
  signal: AbortSignal;
  isCurrent(): boolean;
}

/** Only the trusted outreach host calls this after its guarded text row is published. */
export async function attachProactiveCompanionPhoto(input: ProactivePhotoInput): Promise<'committed' | 'skipped' | 'unknown'> {
  const snapshot = getCurrentDbClientSnapshot();
  const owner = getActiveAppSession();
  const ownerEpoch = activeOwnerScopeKey();
  const rewindGeneration = getSessionRewindGeneration(input.sessionId);
  const broadcastScope = captureDataOwnerBroadcastScope();
  const current = () => !!snapshot && !input.signal.aborted && !isAppSessionBoundaryPending() &&
    getCurrentDbClientSnapshot() === snapshot && getActiveAppSession().generation === owner.generation &&
    getActiveAppSession().dataOwnerId === owner.dataOwnerId && activeOwnerScopeKey() === ownerEpoch &&
    getSessionRewindGeneration(input.sessionId) === rewindGeneration && input.isCurrent();
  if (!snapshot || !owner.dataOwnerId || !current() || !input.prompt.trim()) return 'skipped';
  const { client } = snapshot;
  const [row] = await client.drizzle.select({
    id: messages.id, content: messages.content, agentMeta: messages.agentMeta,
    clearedAt: sessions.clearedAt, profileVersion: botSessionLinks.profileVersion,
  }).from(messages)
    .innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .innerJoin(botProfiles, and(eq(botProfiles.id, input.botId), eq(botProfiles.canonicalSessionId, sessions.id),
      eq(botProfiles.status, 'active'), isNull(botProfiles.hiddenAt),
      eq(botProfiles.currentVersion, input.profileVersion)))
    .innerJoin(botSessionLinks, and(eq(botSessionLinks.botId, botProfiles.id),
      eq(botSessionLinks.sessionId, sessions.id), eq(botSessionLinks.role, 'canonical'),
      isNull(botSessionLinks.archivedAt), eq(botSessionLinks.profileVersion, input.profileVersion)))
    .where(and(eq(messages.id, input.messageId), eq(messages.clientId, input.clientId),
      eq(sessions.id, input.sessionId), eq(sessions.source, 'bot'), eq(sessions.status, 'active'),
      eq(messages.role, 'assistant'), isNull(messages.rewindAt))).limit(1);
  if (!row || !current()) return 'skipped';
  // The reservation is durable on the exact original message, so repeated entry never pays twice.
  if (row.agentMeta) {
    try {
      const meta: unknown = JSON.parse(row.agentMeta);
      if (meta && typeof meta === 'object' && ('companionPhoto' in meta || 'companionPhotoAttempt' in meta)) return 'skipped';
    } catch { return 'skipped'; }
  }
  const bodyDigest = createHash('sha256').update(row.content).digest('hex');
  const mediaContext = {
    signal: input.signal,
    assertActive: () => { if (!current()) throw new Error('COMPANION_PHOTO_REVOKED'); },
    // Background media cannot prompt for access to arbitrary output hosts or local files.
    confirm: async () => false,
  };
  const call = (request: Parameters<typeof callCindyMedia>[0]) =>
    callCindyMedia(request, mediaContext, input.sessionId);
  const catalog = await call({ action: 'list_models', capability: 'image.generate' });
  if (!current() || !catalog.ok || !Array.isArray(catalog.models)) return 'skipped';
  const selected = (catalog.models as Array<{
    id?: string; provider_id?: string; source_agent?: AgentKind; source_agents?: AgentKind[];
  }>).find(model => model.id === input.model.modelId && model.provider_id === input.model.providerId &&
    (input.model.sourceAgent
      ? (model.source_agent === input.model.sourceAgent || model.source_agents?.includes(input.model.sourceAgent))
      : !model.source_agents || model.source_agents.length <= 1));
  if (!selected) return 'skipped';
  const sourceAgent = input.model.sourceAgent ?? selected.source_agent ?? selected.source_agents?.[0];
  const prepared = await call({ action: 'prepare', capability: 'image.generate',
    providerId: input.model.providerId, modelId: input.model.modelId, ...(sourceAgent ? { sourceAgent } : {}) });
  if (!current() || !prepared.ok || typeof prepared.invocation_id !== 'string') return 'skipped';
  const schema = prepared.input_schema as { properties?: Record<string, unknown>; required?: string[] } | undefined;
  if (!schema?.properties?.prompt || !Array.isArray(schema.required) || !schema.required.includes('prompt') ||
      schema.required.some(key => key !== 'prompt')) return 'skipped';
  const jobId = prepared.invocation_id;
  const args: Omit<CompanionPhotoArgs, 'phase' | 'now' | 'assetId'> = {
    sessionId: input.sessionId, messageId: row.id, clientId: input.clientId,
    botId: input.botId, profileVersion: row.profileVersion, bodyDigest,
    clearBoundary: row.clearedAt, jobId,
  };
  const operation = (phase: CompanionPhotoArgs['phase'], assetId?: string) =>
    withBotProfileLocks([input.botId], () => withSendToSessionLock(input.sessionId, () =>
      client.tx('companionPhoto.commit', { ...args, phase, now: Date.now(), assetId })));
  let reservation: CompanionPhotoResult;
  try {
    if (!current()) return 'skipped';
    reservation = await operation('reserve');
  } catch (error) {
    return isDbTransportOutcomeUnknown(error) ? 'unknown' : 'skipped';
  }
  if (reservation !== 'reserved' || !current()) return reservation === 'unknown' ? 'unknown' : 'skipped';
  // A failed/uncertain dispatch leaves the reservation in place; only this prepared invocation may be polled.
  let result: Record<string, unknown>;
  try {
    if (!current()) return 'skipped';
    result = await call({ action: 'request', invocationId: jobId,
      body: { prompt: `A fictional, illustrated scene (not a real photograph of a person): ${input.prompt}` } });
    if (!current()) return 'skipped';
    if (!result.ok && result.errorCode === 'INVOCATION_ALREADY_USED') result = await call({ action: 'poll', invocationId: jobId });
    const deadline = Date.now() + 120_000;
    while (result.ok && result.status !== 'complete' && Date.now() < deadline) {
      if (!current()) return 'skipped';
      await delay(2_000, undefined, { signal: input.signal });
      if (!current()) return 'skipped';
      result = await call({ action: 'poll', invocationId: jobId });
    }
  } catch { return current() ? 'unknown' : 'skipped'; }
  if (!current()) return 'skipped';
  if (!result.ok || result.status !== 'complete' || !Array.isArray(result.xdt_image_urls) ||
      typeof result.xdt_image_urls[0] !== 'string') return 'unknown';
  const url = result.xdt_image_urls[0];
  const match = /^cindy-media:\/\/blobs\/([0-9a-f]{64})\.(?:png|jpg|jpeg|webp)$/.exec(url);
  if (!match) return 'unknown';
  const assetId = match[1];
  return withBlobLifecycleLock(assetId, async () => {
    if (!current()) return 'skipped';
    const [blob] = await client.drizzle.select({ bytes: mediaBlobs.bytes, mimeType: mediaBlobs.mimeType,
      ext: mediaBlobs.ext }).from(mediaBlobs)
      .where(and(eq(mediaBlobs.hash, assetId), eq(mediaBlobs.isCache, false))).limit(1);
    if (!blob || !['image/png', 'image/jpeg', 'image/webp'].includes(blob.mimeType) ||
        url !== `cindy-media://blobs/${assetId}${blob.ext}`) return 'unknown';
    try {
      const opened = await openBlobFile(url);
      await opened.file.close();
      if (!current()) return 'skipped';
      if (opened.mimeType !== blob.mimeType || opened.totalSize !== blob.bytes) return 'unknown';
    } catch { return 'unknown'; }
    let attached: CompanionPhotoResult;
    try {
      if (!current()) return 'skipped';
      attached = await operation('attach', assetId);
    } catch (error) {
      if (!isDbTransportOutcomeUnknown(error) || !current()) return 'unknown';
      try { attached = await operation('inspect', assetId); } catch { return 'unknown'; }
    }
    if (attached !== 'committed' && attached !== 'existing') return attached === 'stale' ? 'skipped' : 'unknown';
    if (!current()) return 'skipped';
    await broadcastMessageAgentMetaUpdate(input.sessionId, input.clientId, broadcastScope).catch(() => undefined);
    return 'committed';
  });
}
