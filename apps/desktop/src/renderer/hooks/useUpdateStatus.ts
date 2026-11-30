import { useEffect, useState } from 'react';
import type { DownloadProgress } from '../../shared/downloadProgress';
import { normalizeManualRelaunchBlock, type ManualRelaunchBlock } from '../../shared/manualRelaunchBlock';

/**
 * useUpdateStatus — listens to the main-process `update-status` IPC channel
 * and exposes the current update state to the renderer.
 *
 * On mount, queries the current status from main process to catch any status
 * set before this hook subscribed (e.g. update downloaded during splash).
 * Only the `ready` status (with a version string) triggers the UpdateBanner.
 */
export function useUpdateStatus() {
  const [status, setStatus] = useState<UpdateStatusPayload['status']>('idle');
  const [version, setVersion] = useState<string | undefined>();
  const [displayVersion, setDisplayVersion] = useState<string | undefined>();
  const [errorCode, setErrorCode] = useState<string | undefined>();
  // 下载进度（0-100）。只有 downloading/superseding 的推送带它；invoke 的初始
  // 快照不含 progress，错过的进度由下一条推送补上即可。
  const [progress, setProgress] = useState<number | undefined>();
  const [downloadUrl, setDownloadUrl] = useState<string | undefined>();
  // Standard progress (retrying and why, verifying, speed, time left) from the
  // `app-update-progress` channel; cleared once the update stops downloading.
  const [download, setDownload] = useState<DownloadProgress | undefined>();
  const [manualReason, setManualReason] = useState<UpdateStatusPayload['manualReason']>();
  // Personal builds: why the last explicit restart did not happen. Any later status push clears it.
  const [relaunchBlock, setRelaunchBlock] = useState<ManualRelaunchBlock | null>(null);
  // Personal builds: a restart is waiting for running work to end (asked for after a refusal).
  const [relaunchWhenIdle, setRelaunchWhenIdle] = useState(false);

  useEffect(() => {
    const api = window.electronAPI;
    if (!api?.getUpdateStatus || !api.onUpdateStatus) return undefined;
    // Query initial status — catches 'ready' set before this hook mounted
    api.getUpdateStatus().then((initial) => {
      if (initial && typeof initial.status === 'string') {
        setStatus(initial.status as UpdateStatusPayload['status']);
        if (initial.version) setVersion(initial.version);
        setDisplayVersion(initial.displayVersion);
        setErrorCode(initial.errorCode);
        setDownloadUrl(initial.downloadUrl);
        setManualReason(initial.manualReason);
        setRelaunchWhenIdle(initial.status === 'ready' && initial.relaunchWhenIdle === true);
      }
    }).catch(() => {});

    // Subscribe to future status changes
    const unsubscribe = api.onUpdateStatus((payload) => {
      if (payload && typeof payload.status === 'string') {
        setStatus(payload.status);
        if (payload.version) {
          setVersion(payload.version);
        }
        // A payload without a label (e.g. downloading) clears the previous one; it never outlives its version.
        setDisplayVersion(payload.displayVersion);
        setErrorCode(payload.errorCode);
        setDownloadUrl(payload.downloadUrl);
        setManualReason(payload.manualReason);
        setRelaunchBlock(payload.status === 'ready' ? normalizeManualRelaunchBlock(payload.relaunchBlock) : null);
        setRelaunchWhenIdle(payload.status === 'ready' && payload.relaunchWhenIdle === true);
        setProgress(typeof payload.progress === 'number' ? payload.progress : undefined);
        if (payload.status !== 'downloading' && payload.status !== 'superseding')
          setDownload(undefined);
      }
    });
    const unsubscribeProgress = api.onAppUpdateProgress?.((payload) => {
      if (payload?.download) setDownload(payload.download);
    });

    return () => {
      unsubscribe();
      unsubscribeProgress?.();
    };
  }, []);

  return { status, version, displayVersion, errorCode, progress, downloadUrl, download, manualReason, relaunchBlock, relaunchWhenIdle };
}
