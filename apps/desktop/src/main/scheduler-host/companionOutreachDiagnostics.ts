import { createHash } from 'node:crypto';

const REASONS = [
  'paused', 'no-enabled-mode', 'not-home', 'quiet-hours', 'already-running',
  'stale-scope', 'profile-unavailable', 'route-unavailable', 'not-selected',
  'context-unavailable', 'context-no-candidate', 'duplicate', 'busy', 'quota',
  'expired', 'cancelled', 'generation-failed', 'publication-failed', 'delivered',
  'unknown-failure', 'disabled', 'no-fresh-event', 'daily-limit', 'minimum-spacing',
  'no-local-chat', 'temporary-route', 'no-model-route', 'context-source-attempted',
  'no-sharing-plan', 'empty-response', 'state-changed',
  'pi-source-unavailable', 'pi-writer-busy', 'pi-transcript-unverified', 'pi-recovery-pending',
] as const;

export type CompanionOutreachDiagnosticReason = (typeof REASONS)[number];

const validReasons: ReadonlySet<string> = new Set(REASONS);
const INTERVAL_MS = 30 * 60 * 1000;
const MAX_BOTS = 1024;


/** Local-only diagnostics. Neither the identifier nor the reason can contain caller-supplied text. */
export function createCompanionOutreachDiagnostics(
  emit: (bot: string, reason: CompanionOutreachDiagnosticReason) => void,
  now: () => number = Date.now,
) {
  const entries = new Map<string, { emittedAt: number; reason: CompanionOutreachDiagnosticReason }>();
  let stopped = false;

  return {
    record(botId: string, reason: CompanionOutreachDiagnosticReason): void {
      if (stopped) return;
      const safeReason = validReasons.has(reason) ? reason : 'unknown-failure';
      const bot = createHash('sha256').update(botId).digest('hex').slice(0, 16);
      const time = now();
      const previous = entries.get(bot);
      if (previous && previous.reason === safeReason && time - previous.emittedAt < INTERVAL_MS) return;

      // Insertion order bounds memory even if arbitrary bot IDs are supplied.
      entries.delete(bot);
      if (entries.size >= MAX_BOTS) entries.delete(entries.keys().next().value!);
      entries.set(bot, { emittedAt: time, reason: safeReason });
      emit(bot, safeReason);
    },
    stop(): void {
      stopped = true;
      entries.clear();
    },
  };
}
