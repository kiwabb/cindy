import { and, eq, isNull, sql } from 'drizzle-orm';
import { activeOwnerScopeKey, getActiveAppSession, ownerScopedUserDataPath } from '../appSessionState.js';
import { attachProactiveCompanionPhoto } from '../companion-media/proactivePhoto.desktop.js';
import { attachProactiveCompanionVoice } from '../companion-media/proactiveVoice.desktop.js';
import { broadcastBotRemoteResourceChanged } from '../maker-ipc/botRemoteResourceInvalidation.js';
import { getSessionRewindGeneration, withSendToSessionLock } from '../maker-ipc/sendToSessionLock.js';
import { isDataOwnerBroadcastScopeCurrent, type DataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';
import { getDbClient, tryGetDbClient } from '../localDb/client/current.js';
import { broadcastMessageAgentMetaUpdate } from '../localDb/ipc/messages.js';
import { messages } from '../localDb/schema.js';
import { createLogger } from '../logger.js';
import { readAutonomousSettings } from './companionAutonomousSettings.js';
import type { CompanionPhotoModelSelection } from './companionAutonomousPolicy.js';

const log = createLogger('companion-outreach-media');
const pending = new Map<string, AbortController>();
const keyFor = (root: string, botId: string) => JSON.stringify([root, botId]);

export function stopCompanionOutreachMedia(root: string, botId: string): void {
  pending.get(keyFor(root, botId))?.abort();
}

export function queueCompanionOutreachMedia(input: {
  botId: string; profileVersion: number; sessionId: string; clientId: string; messageId: string;
  ownerRoot: string; ownerScope: string; ownerId: string; scope: DataOwnerBroadcastScope;
  attemptId: string; expiresAt: number; signal: AbortSignal;
  voice: boolean; photoModel: CompanionPhotoModelSelection | null;
  topic: string; isHome(): boolean;
}): void {
  const client = getDbClient();
  const generation = getActiveAppSession().generation;
  const rewind = getSessionRewindGeneration(input.sessionId);
  const key = keyFor(input.ownerRoot, input.botId);
  stopCompanionOutreachMedia(input.ownerRoot, input.botId);
  const controller = new AbortController();
  pending.set(key, controller);
  const timeout = AbortSignal.timeout(Math.max(1, input.expiresAt - Date.now() - 1000));
  const signal = AbortSignal.any([controller.signal, input.signal, timeout]);
  const ownerCurrent = () => tryGetDbClient() === client && activeOwnerScopeKey() === input.ownerScope &&
    getActiveAppSession().generation === generation && getActiveAppSession().dataOwnerId === input.ownerId &&
    ownerScopedUserDataPath() === input.ownerRoot && isDataOwnerBroadcastScopeCurrent(input.scope);
  const isCurrent = () => !signal.aborted && ownerCurrent() && input.isHome() &&
    getSessionRewindGeneration(input.sessionId) === rewind;
  const run = async () => {
    try {
      const settings = await readAutonomousSettings(input.ownerRoot, input.botId);
      if (!isCurrent() || !settings || settings.voice !== input.voice ||
          (input.photoModel && (!settings.photo || JSON.stringify(settings.photoModel) !== JSON.stringify(input.photoModel)))) return;
      const jobs: Array<Promise<'committed' | 'skipped' | 'unknown'>> = [];
      const base = { botId: input.botId, profileVersion: input.profileVersion,
        sessionId: input.sessionId, clientId: input.clientId, messageId: input.messageId, signal, isCurrent };
      if (input.voice) jobs.push(attachProactiveCompanionVoice(base));
      if (input.photoModel) jobs.push(attachProactiveCompanionPhoto({ ...base, model: input.photoModel,
        // The plan describes the buddy's fictional day; no conversation or user files enter this request.
        prompt: `虚构的日常场景插画，表现伙伴的生活安排：${JSON.stringify(input.topic.slice(0, 100))}。不使用真人肖像，不添加文字，不表现真实拍摄的照片。` }));
      const results = await Promise.allSettled(jobs);
      for (const [index, result] of results.entries()) {
        log.info('Proactive companion media result', {
          kind: input.voice && index === 0 ? 'voice' : 'photo',
          status: result.status === 'fulfilled' ? result.value : 'unavailable',
        });
      }
    } catch {
      log.warn('Proactive companion media could not complete');
    } finally {
      // A pending marker delays cloud mirroring until media has settled. A deadline also
      // releases it after a crash; the old text is never suppressed indefinitely.
      if (ownerCurrent()) {
        try {
          await withSendToSessionLock(input.sessionId, async () => {
            if (!ownerCurrent()) return;
            await client.drizzle.update(messages).set({
              agentMeta: sql`json_remove(${messages.agentMeta}, '$.companionMediaPending')`,
            }).where(and(eq(messages.id, input.messageId), eq(messages.sessionId, input.sessionId),
              eq(messages.clientId, input.clientId), eq(messages.role, 'assistant'), isNull(messages.rewindAt),
              sql`json_extract(${messages.agentMeta}, '$.companionMediaPending.attemptId') = ${input.attemptId}`));
          });
          if (ownerCurrent()) {
            await broadcastMessageAgentMetaUpdate(input.sessionId, input.clientId, input.scope);
            broadcastBotRemoteResourceChanged(input.botId);
          }
        } catch { log.warn('Proactive companion media mirror release could not complete'); }
      }
      if (pending.get(key) === controller) pending.delete(key);
    }
  };
  void run();
}
