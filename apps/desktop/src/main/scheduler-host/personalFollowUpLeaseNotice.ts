import { BrowserWindow, ipcMain } from 'electron';
import { isTrustedAppRendererEvent, isTrustedAppRendererWindow } from '../security/trustedAppRenderer.js';
import type { PersonalFollowUpLeaseNoticeState } from '../../shared/personalFollowUpLeaseNotice.js';

let state: PersonalFollowUpLeaseNoticeState = null;
const changed = 'personal-follow-up-lease:changed';

let observing = false;
function ensureObserver(): void {
  if (observing) return;
  observing = true;
  ipcMain.on('personal-follow-up-lease:observe', event => {
    if (isTrustedAppRendererEvent(event)) event.sender.send(changed, state);
  });
}

function publish(next: PersonalFollowUpLeaseNoticeState): void {
  if (state === next) return;
  state = next;
  for (const window of BrowserWindow.getAllWindows()) {
    if (isTrustedAppRendererWindow(window)) window.webContents.send(changed, state);
  }
}

export function notifyPersonalFollowUpLeaseState(next: Exclude<PersonalFollowUpLeaseNoticeState, null>): void {
  ensureObserver();
  publish(next);
}

export function clearPersonalFollowUpLeaseNotice(): void {
  publish(null);
}
