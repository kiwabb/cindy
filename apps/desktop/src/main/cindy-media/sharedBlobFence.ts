import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';

export const SHARED_BLOB_PROTOCOL = 1;

export type SharedBlobSkipReason = 'busy' | 'unavailable' | 'cancelled' | 'stale' | 'protected' | 'inventory-unknown' | 'protocol-unknown' | 'disabled' | 'budget';
export type SharedBlobResult<T> = { status: 'completed'; value: T } | { status: 'skipped'; reason: SharedBlobSkipReason };
export type SharedBlobProtectionProbe = (hash: string) => Promise<boolean | undefined>;

export interface SharedBlobInventoryLease {
  readonly protocolVersion: number | undefined;
  readonly owners: readonly SharedBlobProtectionProbe[];
}

/**
 * The host supplies a complete, stable inventory lease (including inactive owners).
 * Each probe must cover durable refs, host-held live pins and per-owner grace
 * periods, or return undefined. The lease provider passes undefined if unavailable.
 * A missing inventory, unrecognized writer version or unreadable owner cannot authorize deletion.
 * No production inventory/registration is supplied here.
 */
export interface SharedBlobPorts {
  warehouseRoot: string;
  waitMs?: number;
  withInventoryLease<T>(run: (lease: SharedBlobInventoryLease | undefined) => Promise<T>): Promise<T>;
}

export interface SharedBlobOperation {
  isCurrent(): boolean;
  signal?: AbortSignal;
}

/** Every writer and collector touching shared bytes must use the same canonical warehouse and hash. */
export function createSharedBlobFence(ports: SharedBlobPorts) {
  const skipped = (reason: SharedBlobSkipReason): SharedBlobResult<never> => ({ status: 'skipped', reason });
  const invalid = ({ isCurrent, signal }: SharedBlobOperation): SharedBlobSkipReason | undefined =>
    signal?.aborted ? 'cancelled' : isCurrent() ? undefined : 'stale';

  async function underLock<T>(hash: string, operation: SharedBlobOperation, run: () => Promise<SharedBlobResult<T>>): Promise<SharedBlobResult<T>> {
    if (!/^[0-9a-f]{64}$/.test(hash)) return skipped('unavailable');
    const before = invalid(operation);
    if (before) return skipped(before);
    let root: string;
    try { root = await realpath(ports.warehouseRoot); }
    catch { return skipped('unavailable'); }
    const key = createHash('sha256').update(root).update('\0').update(hash).digest('hex');
    const lockPath = path.join(path.dirname(root), '.shared-ref-' + key + '.lock');
    let entered = false;
    try {
      return await withCrossProcessLock(lockPath, { label: 'shared-media-ref', waitMs: ports.waitMs }, async lock => {
        if (!lock.held) return skipped(lock.reason);
        const reason = invalid(operation);
        if (reason) return skipped(reason);
        entered = true;
        return run();
      }, operation.signal);
    } catch (err) {
      if (!entered && operation.signal?.aborted) return skipped('cancelled');
      throw err;
    }
  }

  return {
    /** Include byte arrival/verification and first reference in this callback, or remove refs here. */
    mutate<T>(hash: string, operation: SharedBlobOperation, write: () => Promise<T>): Promise<SharedBlobResult<T>> {
      return underLock(hash, operation, async () => ({ status: 'completed', value: await write() }));
    },
    /**
     * Hold both the fingerprint lock and inventory lease through the native conditional delete.
     * Acquire any inventory locks after the fingerprint lock. The final callback is the commit
     * boundary. It still enforces the native age, active pins and ledger conditions.
     */
    collect<T>(hash: string, operation: SharedBlobOperation, remove: () => Promise<T>): Promise<SharedBlobResult<T>> {
      return underLock(hash, operation, () => ports.withInventoryLease(async lease => {
        if (!lease?.owners.length) return skipped('inventory-unknown');
        if (lease.protocolVersion !== SHARED_BLOB_PROTOCOL) return skipped('protocol-unknown');
        for (const probe of lease.owners) {
          const reason = invalid(operation);
          if (reason) return skipped(reason);
          let protectedByOwner: boolean | undefined;
          try { protectedByOwner = await probe(hash); }
          catch { return skipped('inventory-unknown'); }
          const afterProbe = invalid(operation);
          if (afterProbe) return skipped(afterProbe);
          if (protectedByOwner !== false) return skipped(protectedByOwner === true ? 'protected' : 'inventory-unknown');
        }
        const reason = invalid(operation);
        return reason ? skipped(reason) : { status: 'completed', value: await remove() };
      }));
    },
  };
}
