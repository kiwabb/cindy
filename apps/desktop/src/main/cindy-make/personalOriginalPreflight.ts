import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { resolveBetterSqliteModuleEntry, resolveBetterSqliteNativeBinding } from '../localDb/betterSqliteFactory.js';

const PREFLIGHT_TIMEOUT_MS = 30_000;

/** Read-only owner compatibility runs in an independently terminable worker, never Electron Main. */
export function assertOriginalCanReadOwnerDatabases(
  profile: string,
  originalDrizzle: string,
  workerScriptPath = path.join(__dirname, 'personalOriginalPreflightWorker.js'),
): Promise<void> {
  const betterSqliteModulePath = resolveBetterSqliteModuleEntry();
  if (!betterSqliteModulePath) return Promise.reject(new Error('Original database preflight unavailable'));
  const nativeBinding = resolveBetterSqliteNativeBinding();
  const worker = new Worker(workerScriptPath, {
    workerData: { profile, originalDrizzle, betterSqliteModulePath, ...(nativeBinding ? { nativeBinding } : {}) },
  });
  return new Promise<void>((resolve, reject) => {
    let result = false;
    let finished = false;
    const finish = (error?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve();
    };
    const timer = setTimeout(() => {
      void worker.terminate();
      finish(new Error('Original database preflight timed out'));
    }, PREFLIGHT_TIMEOUT_MS);
    timer.unref();
    worker.on('message', (message: unknown) => {
      result = !!message && typeof message === 'object' && 'ok' in message && message.ok === true;
    });
    worker.once('error', () => finish(new Error('Original database preflight unavailable')));
    worker.once('exit', code => finish(code === 0 && result ? undefined : new Error('Original database preflight incompatible')));
  });
}
