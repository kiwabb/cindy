import type { FactRoute, FactSource, MakerMemoryStore, MemoryRecord, ProtectedArchiveSnapshot, ProtectedBatch, ProtectedBatchResult, ProtectedScanPage, ProtectedSelection, ProtectedSnapshot, ProtectedUserBatch, SearchHit, SearchOptions, WriteOptions, WriteResult } from '@cindy/maker-core';
import type { NightlyMemoryConfiguration, ProtectedMemoryMigrationStatus, ProtectedMemoryReview } from '../../shared/protectedMemory.js';
import type { NightlyMemoryTicket } from '../companion-state/nightlyMemoryAuthorization.js';
import type { ProtectedMemoryWorkerRequest } from '../localDb/worker/opHandlers/protectedMemoryRpc.js';

interface OwnerScope {
  ownerId: string;
  ownerEpoch: string;
  clientEpoch: number;
  assertCurrent(): void;
  tx(name: 'protectedMemory.execute', request: ProtectedMemoryWorkerRequest): Promise<unknown>;
}
interface WorkerScope extends OwnerScope {
  canonicalSessionId: string;
}
type ScopeFields = 'botId' | 'ownerId' | 'ownerEpoch' | 'clientEpoch' | 'canonicalSessionId';
type WorkerOperation = ProtectedMemoryWorkerRequest extends infer Request
  ? Request extends ProtectedMemoryWorkerRequest ? Omit<Request, ScopeFields> : never : never;

