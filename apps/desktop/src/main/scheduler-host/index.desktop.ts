import { projectForNewTask } from '../mcp-integrations/projectManagementCore.js';
import { randomUUID } from 'node:crypto';
import { app } from 'electron';
import './pre-run-hook.desktop.js';
import type { BrowserWindow } from 'electron';
import { eq } from 'drizzle-orm';

import type { FeishuIM } from '@cindy/im';

import { dialogueWorkspaceRoots } from '../localDb/dialogueWorkspace';
import { sessions } from '../localDb/schema.js';
import { getDbClient } from '../localDb/client/current';
import { getCurrentDbPath, getCurrentUserId } from '../localDb/index.js';
import { getDrizzleDir } from '../localDb/migrate.js';
import { startRewoundSchedulerPromptCleanup, stopRewoundSchedulerPromptCleanup } from './rewoundSchedulerPromptCleanup.js';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { isPersonalSharedSchema155 } from '../cindy-make/personalSharedSchema.js';
import { createPersonalScheduleComposition, type PersonalScheduleComposition } from './personalScheduleComposition.js';
import { openPersonalFollowUpWorker } from './personalFollowUpWorkerClient.js';
import { createPersonalFollowUpLease } from './personalFollowUpLease.js';
import { PERSONAL_FOLLOW_UP_SCHEDULE_PREFIX } from './personalFollowUpNamespace.js';
import { clearPersonalFollowUpLeaseNotice, notifyPersonalFollowUpLeaseState } from './personalFollowUpLeaseNotice.js';
import { installPersonalOutreachLedger } from './companionOutreachLedger.desktop.js';
import {
  beginPersonalScheduleTransition, blockPersonalOutreachPublications, drainPersonalOutreachPublications,
  installPersonalOutreachPublicationGate, personalOutreachNeedsWorkerFence, releasePersonalOutreachForSameOwnerRepair,
} from './personalOutreachPublicationGate.js';
import { readRemoteProviderRoute } from '../remote-agent/controller/deviceCatalog.js';
import {
  resolveDefaultScheduleRoute,
  resolveRouteCopyCapabilities,
  resolveScheduledModelSelectionLive,
  verdictForModelRoute,
} from '../maker-host/model-route-guard-live.js';
import { getAgentIslandService } from '../agent-island/service.js';
import { getDesktopNotificationsEnabled } from '../notificationService.js';
import {
  applyPiImModelSelectionUnderLock,
  acquirePendingAgentSwitchForDirectSend,
  prepareScheduledModelPreferencesUnderLock,
  recordDispatchedModel,
  broadcastSessionCreated,
  bootstrapScheduledSession,
  cancelSchedulerAutoResume,
  enqueueSchedulerPrompt,
  ensureSchedulerQueueRestored,
  findSchedulerUsageLimitWait,
  getSessionLastUserActionAt,
  hasQueuedSchedulerPrompt,
  hasPendingSchedulerTargetInput,
  isSchedulerAutoResumePending,
  isSchedulerPromptTracked,
  releaseQueuedSchedulerPrompt,
  isSchedulerTargetSessionBusy,
  onSchedulerAutoResumeFailed,
  removeQueuedSchedulerPrompt,
} from '../maker-ipc/register.js';
import { DrizzleScheduleStorage } from './storage.desktop';
import { listPluginEngineViews } from '../maker-ipc/pluginEnginesIpc.js';
import { admitPluginEngineSwitchTarget } from '../maker-ipc/pluginEngineSessionAdmission.js';
import { MakerScheduleRunner } from './runner.desktop';
import { captureScheduledOwnerGuard } from '../maker-ipc/scheduledSessionBootstrap.js';
import { listMessagesForAgentHandoff } from '../localDb/ipc/messages.js';
import { drainPersistQueue } from '../messagePersistBroadcaster.desktop.js';
import { ScriptScheduleRunner } from './script-runner.desktop';
import { SchedulerScriptCapabilityBroker } from './script-capability-broker.desktop';
import { DesktopNotifier } from './notifier.desktop';
import { sendFeishuSessionNotification } from '../im/feishu/notificationOrigin';
import { wecomGroupNotificationService } from '../wecomGroupNotification';
import { startCompanionAutonomous, withCompanionFollowUps } from './companionOutreachHost.js';
import { withTeammateHomeGuard } from './teammateHomeGuard.js';
import { withQuietRunArchive } from './quietRunArchive.js';
import { archiveQuietScheduledTarget, readScheduledTargetStatus } from './quietRunArchive.desktop.js';
import { createLogger } from '../logger';
import type { ScheduleRunner } from '@cindy/maker-scheduler';
import { ownTeammateProjectState } from './ownTeammateProject.js';
import { companionHomes } from '../companion-cloud/homes.js';
import { startScheduleWebhooks, stopScheduleWebhooks } from './webhook/runtime.js';

