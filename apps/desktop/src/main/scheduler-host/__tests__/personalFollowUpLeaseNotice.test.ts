import { afterEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({ observe: undefined as ((event: { sender: { send: (channel: string, state: string | null) => void } }) => void) | undefined, trusted: true, send: vi.fn() }));
vi.mock('electron', () => ({
  ipcMain: { on: (_channel: string, callback: NonNullable<typeof harness.observe>) => { harness.observe = callback; } },
  BrowserWindow: { getAllWindows: () => [{ webContents: { send: harness.send } }] },
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  isTrustedAppRendererEvent: () => harness.trusted,
  isTrustedAppRendererWindow: () => harness.trusted,
}));
import { clearPersonalFollowUpLeaseNotice, notifyPersonalFollowUpLeaseState } from '../personalFollowUpLeaseNotice.js';

afterEach(() => { harness.trusted = true; clearPersonalFollowUpLeaseNotice(); harness.send.mockClear(); });

describe('personal follow-up lease notices', () => {
  // Unit: late windows receive the actual state, contention is distinct from failures, and recovery clears it.
  it('publishes transitions and supplies the current state to a late observer', () => {
    notifyPersonalFollowUpLeaseState('busy');
    notifyPersonalFollowUpLeaseState('busy');
    expect(harness.send).toHaveBeenCalledTimes(1);
    const reply = vi.fn();
    harness.observe!({ sender: { send: reply } });
    expect(reply).toHaveBeenCalledWith('personal-follow-up-lease:changed', 'busy');
    notifyPersonalFollowUpLeaseState('unavailable');
    notifyPersonalFollowUpLeaseState('owned');
    clearPersonalFollowUpLeaseNotice();
    expect(harness.send.mock.calls.map(call => call[1])).toEqual(['busy', 'unavailable', 'owned', null]);
  });

  it('does not expose state to untrusted windows or observers', () => {
    harness.trusted = false;
    notifyPersonalFollowUpLeaseState('busy');
    const reply = vi.fn();
    harness.observe!({ sender: { send: reply } });
    expect(reply).not.toHaveBeenCalled();
    expect(harness.send).not.toHaveBeenCalled();
  });
});
