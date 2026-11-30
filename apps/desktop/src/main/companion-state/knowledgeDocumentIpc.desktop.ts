import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent, type OpenDialogOptions } from 'electron';
import { and, eq, isNull } from 'drizzle-orm';
import { COMPANION_DOCUMENT_CHANNELS } from '../../shared/companionDocuments.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { activeOwnerScopeKey, getActiveAppSession, ownerScopedUserDataPath } from '../appSessionState.js';
import { isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { botProfiles, botSessionLinks, sessions } from '../localDb/schema.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import { createCompanionDocumentHost, MAX_COMPANION_DOCUMENT_BYTES } from './knowledgeDocumentHost.js';

type Authorization = { authorizationEpoch: string; assertCurrent(): void };
type CapturePrivateAuthorization = (ownerId: string, botId: string, sessionId: string) => Authorization | undefined;
let capturePrivateAuthorization: CapturePrivateAuthorization = () => undefined;

/** Set by the already-authorized local companion runtime, never by IPC or a model. */
export function setCompanionDocumentAuthorization(capture: CapturePrivateAuthorization): void {
  capturePrivateAuthorization = capture;
}

async function readSelectedDocument(selectedPath: string) {
  const selected = path.normalize(selectedPath);
  const canonical = await realpath(selected);
  if (path.relative(selected, canonical) !== '') return null;
  const bytes = await readBoundedFileNoFollow(selected, MAX_COMPANION_DOCUMENT_BYTES, {
    containWithin: path.dirname(canonical), nonBlocking: true, rejectHardLinks: true, verifyContentStability: true,
  });
  return path.relative(selected, await realpath(selected)) === '' ? bytes : null;
}

export function registerCompanionDocumentIpc(captureOwner: () => { userDataDir: string; assertCurrent(): void }) {
  function assertTrusted(event: IpcMainInvokeEvent) {
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'Companion documents require local owner settings');
    assertTrustedAppRendererEvent(event);
  }

  function hostFor(event: IpcMainInvokeEvent) {
    assertTrusted(event);
    return createCompanionDocumentHost({
      read: readSelectedDocument,
      async resolve(botId) {
        const owner = captureOwner();
        const ownerId = getActiveAppSession().dataOwnerId;
        const db = getCurrentDbClientSnapshot();
        if (!ownerId || !db) throwIpcError('PRECONDITION_FAILED', 'Private companion access is not ready');
        const ownerGeneration = activeOwnerScopeKey();
        const assertOwner = () => {
          assertTrusted(event);
          owner.assertCurrent();
          if (getCurrentDbClientSnapshot() !== db || getActiveAppSession().dataOwnerId !== ownerId
            || activeOwnerScopeKey() !== ownerGeneration || ownerScopedUserDataPath() !== owner.userDataDir)
            throwIpcError('PRECONDITION_FAILED', 'Private companion owner changed');
        };
        const readCanonical = () => db.client.drizzle.select({ id: sessions.id })
          .from(botProfiles)
          .innerJoin(botSessionLinks, eq(botSessionLinks.botId, botProfiles.id))
          .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
          .where(and(eq(botProfiles.id, botId), eq(botProfiles.status, 'active'),
            isNull(botProfiles.hiddenAt), eq(botProfiles.canonicalSessionId, sessions.id),
            eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt),
            eq(sessions.source, 'bot'), eq(sessions.status, 'active'))).limit(2);
        assertOwner();
        const initial = await readCanonical();
        assertOwner();
        const sessionId = initial.length === 1 ? initial[0]!.id : undefined;
        const approval = sessionId ? capturePrivateAuthorization(ownerId, botId, sessionId) : undefined;
        if (!approval) throwIpcError('PERMISSION_DENIED', 'Private companion access required');
        const assertCurrent = () => {
          assertOwner();
          approval.assertCurrent();
        };
        async function assertAuthorized() {
          assertCurrent();
          const live = await readCanonical();
          assertCurrent();
          if (live.length !== 1 || live[0]!.id !== sessionId)
            throwIpcError('PERMISSION_DENIED', 'The private companion is no longer current');
        }
        assertCurrent();
        return { ownerRoot: owner.userDataDir, scope: { ownerId, botId },
          authorizationEpoch: approval.authorizationEpoch, assertCurrent, assertAuthorized };
      },
    });
  }

  async function choose(event: IpcMainInvokeEvent) {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || window.isDestroyed()) throwIpcError('PRECONDITION_FAILED', 'The settings window is no longer available');
    const options: OpenDialogOptions = {
      properties: ['openFile'],
      filters: [{ name: 'Markdown / Plain Text', extensions: ['md', 'txt'] }],
    };
    const picked = await dialog.showOpenDialog(window, options);
    if (picked.canceled) return null;
    if (picked.filePaths.length !== 1) throwIpcError('INVALID_PARAMS', 'Select exactly one document');
    return picked.filePaths[0]!;
  }

  for (const key of Object.keys(COMPANION_DOCUMENT_CHANNELS) as (keyof typeof COMPANION_DOCUMENT_CHANNELS)[]) {
    ipcMain.handle(COMPANION_DOCUMENT_CHANNELS[key], async (event, raw: unknown) => {
      try {
        const host = hostFor(event);
        return await (key === 'import' ? host.import(raw, () => choose(event)) : host[key](raw));
      } catch (error) {
        if (isIpcError(error)) throw error;
        if (error instanceof Error && error.message === 'COMPANION_STATE_FULL')
          throwIpcError('PRECONDITION_FAILED', 'The companion document store has reached its size limit');
        throwIpcError('PRECONDITION_FAILED', 'Companion documents are unavailable or the operation is no longer current');
      }
    });
  }
  return () => {
    for (const channel of Object.values(COMPANION_DOCUMENT_CHANNELS)) ipcMain.removeHandler(channel);
  };
}
