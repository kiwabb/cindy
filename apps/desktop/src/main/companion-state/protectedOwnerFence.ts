import { isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';

/** Old clients remain unsafe until their worker termination has been acknowledged. */
export function createProtectedOwnerFence(input: {
  current(): { client: DbClient } | null;
  pending(): boolean;
  subscribe(callback: () => void): () => void;
}) {
  const unresolved = new Set<DbClient>();
  const used = new WeakSet<DbClient>();
  const unsubscribe = input.subscribe(() => { const old = input.current()?.client; if (old && used.has(old)) unresolved.add(old); });
  return {
    acknowledge(client: DbClient) { unresolved.delete(client); },
    requiresAcknowledgement() { return unresolved.size > 0; },
    assertCurrent() {
      const current = input.current()?.client;
      if (input.pending() || !current?.disposeProtectedFence || unresolved.size) throw Error('PROTECTED_OWNER_FENCE_UNAVAILABLE');
      used.add(current);
    },
    dispose: unsubscribe,
  };
}
/** Wait for the exact old worker; a failed or unknown result never authorizes a new owner. */
export async function awaitProtectedOwnerClose(input: {
  needsAck(): boolean;
  current(): DbClient | null;
  closeStrict(): Promise<void>;
  closeOrdinary(): Promise<void>;
  acknowledge(client: DbClient): void;
  wait(close: Promise<void>): Promise<void>;
}): Promise<void> {
  if (!input.needsAck()) return input.closeOrdinary();
  const client = input.current();
  const closed = input.closeStrict();
  if (client) void closed.then(() => input.acknowledge(client), () => {});
  try {
    await input.wait(closed);
  } catch {
    throw new Error('PROTECTED_MEMORY_OWNER_CLOSE_UNCONFIRMED');
  }
  if (input.needsAck()) throw new Error('PROTECTED_MEMORY_OWNER_CLOSE_UNCONFIRMED');
  await input.closeOrdinary();
}


const fence = createProtectedOwnerFence({ current: getCurrentDbClientSnapshot, pending: isAppSessionBoundaryPending, subscribe: onAppSessionInvalidated });
export const assertProtectedOwnerFence = fence.assertCurrent;
export const protectedOwnerNeedsAcknowledgement = fence.requiresAcknowledgement;
export const acknowledgeProtectedOwnerClosed = fence.acknowledge;
