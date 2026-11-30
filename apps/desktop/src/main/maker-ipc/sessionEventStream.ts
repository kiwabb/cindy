import { bindPlanningResult, capturePlanningReceiptOwner, readPlanningOperationId } from '../companion-state/planningReceiptAccess.desktop.js';
import { broadcastLocalPlanningReceipt } from '../localDb/ipc/messages.js';
import * as persistence from '../messagePersistBroadcaster.desktop.js';
import { broadcastSubagentRunsChanged } from '../localDb/ipc/subagentRuns.js';
import { persistSessionStreamEventCore, type PersistSessionStreamEventDeps } from './sessionEventStreamCore.js';
import type { Session } from '@cindy/maker-core';
import type { PreparedSessionEvent } from './sessionEventPreparation.js';
export type { PersistSessionStreamEventDeps, SessionStreamResult } from './sessionEventStreamCore.js';

export function persistSessionStreamEvent(deps: PersistSessionStreamEventDeps,
  session: Session, prepared: PreparedSessionEvent) {
  const result = persistSessionStreamEventCore({ ...deps, persistence, broadcastSubagentRunsChanged }, session, prepared);
  const event = prepared.event;
  if ((event.type === 'tool_result_full' || event.type === 'tool_result') && event.data) {
    const data = event.data as { fullText?: unknown; toolUseId?: unknown; toolUseIds?: unknown; isError?: unknown };
    const toolUseId = event.type === 'tool_result_full' ? data.toolUseId
      : Array.isArray(data.toolUseIds) && data.toolUseIds.length === 1 ? data.toolUseIds[0] : undefined;
    const operationId = data.isError === true ? undefined : readPlanningOperationId(
      event.type === 'tool_result_full' ? data.fullText : result.resolvedContent,
    );
    if (result.persistId && operationId && typeof toolUseId === 'string'
      && event.source === session.agentKind && ['codex', 'pi', 'claude-code'].includes(session.agentKind)
      && !session.remoteHostId && !session.agentDeviceId && event.turnScope !== 'background' && event.runtimeRecovery !== true
      && event.sessionInstanceId === session.instanceId && typeof event.sessionTurnGeneration === 'number') {
      const input = { operationId, sessionId: session.id, instanceId: session.instanceId,
        generation: event.sessionTurnGeneration, toolUseId, resultClientId: result.persistId };
      // Queue behind the original row. Keep sidecar I/O off the message write FIFO.
      try {
        const owner = capturePlanningReceiptOwner();
        void persistence.enqueueDurableWrite('planning-receipt-result-boundary', () => {}).then(async () => {
          const clientId = await bindPlanningResult(owner, input);
          if (clientId) await broadcastLocalPlanningReceipt(owner, session.id, clientId);
        }).catch(() => deps.log.warn('Companion planning receipt could not bind to its original result'));
      } catch { /* Owner scope changed before the result could be bound. */ }
    }
  }
  return result;
}
