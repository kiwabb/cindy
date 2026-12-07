import { lstat, mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { withSecurityBoundaryLock } from '../device-link/crossProcessLock.js';

/** Process-owned lease; the strict lock only reclaims an owner proven to have exited. */
export function createPersonalFollowUpLease(
  ownerRoot: string, onState?: (state: 'owned' | 'busy' | 'unavailable') => void,
) {
  let held = false;
  let closed = false;
  let acquiring: Promise<boolean> | undefined;
  let lockTask: Promise<void> | undefined;
  const release = Promise.withResolvers<void>();
  let lastState: 'owned' | 'busy' | 'unavailable' | undefined;
  const notify = (state: 'owned' | 'busy' | 'unavailable') => {
    if (state === lastState) return;
    lastState = state;
    onState?.(state);
  };
  const lease = {
    isHeld(): boolean { return held && !closed; },
    requestAcquire(): void {
      if (!closed && !held && !acquiring) void lease.tryAcquire().catch(() => {});
    },
    async tryAcquire(): Promise<boolean> {
      if (closed) throw new Error('Personal follow-up lease is closed');
      if (held) return true;
      if (acquiring) return acquiring;
      const attempt = (async () => {
        const root = await realpath(ownerRoot);
        const directory = join(root, 'personal-follow-ups');
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const stat = await lstat(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(directory) !== directory) {
          throw new Error('Invalid personal follow-up lease directory');
        }
        const acquired = Promise.withResolvers<boolean>();
        const task = withSecurityBoundaryLock(join(directory, 'owner-lease.lock'),
          { label: 'personal companion follow-up', waitMs: 0 }, async status => {
            if (!status.held && status.reason === 'unavailable') {
              notify('unavailable');
              acquired.reject(new Error('Personal follow-up lease is unavailable'));
              return;
            }
            notify(status.held ? 'owned' : 'busy');
            held = status.held && !closed;
            acquired.resolve(held);
            if (held) await release.promise;
          });
        lockTask = task;
        void task.catch(acquired.reject);
        const result = await acquired.promise;
        if (!result) await task;
        return result;
      })();
      acquiring = attempt;
      try { return await attempt; } catch (error) { notify('unavailable'); throw error; }
      finally { if (acquiring === attempt) acquiring = undefined; }
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      release.resolve();
      if (acquiring) await acquiring;
      if (lockTask) await lockTask;
      held = false;
    },
  };
  return lease;
}
