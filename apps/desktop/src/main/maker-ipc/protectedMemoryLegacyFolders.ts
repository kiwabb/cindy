import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { buildBotMemoryScopeKey, memoryScopeDirName } from '@cindy/maker-core';

/** The renderer supplies only botId; paths are derived from the captured local owner. */
export function createLegacyMemoryFolderOpener(deps: {
  capture(botId: string): Promise<{ root: string; assertCurrent(): void }>;
  openPath(path: string): Promise<string>;
}) {
  return async (botId: string): Promise<void> => {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(botId)) throw Error('COMPANION_PRIVATE_STORE_REQUIRED');
    const owner = await deps.capture(botId);
    owner.assertCurrent();
    const root = path.resolve(owner.root);
    if (root !== owner.root || await realpath(root) !== root) throw Error('COMPANION_PRIVATE_STORE_REQUIRED');
    const candidates = [path.join(root, 'bots', botId, 'memories'),
      path.join(root, 'maker-memory', memoryScopeDirName(buildBotMemoryScopeKey(botId)))];
    const existing: string[] = [];
    for (const candidate of candidates) {
      let stat;
      try { stat = await lstat(candidate); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
      owner.assertCurrent();
      if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(candidate) !== candidate)
        throw Error('COMPANION_PRIVATE_STORE_REQUIRED');
      existing.push(candidate);
    }
    if (!existing.length) throw Error('COMPANION_LEGACY_FOLDERS_UNAVAILABLE');
    for (const candidate of existing) {
      owner.assertCurrent();
      const error = await deps.openPath(candidate);
      owner.assertCurrent();
      if (error) throw Error('COMPANION_LEGACY_FOLDER_OPEN_FAILED');
    }
  };
}
