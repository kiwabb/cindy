import { validateFactSelection, type FactAnalysisPort, type FactRoute, type FactSource, type FactTurnToken } from '@cindy/maker-core';
import type { createProtectedMemoryWorkerService } from './protectedMemoryWorkerService.js';

type BoundWorker = Awaited<ReturnType<ReturnType<typeof createProtectedMemoryWorkerService>['bind']>>;
type Prepared = { token: string; generation: number };

/** Bridges synchronous send reservations to the authority worker without reading a transcript. */
export function createProtectedFactMemoryQueue(input: { worker: Pick<BoundWorker, 'factPrepare' | 'factFinish' | 'factClaim' | 'factComplete' | 'factFail'>; selectionGeneration: string; route: FactRoute;
  analysis: FactAnalysisPort; assertCurrent(): void; onCommitted(): void; reportFailure(): void }) {
  const abort = new AbortController();
  const pending = new Map<FactTurnToken, Promise<Prepared | null>>();
  let finishes: Promise<void> = Promise.resolve();
  let finishVersion = 0;
  let draining: Promise<void> | undefined;
  const current = () => { abort.signal.throwIfAborted(); input.assertCurrent(); validateFactSelection(input.route, input.analysis.route); };
  const report = () => { if (!abort.signal.aborted) input.reportFailure(); };
  async function process() {
    for (;;) {
      const version = finishVersion;
      await finishes;
      current();
      const job = await input.worker.factClaim(input.selectionGeneration, input.route);
      if (!job) { if (version !== finishVersion) continue; return; }
      try {
        current();
        const result = await input.analysis.analyze({ route: job.route, userText: job.userText,
          assistantReply: job.assistantReply, facts: job.facts, signal: abort.signal });
        current();
        validateFactSelection(input.route, result.route);
        await input.worker.factComplete(input.selectionGeneration, { jobId: job.jobId, revision: job.revision, route: result.route, changes: result.changes });
        current(); input.onCommitted();
      } catch (error) {
        try { await input.worker.factFail(input.selectionGeneration, job.jobId, 'review'); } catch { report(); }
        throw error;
      }
    }
  }
  return {
    prepare(source: FactSource): FactTurnToken {
      current();
      const token = Object.freeze({ generation: source.generation });
      // Attach rejection handling immediately; the product turn can finish after the RPC fails.
      pending.set(token, input.worker.factPrepare(input.selectionGeneration, source, input.route).catch(() => { report(); return null; }));
      return token;
    },
    finish(token: FactTurnToken, outcome: 'completed' | 'failed' | 'cancelled', generation: number, assistantReply?: string): void {
      current();
      const prepared = pending.get(token);
      if (!prepared || generation !== token.generation) throw Error('FACT_TURN_STALE');
      pending.delete(token);
      finishVersion++;
      const task = prepared.then(async value => {
        if (!value) return;
        current();
        await input.worker.factFinish(input.selectionGeneration, { ...value, outcome, assistantReply });
      });
      // Retain all finish ordering while preventing unhandled asynchronous rejections.
      finishes = Promise.all([finishes, task]).then(() => undefined).catch(() => { report(); });
    },
    drain(): Promise<void> {
      if (!draining) draining = process().finally(() => { draining = undefined; });
      return draining;
    },
    dispose(): void {
      abort.abort();
      for (const promise of pending.values()) void promise.then(value => {
        if (value) return input.worker.factFinish(input.selectionGeneration, { ...value, outcome: 'cancelled' });
      }).catch(() => {});
      pending.clear();
    },
  };
}
