import { activeOwnerScopeKey } from '../appSessionState.js';
import { isPersonalSharedSchema155, personalVerifiedSchemaVersion } from '../cindy-make/personalSharedSchema.js';
import { isCindyPersonalRuntime } from '../cindy-make/versionRuntimeIdentity.js';
import { createMessage } from '../localDb/ipc/messages.js';
import { withPersonalOutreachPublication } from './personalOutreachPublicationGate.js';

/** Shared native publisher for follow-ups and explicitly admitted Wish attempts. */
export function publishCompanionOutreachMessage(input: {
  sessionId: string; clientId: string; text: string; agentKind: 'pi' | 'codex' | 'cc';
  createdAt: number; slotId: string; label: string; attemptId: string;
  /** Mirroring waits for optional media, without modifying Pi's text. */
  mediaPendingUntil?: number;
}, options: Parameters<typeof createMessage>[2]) {
  if (isCindyPersonalRuntime() && personalVerifiedSchemaVersion() === null) {
    return Promise.reject(new Error('Companion publication owner is not verified'));
  }
  const personal155 = isPersonalSharedSchema155();
  const publish = () => createMessage(input.sessionId, {
    clientId: input.clientId, role: 'assistant', content: input.text,
    agentKind: input.agentKind, createdAt: input.createdAt,
    agentMeta: { origin: { kind: 'scheduler', scheduleId: input.slotId,
      scheduleName: input.label, runId: input.attemptId },
      ...(input.mediaPendingUntil ? { companionMediaPending: {
        attemptId: input.attemptId, expiresAt: input.mediaPendingUntil } } : {}) },
  }, personal155 ? { ...options, finalAdmission: true } : options);
  return personal155
    ? withPersonalOutreachPublication(activeOwnerScopeKey(), publish, { sessionId: input.sessionId, scheduleId: input.slotId })
    : publish();
}

export function publishCompanionWishMessage(
  input: Parameters<typeof publishCompanionOutreachMessage>[0],
  options: NonNullable<Parameters<typeof createMessage>[2]> & { beforePublish(): Promise<void> },
) {
  return publishCompanionOutreachMessage(input, { ...options, requireNewPublication: true });
}