/** Scope is resolved by Main; no path, owner or canonical identity comes from the renderer. */
export function createProtectedMemoryWorkerService(resolve: (botId: string) => Promise<WorkerScope>, resolveOwner: (botId: string) => Promise<OwnerScope>) {
  async function send<Result>(scope: WorkerScope, botId: string, operation: WorkerOperation, privateSelectionGeneration?: string, nightly?: string | true): Promise<Result> {
    scope.assertCurrent();
    const request = { ...operation, botId, ownerId: scope.ownerId,
      ownerEpoch: scope.ownerEpoch, clientEpoch: scope.clientEpoch, canonicalSessionId: scope.canonicalSessionId,
      ...(privateSelectionGeneration ? { privateSelectionGeneration } : {}),
      ...(nightly ? { nightlyIndependent: true, ...(typeof nightly === 'string' ? { nightlyGeneration: nightly } : {}) } : {}) };
    const result = await scope.tx('protectedMemory.execute', request);
    scope.assertCurrent();
    // The named DbClient worker operation owns the response schema.
    return result as Result;
  }
  async function call<Result>(botId: string, operation: WorkerOperation, privateSelectionGeneration?: string, nightly?: string | true): Promise<Result> {
    return send<Result>(await resolve(botId), botId, operation, privateSelectionGeneration, nightly);
  }
  async function ownerCall<Result>(botId: string, operation: { op: 'markerStatus' } | { op: 'nightlyStatus' } | { op: 'selectionStatus' } | { op: 'revokeSelection'; expectedGeneration: string } | { op: 'nightlySet'; expectedRevision: string; configuration: null }): Promise<Result> {
    const scope = await resolveOwner(botId);
    scope.assertCurrent();
    const result = await scope.tx('protectedMemory.execute', { ...operation, botId, ownerId: scope.ownerId,
      ownerEpoch: scope.ownerEpoch, clientEpoch: scope.clientEpoch });
    scope.assertCurrent();
    return result as Result;
  }
  return {
    markerStatus: (botId: string) =>
      ownerCall<{ marked: boolean; state: 'migrating' | 'protected' | 'retired' | null; restart: { expectedManifest: string; expectedRevision: number } | null }>(botId, { op: 'markerStatus' }),
    selectionStatus: (botId: string) => ownerCall<ProtectedSelection>(botId, { op: 'selectionStatus' }),
    revokeSelection: (botId: string, expectedGeneration: string) =>
      ownerCall<ProtectedSelection>(botId, { op: 'revokeSelection', expectedGeneration }),
    status: (botId: string) => call<ProtectedMemoryMigrationStatus>(botId, { op: 'status' }),
    stagedStatus: (botId: string) => call<ProtectedMemoryReview>(botId, { op: 'stagedStatus' }),
    stagingArchives: (botId: string) => call<Array<{ id: string; kind: 'review' | 'interrupted' }>>(botId, { op: 'stagingArchives' }),
    discardStagingArchive: (botId: string, archiveId: string) => call<void>(botId, { op: 'discardStagingArchive', archiveId }),
    stage: (botId: string) => call<ProtectedMemoryReview>(botId, { op: 'stage' }),
    confirm: (botId: string, manifest: string) => call<ProtectedMemoryReview>(botId, { op: 'confirm', manifest }),
    restartReview: (botId: string, expectedManifest: string, expectedRevision: number) =>
      call<ProtectedMemoryReview>(botId, { op: 'restartReview', expectedManifest, expectedRevision }),
    resolveConflict: (botId: string, input: { id: number; expectedManifest: string; expectedRevision: number;
      decision: 'keep-current' | 'import'; allowRestoreDeleted?: boolean }) => call<ProtectedMemoryReview>(botId, { op: 'resolve', ...input }),
    reviewLedger: (botId: string, input: { ledgerId: string; fingerprint: string; decision: 'include' | 'exclude'; expectedManifest: string; expectedRevision: number }) =>
      call<ProtectedMemoryReview>(botId, { op: 'reviewLedger', ...input }),
    selection: (botId: string) => call<ProtectedSelection>(botId, { op: 'selection' }),
    setSelection: (botId: string, expectedGeneration: string, active: boolean, privateSelectionGeneration?: string) =>
      call<ProtectedSelection>(botId, { op: 'setSelection', expectedGeneration, active }, privateSelectionGeneration),
    archived: (botId: string, selectionGeneration: string, privateSelectionGeneration?: string) =>
      call<ProtectedArchiveSnapshot>(botId, { op: 'archived', selectionGeneration }, privateSelectionGeneration),
    restoreArchive: (botId: string, selectionGeneration: string, filename: string, expectedRevision: number, operationId: string, privateSelectionGeneration?: string) =>
      call<ProtectedBatchResult>(botId, { op: 'restoreArchive', selectionGeneration, filename, expectedRevision, operationId }, privateSelectionGeneration),
    nightlyStatus: (botId: string) =>
      ownerCall<{ enabled: boolean; revision: string; configuration: NightlyMemoryConfiguration | null; completed: boolean }>(botId, { op: 'nightlyStatus' }),
    nightlySet: (botId: string, selectionGeneration: string, expectedRevision: string, configuration: NightlyMemoryConfiguration, privateSelectionGeneration?: string, nightlyIndependent = false) =>
      call<{ enabled: boolean; revision: string; configuration: NightlyMemoryConfiguration | null }>(botId, { op: 'nightlySet', selectionGeneration, expectedRevision, configuration }, privateSelectionGeneration, nightlyIndependent ? true : undefined),
    nightlyRevoke: (botId: string, expectedRevision: string) =>
      ownerCall<{ enabled: boolean; revision: string; configuration: null }>(botId, { op: 'nightlySet', expectedRevision, configuration: null }),
    /** Pin one owner, DbClient epoch and canonical session across the entire background run. */
    async bind(botId: string, privateSelectionGeneration?: string, nightlyGeneration?: string) {
      const scope = await resolve(botId);
      scope.assertCurrent();
      const run = <Result>(operation: WorkerOperation) => send<Result>(scope, botId, operation, privateSelectionGeneration, nightlyGeneration);
      return {
        canonicalSessionId: scope.canonicalSessionId,
        assertCurrent: scope.assertCurrent,
        ownerEpoch: scope.ownerEpoch,
        clientEpoch: scope.clientEpoch,
        userVisibleSnapshot: () => run<ProtectedSnapshot>({ op: 'userVisibleSnapshot' }),
        userRead: (filename: string) => run<MemoryRecord>({ op: 'userRead', filename }),
        userSearch: (query: string, options?: SearchOptions) => run<SearchHit[]>({ op: 'userSearch', query, options }),
        userWrite: (opts: WriteOptions) => run<WriteResult>({ op: 'userWrite', opts }),
        userUpdate: (filename: string, expectedUpdatedAt: string, changes: Parameters<MakerMemoryStore['update']>[2]) =>
          run<MemoryRecord>({ op: 'userUpdate', filename, expectedUpdatedAt, changes }),
        userDelete: (filename: string, expectedUpdatedAt: string) => run<null>({ op: 'userDelete', filename, expectedUpdatedAt }),
        userArchived: () => run<ProtectedArchiveSnapshot>({ op: 'userArchived' }),
        userRestoreArchive: (filename: string, expectedRevision: number, operationId: string) =>
          run<ProtectedBatchResult>({ op: 'userRestoreArchive', filename, expectedRevision, operationId }),
        selection: () => run<ProtectedSelection>({ op: 'selection' }),
        snapshot: (selectionGeneration: string) => run<ProtectedSnapshot>({ op: 'snapshot', selectionGeneration }),
        visibleSnapshot: (selectionGeneration: string) => run<ProtectedSnapshot>({ op: 'visibleSnapshot', selectionGeneration }),
        read: (selectionGeneration: string, filename: string) =>
          run<MemoryRecord>({ op: 'read', selectionGeneration, filename }),
        update: (selectionGeneration: string, filename: string, expectedUpdatedAt: string, changes: { title: string; description: string; body: string }) =>
          run<MemoryRecord>({ op: 'update', selectionGeneration, filename, expectedUpdatedAt, changes }),
        delete: (selectionGeneration: string, filename: string, expectedUpdatedAt: string) =>
          run<null>({ op: 'delete', selectionGeneration, filename, expectedUpdatedAt }),
        search: (selectionGeneration: string, query: string, options?: SearchOptions) =>
          run<SearchHit[]>({ op: 'search', selectionGeneration, query, options }),
        scanPage: (selectionGeneration: string, maxBytes: number) =>
          run<ProtectedScanPage>({ op: 'scanPage', selectionGeneration, maxBytes }),
        commit: (selectionGeneration: string, batch: ProtectedBatch<NightlyMemoryTicket>) =>
          run<ProtectedBatchResult>({ op: 'commit', selectionGeneration, batch }),
        userCommit: (selectionGeneration: string, batch: ProtectedUserBatch) =>
          run<ProtectedBatchResult>({ op: 'userCommit', selectionGeneration, expectedRevision: batch.expectedRevision, jobId: batch.jobId, mutations: batch.mutations }),
        factPrepare: (selectionGeneration: string, source: FactSource, route: FactRoute) =>
          run<{ token: string; generation: number }>({ op: 'factPrepare', selectionGeneration, source, route }),
        factFinish: (selectionGeneration: string, input: { token: string; generation: number; outcome: 'completed' | 'failed' | 'cancelled'; assistantReply?: string }) =>
          run<null>({ op: 'factFinish', selectionGeneration, ...input }),
        factClaim: (selectionGeneration: string, route: FactRoute) =>
          run<{ jobId: string; revision: number; route: FactRoute; userText: string; assistantReply?: string; facts: MemoryRecord[] } | null>({ op: 'factClaim', selectionGeneration, route }),
        factComplete: (selectionGeneration: string, input: { jobId: string; revision: number; route: FactRoute; changes: unknown }) =>
          run<null>({ op: 'factComplete', selectionGeneration, ...input }),
        factFail: (selectionGeneration: string, jobId: string, reason: 'conflict' | 'review') =>
          run<null>({ op: 'factFail', selectionGeneration, jobId, reason }),
        nightlyStatus: () =>
          run<{ enabled: boolean; revision: string; configuration: NightlyMemoryConfiguration | null; completed: boolean }>({ op: 'nightlyStatus' }),
        nightlyReserve: (selectionGeneration: string, jobId: string) =>
          run<NightlyMemoryTicket>({ op: 'nightlyReserve', selectionGeneration, jobId }),
        nightlyClaim: (selectionGeneration: string, ticket: NightlyMemoryTicket) =>
          run<null>({ op: 'nightlyClaim', selectionGeneration, ticket }),
        nightlyVerify: (selectionGeneration: string, ticket: NightlyMemoryTicket) =>
          run<null>({ op: 'nightlyVerify', selectionGeneration, ticket }),
      };
    },
  };
}
