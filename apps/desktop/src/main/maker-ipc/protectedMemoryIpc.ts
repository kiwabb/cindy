import type { IpcMainInvokeEvent } from 'electron';
import type { ProtectedArchiveReview, ProtectedMemoryMigrationStatus, ProtectedMemoryReview } from '../../shared/protectedMemory.js';
import { throwIpcError } from '../utils/ipcValidate.js';

interface ProtectedMemoryReviewService {
  status(botId: string): Promise<ProtectedMemoryMigrationStatus>;
  stage(botId: string): Promise<ProtectedMemoryReview>;
  confirm(botId: string, manifest: string): Promise<ProtectedMemoryReview>;
  restartReview(botId: string, expectedManifest: string, expectedRevision: number): Promise<ProtectedMemoryReview>;
  stagingArchives(botId: string): Promise<Array<{ id: string; kind: 'review' | 'interrupted' }>>;
  discardStagingArchive(botId: string, archiveId: string): Promise<void>;
  resolveConflict(botId: string, input: { id: number; expectedManifest: string; expectedRevision: number;
    decision: 'keep-current' | 'import'; allowRestoreDeleted?: boolean }): Promise<ProtectedMemoryReview>;
  reviewLedger(botId: string, input: { ledgerId: string; fingerprint: string; decision: 'include' | 'exclude'; expectedManifest: string; expectedRevision: number }): Promise<ProtectedMemoryReview>;
  archived(botId: string): Promise<ProtectedArchiveReview>;
  openLegacyFolders(botId: string): Promise<void>;
  restoreArchive(botId: string, filename: string, expectedRevision: number): Promise<void>;
}

