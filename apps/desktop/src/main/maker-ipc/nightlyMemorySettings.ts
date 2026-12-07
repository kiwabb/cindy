import type { NightlyMemoryConfiguration, NightlyMemoryStatus } from '../../shared/protectedMemory.js';
import type { createProtectedMemoryWorkerService } from './protectedMemoryWorkerService.js';

type Worker = ReturnType<typeof createProtectedMemoryWorkerService>;
type Model = NightlyMemoryStatus['models'][number];

/** Catalog lookup is local-only and must never discover, create or substitute a route. */
export function createNightlyMemorySettings(worker: Worker, listModels: () => Promise<Model[]>, independentAuthorization: () => boolean = () => false) {
  async function get(botId: string): Promise<NightlyMemoryStatus> {
    // Read authority first so a provider outage cannot conceal whether revocation is needed.
    const status = await worker.nightlyStatus(botId);
    let models: Model[];
    try { models = await listModels(); } catch { models = []; }
    let ready = false;
    try {
      const review = await worker.status(botId);
      ready = review.state === 'ready' && review.conflicts.length === 0;
    } catch {
      // A missing canonical task or blocked review must not hide the independent revoke control.
    }
    return { ...status, models, available: ready && models.length > 0 };
  }
  return {
    get,
    async set(botId: string, revision: string, configuration: NightlyMemoryConfiguration | null): Promise<NightlyMemoryStatus> {
      if (configuration === null) {
        const status = await worker.nightlyRevoke(botId, revision);
        return { ...status, available: false, models: [] };
      }
      const models = await listModels();
      if (!models.some(model => model.id === configuration.model)) throw Error('NIGHTLY_MODEL_UNAVAILABLE');
      if (independentAuthorization()) {
        const status = await worker.nightlySet(botId, revision, revision, configuration, undefined, true);
        return { ...status, available: true, models };
      }
      const binding = await worker.bind(botId);
      let selection = await binding.selection();
      if (!selection.active || selection.binding?.ownerEpoch !== binding.ownerEpoch
        || selection.binding.clientEpoch !== binding.clientEpoch || selection.binding.canonicalSessionId !== binding.canonicalSessionId)
        selection = await worker.setSelection(botId, selection.generation, true);
      const status = await worker.nightlySet(botId, selection.generation, revision, configuration);
      return { ...status, available: true, models };
    },
  };
}
