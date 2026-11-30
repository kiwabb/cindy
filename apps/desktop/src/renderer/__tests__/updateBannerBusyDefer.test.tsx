// @vitest-environment jsdom

/**
 * 更新就绪后完整 banner 的自动弹出时机:有任务在跑(与「立即重启」二次确认同一条
 * 探针)就不占侧栏,只留最小化入口;全部停下后再弹出。用户点 X 关掉的不自动恢复。
 *
 * 本文件覆盖这条自动路径。点入口之后「拦不拦重启」仍由 updateBannerRelaunchEntry 负责。
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { checkForUpdateWithToast } from '@/lib/checkForUpdateWithToast';
import { FloatingUpdateBanner, UpdateBanner } from '@/components/sidebar/UpdateBanner';
import {
  UPDATE_BANNER_BUSY_POLL_MS,
} from '@/hooks/useDeferUpdateBannerWhileBusy';
import {
  deferUpdateBannerBecauseBusy,
  dismissUpdateBanner,
  getUpdateBannerDismissState,
  isUpdateBannerPinnedFor,
  markUpdateBannerAutoShown,
  resetUpdateBannerDismissStoreForTests,
  restoreUpdateBanner,
} from '@/hooks/useUpdateBannerDismiss';

vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/hooks/useLocale', () => ({
  useLocale: () => ({ locale: 'en', effectiveLocale: 'en', setLocale: vi.fn() }),
}));

const updateStatus = vi.hoisted(() => ({
  current: { status: 'ready', version: '1.2.3', errorCode: null } as {
    status: string;
    version?: string;
    displayVersion?: string;
    errorCode: string | null;
    downloadUrl?: string;
    manualReason?: 'storage' | 'signing' | 'failed' | 'exit' | 'install';
    relaunchBlock?: { id: number; categories: Array<'conversation' | 'remote-operation' | 'unknown'> } | null;
    relaunchWhenIdle?: boolean;
  },
}));

vi.mock('@/hooks/useUpdateStatus', () => ({
  useUpdateStatus: () => updateStatus.current,
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: React.ReactNode }) => children,
}));

const { anyActivityBlockingRelaunch, relaunchToUpdate, relaunchToUpdateWhenIdle, openExternal } = vi.hoisted(() => ({
  anyActivityBlockingRelaunch: vi.fn<() => Promise<boolean>>(),
  relaunchToUpdate: vi.fn(),
  relaunchToUpdateWhenIdle: vi.fn<(request: unknown) => Promise<{ waiting: boolean }>>(),
  openExternal: vi.fn(),
}));

const EXPANDED = 'update.banner.ariaExpanded';
const COLLAPSED = 'update.banner.ariaCollapsed';

function deferredProbe(): (busy: boolean) => void {
  let settle!: (busy: boolean) => void;
  anyActivityBlockingRelaunch.mockImplementation(
    () => new Promise<boolean>((resolve) => { settle = resolve; }),
  );
  return (busy: boolean) => settle(busy);
}

beforeEach(() => {
  resetUpdateBannerDismissStoreForTests();
  anyActivityBlockingRelaunch.mockReset();
  relaunchToUpdate.mockReset();
  relaunchToUpdateWhenIdle.mockReset();
  relaunchToUpdateWhenIdle.mockResolvedValue({ waiting: true });
  openExternal.mockReset();
  updateStatus.current = { status: 'ready', version: '1.2.3', errorCode: null };
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      anyActivityBlockingRelaunch,
      relaunchToUpdate,
      relaunchToUpdateWhenIdle,
      openExternal,
      clientEndpoints: { websiteUrl: 'https://cindy.ai' },
    } as unknown as Window['electronAPI'],
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('update banner dismiss store', () => {
  it('does not let a busy defer overwrite a user dismiss', () => {
    dismissUpdateBanner('ready', '1.0.0');
    deferUpdateBannerBecauseBusy('ready', '1.0.0');
    expect(getUpdateBannerDismissState().reason).toBe('user');
    expect(getUpdateBannerDismissState().dismissed).toBe(true);
  });

  it('does not let idle auto-show restore a user dismiss', () => {
    dismissUpdateBanner('ready', '1.0.0');
    markUpdateBannerAutoShown('1.0.0');
    expect(getUpdateBannerDismissState().dismissed).toBe(true);
    expect(getUpdateBannerDismissState().reason).toBe('user');
  });

  it('is a no-op when the same busy snapshot is recorded twice', () => {
    deferUpdateBannerBecauseBusy('ready', '1.0.0');
    const first = getUpdateBannerDismissState();
    deferUpdateBannerBecauseBusy('ready', '1.0.0');
    expect(getUpdateBannerDismissState()).toBe(first);
  });

  it('does not let a busy defer hide a banner the user reopened', () => {
    deferUpdateBannerBecauseBusy('ready', '1.0.0');
    restoreUpdateBanner();
    expect(getUpdateBannerDismissState().pinnedByUser).toBe(true);
    deferUpdateBannerBecauseBusy('ready', '1.0.0');
    expect(getUpdateBannerDismissState().dismissed).toBe(false);
    expect(getUpdateBannerDismissState().pinnedByUser).toBe(true);
  });

  it('does not keep a user pin when a newer update becomes ready', () => {
    deferUpdateBannerBecauseBusy('ready', '1.0.0');
    restoreUpdateBanner();
    expect(getUpdateBannerDismissState().pinnedByUser).toBe(true);

    deferUpdateBannerBecauseBusy('ready', '2.0.0');
    expect(getUpdateBannerDismissState().reason).toBe('busy');
    expect(getUpdateBannerDismissState().dismissedVersion).toBe('2.0.0');
    expect(getUpdateBannerDismissState().pinnedByUser).toBe(false);
  });
});

describe('UpdateBanner busy defer', () => {
  it('keeps the expanded banner hidden while the first probe is in flight', async () => {
    const settle = deferredProbe();
    render(<UpdateBanner isCollapsed={false} />);

    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();
    await waitFor(() => expect(anyActivityBlockingRelaunch).toHaveBeenCalledTimes(1));
    expect(anyActivityBlockingRelaunch).toHaveBeenCalledWith({ silent: true });

    settle(false);
    expect(await screen.findByRole('button', { name: EXPANDED })).toBeTruthy();
    expect(getUpdateBannerDismissState().dismissed).toBe(false);
  });

  it('shows the expanded banner when main reports nothing running', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(false);
    render(<UpdateBanner isCollapsed={false} />);

    expect(await screen.findByRole('button', { name: EXPANDED })).toBeTruthy();
    expect(getUpdateBannerDismissState().reason).toBeNull();
  });

  // 2026-11-26 (personal Mac): a refused restart used to leave the banner unchanged, so the click looked dead.
  it('says why main refused the restart, and hides that notice once the user clicks again', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(false);
    updateStatus.current = { status: 'ready', version: '1.2.3', errorCode: null,
      relaunchBlock: { id: 1, categories: ['remote-operation'] } };
    render(<UpdateBanner isCollapsed={false} />);

    const notice = await screen.findByRole('status');
    expect(notice.textContent).toBe('update.banner.relaunchBlocked');
    fireEvent.click(screen.getByRole('button', { name: EXPANDED }));
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    await waitFor(() => expect(relaunchToUpdate).toHaveBeenCalledOnce());
  });

  // 2026-11-17 (personal build): the only answer to a refusal was clicking "restart" again until the work ended.
  it('offers to restart once the work ends after a refusal, then shows the wait and lets the user cancel it', async () => {
    updateStatus.current = { status: 'ready', version: '1.2.3', errorCode: null,
      relaunchBlock: { id: 1, categories: ['conversation'] } };
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);

    fireEvent.click(await screen.findByRole('button', { name: 'update.banner.relaunchWhenIdle' }));
    await waitFor(() => expect(relaunchToUpdateWhenIdle).toHaveBeenCalledWith({ theme: expect.stringMatching(/^(light|dark)$/) }));

    // Main answers with a ready push that carries the wait (and no refusal).
    updateStatus.current = { status: 'ready', version: '1.2.3', errorCode: null, relaunchWhenIdle: true };
    rerender(<UpdateBanner isCollapsed={false} />);
    expect((await screen.findByRole('status')).textContent).toBe('update.banner.relaunchWhenIdleWaiting');
    expect(screen.queryByRole('button', { name: 'update.banner.relaunchWhenIdle' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.relaunchWhenIdleCancel' }));
    await waitFor(() => expect(relaunchToUpdateWhenIdle).toHaveBeenLastCalledWith({ cancel: true }));
    expect(relaunchToUpdate).not.toHaveBeenCalled();
  });

  it('does not offer the wait when nothing refused the restart', async () => {
    render(<UpdateBanner isCollapsed={false} />);
    await screen.findByRole('button', { name: EXPANDED });
    expect(screen.queryByRole('button', { name: 'update.banner.relaunchWhenIdle' })).toBeNull();
  });

  it('hides the expanded banner when main reports live activity', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    render(<UpdateBanner isCollapsed={false} />);

    await waitFor(() => expect(getUpdateBannerDismissState().reason).toBe('busy'));
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();
    expect(relaunchToUpdate).not.toHaveBeenCalled();
  });

  it('keeps the collapsed flame as the minimized reminder while busy', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    render(<UpdateBanner isCollapsed />);

    expect(await screen.findByRole('button', { name: COLLAPSED })).toBeTruthy();
    await waitFor(() => expect(getUpdateBannerDismissState().reason).toBe('busy'));
    expect(screen.getByRole('button', { name: COLLAPSED })).toBeTruthy();
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();
  });

  it('falls back to hiding the expanded banner when the busy probe throws', async () => {
    anyActivityBlockingRelaunch.mockImplementation(() => {
      throw new Error('electron bridge is not registered');
    });
    render(<UpdateBanner isCollapsed={false} />);

    await waitFor(() => expect(getUpdateBannerDismissState().reason).toBe('busy'));
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();
  });

  it('falls back to hiding the expanded banner when the busy probe rejects', async () => {
    anyActivityBlockingRelaunch.mockRejectedValue(new Error('ipc channel closed'));
    render(<UpdateBanner isCollapsed={false} />);

    await waitFor(() => expect(getUpdateBannerDismissState().reason).toBe('busy'));
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();
  });

  it('does not auto-restore a banner the user dismissed once the probe goes idle', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(false);
    render(<UpdateBanner isCollapsed={false} />);
    expect(await screen.findByRole('button', { name: EXPANDED })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.dismissAria' }));
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();
    expect(getUpdateBannerDismissState().reason).toBe('user');

    anyActivityBlockingRelaunch.mockResolvedValue(false);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();
    expect(getUpdateBannerDismissState().reason).toBe('user');
  });

  it('does not hide the banner again after the user reopens it while still busy', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);
    await waitFor(() => expect(getUpdateBannerDismissState().reason).toBe('busy'));
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();

    act(() => {
      restoreUpdateBanner();
    });
    rerender(<UpdateBanner isCollapsed={false} />);
    expect(await screen.findByRole('button', { name: EXPANDED })).toBeTruthy();

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole('button', { name: EXPANDED })).toBeTruthy();
    expect(getUpdateBannerDismissState().dismissed).toBe(false);
  });

  it('pops the expanded banner once a later poll sees idle', async () => {
    vi.useFakeTimers();
    let busy = true;
    anyActivityBlockingRelaunch.mockImplementation(() => Promise.resolve(busy));
    render(<UpdateBanner isCollapsed={false} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getUpdateBannerDismissState().reason).toBe('busy');
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();

    busy = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UPDATE_BANNER_BUSY_POLL_MS);
    });
    expect(screen.getByRole('button', { name: EXPANDED })).toBeTruthy();
    expect(getUpdateBannerDismissState().dismissed).toBe(false);
  });

  it('hides the expanded banner again if a later poll sees activity', async () => {
    vi.useFakeTimers();
    let busy = false;
    anyActivityBlockingRelaunch.mockImplementation(() => Promise.resolve(busy));
    render(<UpdateBanner isCollapsed={false} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole('button', { name: EXPANDED })).toBeTruthy();

    busy = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UPDATE_BANNER_BUSY_POLL_MS);
    });
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();
    expect(getUpdateBannerDismissState().reason).toBe('busy');
    expect(getUpdateBannerDismissState().pinnedByUser).toBe(false);
  });

  it('pops the expanded banner again after a later busy defer goes idle', async () => {
    vi.useFakeTimers();
    let busy = false;
    anyActivityBlockingRelaunch.mockImplementation(() => Promise.resolve(busy));
    render(<UpdateBanner isCollapsed={false} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole('button', { name: EXPANDED })).toBeTruthy();

    busy = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UPDATE_BANNER_BUSY_POLL_MS);
    });
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();

    busy = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UPDATE_BANNER_BUSY_POLL_MS);
    });
    expect(screen.getByRole('button', { name: EXPANDED })).toBeTruthy();
    expect(getUpdateBannerDismissState().dismissed).toBe(false);
  });

  it('probes a newer update after the previous one was user-pinned', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);
    await waitFor(() => expect(getUpdateBannerDismissState().reason).toBe('busy'));

    act(() => {
      restoreUpdateBanner();
    });
    rerender(<UpdateBanner isCollapsed={false} />);
    expect(await screen.findByRole('button', { name: EXPANDED })).toBeTruthy();
    expect(getUpdateBannerDismissState().pinnedByUser).toBe(true);

    anyActivityBlockingRelaunch.mockResolvedValue(false);
    updateStatus.current = { status: 'ready', version: '2.0.0', errorCode: null };
    rerender(<UpdateBanner isCollapsed={false} />);

    expect(await screen.findByRole('button', { name: EXPANDED })).toBeTruthy();
    await waitFor(() => {
      expect(getUpdateBannerDismissState().pinnedByUser).toBe(false);
      expect(getUpdateBannerDismissState().decidedVersion).toBe('2.0.0');
    });
  });

  it('hides a newer update when it arrives busy after a previous pin', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);
    await waitFor(() => expect(getUpdateBannerDismissState().reason).toBe('busy'));

    act(() => {
      restoreUpdateBanner();
    });
    rerender(<UpdateBanner isCollapsed={false} />);
    expect(await screen.findByRole('button', { name: EXPANDED })).toBeTruthy();

    updateStatus.current = { status: 'ready', version: '2.0.0', errorCode: null };
    rerender(<UpdateBanner isCollapsed={false} />);

    await waitFor(() => expect(getUpdateBannerDismissState().reason).toBe('busy'));
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();
    expect(getUpdateBannerDismissState().pinnedByUser).toBe(false);
    expect(getUpdateBannerDismissState().dismissedVersion).toBe('2.0.0');
  });
});

describe('update banner for a release that needs a manual install', () => {
  const URL_R1 = 'https://github.com/kiwabb/cindy/releases/tag/personal-windows-x64-r1';
  const manual = (version: string, downloadUrl = URL_R1) => ({
    status: 'manual', version, errorCode: null, downloadUrl,
  });

  it('opens the release page, never probes or restarts, and stays dismissed across polls of the same version', async () => {
    updateStatus.current = { ...manual('personal-r1'), displayVersion: '2026-11-11 08:53 · aaaaaaa' };
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);
    expect(screen.getByText('update.banner.manualTitle')).toBeTruthy();
    // The user reads the build label; the internal revision key is not shown.
    expect(screen.getByText('2026-11-11 08:53 · aaaaaaa')).toBeTruthy();
    expect(screen.queryByText('personal-r1')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'update.banner.manualAria' }));
    expect(openExternal).toHaveBeenCalledWith(URL_R1);
    expect(anyActivityBlockingRelaunch).not.toHaveBeenCalled();
    expect(relaunchToUpdate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.dismissAria' }));
    expect(screen.queryByText('update.banner.manualTitle')).toBeNull();

    // The 30-minute poll: manual -> checking -> manual with the same version.
    updateStatus.current = { status: 'checking', version: 'personal-r1', errorCode: null };
    rerender(<UpdateBanner isCollapsed={false} />);
    updateStatus.current = manual('personal-r1');
    rerender(<UpdateBanner isCollapsed={false} />);
    expect(screen.queryByText('update.banner.manualTitle')).toBeNull();

    // A newer release shows again, and the collapsed form opens the same page.
    const URL_R2 = URL_R1.replace('-r1', '-r2');
    updateStatus.current = manual('personal-r2', URL_R2);
    rerender(<UpdateBanner isCollapsed />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'update.banner.manualAria' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'update.banner.manualAria' }));
    expect(openExternal).toHaveBeenLastCalledWith(URL_R2);
  });

  // Regression: a version that cannot install automatically used to stay silent; the banner now says why.
  // The data-format case keeps the title alone, as before.
  it.each([
    ['signing', 'update.banner.manualReasonSigning'],
    ['failed', 'update.banner.manualReasonFailed'],
    // 2026-11-25: an old app that did not quit in time before the exchange was shown as "preparation failed".
    ['exit', 'update.banner.manualReasonExitTimeout'],
    ['install', 'update.banner.manualReasonInstallFailed'],
    ['storage', null],
  ] as const)('explains a %s manual install', (manualReason, key) => {
    updateStatus.current = { ...manual('personal-r1'), manualReason };
    render(<UpdateBanner isCollapsed={false} />);
    expect(screen.getByText('update.banner.manualTitle')).toBeTruthy();
    for (const reason of ['update.banner.manualReasonSigning', 'update.banner.manualReasonFailed',
      'update.banner.manualReasonExitTimeout', 'update.banner.manualReasonInstallFailed']) {
      expect(Boolean(screen.queryByText(reason))).toBe(reason === key);
    }
  });
});

// Regression: a manual check whose download could not be prepared reported "check failed, check the network".
describe('manual update check when the new version cannot be prepared yet', () => {
  it('says the download is waiting to be prepared instead of a failed check', async () => {
    const { toast } = await import('@/lib/toast');
    window.electronAPI.checkForUpdate = vi.fn().mockResolvedValue({ result: 'prepare_failed' });
    await checkForUpdateWithToast((key) => key);
    expect(toast.warning).toHaveBeenLastCalledWith('titleBar.updateCheckToast.prepareDeferred');
    expect(toast.error).not.toHaveBeenCalled();
  });
});

// 手动检查必须重新展开已关闭/忙碌隐藏的提醒；既有用例只覆盖自动展示及火焰入口。
// 最小失败输入：ready + 已关闭。unit，通过真实手动检查入口观察真实横幅。
describe('manual update check reveals banner', () => {
  it.each([
    ['ready', false], ['downloading', false], ['ready', true], ['downloading', true],
  ] as const)('reveals a dismissed banner after %s (floating=%s), even while busy', async (result, floating) => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    dismissUpdateBanner('ready', '1.2.3');
    window.electronAPI.checkForUpdate = vi.fn().mockResolvedValue({ result });
    updateStatus.current = { status: result, version: '1.2.3', errorCode: null };
    const banner = floating ? <FloatingUpdateBanner enabled /> : <UpdateBanner isCollapsed={false} />;
    const { rerender } = render(banner);
    await act(async () => { await checkForUpdateWithToast((key) => key); });
    updateStatus.current = { status: 'ready', version: '1.2.3', errorCode: null };
    rerender(floating ? <FloatingUpdateBanner enabled /> : <UpdateBanner isCollapsed={false} />);
    expect(await screen.findByRole('button', { name: EXPANDED })).toBeTruthy();
    expect(getUpdateBannerDismissState().pinnedByUser).toBe(true);
    expect(relaunchToUpdate).not.toHaveBeenCalled();
    act(() => dismissUpdateBanner('ready', '1.2.3'));
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();
  });
  // 评审回归：同一次下载期间用户关闭提醒后再次点击检查，要重新展开（每次明确检查都生效）。
  it('reveals again on a second manual check after dismissing during superseding', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    updateStatus.current = { status: 'superseding', version: '1.2.3', errorCode: null };
    window.electronAPI.checkForUpdate = vi.fn().mockResolvedValue({ result: 'downloading' });
    render(<UpdateBanner isCollapsed={false} />);
    await act(async () => { await checkForUpdateWithToast((key) => key); });
    await waitFor(() => expect(getUpdateBannerDismissState().pinnedByUser).toBe(true));
    act(() => dismissUpdateBanner('superseding', '1.2.3'));
    expect(getUpdateBannerDismissState().dismissed).toBe(true);
    await act(async () => { await checkForUpdateWithToast((key) => key); });
    await waitFor(() => expect(getUpdateBannerDismissState().dismissed).toBe(false));
    expect(getUpdateBannerDismissState().pinnedByUser).toBe(true);
  });

  // 评审回归：关闭后切页面导致横幅重新挂载（如进出设置页），同一请求不得再次展开。
  it('does not reopen a dismissed banner when the banner remounts', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    updateStatus.current = { status: 'superseding', version: '1.2.3', errorCode: null };
    window.electronAPI.checkForUpdate = vi.fn().mockResolvedValue({ result: 'downloading' });
    const first = render(<UpdateBanner isCollapsed={false} />);
    await act(async () => { await checkForUpdateWithToast((key) => key); });
    await waitFor(() => expect(getUpdateBannerDismissState().pinnedByUser).toBe(true));
    act(() => dismissUpdateBanner('superseding', '1.2.3'));
    first.unmount();
    render(<FloatingUpdateBanner enabled />);
    await act(async () => { await Promise.resolve(); });
    expect(getUpdateBannerDismissState().dismissed).toBe(true);
  });

  // 评审回归：superseding 期间手动检查（主进程回 downloading），旧补丁版本不能吞掉请求；
  // 新版 ready 且任务忙碌时仍要展开，且之后用户关闭不会被重新弹出。
  it('keeps the request through superseding and reveals the new version while busy', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    updateStatus.current = { status: 'superseding', version: '1.2.3', errorCode: null };
    window.electronAPI.checkForUpdate = vi.fn().mockResolvedValue({ result: 'downloading' });
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);
    await act(async () => { await checkForUpdateWithToast((key) => key); });
    expect(getUpdateBannerDismissState().revealRequested).toBe(true);

    updateStatus.current = { status: 'ready', version: '1.2.4', errorCode: null };
    rerender(<UpdateBanner isCollapsed={false} />);
    expect(await screen.findByRole('button', { name: EXPANDED })).toBeTruthy();
    expect(getUpdateBannerDismissState().revealRequested).toBe(false);
    expect(isUpdateBannerPinnedFor('1.2.4')).toBe(true);
  });
});
