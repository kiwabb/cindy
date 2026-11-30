import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import { validFileVersion, type DeviceFileResult } from '@cindy/device-link';
import { getActiveAppSession } from '../appSessionState';
import { getDbClient } from '../localDb/client/current';
import {
  integrationCacheGet,
  integrationCachePut,
  integrationCacheReuse,
  supportedMime,
} from '../cindy-media/integrationCache';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime';
import { CACHE_LIMIT_BYTES } from '../cindy-media/recycler';
import {
  readVersionedRemoteFile,
  removeVersionedRemoteFile,
  writeVersionedRemoteFile,
} from '../file-browser/remote-file-cache';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from './broadcast-tap';
import { getIntegrationCacheBytes, getStorageStats, removeRefById, removeRefs } from '../cindy-media/ledger';
import { captureRemoteMediaCacheValidity, isImmutableRemoteMedia, REMOTE_MEDIA_INTEGRATION } from './remoteMediaPersistentCache';

const INTEGRATION = 'remote-file';
export type FileVersionMetadata = Pick<DeviceFileResult, 'version' | 'size' | 'mimeType'> & {
  skipCache?: boolean;
  /** Local-only guard captured before host preparation, never sent over the wire. */
  assertCacheCurrent?: () => void;
};

/** An adapter to the existing media warehouse / ordinary-file LRU, not another byte store.
 * Versions originate from host authorization/stat; same-owner previews may reuse
 * the previous version while revalidating in the background.
 * Generations guard in-flight work; stable owner IDs key the durable cache across restarts. */
export function remoteFileVersionCache(
  device: string,
  url: string,
  metadata?: FileVersionMetadata,
) {
  if (!metadata || !validFileVersion(metadata.version)) return null;
  const owner = captureDataOwnerBroadcastScope();
  const session = getActiveAppSession();
  if (!session.dataOwnerId || !isDataOwnerBroadcastScopeCurrent(owner)) return null;
  const { version, size, mimeType } = metadata;
  const source = createHash('sha256')
    .update(JSON.stringify([session.mode, session.dataOwnerId, device, url]))
    .digest('hex');
  // Direct and OSS image downloads share one index and one cleanup owner.
  const retained = mimeType.startsWith('image/') && isImmutableRemoteMedia(url);
  const integration = retained ? REMOTE_MEDIA_INTEGRATION : INTEGRATION;
  const key = retained ? `${integration}:${source}` : `${integration}:${source}:${version}`;
  const assertRetained = retained ? captureRemoteMediaCacheValidity() : () => {};
  const media = /^(image|audio|video|model)\//.test(mimeType);
  const db = media ? getDbClient().drizzle : undefined;
  const assertCurrent = () => {
    metadata.assertCacheCurrent?.();
    if (!isDataOwnerBroadcastScopeCurrent(owner)) throw new Error('FILE_PEER_CANCELLED');
    assertRetained();
  };
  return {
    async invalidate(): Promise<void> {
      assertCurrent();
      if (!media) return removeVersionedRemoteFile(source, version);
      // Expire this key only. The shared warehouse cannot prove global deletion safety.
      assertCurrent();
      await removeRefs({ refKind: 'integration-cache', refId: key }, db);
    },
    async get(): Promise<string | null> {
      assertCurrent();
      if (!media) {
        const file = await readVersionedRemoteFile(source, version, size);
        assertCurrent();
        return file;
      }
      const hit = await integrationCacheGet(key, db);
      assertCurrent();
      if (!hit || (retained && url.startsWith('cindy-media://')
        && hit.hash !== url.split('/').pop()!.split('.')[0])) return null;
      const expireHit = async (): Promise<null> => {
        assertCurrent();
        // Drop only the observed index row. Other keys and the shared bytes remain.
        await removeRefById(hit.refRowId, db);
        assertCurrent();
        return null;
      };
      const stat = await fs.lstat(hit.absPath).catch(() => null);
      assertCurrent();
      if (!stat?.isFile()) return null;
      if (stat.size !== hit.bytes) return expireHit();
      if (stat.size !== size) return null;
      // Both versioned and retained indexes point to content-addressed blobs.
      const file = await fs.open(hit.absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => null);
      if (!file) {
        assertCurrent();
        return null;
      }
      const hash = createHash('sha256');
      const probe = Buffer.alloc(Math.min(size, 4096));
      let bytesRead = 0;
      try {
        for await (const chunk of file.createReadStream({ autoClose: false })) {
          assertCurrent();
          if (bytesRead < probe.length) chunk.copy(probe, bytesRead, 0, probe.length - bytesRead);
          bytesRead += chunk.length;
          if (bytesRead > size) break;
          hash.update(chunk);
        }
      } finally {
        await file.close();
      }
      assertCurrent();
      if (bytesRead !== size || hash.digest('hex') !== hit.hash ||
          sniffMediaMime(probe, hit.mimeType) !== hit.mimeType) return expireHit();
      return hit.absPath;
    },
    async put(file: string | Buffer): Promise<void> {
      assertCurrent();
      if (Buffer.isBuffer(file) && file.length !== size) return;
      if (!media) return writeVersionedRemoteFile(source, version, file, size, assertCurrent);
      let needsReuse = false;
      if (!retained) {
        if (size > CACHE_LIMIT_BYTES || !db) return;
        const total = await getStorageStats(db);
        const retainedBytes = await getIntegrationCacheBytes(REMOTE_MEDIA_INTEGRATION, db);
        assertCurrent();
        needsReuse = size > CACHE_LIMIT_BYTES - Math.max(0, total.cacheBytes - retainedBytes);
      }
      // Bounded sniff; never load a large media file into main-process memory.
      let verified: string | null;
      if (Buffer.isBuffer(file)) {
        verified = sniffMediaMime(file.subarray(0, 4096), mimeType);
      } else {
        const handle = await fs.open(file, 'r');
        try {
          const probe = Buffer.alloc(Math.min(size, 4096));
          const { bytesRead } = await handle.read(probe, 0, probe.length, 0);
          verified = sniffMediaMime(probe.subarray(0, bytesRead), mimeType);
        } finally {
          await handle.close();
        }
      }
      assertCurrent();
      if (!verified || !supportedMime(verified)) return;
      if (needsReuse && db) {
        const digest = createHash('sha256');
        if (Buffer.isBuffer(file)) digest.update(file);
        else {
          const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            const stat = await handle.stat();
            if (!stat.isFile() || stat.size !== size) return;
            let bytesRead = 0;
            for await (const chunk of handle.createReadStream({ autoClose: false })) {
              assertCurrent();
              bytesRead += chunk.length;
              if (bytesRead > size) return;
              digest.update(chunk);
            }
            if (bytesRead !== size) return;
          } finally {
            await handle.close();
          }
        }
        await integrationCacheReuse({ hash: digest.digest('hex'), bytes: size, mimeType: verified,
          cacheKey: key, integration, assertStillValid: assertCurrent }, db);
        return;
      }
      const written = await integrationCachePut(
        {
          cacheKey: key,
          integration,
          ...(typeof file === 'string' ? { filePath: file } : { buffer: file }),
          mimeType: verified,
          assertStillValid: assertCurrent,
        },
        db,
      );
      assertCurrent();
      if (retained) {
        if (url.startsWith('cindy-media://') && written.hash !== url.split('/').pop()!.split('.')[0])
          await written.rollbackRef();
        return;
      }
    },
  };
}
