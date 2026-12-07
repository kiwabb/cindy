import type { FactRoute, FactSource, MakerMemoryStore, MemoryRecord, WriteOptions } from '@cindy/maker-core';
import type { ProtectedMemoryWorkerRequest } from '../localDb/worker/opHandlers/protectedMemoryRpc.js';

/** Only the authenticated Main process constructs these fixed process-lifetime inputs. */
export interface PersonalLegacyMemoryStart {
  userDataDir: string;
  ownerId: string;
  ownerEpoch: string;
  clientEpoch: number;
  dbPath: string;
  drizzleDir: string;
  betterSqliteModulePath: string;
  nativeBinding?: string;
}

type StoreMethod = 'init' | 'list' | 'read' | 'getIndex' | 'getIndexSize' | 'write' | 'update' | 'delete' |
  'resetType' | 'search' | 'consolidate' | 'resetAll';
type StoreOperation = { [K in StoreMethod]: { op: K; args: Parameters<MakerMemoryStore[K]> } }[StoreMethod];

/** Opaque proof/token values belong only to the process and expire when it exits. */
export type PersonalLegacyMemoryOperation = StoreOperation
  | { op: 'protectedExecute'; request: ProtectedMemoryWorkerRequest }
  | { op: 'captureDerivation'; filenames: string[] }
  | { op: 'factRetireBot' }
  | { op: 'writeDerivedMemory'; proof: string; options: WriteOptions }
  | { op: 'factBind'; previewRevision: string; route: FactRoute }
  | { op: 'factRevoke'; previewRevision: string; route: FactRoute; reason: 'route' | 'selection' }
  | { op: 'protectedSelectionBind'; previewRevision: string; route: FactRoute }
  | { op: 'protectedSelectionRevoke'; previewRevision: string; route: FactRoute; reason: 'route' | 'selection' }
  | { op: 'factPrepare'; selectionGeneration: string; source: FactSource; route: FactRoute }
  | { op: 'factFinish'; selectionGeneration: string; token: string; generation: number; outcome: 'completed' | 'failed' | 'cancelled'; assistantReply?: string }
  | { op: 'factClaim'; selectionGeneration: string; route: FactRoute }
  | { op: 'factComplete'; selectionGeneration: string; jobId: string; revision: number; route: FactRoute; changes: unknown }
  | { op: 'factFail'; selectionGeneration: string; jobId: string; reason: 'conflict' | 'review' }
  | { op: 'factInspect'; selectionGeneration: string }
  | { op: 'factInvalidate'; selectionGeneration: string }
  | { op: 'cloudRead'; filename: string }
  | { op: 'cloudRestore'; filename: string; raw: string }
  | { op: 'cloudRemove'; filename: string }
  | { op: 'cloudSnapshot' }
  | { op: 'cloudBackup'; backupId: string };

export type PersonalLegacyMemoryCommand =
  | { type: 'start'; input: PersonalLegacyMemoryStart }
  | ({ type: 'execute'; id: number; botId: string; canonicalSessionId: string | null } & PersonalLegacyMemoryOperation)
  | { type: 'close' };

export interface PersonalLegacyFactClaim {
  jobId: string;
  revision: number;
  route: FactRoute;
  userText: string;
  assistantReply?: string;
  facts: MemoryRecord[];
}

/** Errors contain only a bounded code and safe message, never local paths or user content. */
export type PersonalLegacyMemoryMessage =
  | { type: 'ready' }
  | { type: 'started' }
  | { type: 'result'; id: number; result: unknown }
  | { type: 'error'; id: number; code: string; message: string }
  | { type: 'closed' };
