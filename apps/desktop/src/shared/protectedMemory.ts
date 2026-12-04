export interface ProtectedMemoryReview {
  state: 'pending' | 'ready';
  revision: number;
  manifest: string;
  needsRestart?: boolean;
  ledgers: Array<{ id: string; rootLabel: 'bot-memory' | 'legacy-scope'; fingerprint: string;
    state: 'pending' | 'included' | 'excluded'; sourceCount: number; jobCount: number; derivationCount: number; suppressionCount: number }>;
  conflicts: Array<{
    id: number;
    filename: string | null;
    kind: 'added' | 'modified' | 'deleted' | 'unreadable';
    before: string | null;
    after: string | null;
    current: { title: string; body: string } | null;
    tombstone: boolean;
    truncated: boolean;
    canImport: boolean;
  }>;
}

export type ProtectedMemoryMigrationStatus = { state: 'not-staged' } | { state: 'blocked'; reason: 'cloud-provenance' } | ProtectedMemoryReview;
export interface ProtectedMemoryDecision {
  botId: string;
  id: number;
  expectedManifest: string;
  expectedRevision: number;
  decision: 'keep-current' | 'import';
  allowRestoreDeleted?: boolean;
}
export interface ProtectedLedgerDecision {
  botId: string; ledgerId: string; fingerprint: string; decision: 'include' | 'exclude'; expectedManifest: string; expectedRevision: number;
}
export interface ProtectedArchiveReview {
  revision: number;
  entries: Array<{ filename: string; title: string; body: string; reason: string; target: string | null }>;
}
export interface ProtectedMemoryBridge {
  status(input: { botId: string }): Promise<ProtectedMemoryMigrationStatus>;
  stage(input: { botId: string }): Promise<ProtectedMemoryReview>;
  stagingArchives(input: { botId: string }): Promise<Array<{ id: string; kind: 'review' | 'interrupted' }>>;
  discardStagingArchive(input: { botId: string; archiveId: string }): Promise<void>;
  confirm(input: { botId: string; manifest: string }): Promise<ProtectedMemoryReview>;
  restartReview(input: { botId: string; expectedManifest: string; expectedRevision: number }): Promise<ProtectedMemoryReview>;
  resolve(input: ProtectedMemoryDecision): Promise<ProtectedMemoryReview>;
  reviewLedger(input: ProtectedLedgerDecision): Promise<ProtectedMemoryReview>;
  archived(input: { botId: string }): Promise<ProtectedArchiveReview>;
  openLegacyFolders(input: { botId: string }): Promise<void>;
  restoreArchive(input: { botId: string; filename: string; expectedRevision: number }): Promise<void>;
}

export interface NightlyMemoryConfiguration {
  model: string;
  timezone: string;
  hour: number;
  minute: number;
  dailyCalls: number;
  ageArchiveEnabled: boolean;
}
export interface NightlyMemoryStatus {
  enabled: boolean;
  revision: string;
  configuration: NightlyMemoryConfiguration | null;
  available: boolean;
  models: Array<{ id: string; label: string }>;
}
export interface NightlyMemoryBridge {
  get(input: { botId: string }): Promise<NightlyMemoryStatus>;
  set(input: { botId: string; expectedRevision: string; configuration: NightlyMemoryConfiguration | null }): Promise<NightlyMemoryStatus>;
}
