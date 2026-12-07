import { randomUUID } from 'node:crypto';
import type { createProtectedMemoryWorkerService } from '../maker-ipc/protectedMemoryWorkerService.js';
import { nightlyLocalDay } from './nightlyMemoryAuthorization.js';
import { buildNightlyMemoryBatch, nightlyMemoryPrompt } from './nightlyMemoryPlanner.js';
import { requestNightlyMemoryText } from './nightlyMemoryTransport.js';

type Worker = ReturnType<typeof createProtectedMemoryWorkerService>;

/** One bounded run. Durable reservations, not the process timer, enforce the call budget. */
export async function runNightlyMemory(input: { botId: string; worker: Worker; signal: AbortSignal; expectedRevision: string;
  assertSelectedModel(model: string): Promise<void>; assertScheduleCurrent(): void; now?: () => number; independentAuthorization?: boolean }): Promise<void> {
  const now = input.now ?? Date.now;
  input.signal.throwIfAborted();
  input.assertScheduleCurrent();
  const run = input.independentAuthorization
    ? await input.worker.bind(input.botId, undefined, input.expectedRevision)
    : await input.worker.bind(input.botId);
  let selection = input.independentAuthorization ? undefined : await run.selection();
  let selectionGeneration = input.expectedRevision;
  input.assertScheduleCurrent();
  const status = await run.nightlyStatus();
  if (!status.enabled || !status.configuration || status.completed || status.revision !== input.expectedRevision) return;
  if (selection) {
    if (!selection.active || selection.binding?.ownerEpoch !== run.ownerEpoch
      || selection.binding.clientEpoch !== run.clientEpoch || selection.binding.canonicalSessionId !== run.canonicalSessionId) {
      selection = await input.worker.setSelection(input.botId, selection.generation, true);
      input.assertScheduleCurrent();
    }
    selectionGeneration = selection.generation;
  }
  const configuration = status.configuration;
  for (let index = 0; index < configuration.dailyCalls; index++) {
    input.signal.throwIfAborted();
    const page = await run.scanPage(selectionGeneration, 32768);
    input.assertScheduleCurrent();
    if (!page.records.length) return;
    const prompt = nightlyMemoryPrompt(page);
    if (prompt.length > 131072) throw Error('NIGHTLY_PROMPT_INVALID');
    await input.assertSelectedModel(configuration.model);
    input.assertScheduleCurrent();
    const ticket = await run.nightlyReserve(selectionGeneration, `${nightlyLocalDay(now(), configuration.timezone)}:${randomUUID()}`);
    if (ticket.generation !== status.revision || ticket.model !== configuration.model) throw Error('NIGHTLY_AUTHORIZATION_CHANGED');
    const text = await requestNightlyMemoryText({ ticket, prompt, signal: input.signal,
      claim: async claimed => { await run.nightlyClaim(selectionGeneration, claimed); },
      assertCurrent: async current => { await run.nightlyVerify(selectionGeneration, current); },
      assertSelectedModel: input.assertSelectedModel });
    const batch = buildNightlyMemoryBatch({ page, ticket, text, ageArchiveEnabled: configuration.ageArchiveEnabled, now: now() });
    input.signal.throwIfAborted();
    await run.commit(selectionGeneration, batch);
    if (page.nextCursor === null) return;
  }
}
