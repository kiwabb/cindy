import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { formatMemoryIndex, MemoryStorage } from './storage.js';

it('projects the same index as the normal store without rebuilding it', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'memory-index-'));
  try {
    const storage = new MemoryStorage(dir);
    await storage.init('bot:test');
    await storage.write({ type: 'user', name: 'tea', title: 'Tea', description: 'Prefers tea', body: 'Tea' });
    await storage.write({ type: 'project', name: 'plan', title: 'Plan', description: 'Current work', body: 'Work' });
    await storage.write({ type: 'digest', name: 'hidden', title: 'Digest', description: 'Not an index entry', body: 'Hidden' });
    const projected = formatMemoryIndex(await new MemoryStorage(dir).list());
    expect(projected).toBe(await storage.getIndex());
    expect(projected).toContain('[user_tea.md] Tea — Prefers tea');
    expect(projected).toContain('[project_plan.md] Plan — Current work');
    expect(projected).not.toContain('digest_hidden');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
