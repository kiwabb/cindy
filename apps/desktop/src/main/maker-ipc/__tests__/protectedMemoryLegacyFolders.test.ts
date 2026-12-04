import { mkdtemp, mkdir, realpath, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createLegacyMemoryFolderOpener } from '../protectedMemoryLegacyFolders.js';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'private-memory-folders-')));
  roots.push(root);
  const legacy = path.join(root, 'bots', 'bot', 'memories');
  await mkdir(legacy, { recursive: true });
  return { root, legacy };
}

it('opens only a derived existing directory and reports shell failures', async () => {
  const { root, legacy } = await fixture();
  const openPath = vi.fn(async () => '');
  const open = createLegacyMemoryFolderOpener({ capture: async () => ({ root, assertCurrent() {} }), openPath });
  await open('bot');
  expect(openPath).toHaveBeenCalledWith(legacy);
  await expect(open('../bot')).rejects.toThrow('COMPANION_PRIVATE_STORE_REQUIRED');
  openPath.mockResolvedValueOnce('desktop refused');
  await expect(open('bot')).rejects.toThrow('COMPANION_LEGACY_FOLDER_OPEN_FAILED');
});

it('refuses a linked directory and does not open after the owner changes', async () => {
  const { root, legacy } = await fixture();
  await rm(legacy, { recursive: true });
  await symlink(root, legacy);
  const openPath = vi.fn(async () => '');
  const open = createLegacyMemoryFolderOpener({ capture: async () => ({ root, assertCurrent() {} }), openPath });
  await expect(open('bot')).rejects.toThrow('COMPANION_PRIVATE_STORE_REQUIRED');
  expect(openPath).not.toHaveBeenCalled();
  await rm(legacy); await mkdir(legacy);
  let checks = 0;
  const stale = createLegacyMemoryFolderOpener({ capture: async () => ({ root, assertCurrent() { if (++checks > 1) throw Error('OWNER_CHANGED'); } }), openPath });
  await expect(stale('bot')).rejects.toThrow('OWNER_CHANGED');
  expect(openPath).not.toHaveBeenCalled();
});