import { createSchedulerHost, type SchedulerHostStartDeps } from './index.js';

export interface StartSchedulerDeps extends SchedulerHostStartDeps {
  getMainWindow: () => BrowserWindow | null;
  feishuIm: FeishuIM;
}

const quietRunLog = createLogger('scheduler-host');

let stopAutonomous: (() => void) | undefined;
let personalStorage: PersonalScheduleComposition | undefined;
let releasePersonalLedger: (() => void) | undefined;
let releasePersonalPublication: (() => void) | undefined;
let personalGateOwner: { scope: string; id: string } | undefined;

/** Synchronous admission fence for owner transitions that cannot await teardown. */
export function hasOpenPersonalScheduleStorage(): boolean {
  return personalStorage !== undefined || personalOutreachNeedsWorkerFence();
}

const desktop = createSchedulerHost<StartSchedulerDeps>({
  capturePublicationTransition: () => {
    const ownerScope = personalGateOwner?.scope;
    return ownerScope ? scheduleId => beginPersonalScheduleTransition(ownerScope, scheduleId) : undefined;
  },
  captureCompanionScheduleId: () => personalGateOwner
    ? () => `${PERSONAL_FOLLOW_UP_SCHEDULE_PREFIX}${randomUUID()}` : undefined,
  createStorage: getDb => {
    if (personalStorage) throw new Error('Previous personal schedule storage is not closed');
    const shared = new DrizzleScheduleStorage(getDb);
    if (!isPersonalSharedSchema155()) return shared;
    const owner = getActiveAppSession();
    if (!owner.dataOwnerId) throw new Error('Personal schedule owner is unavailable');
    const ownerId = owner.dataOwnerId;
    const ownerScope = activeOwnerScopeKey();
    const ownerRoot = ownerScopedUserDataPath();
    const sharedDbPath = getCurrentDbPath();
    const originalDrizzleDir = getDrizzleDir();
    if (!sharedDbPath || getCurrentUserId() !== ownerId) throw new Error('Personal schedule database owner mismatch');
    const ownerClient = getDbClient();
    const assertCurrent = () => {
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScope || !isPersonalSharedSchema155() ||
          getCurrentDbPath() !== sharedDbPath || getCurrentUserId() !== ownerId || getDbClient() !== ownerClient) {
        throw new Error('Personal schedule owner changed');
      }
    };
    const lease = createPersonalFollowUpLease(ownerRoot, state => {
      if (!isAppSessionBoundaryPending() && activeOwnerScopeKey() === ownerScope &&
          getActiveAppSession().dataOwnerId === ownerId && isPersonalSharedSchema155()) {
        notifyPersonalFollowUpLeaseState(state);
      }
    });
    const composition = createPersonalScheduleComposition(shared, {
      lease,
      ownerRoot, ownerScope, assertCurrent,
      sharedTx: <T>(name: string, args: unknown) => ownerClient.tx<T>(name, args),
      openWorker: () => openPersonalFollowUpWorker({ ownerRoot, ownerId, sharedDbPath, originalDrizzleDir, assertCurrent }),
    });
    const releaseLedger = installPersonalOutreachLedger(ownerRoot, composition.ledgerBackend);
    try {
      releasePersonalPublication = installPersonalOutreachPublicationGate(ownerScope, ownerId, async () => {
        assertCurrent();
        if (!await lease.tryAcquire()) {
          throw Object.assign(new Error('Companion follow-up is owned by another personal instance'), {
            code: 'PERSONAL_FOLLOW_UP_LEASE_UNAVAILABLE',
          });
        }
        assertCurrent();
      });
      releasePersonalLedger = releaseLedger;
    } catch (error) {
      releaseLedger();
      throw error;
    }
    personalStorage = composition;
    personalGateOwner = { scope: ownerScope, id: ownerId };
    return composition.storage;
  },
  createRunners(deps, storage) {
    const notifier = new DesktopNotifier({
      hasUnrecoveredMatchingFailure: (run) => storage.hasUnrecoveredMatchingFailure(run),
      sendFeishuSessionNotification: async (sessionId, text) => {
        await sendFeishuSessionNotification(deps.feishuIm, sessionId, text);
      },
      getMainWindow: deps.getMainWindow,
      feishuIm: deps.feishuIm,
      logger: deps.logger,
      shouldNotifyDesktop: getDesktopNotificationsEnabled,
      isRunAlertShownElsewhere: (run) =>
        getAgentIslandService()?.ownsTaskAlert(run.status === 'failed' ? 'error' : 'done') === true,
      wecomGroupPublisher: wecomGroupNotificationService,
    });
    const promptRunner = new MakerScheduleRunner({
      projectForNewTask,
      maker: deps.maker,
      bootstrapSession: bootstrapScheduledSession,
      getDb: deps.getDb,
      notifier,
      logger: deps.logger,
      diagnosePreRunHookFailure: deps.diagnosePreRunHookFailure,
      beforeDispatchUserTurn: deps.beforeDispatchUserTurn,
      readAutoReviewHistory: async (sessionId) => {
        await drainPersistQueue();
        return listMessagesForAgentHandoff(sessionId, null, undefined, 'authorization');
      },
      onUndispatchedUserTurn: deps.onUndispatchedUserTurn,
      findUsageLimitWait: findSchedulerUsageLimitWait,
      acquirePendingAgentSwitch: acquirePendingAgentSwitchForDirectSend,
      prepareModelPreferences: prepareScheduledModelPreferencesUnderLock,
      onModelDispatched: recordDispatchedModel,
      applyPiModelSelectionUnderLock: applyPiImModelSelectionUnderLock,
      resolveModelSelection: (selection, location) => {
        const route = { ...selection, agentDeviceId: selection.agentDeviceId === undefined ? location?.agentDeviceId : selection.agentDeviceId };
        return resolveScheduledModelSelectionLive(route, async (agentDeviceId) => [
          (await readRemoteProviderRoute({ ...route, agentDeviceId })).provider,
        ]);
      },
      onSessionCreated: broadcastSessionCreated,
      // 停用轴裁决:每次 fire 前判保存路由是否已被用户停用(见 runner deps 注释)。
      checkModelRoute: verdictForModelRoute,
      // Agent 在另一台电脑运行的任务按那台的目录裁决，本机停用轴不适用(读失败按本机任务处理)。
      isAgentOnOtherDevice: async (sessionId) => {
        const [row] = await getDbClient()
          .drizzle.select({ agentDeviceId: sessions.agentDeviceId, remoteHostId: sessions.remoteHostId })
          .from(sessions)
          .where(eq(sessions.id, sessionId))
          .limit(1);
        return !!row?.agentDeviceId && !row.remoteHostId;
      },
      // 隐式改道后按落地拷贝 reconcile effort/Fast(见 runner deps 注释,R27)。
      resolveRouteCopyCapabilities,
      resolveDefaultModelRoute: resolveDefaultScheduleRoute,
      // 插件引擎(docs/plans/acp-plugin-bridge.md)：按本机此刻提供的引擎准入，规则与新建任务相同。
      admitPluginEngine: (route) => admitPluginEngineSwitchTarget(
        { providerId: route.providerId, model: route.model, effort: route.effort },
        listPluginEngineViews(),
      ),
      // 心跳撞忙排队桥:实现挂在 maker-ipc/register.ts 的 coordinator 装配处
      // 先恢复快照再判忙闲；holder 未就绪时恢复返回 false，由 runner 顺延。
      schedulerQueue: {
        getLastUserActionAt: getSessionLastUserActionAt,
        ensureQueueRestored: ensureSchedulerQueueRestored,
        isSessionBusy: isSchedulerTargetSessionBusy,
        hasPendingInput: hasPendingSchedulerTargetInput,
        hasQueuedPrompt: hasQueuedSchedulerPrompt,
        enqueuePrompt: enqueueSchedulerPrompt,
        removeQueuedPrompt: removeQueuedSchedulerPrompt,
        isPromptTracked: isSchedulerPromptTracked,
        releasePrompt: releaseQueuedSchedulerPrompt,
        isAutoResumePending: isSchedulerAutoResumePending,
        onAutoResumeFailed: onSchedulerAutoResumeFailed,
        cancelAutoResume: cancelSchedulerAutoResume,
      },
    });
    const scriptRunner = new ScriptScheduleRunner({
      broker: new SchedulerScriptCapabilityBroker({
        projectForNewTask,
        resolveDefaultModelRoute: resolveDefaultScheduleRoute,
      }),
      logger: deps.logger,
      notifier,
      getDb: deps.getDb,
      diagnosePreRunHookFailure: deps.diagnosePreRunHookFailure,
    });
    return { notifier, promptRunner, scriptRunner };
  },
  // A teammate's project automations run only on its main computer (handed away: skipped here).
  captureFireContext: captureScheduledOwnerGuard,
  // Quiet rounds return an archived target to archived (archive-pauses-automations.md).
  wrapRunner: (runner, storage): ScheduleRunner => withQuietRunArchive(
    withTeammateHomeGuard(withCompanionFollowUps(runner, id => storage.get(id)), () => companionHomes.snapshot().demotedBotIds, ownTeammateProjectState),
    {
      targetStatus: readScheduledTargetStatus,
      isRunSilenced: (runId): boolean => getSchedulerIfInitialized()?.isRunSilenced(runId) ?? false,
      archiveIfUntouched: archiveQuietScheduledTarget,
      warn: (message, meta) => quietRunLog.warn(message, meta),
    },
  ),
  getTeammateProjectState: ownTeammateProjectState,
  isPassive: () => !app.isPackaged && process.env.XDT_SCHEDULER_PASSIVE === '1',
  dialogueWorkspaceRoots: () => dialogueWorkspaceRoots(),
  onStarted(scheduler, deps, passive) {
    stopAutonomous?.();
    stopAutonomous = passive ? undefined : startCompanionAutonomous().stop;
    startRewoundSchedulerPromptCleanup({ logger: deps.logger });
    if (!passive) void startScheduleWebhooks(scheduler, deps.logger).catch(error =>
      deps.logger.warn?.(`[scheduler-host] schedule webhooks failed to start (non-fatal): ${String(error)}`));
  },
  async beforeReset() {
    stopAutonomous?.();
    stopAutonomous = undefined;
    stopRewoundSchedulerPromptCleanup();
    await stopScheduleWebhooks();
  },
});

