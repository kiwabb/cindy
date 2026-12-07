import path from 'node:path';
import { eq } from 'drizzle-orm';
import { buildBotMemoryScopeKey, validateFactSelection, type ConsolidateResult, type FactMemoryQueue, type FactRoute,
  type FactSource, type MakerMemoryStore, type MemoryRecord, type SearchHit, type WriteResult } from '@cindy/maker-core';
import { isPersonalSharedSchema155 } from '../cindy-make/personalSharedSchema.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { botProfiles } from '../localDb/schema.js';
import { attestIsolatedCompanionStore } from '../maker-ipc/privateCompanionStore.js';
import { createProtectedFactMemoryQueue } from '../maker-ipc/protectedFactMemoryQueue.js';
import { capturePersonalLegacyMemoryScope, executePersonalLegacyMemory } from './personalLegacyMemoryClient.desktop.js';
import type { PersonalLegacyFactClaim, PersonalLegacyMemoryOperation } from './personalLegacyMemoryProtocol.js';

async function resolveBot(botId: string) {
  const scope = capturePersonalLegacyMemoryScope();
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot || snapshot.clientEpoch !== scope.clientEpoch || snapshot.userId !== scope.ownerId) throw new Error('COMPANION_OWNER_CHANGED');
  const rows = await snapshot.client.drizzle.select({ status: botProfiles.status, canonicalSessionId: botProfiles.canonicalSessionId })
    .from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
  scope.assertCurrent();
  const row = rows[0];
  if (!row || row.status === 'deleting') throw new Error('COMPANION_CANONICAL_CHANGED');
  return { scope, canonicalSessionId: row.canonicalSessionId };
}

export async function executePersonalLegacyBotMemory<T>(botId: string, operation: PersonalLegacyMemoryOperation): Promise<T> {
  const { scope, canonicalSessionId } = await resolveBot(botId);
  return await executePersonalLegacyMemory(scope, botId, canonicalSessionId, operation) as T;
}

/** A store handle never accepts paths or owner identity from a renderer. */
export async function resolvePersonalLegacyStore(botId: string): Promise<MakerMemoryStore | null> {
  if (!isPersonalSharedSchema155()) return null;
  const { scope, canonicalSessionId } = await resolveBot(botId);
  const call = async <T>(operation: PersonalLegacyMemoryOperation): Promise<T> => {
    const result = await executePersonalLegacyMemory(scope, botId, canonicalSessionId, operation);
    return result as T;
  };
  const directory = path.join(scope.root, 'bots', botId, 'memories');
  const identity = attestIsolatedCompanionStore(Object.freeze({ scopeKey: buildBotMemoryScopeKey(botId),
    storageDir: directory, databasePath: path.join(directory, 'fts.db') }));
  const proofs = new WeakMap<object, string>();
  const remote = {
    getStorageIdentity: () => { scope.assertCurrent(); return identity; },
    init: () => call<void>({ op: 'init', args: [] }),
    list: () => call<MemoryRecord[]>({ op: 'list', args: [] }),
    read: (filename: string) => call<MemoryRecord>({ op: 'read', args: [filename] }),
    getIndex: () => call<string>({ op: 'getIndex', args: [] }),
    getIndexSize: () => call<number>({ op: 'getIndexSize', args: [] }),
    write: (...args: Parameters<MakerMemoryStore['write']>) => call<WriteResult>({ op: 'write', args }),
    update: (...args: Parameters<MakerMemoryStore['update']>) => call<MemoryRecord>({ op: 'update', args }),
    delete: (...args: Parameters<MakerMemoryStore['delete']>) => call<void>({ op: 'delete', args }),
    resetType: (...args: Parameters<MakerMemoryStore['resetType']>) => call<{ removedCount: number }>({ op: 'resetType', args }),
    search: (...args: Parameters<MakerMemoryStore['search']>) => call<SearchHit[]>({ op: 'search', args }),
    consolidate: (...args: Parameters<MakerMemoryStore['consolidate']>) => call<ConsolidateResult>({ op: 'consolidate', args }),
    resetAll: () => call<{ removedCount: number }>({ op: 'resetAll', args: [] }),
    async captureDerivation(filenames: string[]): Promise<object> {
      const token = await call<string>({ op: 'captureDerivation', filenames });
      const proof = Object.freeze({}); proofs.set(proof, token); return proof;
    },
    async writeDerivedMemory(proof: object, options: Parameters<MakerMemoryStore['writeDerivedMemory']>[1]): Promise<void> {
      const token = proofs.get(proof); proofs.delete(proof);
      if (!token) throw new Error('COMPANION_DERIVATION_INVALID');
      await call<void>({ op: 'writeDerivedMemory', proof: token, options });
    },
    async createFactMemory(options: Parameters<MakerMemoryStore['createFactMemory']>[0]): Promise<FactMemoryQueue> {
      if (!canonicalSessionId || options.scope.ownerId !== scope.ownerId || options.scope.botId !== botId)
        throw new Error('COMPANION_CANONICAL_CHANGED');
      validateFactSelection(options.selectedRoute, options.port.route);
      const current = () => { scope.assertCurrent(); options.assertCurrentScope(options.scope); };
      current();
      const previewRevision = options.selectionGeneration;
      if (!previewRevision) throw new Error('COMPANION_SELECTION_REQUIRED');
      const bound = await call<{ selectionGeneration: string }>({ op: 'factBind', previewRevision, route: options.selectedRoute });
      if (!bound.selectionGeneration) throw new Error('COMPANION_SELECTION_CHANGED');
      const selectionGeneration = bound.selectionGeneration;
      current();
      const worker = {
        factPrepare: (generation: string, source: FactSource, route: FactRoute) =>
          call<{ token: string; generation: number }>({ op: 'factPrepare', selectionGeneration: generation, source, route }),
        factFinish: (generation: string, input: { token: string; generation: number; outcome: 'completed' | 'failed' | 'cancelled'; assistantReply?: string }) =>
          call<null>({ op: 'factFinish', selectionGeneration: generation, ...input }),
        factClaim: (generation: string, route: FactRoute) =>
          call<PersonalLegacyFactClaim | null>({ op: 'factClaim', selectionGeneration: generation, route }),
        factComplete: (generation: string, input: { jobId: string; revision: number; route: FactRoute; changes: unknown }) =>
          call<null>({ op: 'factComplete', selectionGeneration: generation, ...input }),
        factFail: (generation: string, jobId: string, reason: 'conflict' | 'review') =>
          call<null>({ op: 'factFail', selectionGeneration: generation, jobId, reason }),
      };
      const queue = createProtectedFactMemoryQueue({ worker, selectionGeneration, route: options.selectedRoute, analysis: options.port,
        assertCurrent: current, onCommitted: () => options.onCommitted?.(), reportFailure: () => options.reportFailure?.() });
      let disposed = false;
      const facade = { ...queue, get isDisposed() { return disposed; },
        invalidatePending: () => call<void>({ op: 'factInvalidate', selectionGeneration }),
        inspect: () => call<unknown>({ op: 'factInspect', selectionGeneration }),
        dispose: () => { if (!disposed) { disposed = true; queue.dispose(); } },
        revoke: async () => {
          if (!disposed) { disposed = true; queue.dispose(); }
          await call<void>({ op: 'factRevoke', previewRevision, route: options.selectedRoute, reason: 'selection' });
        },
      };
      return facade as unknown as FactMemoryQueue;
    },
  };
  await remote.init();
  scope.assertCurrent();
  return remote as unknown as MakerMemoryStore;
}
