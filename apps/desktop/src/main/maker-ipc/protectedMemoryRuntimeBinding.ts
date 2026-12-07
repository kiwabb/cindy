import type { FactAnalysisPort, FactRoute, SearchOptions } from '@cindy/maker-core';
import type { createProtectedMemoryWorkerService } from './protectedMemoryWorkerService.js';
import { createProtectedFactMemoryQueue } from './protectedFactMemoryQueue.js';

type Worker = ReturnType<typeof createProtectedMemoryWorkerService>;

/** One captured owner/client/canonical selection for both recall and real-time facts. */
export async function createProtectedMemoryRuntimeBinding(input: { botId: string; worker: Worker; route: FactRoute;
  privateSelectionGeneration?: string; analysis: FactAnalysisPort; assertCurrent(): void; onCommitted(): void; reportFailure(): void }) {
  input.assertCurrent();
  const bound = await input.worker.bind(input.botId, input.privateSelectionGeneration);
  const selection = await bound.selection();
  input.assertCurrent();
  if (!selection.active) throw Error('COMPANION_PRIVATE_SELECTION_REQUIRED');
  let disposed = false;
  const current = () => { if (disposed) throw Error('COMPANION_MEMORY_BINDING_STALE'); input.assertCurrent(); };
  const queue = createProtectedFactMemoryQueue({ worker: bound, selectionGeneration: selection.generation,
    route: input.route, analysis: input.analysis, assertCurrent: current, onCommitted: input.onCommitted, reportFailure: input.reportFailure });
  return {
    memory: {
      async read(filename: string) { current(); const result = await bound.read(selection.generation, filename); current(); return result; },
      async search(query: string, options?: SearchOptions) { current(); const result = await bound.search(selection.generation, query, options); current(); return result; },
    },
    queue,
    generation: selection.generation,
    /** Acknowledgement is required; a failed worker call must not be reported as a successful revocation. */
    async revoke() { current(); const result = await input.worker.revokeSelection(input.botId, selection.generation); current(); return result; },
    dispose() { if (!disposed) { disposed = true; queue.dispose(); } },
  };
}