export const startScheduler: typeof desktop.startScheduler = async deps => {
  const started = desktop.startScheduler(deps);
  const storage = personalStorage;
  const gateOwner = personalGateOwner;
  try {
    return await started;
  } catch (error) {
    if (storage) {
      let wasBlocked = true;
      if (personalStorage === storage) {
        wasBlocked = blockPersonalOutreachPublications();
        await drainPersonalOutreachPublications();
      }
      await storage.close();
      if (personalStorage === storage && gateOwner && !wasBlocked && !isAppSessionBoundaryPending() &&
          activeOwnerScopeKey() === gateOwner.scope && getActiveAppSession().dataOwnerId === gateOwner.id) {
        releasePersonalOutreachForSameOwnerRepair(gateOwner.scope);
      }
      if (personalStorage === storage) {
        releasePersonalPublication?.();
        releasePersonalPublication = undefined;
        releasePersonalLedger?.();
        releasePersonalLedger = undefined;
        personalGateOwner = undefined;
        personalStorage = undefined;
        clearPersonalFollowUpLeaseNotice();
      }
    }
    throw error;
  }
};
export const resumeInterruptedScheduleRun = desktop.resumeInterruptedScheduleRun;
export const getSchedulerIfInitialized = desktop.getSchedulerIfInitialized;
export const getScheduler = desktop.getScheduler;
export const getScheduleStorage = desktop.getScheduleStorage;
export const getScheduleStorageIfInitialized = desktop.getScheduleStorageIfInitialized;
export const getProjectAutomationLoader = desktop.getProjectAutomationLoader;
export const resetScheduler: typeof desktop.resetScheduler = async () => {
  const wasBlocked = blockPersonalOutreachPublications();
  const gateOwner = personalGateOwner;
  const storage = personalStorage;
  try {
    await desktop.resetScheduler();
  } finally {
    await drainPersonalOutreachPublications();
    await storage?.close();
    if (storage && gateOwner && !wasBlocked && !isAppSessionBoundaryPending() &&
        activeOwnerScopeKey() === gateOwner.scope && getActiveAppSession().dataOwnerId === gateOwner.id) {
      releasePersonalOutreachForSameOwnerRepair(gateOwner.scope);
    }
    if (personalStorage === storage) {
      releasePersonalPublication?.();
      releasePersonalPublication = undefined;
      releasePersonalLedger?.();
      releasePersonalLedger = undefined;
      personalGateOwner = undefined;
      personalStorage = undefined;
      clearPersonalFollowUpLeaseNotice();
    }
  }
};