/** Local owner settings only. Neither paths nor owner identities are accepted from the renderer. */
export function registerProtectedMemoryIpc(deps: {
  ipc: { handle(channel: string, listener: (event: IpcMainInvokeEvent, raw: unknown) => Promise<unknown>): unknown;
    removeHandler(channel: string): unknown };
  assertTrusted(event: IpcMainInvokeEvent): void;
  captureOwner(): { assertCurrent(): void };
  getService(): ProtectedMemoryReviewService;
}) {
  let disposed = false;
  const channels: string[] = [];
  for (const operation of ['status', 'stage', 'confirm', 'restart-review', 'resolve', 'review-ledger', 'archived', 'restore-archive', 'open-legacy-folders', 'staging-archives', 'discard-staging-archive'] as const) {
    const channel = `local-db:bots:protected-memory:${operation}`;
    channels.push(channel);
    deps.ipc.handle(channel, async (event, raw) => {
      deps.assertTrusted(event);
      const owner = deps.captureOwner();
      const current = () => {
        owner.assertCurrent();
        if (disposed) throwIpcError('PRECONDITION_FAILED', 'Protected memory access is unavailable');
      };
      current();
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throwIpcError('INVALID_PARAMS', 'Invalid protected memory request');
      const body = raw as Record<string, unknown>;
      const allowed = operation === 'status' || operation === 'stage' || operation === 'archived' || operation === 'open-legacy-folders' || operation === 'staging-archives' ? ['botId']
        : operation === 'confirm' ? ['botId', 'manifest']
          : operation === 'discard-staging-archive' ? ['botId', 'archiveId']
          : operation === 'restart-review' ? ['botId', 'expectedManifest', 'expectedRevision']
          : operation === 'restore-archive' ? ['botId', 'filename', 'expectedRevision']
            : operation === 'review-ledger' ? ['botId', 'ledgerId', 'fingerprint', 'decision', 'expectedManifest', 'expectedRevision']
              : ['botId', 'id', 'expectedManifest', 'expectedRevision', 'decision', 'allowRestoreDeleted'];
      if (Object.keys(body).some(key => !allowed.includes(key)) || typeof body.botId !== 'string'
        || !/^[a-zA-Z0-9_-]{1,128}$/.test(body.botId)) throwIpcError('INVALID_PARAMS', 'Invalid protected memory request');
      if (operation === 'confirm' && (typeof body.manifest !== 'string' || !/^[a-f0-9]{64}$/.test(body.manifest)))
        throwIpcError('INVALID_PARAMS', 'Invalid migration version');
      if (operation === 'restart-review' && (typeof body.expectedManifest !== 'string' || !/^[a-f0-9]{64}$/.test(body.expectedManifest)
        || !Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 0))
        throwIpcError('INVALID_PARAMS', 'Invalid migration version');
      if (operation === 'discard-staging-archive' && (typeof body.archiveId !== 'string' || !/^(?:review-[a-f0-9]{64}|interrupted-review-[A-Za-z0-9]{6})$/.test(body.archiveId)))
        throwIpcError('INVALID_PARAMS', 'Invalid staging archive');
      if (operation === 'resolve' && (!Number.isSafeInteger(body.id) || Number(body.id) < 1
        || typeof body.expectedManifest !== 'string' || !/^[a-f0-9]{64}$/.test(body.expectedManifest)
        || !Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 0
        || (body.decision !== 'keep-current' && body.decision !== 'import')
        || (body.allowRestoreDeleted !== undefined && typeof body.allowRestoreDeleted !== 'boolean')
        || (body.decision !== 'import' && body.allowRestoreDeleted === true)))
        throwIpcError('INVALID_PARAMS', 'Invalid migration decision');
      if (operation === 'review-ledger' && (typeof body.ledgerId !== 'string' || !/^[a-f0-9]{64}$/.test(body.ledgerId)
        || typeof body.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(body.fingerprint)
        || typeof body.expectedManifest !== 'string' || !/^[a-f0-9]{64}$/.test(body.expectedManifest)
        || !Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 0
        || (body.decision !== 'include' && body.decision !== 'exclude')))
        throwIpcError('INVALID_PARAMS', 'Invalid ledger review decision');
      if (operation === 'restore-archive' && (typeof body.filename !== 'string' || !/^(user|feedback|project|reference|digest)_[a-z0-9_-]{1,64}\.md$/.test(body.filename)
        || !Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 0))
        throwIpcError('INVALID_PARAMS', 'Invalid archive restore request');
      const botId = body.botId;
      try {
        const host = deps.getService();
        const status = operation === 'status' ? await host.status(botId)
          : operation === 'stage' ? await host.stage(botId)
            : operation === 'confirm' ? await host.confirm(botId, body.manifest as string)
            : operation === 'restart-review' ? await host.restartReview(botId, body.expectedManifest as string, body.expectedRevision as number)
              : operation === 'staging-archives' ? await host.stagingArchives(botId)
              : operation === 'discard-staging-archive' ? await host.discardStagingArchive(botId, body.archiveId as string)
              : operation === 'archived' ? await host.archived(botId)
                : operation === 'open-legacy-folders' ? await host.openLegacyFolders(botId)
                : operation === 'restore-archive' ? await host.restoreArchive(botId, body.filename as string, body.expectedRevision as number)
                  : operation === 'review-ledger' ? await host.reviewLedger(botId, { ledgerId: body.ledgerId as string, fingerprint: body.fingerprint as string,
                    expectedManifest: body.expectedManifest as string, expectedRevision: body.expectedRevision as number, decision: body.decision as 'include' | 'exclude' })
                  : await host.resolveConflict(botId, { id: body.id as number, expectedManifest: body.expectedManifest as string,
                    expectedRevision: body.expectedRevision as number, decision: body.decision as 'keep-current' | 'import',
                    ...(body.allowRestoreDeleted === true ? { allowRestoreDeleted: true } : {}) });
        current();
        return status;
      } catch {
        current();
        throwIpcError('PRECONDITION_FAILED', 'Protected memory operation could not be completed');
      }
    });
  }
  return () => { disposed = true; for (const channel of channels) deps.ipc.removeHandler(channel); };
}
