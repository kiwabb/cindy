import { AsyncLocalStorage } from 'node:async_hooks';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { parseBotMemoryScopeKey } from '@cindy/maker-core';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { isPersonalSharedSchema155 } from '../cindy-make/personalSharedSchema.js';
import { isCindyPersonalRuntime } from '../cindy-make/versionRuntimeIdentity.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { protectedMemoryWorker } from '../maker-ipc/protectedMemoryWorker.desktop.js';
import { withOwnerBotMemoryLock } from './personalMemoryLock.js';

interface HeldLock { active: boolean; pending: Set<Promise<unknown>>; assertCurrent(): void }
const heldLocks = new AsyncLocalStorage<Map<string, HeldLock>>();
const inFlight = new Set<Promise<unknown>>();
const inFlightByBot = new Map<string, Set<Promise<unknown>>>();
const localQueues = new Map<string, Promise<void>>();
const processLifecycles = new Set<{ alive(): boolean; close(): Promise<void> }>();
export function registerMemoryGateProcess(lifecycle: { alive(): boolean; close(): Promise<void> }): () => void {
  processLifecycles.add(lifecycle);
  return () => processLifecycles.delete(lifecycle);
}

async function needsPersonalMemoryLock(): Promise<boolean> {
  if (!isCindyPersonalRuntime()) return false;
  if (isPersonalSharedSchema155()) return true;
  try {
    await fs.lstat(path.join(ownerScopedUserDataPath(), 'personal-marker', 'markers.db'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
export function hasMemoryCloudGateInFlight(): boolean {
  return inFlight.size !== 0 || [...processLifecycles].some(lifecycle => lifecycle.alive());
}

/** Called after the session boundary is closed to new work, before retiring its database. */
export async function drainMemoryCloudGate(): Promise<void> {
  while (inFlight.size) await Promise.allSettled([...inFlight]);
  for (const lifecycle of processLifecycles) await lifecycle.close();
}

/** Wait for all admitted operations for this bot after its session stops admitting work. */
export async function drainMemoryBotGate(botId: string): Promise<void> {
  while (inFlightByBot.get(botId)?.size) await Promise.allSettled([...inFlightByBot.get(botId)!]);
}

/** Serializes cloud transfers and protected migration for the current owner and bot. */
export function withMemoryCloudGate<T>(botId: string, work: () => Promise<T>): Promise<T> {
  if (isAppSessionBoundaryPending()) return Promise.reject(new Error('COMPANION_OWNER_CHANGED'));
  const task = runMemoryCloudGate(botId, work);
  inFlight.add(task);
  let botTasks = inFlightByBot.get(botId);
  if (!botTasks) { botTasks = new Set(); inFlightByBot.set(botId, botTasks); }
  botTasks.add(task);
  void task.finally(() => {
    inFlight.delete(task);
    botTasks!.delete(task);
    if (!botTasks!.size && inFlightByBot.get(botId) === botTasks) inFlightByBot.delete(botId);
  }).catch(() => {});
  return task;
}

async function runMemoryCloudGate<T>(botId: string, work: () => Promise<T>): Promise<T> {
  const inherited = heldLocks.getStore()?.get(botId);
  if (inherited) {
    if (!inherited.active) throw new Error('COMPANION_MEMORY_LOCK_EXPIRED');
    inherited.assertCurrent();
    const task = Promise.resolve().then(work);
    inherited.pending.add(task);
    void task.finally(() => inherited.pending.delete(task)).catch(() => {});
    return task;
  }
  const strict = await needsPersonalMemoryLock();
  if (!strict) {
    const previous = localQueues.get(botId);
    const { promise, resolve } = Promise.withResolvers<void>();
    localQueues.set(botId, promise);
    await previous;
    const token: HeldLock = { active: true, pending: new Set(), assertCurrent: () => {
      if (isAppSessionBoundaryPending()) throw new Error('COMPANION_OWNER_CHANGED');
    } };
    const context = new Map(heldLocks.getStore());
    context.set(botId, token);
    try {
      token.assertCurrent();
      return await heldLocks.run(context, work);
    } finally {
      while (token.pending.size) await Promise.allSettled([...token.pending]);
      token.active = false;
      resolve();
      if (localQueues.get(botId) === promise) localQueues.delete(botId);
    }
  }
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(botId)) throw new Error('COMPANION_PRIVATE_STORE_REQUIRED');
  const owner = getActiveAppSession().dataOwnerId;
  const epoch = activeOwnerScopeKey();
  const root = ownerScopedUserDataPath();
  const snapshot = getCurrentDbClientSnapshot();
  const shared155 = isPersonalSharedSchema155();
  if (!owner || !snapshot || snapshot.userId !== owner) throw new Error('COMPANION_OWNER_UNAVAILABLE');
  const assertCurrent = () => {
    const live = getCurrentDbClientSnapshot();
    if ((shared155 && !isPersonalSharedSchema155()) || isAppSessionBoundaryPending() || getActiveAppSession().dataOwnerId !== owner ||
        activeOwnerScopeKey() !== epoch || ownerScopedUserDataPath() !== root || !live || live.userId !== owner ||
        live.client !== snapshot.client || live.clientEpoch !== snapshot.clientEpoch) throw new Error('COMPANION_OWNER_CHANGED');
  };
  assertCurrent();
  return withOwnerBotMemoryLock(root, botId, assertCurrent, async () => {
    // Nested calls are one operation's borrowed lease, not independent stage/legacy roots.
    const token: HeldLock = { active: true, pending: new Set(), assertCurrent };
    const context = new Map(heldLocks.getStore());
    context.set(botId, token);
    try {
      return await heldLocks.run(context, async () => {
        const result = await work();
        while (token.pending.size) await Promise.allSettled([...token.pending]);
        assertCurrent();
        return result;
      });
    } finally {
      while (token.pending.size) await Promise.allSettled([...token.pending]);
      token.active = false;
    }
  });
}


/** Guard each legacy store operation, not just the earlier store resolution. */
export async function withLegacyMemoryAccess<T>(scopeKey: string, work: () => Promise<T>): Promise<T> {
  if (isAppSessionBoundaryPending()) throw new Error('COMPANION_OWNER_CHANGED');
  const botId = parseBotMemoryScopeKey(scopeKey);
  if (!botId || !await needsPersonalMemoryLock()) return work();
  return withMemoryCloudGate(botId, async () => {
    if ((await protectedMemoryWorker.markerStatus(botId)).marked) throw new Error('COMPANION_PROTECTED_LEGACY_PATH_BLOCKED');
    return work();
  });
}
