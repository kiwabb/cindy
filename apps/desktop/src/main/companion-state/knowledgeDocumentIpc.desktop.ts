import { randomUUID } from 'node:crypto';
import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent, type OpenDialogOptions } from 'electron';
import { and, eq, isNull } from 'drizzle-orm';
import { COMPANION_DOCUMENT_CHANNELS } from '../../shared/companionDocuments.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { activeOwnerScopeKey, getActiveAppSession, onAppSessionInvalidated, ownerScopedUserDataPath } from '../appSessionState.js';
import { isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { botProfiles, botSessionLinks, sessions } from '../localDb/schema.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { createCompanionDocumentHost, parseDocumentReview, readSelectedDocument, type PreparedDocumentImport } from './knowledgeDocumentHost.js';

const DOCUMENT_REVIEW_TTL_MS = 5 * 60 * 1000;

class DocumentReviewEnded extends Error {
  constructor(readonly status: 'canceled' | 'review-expired') {
    super(status);
  }
}

type Authorization = { authorizationEpoch: string; assertCurrent(): void };
type CapturePrivateAuthorization = (ownerId: string, botId: string, sessionId: string) => Authorization | undefined;
let capturePrivateAuthorization: CapturePrivateAuthorization = () => undefined;

/** Set by the already-authorized local companion runtime, never by IPC or a model. */
export function setCompanionDocumentAuthorization(capture: CapturePrivateAuthorization): void {
  capturePrivateAuthorization = capture;
}

export function registerCompanionDocumentIpc(captureOwner: () => { userDataDir: string; assertCurrent(): void }) {
  const picking = new Set<number>();
  const reviews = new Map<number, {
    id: string; frame: IpcMainInvokeEvent['senderFrame']; prepared: PreparedDocumentImport;
    timer: NodeJS.Timeout; expiresAt: number; publishing: boolean; detach(): void;
  }>();
  function clearReview(senderId: number) {
    const review = reviews.get(senderId);
    if (review) { clearTimeout(review.timer); review.detach(); }
    reviews.delete(senderId);
  }
  function clearReviews() {
    for (const senderId of reviews.keys()) clearReview(senderId);
  }
  const stopInvalidation = onAppSessionInvalidated(clearReviews);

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
        if (!ownerId || !db || db.userId !== ownerId) throwIpcError('PRECONDITION_FAILED', 'Private companion access is not ready');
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

  async function prepare(event: IpcMainInvokeEvent, raw: unknown) {
    const host = hostFor(event);
    const senderId = event.sender.id;
    if (picking.has(senderId)) throwIpcError('PRECONDITION_FAILED', 'A document picker is already open');
    clearReview(senderId);
    picking.add(senderId);
    try {
      const prepared = await host.prepareImport(raw, () => choose(event));
      assertTrusted(event);
      if (!prepared) return { status: 'canceled' as const };
      prepared.assertCurrent();
      const reviewId = randomUUID();
      const remove = () => clearReview(senderId);
      const expiresAt = Date.now() + DOCUMENT_REVIEW_TTL_MS;
      const timer = setTimeout(remove, DOCUMENT_REVIEW_TTL_MS);
      timer.unref();
      event.sender.once('destroyed', remove);
      reviews.set(senderId, { id: reviewId, frame: event.senderFrame, prepared, timer, expiresAt, publishing: false,
        detach: () => event.sender.removeListener('destroyed', remove) });
      return { status: 'review' as const, reviewId, ...prepared.preview };
    } finally {
      picking.delete(senderId);
    }
  }

  async function finish(event: IpcMainInvokeEvent, raw: unknown) {
    assertTrusted(event);
    const request = parseDocumentReview(raw);
    const senderId = event.sender.id;
    const review = reviews.get(senderId);
    if (!review || review.id !== request.reviewId || review.frame !== event.senderFrame
      || review.prepared.botId !== request.botId) return { status: 'review-expired' as const };
    if (Date.now() >= review.expiresAt || !request.approved) {
      clearReview(senderId);
      return { status: request.approved ? 'review-expired' as const : 'canceled' as const };
    }
    if (review.publishing) return { status: 'review-expired' as const };
    review.publishing = true;
    const assertReviewCurrent = () => {
      if (Date.now() >= review.expiresAt) throw new DocumentReviewEnded('review-expired');
      if (reviews.get(senderId) !== review) throw new DocumentReviewEnded('canceled');
    };
    try {
      return await review.prepared.publish(assertReviewCurrent);
    } catch (error) {
      if (error instanceof DocumentReviewEnded) return { status: error.status };
      throw error;
    } finally {
      if (reviews.get(senderId) === review) clearReview(senderId);
    }
  }

  for (const key of Object.keys(COMPANION_DOCUMENT_CHANNELS) as (keyof typeof COMPANION_DOCUMENT_CHANNELS)[]) {
    ipcMain.handle(COMPANION_DOCUMENT_CHANNELS[key], async (event, raw: unknown) => {
      try {
        if (key === 'import') return await prepare(event, raw);
        if (key === 'finishImport') return await finish(event, raw);
        return await hostFor(event)[key](raw);
      } catch (error) {
        if (isIpcError(error)) throw error;
        if (error instanceof Error && error.message === 'COMPANION_STATE_FULL')
          throwIpcError('PRECONDITION_FAILED', 'The companion document store has reached its size limit');
        throwIpcError('PRECONDITION_FAILED', 'Companion documents are unavailable or the operation is no longer current');
      }
    });
  }
  return () => {
    stopInvalidation();
    clearReviews();
    for (const channel of Object.values(COMPANION_DOCUMENT_CHANNELS)) ipcMain.removeHandler(channel);
  };
}
