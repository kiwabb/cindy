import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { withSecurityBoundaryLock } from '../device-link/crossProcessLock.js';

/** One recoverable security-boundary lock shared by every memory operation for an owner/bot. */
export async function withOwnerBotMemoryLock<T>(root: string, botId: string, assertCurrent: () => void,
  work: () => Promise<T>, waitMs?: number): Promise<T> {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(botId)) throw new Error('COMPANION_PRIVATE_STORE_REQUIRED');
  assertCurrent();
  if (await fs.realpath(root) !== root) throw new Error('COMPANION_PRIVATE_STORE_REQUIRED');
  const directory = path.join(root, 'personal-memory-locks');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(directory) !== directory ||
      (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) throw new Error('COMPANION_PRIVATE_STORE_REQUIRED');
  assertCurrent();
  const lockPath = path.join(directory, `${createHash('sha256').update(botId).digest('hex')}.lock`);
  return withSecurityBoundaryLock(lockPath, { label: 'personal memory', ...(waitMs === undefined ? {} : { waitMs }) }, async status => {
    if (!status.held) throw new Error('COMPANION_MEMORY_LOCK_UNAVAILABLE');
    assertCurrent();
    const result = await work();
    assertCurrent();
    return result;
  });
}
