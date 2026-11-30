import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { getBlobsRoot } from './blobStore.desktop.js';
import { createSharedBlobLifecycle } from './sharedBlobLifecycle.js';
import type { DeleteResult } from './recycler.js';

/** Only captures the current owner. The future inventory adapter must be separately authorized. */
export function captureSharedBlobOwner() {
  const snapshot = getCurrentDbClientSnapshot();
  const owner = getActiveAppSession();
  const epoch = activeOwnerScopeKey();
  const isCurrent = () => !!snapshot && owner.dataOwnerId === snapshot.userId &&
    !isAppSessionBoundaryPending() && activeOwnerScopeKey() === epoch &&
    getCurrentDbClientSnapshot() === snapshot;
  if (!snapshot || !isCurrent()) return;
  return { db: snapshot.client, isCurrent };
}

export function beginDesktopSharedBlobOperation(signal?: AbortSignal) {
  return createSharedBlobLifecycle({
    warehouseRoot: getBlobsRoot(),
    captureOwner: captureSharedBlobOwner,
    withInventoryLease: use => use(undefined),
  }).begin({ signal, maxCandidates: 0 });
}

/** Production removal is closed for both manual cleanup and background eviction. */
export function retainSharedMedia({ hashes }: { hashes: string[] }): Promise<DeleteResult> {
  return Promise.resolve({ deleted: 0, freedBytes: 0, skipped: hashes.length });
}
