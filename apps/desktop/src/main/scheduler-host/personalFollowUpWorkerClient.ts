import { realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

export interface PersonalFollowUpWorker {
  call(method: string, args: unknown[]): Promise<unknown>;
  isUnavailable(): boolean;
  whenTerminated(): Promise<void>;
  close(): Promise<void>;
}

/** Open failed before spawning or after the worker was confirmed terminated. */
export class PersonalFollowUpWorkerOpenAborted extends Error {
  constructor(cause: unknown) {
    super(`Private follow-up worker open aborted: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'PersonalFollowUpWorkerOpenAborted';
  }
}

/** A sent request may have committed before the worker disappeared. Never retry it blindly. */
export class PersonalFollowUpWorkerOutcomeUnknown extends Error {
  readonly code = 'PERSONAL_FOLLOW_UP_OUTCOME_UNKNOWN';
  constructor(cause: Error) {
    super('Private follow-up worker exited before acknowledging an operation', { cause });
    this.name = 'PersonalFollowUpWorkerOutcomeUnknown';
  }
}

/** The host supplies the already-authorized owner, never a renderer-supplied path. */
export async function openPersonalFollowUpWorker(options: {
  ownerRoot: string;
  ownerId: string;
  sharedDbPath: string;
  originalDrizzleDir: string;
  assertCurrent(): void;
}): Promise<PersonalFollowUpWorker> {
  let worker: Worker;
  try {
    options.assertCurrent();
    if (!path.isAbsolute(options.ownerRoot) || !options.ownerId || !path.isAbsolute(options.sharedDbPath) ||
        !path.isAbsolute(options.originalDrizzleDir)) throw new Error('Invalid private follow-up owner');
    const ownerRoot = await realpath(options.ownerRoot);
    const sharedDbPath = await realpath(options.sharedDbPath);
    const originalDrizzleDir = await realpath(options.originalDrizzleDir);
    options.assertCurrent();
    const sqliteModulePath = createRequire(typeof __filename === 'string' ? __filename : import.meta.url).resolve('better-sqlite3');
    worker = new Worker(path.join(__dirname, 'personalFollowUpWorker.js'), {
      workerData: { ownerRoot, ownerId: options.ownerId, sqliteModulePath, sharedDbPath, originalDrizzleDir },
    });
  } catch (error) {
    throw new PersonalFollowUpWorkerOpenAborted(error);
  }
  let sequence = 0;
  let closed = false;
  let closing: Promise<void> | undefined;
  const { promise: ready, resolve: startupResolve, reject: startupReject } = Promise.withResolvers<void>();
  const { promise: exited, resolve: exitResolve } = Promise.withResolvers<void>();
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const fail = (error: Error) => {
    closed = true;
    startupReject(error);
    for (const request of pending.values()) request.reject(new PersonalFollowUpWorkerOutcomeUnknown(error));
    pending.clear();
  };
  worker.on('error', fail);
  worker.on('exit', code => {
    fail(new Error(`Private follow-up worker exited (${code})`));
    exitResolve();
  });
  worker.on('message', (message: { type?: string; id?: number; result?: unknown; error?: string; code?: string }) => {
    if (message.type === 'ready') { startupResolve(); return; }
    if (message.type === 'error') { fail(new Error(message.error ?? 'Private follow-up worker failed')); return; }
    if (message.id === undefined) return;
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error !== undefined) request.reject(Object.assign(new Error(message.error), message.code ? { code: message.code } : {}));
    else request.resolve(message.result);
  });
  try {
    await ready;
  } catch (error) {
    try { await worker.terminate(); } catch (terminationError) {
      throw new AggregateError([error, terminationError], 'Private follow-up worker termination failed');
    }
    throw new PersonalFollowUpWorkerOpenAborted(error);
  }
  try {
    options.assertCurrent();
  } catch (error) {
    try { await worker.terminate(); } catch (terminationError) {
      throw new AggregateError([error, terminationError], 'Private follow-up worker termination failed');
    }
    throw new PersonalFollowUpWorkerOpenAborted(error);
  }
  function send(method: string, args: unknown[]): Promise<unknown> {
    if (closed) return Promise.reject(new Error('Private follow-up worker is closed'));
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    try { worker.postMessage({ id, method, args }); } catch (error) {
      pending.delete(id);
      reject(error);
    }
    return promise;
  }
  return {
    isUnavailable() { return closed || !!closing; },
    whenTerminated() { return exited; },
    async call(method, args) {
      options.assertCurrent();
      if (closing) throw new Error('Private follow-up worker is closing');
      if (method === 'close') throw new Error('Use close to stop the private worker');
      const result = await send(method, args);
      options.assertCurrent();
      return result;
    },
    close() {
      if (!closing) {
        closing = (async () => {
          if (closed) { await exited; return; }
          try { await send('close', []); } finally {
            closed = true;
            await worker.terminate();
          }
        })();
      }
      return closing;
    },
  };
}
