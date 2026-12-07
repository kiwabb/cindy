import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { withSecurityBoundaryLock } from '../device-link/crossProcessLock.js';
import { assertId, type Scope } from './types.js';

/** Serialize contextual publication with authorization and private-data mutations across processes. */
export async function withContextualPublicationLock<T>(ownerRoot: string, scope: Scope, task: () => Promise<T>): Promise<T> {
  assertId(scope.ownerId);
  assertId(scope.botId);
  if (!path.isAbsolute(ownerRoot) || realpathSync(ownerRoot) !== ownerRoot) {
    throw new Error('COMPANION_PRIVATE_ROOT_REDIRECTED');
  }
  const directory = path.join(ownerRoot, 'companion-state');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  if (await fs.realpath(directory) !== directory) throw new Error('COMPANION_PRIVATE_ROOT_REDIRECTED');
  const key = createHash('sha256').update(JSON.stringify([scope.ownerId, scope.botId])).digest('hex');
  return withSecurityBoundaryLock(path.join(directory, `${key}-contextual-publication.lock`),
    { label: 'companion-contextual-publication' }, async status => {
      if (!status.held) throw new Error('COMPANION_CONTEXTUAL_PUBLICATION_LOCK_UNAVAILABLE');
      return task();
    });
}
