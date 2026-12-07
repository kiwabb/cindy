import { eq } from 'drizzle-orm';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath } from '../appSessionState.js';
import { isPersonalSharedSchema155 } from '../cindy-make/personalSharedSchema.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { botProfiles } from '../localDb/schema.js';
import { protectedMemoryWorker } from '../maker-ipc/protectedMemoryWorker.desktop.js';
import { listNightlySubscriptionModels } from '../maker-ipc/nightlyMemorySettings.desktop.js';
import { createNightlyMemoryScheduler, type NightlySchedule } from './nightlyMemoryScheduler.js';
import { runNightlyMemory } from './nightlyMemoryRunner.js';

/** Start only from the local desktop host; remote clients never receive this authority. */
export function startDesktopNightlyMemoryScheduler(reportFailure: () => void) {
  const scheduler = createNightlyMemoryScheduler({
    reportFailure,
    async list(): Promise<NightlySchedule[]> {
      const owner = getActiveAppSession().dataOwnerId, epoch = activeOwnerScopeKey(), root = ownerScopedUserDataPath();
      const snapshot = getCurrentDbClientSnapshot();
      if (!owner || !snapshot || snapshot.userId !== owner || isAppSessionBoundaryPending()) return [];
      const assertCurrent = () => {
        const live = getCurrentDbClientSnapshot();
        if (isAppSessionBoundaryPending() || getActiveAppSession().dataOwnerId !== owner || activeOwnerScopeKey() !== epoch
          || ownerScopedUserDataPath() !== root || !live || live.client !== snapshot.client || live.clientEpoch !== snapshot.clientEpoch)
          throw Error('NIGHTLY_OWNER_CHANGED');
      };
      // A 0157 owner can also have protected markers created by a 0155 personal runtime.
      const rows = await snapshot.client.drizzle.select({ botId: botProfiles.id }).from(botProfiles)
        .where(eq(botProfiles.status, 'active'));
      assertCurrent();
      const schedules: NightlySchedule[] = [];
      for (const { botId } of rows) {
        try {
          if ((await protectedMemoryWorker.markerStatus(botId)).state !== 'protected') {
            assertCurrent();
            continue;
          }
          const status = await protectedMemoryWorker.nightlyStatus(botId);
          assertCurrent();
          if (status.enabled && status.configuration && !status.completed) schedules.push({ botId, ownerEpoch: epoch,
            revision: status.revision, timezone: status.configuration.timezone, hour: status.configuration.hour,
            minute: status.configuration.minute, assertCurrent });
        } catch { assertCurrent(); reportFailure(); }
      }
      return schedules;
    },
    async run(schedule, signal) {
      await runNightlyMemory({ botId: schedule.botId, worker: protectedMemoryWorker, signal, expectedRevision: schedule.revision,
        independentAuthorization: isPersonalSharedSchema155(),
        assertScheduleCurrent: schedule.assertCurrent, assertSelectedModel: async model => {
          schedule.assertCurrent();
          if (!(await listNightlySubscriptionModels()).some(item => item.id === model)) throw Error('NIGHTLY_MODEL_UNAVAILABLE');
          schedule.assertCurrent();
        } });
    },
  });
  const unsubscribe = onAppSessionInvalidated(() => scheduler.invalidate());
  scheduler.start();
  return () => { unsubscribe(); scheduler.stop(); };
}
