import { createHash, randomUUID } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { withBlobLifecycleLock } from '../cindy-media/blobLifecycleLock.js';
import { blobUrl, openBlobFile } from '../cindy-media/blobStore.desktop.js';
import { ingestMedia } from '../cindy-media/ingest.js';
import { captureDataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { isDbTransportOutcomeUnknown } from '../localDb/client/DbTransport.js';
import { broadcastMessageAgentMetaUpdate } from '../localDb/ipc/messages.js';
import { parseAgentMetaRecord } from '../localDb/messageMutations.js';
import { botProfiles, botSessionLinks, mediaBlobs, mediaRefs, messages, sessions } from '../localDb/schema.js';
import { withBotProfileLocks } from '../maker-ipc/botProfileLock.js';
import { getSessionRewindGeneration, withSendToSessionLock } from '../maker-ipc/sendToSessionLock.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { readCachedGenericOAuthAccessToken, readGenericOAuthAccessToken } from '../maker-host/generic-oauth.desktop.js';
import { getModelVisibilityOverride } from '../maker-host/model-visibility-mirror.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { effectiveXdGatewayBaseUrl } from '../model-access/effectiveEndpoint.js';
import { getAppCapabilities } from '../appCapabilities.js';
import { getProviderSecretStore, readCustomProviderKey } from '../secrets/providerSecretStore.js';
import { storedCustomProviderId } from '@cindy/model-providers';
import { isProviderModelRouteDisabled } from '../maker-host/model-route-availability.js';
import { voiceInputDataStore } from '../voice-input/VoiceInputDataStore.js';
import { resolveSpeechConnectionForRequest, speechModels, type SpeechCatalogDeps } from '../voice-conversation/models.js';
import { companionVoicePreference } from '../voice-conversation/preferences.js';
import { SpeechSynthesisSession } from '../voice-conversation/speech.js';
import { speechTextSegments } from '../voice-conversation/speechProtocols.js';
import { voiceModelKey, normalizeVoiceConversationPreferences } from '../../shared/voiceConversation.js';

export type ProactiveVoiceInput = {
  botId: string;
  sessionId: string;
  profileVersion: number;
  clientId: string;
  messageId: string;
  signal: AbortSignal;
  /** The host checks the per-bot opt-in, source publication and its own lifetime. */
  isCurrent(): boolean;
};

const inFlight = new Set<string>();
// A charged request whose outcome was not confirmed is never started again in
// this Main process, even if its scheduler calls the same row a second time.
const uncertain = new Set<string>();
const MAX_PCM_BYTES = 24_000 * 2 * 600;

function catalogDeps(): SpeechCatalogDeps {
  return {
    catalog: getActiveCatalog(),
    gatewayAllowed: getAppCapabilities().canUseCindyGateway,
    disabled: isProviderModelRouteDisabled,
    visibilityOverride: getModelVisibilityOverride,
    readKey: readCustomProviderKey,
    readOAuthToken: (id, oauth) => readCachedGenericOAuthAccessToken(storedCustomProviderId(id), oauth),
    readOAuthTokenForRequest: (id, oauth) => readGenericOAuthAccessToken(storedCustomProviderId(id), oauth),
    gatewayConnection: () => ({ baseUrl: effectiveXdGatewayBaseUrl(), apiKey: getProviderSecretStore().get('xd') ?? '' }),
  };
}

/** The synthesis adapter yields signed 16-bit mono PCM at 24 kHz. */
function wav(chunks: Uint8Array[], size: number): Uint8Array {
  const bytes = new Uint8Array(44 + size);
  const header = new DataView(bytes.buffer);
  bytes.set([82, 73, 70, 70], 0); // RIFF
  header.setUint32(4, 36 + size, true);
  bytes.set([87, 65, 86, 69, 102, 109, 116, 32], 8); // WAVEfmt
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, 24_000, true);
  header.setUint32(28, 48_000, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  bytes.set([100, 97, 116, 97], 36); // data
  header.setUint32(40, size, true);
  let offset = 44;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

/** Attach media to the already-published canonical assistant row; never create a new message. */
export async function attachProactiveCompanionVoice(input: ProactiveVoiceInput): Promise<'committed' | 'skipped' | 'unknown'> {
  const snapshot = getCurrentDbClientSnapshot();
  const owner = getActiveAppSession();
  const ownerEpoch = activeOwnerScopeKey();
  const rewind = getSessionRewindGeneration(input.sessionId);
  const scope = captureDataOwnerBroadcastScope();
  const current = () => !!snapshot && !input.signal.aborted && !isAppSessionBoundaryPending() &&
    getCurrentDbClientSnapshot() === snapshot && activeOwnerScopeKey() === ownerEpoch &&
    getActiveAppSession().generation === owner.generation && getActiveAppSession().dataOwnerId === owner.dataOwnerId &&
    getSessionRewindGeneration(input.sessionId) === rewind && input.isCurrent();
  if (!current()) return 'skipped';
  const key = `${ownerEpoch}:${input.sessionId}:${input.messageId}`;
  if (inFlight.has(key) || uncertain.has(key)) return 'skipped';
  inFlight.add(key);
  let dispatched = false;
  let speech: SpeechSynthesisSession | undefined;
  const onAbort = () => speech?.cancel();
  input.signal.addEventListener('abort', onAbort, { once: true });
  try {
    const client = snapshot!.client;
    const publishedMessage = () => client.drizzle.select({
      id: messages.id, content: messages.content, metadata: messages.agentMeta,
      clearBoundary: sessions.clearedAt,
    }).from(messages).innerJoin(sessions, eq(sessions.id, messages.sessionId))
      .innerJoin(botProfiles, and(eq(botProfiles.id, input.botId),
        eq(botProfiles.canonicalSessionId, sessions.id), eq(botProfiles.status, 'active'),
        isNull(botProfiles.hiddenAt), eq(botProfiles.currentVersion, input.profileVersion)))
      .innerJoin(botSessionLinks, and(eq(botSessionLinks.botId, botProfiles.id),
        eq(botSessionLinks.sessionId, sessions.id), eq(botSessionLinks.role, 'canonical'),
        isNull(botSessionLinks.archivedAt), eq(botSessionLinks.profileVersion, input.profileVersion)))
      .where(and(eq(messages.id, input.messageId), eq(messages.clientId, input.clientId),
        eq(messages.sessionId, input.sessionId), eq(messages.role, 'assistant'), isNull(messages.rewindAt),
        eq(sessions.source, 'bot'), eq(sessions.status, 'active'),
        sql`(${sessions.clearedAt} IS NULL OR ${messages.createdAt} > ${sessions.clearedAt})`)).limit(1);
    const [row] = await publishedMessage();
    if (!row || !row.content.trim() || !current()) return 'skipped';
    // Either a receipt or its exact ref forbids another billed synthesis, even if
    // the other half was lost during an uncertain or legacy publication.
    if (parseAgentMetaRecord(row.metadata)?.companionVoice !== undefined) return 'skipped';
    const [existing] = await client.drizzle.select({ id: mediaRefs.id }).from(mediaRefs)
      .where(eq(mediaRefs.id, `companion-voice:${row.id}`)).limit(1);
    if (existing || !current()) return 'skipped';

    const settings = voiceInputDataStore.getSettings();
    const perBot = normalizeVoiceConversationPreferences(settings.conversationSelections);
    const selection = Object.hasOwn(perBot, input.botId)
      ? companionVoicePreference(settings, input.botId).selection : null;
    if (!selection || !current()) return 'skipped';
    const deps = catalogDeps();
    if (!speechModels(deps).some(model => voiceModelKey(model) === voiceModelKey(selection))) return 'skipped';
    let connection;
    try { connection = await resolveSpeechConnectionForRequest(deps, selection); }
    catch { return 'skipped'; }
    if (!current() || speechTextSegments(row.content, connection.protocol).length !== 1) return 'skipped';
    // Credentials/catalog lookup may outlive the publication. Recheck before
    // starting the single potentially billable provider request.
    const [beforePayment] = await publishedMessage();
    if (!beforePayment || beforePayment.content !== row.content ||
        beforePayment.clearBoundary !== row.clearBoundary ||
        parseAgentMetaRecord(beforePayment.metadata)?.companionVoice !== undefined || !current()) return 'skipped';
    const binding = connection;
    speech = new SpeechSynthesisSession({ connection: () => binding, fetch: outboundFetch,
      assertCurrent: () => { if (!current()) throw new Error('proactive_voice_revoked'); } });
    // A request can be charged as soon as start() begins. No fallback, retry or
    // second provider request after that point, including uncertain network results.
    uncertain.add(key);
    dispatched = true;
    const requestId = randomUUID();
    const audio = await speech.start({ requestId, modelId: selection.modelId,
      voice: selection.voice, speed: selection.speed, text: row.content });
    if (!current()) return 'skipped';
    let buffer: Uint8Array;
    let mimeType: string;
    if ('format' in audio) {
      buffer = new Uint8Array(audio.data);
      mimeType = 'audio/mpeg';
    } else {
      if (audio.sampleRate !== 24_000) return 'skipped';
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const part = await speech.read(requestId);
        if (!current()) return 'skipped';
        const chunk = new Uint8Array(part.pcm);
        size += chunk.byteLength;
        if (size > MAX_PCM_BYTES) return 'skipped';
        if (chunk.byteLength) chunks.push(chunk);
        if (part.done) break;
      }
      if (!size || size % 2) return 'skipped';
      buffer = wav(chunks, size);
      mimeType = 'audio/wav';
    }
    if (!current()) return 'skipped';
    const asset = await ingestMedia({ buffer, mimeType, refs: [], isCache: false,
      assertStillValid: () => { if (!current()) throw new Error('proactive_voice_revoked'); } }, client.drizzle);
    if (!current()) return 'skipped';
    const bodyDigest = createHash('sha256').update(row.content).digest('hex');
    const jobId = randomUUID();
    return await withBotProfileLocks([input.botId], () => withSendToSessionLock(input.sessionId, () =>
      withBlobLifecycleLock(asset.hash, async () => {
        if (!current()) return 'skipped';
        const [blob] = await client.drizzle.select({ ext: mediaBlobs.ext, bytes: mediaBlobs.bytes })
          .from(mediaBlobs).where(and(eq(mediaBlobs.hash, asset.hash), eq(mediaBlobs.isCache, false))).limit(1);
        if (!blob) return 'skipped';
        try {
          const opened = await openBlobFile(blobUrl(asset.hash, blob.ext));
          await opened.file.close();
          if (opened.totalSize !== blob.bytes) return 'skipped';
        } catch { return 'skipped'; }
        if (!current()) return 'skipped';
        const args = { sessionId: input.sessionId, messageId: row.id, clientId: input.clientId,
          botId: input.botId, profileVersion: input.profileVersion, bodyDigest, clearBoundary: row.clearBoundary,
          assetId: asset.hash, jobId, now: Date.now() };
        let result: 'committed' | 'existing' | 'stale' | 'unknown';
        try { result = await client.tx('companionVoice.attach', { ...args, readOnly: false }); }
        catch (error) {
          if (!isDbTransportOutcomeUnknown(error)) throw error;
          if (!current()) return 'unknown';
          try { result = await client.tx('companionVoice.attach', { ...args, readOnly: true }); }
          catch { return 'unknown'; }
        }
        if (result === 'committed' || result === 'existing') {
          uncertain.delete(key);
          if (current()) await broadcastMessageAgentMetaUpdate(input.sessionId, input.clientId, scope).catch(() => undefined);
          return 'committed';
        }
        return result === 'unknown' ? 'unknown' : 'skipped';
      })));
  } catch {
    // Once dispatched, a failed request or lost worker acknowledgement is never
    // replayed by this operation. No provider errors (or credentials) are logged.
    return dispatched ? 'unknown' : 'skipped';
  } finally {
    speech?.cancel();
    input.signal.removeEventListener('abort', onAbort);
    inFlight.delete(key);
  }
}
