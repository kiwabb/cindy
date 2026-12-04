import { randomUUID } from 'node:crypto';
import type { createProtectedMemoryWorkerService } from './protectedMemoryWorkerService.js';

type Worker = ReturnType<typeof createProtectedMemoryWorkerService>;

/** Archive revisions and source contents come from the same worker snapshot. */
export function createProtectedMemoryReviewService(worker: Worker) {
  return {
    async status(botId: string) {
      try { return await worker.status(botId); }
      catch (error) {
        const marker = await worker.markerStatus(botId);
        if (marker.state !== 'migrating') throw error;
        if (marker.restart) return { state: 'pending' as const, revision: marker.restart.expectedRevision,
          manifest: marker.restart.expectedManifest, needsRestart: true, ledgers: [], conflicts: [] };
        return { ...await worker.stagedStatus(botId), needsRestart: true };
      }
    },
    stage: worker.stage,
    stagingArchives: worker.stagingArchives,
    discardStagingArchive: worker.discardStagingArchive,
    confirm: worker.confirm,
    restartReview: worker.restartReview,
    reviewLedger: worker.reviewLedger,
    resolveConflict: worker.resolveConflict,
    async archived(botId: string) {
      const binding = await worker.bind(botId);
      const snapshot = await binding.userArchived();
      return { revision: snapshot.revision, entries: snapshot.entries.map(({ record, target, reason }) => ({
        filename: record.filename, title: record.frontmatter.title, body: record.body, target, reason,
      })) };
    },
    async restoreArchive(botId: string, filename: string, expectedRevision: number) {
      const binding = await worker.bind(botId);
      await binding.userRestoreArchive(filename, expectedRevision, randomUUID());
    },
  };
}
