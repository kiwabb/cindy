import { createLogger } from '../logger.js';

const log = createLogger('pi-companion-recovery');
type RecoveryResult = { status: 'committed' | 'abandoned' | 'blocked' };

/** Retain the input and turn fences until the durable journal reaches a terminal state. */
type RecoveryJob = {
  recover(): Promise<RecoveryResult>;
  release(result: Exclude<RecoveryResult['status'], 'blocked'>): Promise<void> | void;
  isCurrent?(): boolean;
  retire?(): Promise<void>;
};
const pending = new Map<string, RecoveryJob>();

export function retainPiCompanionRecovery(key: string, job: RecoveryJob): void {
  if (pending.has(key)) throw new Error('PI_ADOPTION_RECOVERY_ALREADY_RUNNING');
  pending.set(key, job);
  let delay = 1_000;
  let logged = false;
  const schedule = () => {
    const timer = setTimeout(() => { void run(); }, delay);
    timer.unref?.();
    delay = Math.min(delay * 2, 30_000);
  };
  const run = async () => {
    if (pending.get(key) !== job) return;
    try {
      if (job.isCurrent && !job.isCurrent()) {
        if (!job.retire) throw new Error('PI_ADOPTION_RECOVERY_OWNER_CHANGED');
        await job.retire();
        if (pending.get(key) === job) pending.delete(key);
        return;
      }
      const result = await job.recover();
      if (result.status !== 'blocked') {
        await job.release(result.status);
        if (pending.get(key) === job) pending.delete(key);
        return;
      }
    } catch {
      if (!logged) {
        log.warn('Pi companion recovery is waiting for a safe boundary');
        logged = true;
      }
    }
    schedule();
  };
  schedule();
}
