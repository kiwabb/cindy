import {
  createSharedBlobFence,
  type SharedBlobPorts,
  type SharedBlobResult,
  type SharedBlobSkipReason,
} from './sharedBlobFence.js';

export interface SharedBlobOwner<Db> {
  readonly db: Db;
  isCurrent(): boolean;
}

/** Count outcomes without retaining owner IDs, paths, hashes or raw DB errors. */
export interface SharedBlobBatchState {
  readonly capacity: 'unknown' | 'available' | 'at-limit';
  readonly retained: Partial<Record<SharedBlobSkipReason, number>>;
}

export function createSharedBlobLifecycle<Db>(ports: SharedBlobPorts & {
  captureOwner(): SharedBlobOwner<Db> | undefined;
  /** Absence of a production lease provider must never activate deletion. */
  deletionEnabled?: boolean;
}) {
  const fence = createSharedBlobFence(ports);
  return {
    begin(options: { signal?: AbortSignal; maxCandidates: number; capacity?: { used: number; limit: number } }) {
      const owner = ports.captureOwner();
      const operation = { signal: options.signal, isCurrent: () => owner?.isCurrent() === true };
      const { capacity } = options;
      const retained: SharedBlobBatchState['retained'] = {};
      let remaining = Number.isSafeInteger(options.maxCandidates) ? Math.max(0, options.maxCandidates) : 0;
      return {
        state(): SharedBlobBatchState {
          return {
            capacity: !capacity || !Number.isSafeInteger(capacity.used) || capacity.used < 0 ||
              !Number.isSafeInteger(capacity.limit) || capacity.limit <= 0
              ? 'unknown' : capacity.used >= capacity.limit ? 'at-limit' : 'available',
            retained: { ...retained },
          };
        },
        async collect<T>(hash: string, remove: (db: Db, assertCurrent: () => void) => Promise<T>): Promise<SharedBlobResult<T>> {
          function keep(reason: SharedBlobSkipReason): SharedBlobResult<never> {
            retained[reason] = (retained[reason] ?? 0) + 1;
            return { status: 'skipped', reason };
          }
          if (ports.deletionEnabled !== true) return keep('disabled');
          if (!owner) return keep('stale');
          if (remaining <= 0) return keep('budget');
          remaining--;
          const result = await fence.collect(hash, operation, () => remove(owner.db, () => {
            operation.signal?.throwIfAborted();
            if (!operation.isCurrent()) throw new Error('SHARED_BLOB_OWNER_CHANGED');
          }));
          return result.status === 'skipped' ? keep(result.reason) : result;
        },
        mutate<T>(hash: string, write: (db: Db) => Promise<T>): Promise<SharedBlobResult<T>> {
          if (!owner) return Promise.resolve({ status: 'skipped', reason: 'stale' });
          return fence.mutate(hash, operation, () => write(owner.db));
        },
      };
    },
  };
}
