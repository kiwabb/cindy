import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BOT_MEMORY_CHANGED } from '../../../shared/botMemory.js';

const worker = vi.hoisted(() => ({ bind: vi.fn() }));
vi.mock('../protectedMemoryWorker.desktop.js', () => ({ protectedMemoryWorker: worker }));
import { createProtectedBotMemorySettingsService } from '../protectedBotMemorySettings.desktop.js';

const record = {
  filename: 'user_fruit.md', slug: 'fruit', sizeBytes: 4, body: '梨',
  frontmatter: { type: 'user' as const, title: '水果', description: '水果', updatedAt: '2026-01-01T00:00:00.000Z' },
};

describe('protected private memory settings', () => {
  beforeEach(() => worker.bind.mockReset());

  it('shows only visible private memories without requiring automatic memory authorization', async () => {
    worker.bind.mockResolvedValue({
      canonicalSessionId: 'session', assertCurrent() {},
      userVisibleSnapshot: async () => ({ revision: 1, records: [record] }),
      snapshot: async () => ({ revision: 1, records: [record, { ...record, filename: 'user_hidden.md', body: 'hidden' }] }),
    });
    const service = createProtectedBotMemorySettingsService(async () => {});
    expect(await service.list('bot')).toEqual([{
      filename: record.filename, type: 'user', title: '水果', preview: '梨', updatedAt: record.frontmatter.updatedAt,
    }]);
  });

  it('reports a concurrent worker edit as the existing memory-changed error', async () => {
    const conflict = Object.assign(new Error('worker conflict'), { code: 'version-conflict' });
    worker.bind.mockResolvedValue({
      canonicalSessionId: 'session', assertCurrent() {},
      userRead: async () => record,
      userUpdate: async () => { throw conflict; },
    });
    const service = createProtectedBotMemorySettingsService(async () => {});
    await expect(service.update({
      botId: 'bot', filename: record.filename, title: '水果', body: '苹果', expectedUpdatedAt: record.frontmatter.updatedAt,
    })).rejects.toThrow(BOT_MEMORY_CHANGED);
  });

  it('requires staging review instead of reporting a protected deletion as successful', async () => {
    const blocked = Object.assign(new Error('staging review required'), { code: 'COMPANION_STAGING_REVIEW_REQUIRED' });
    worker.bind.mockResolvedValue({
      canonicalSessionId: 'session', assertCurrent() {},
      userRead: async () => record,
      userDelete: async () => { throw blocked; },
    });
    const service = createProtectedBotMemorySettingsService(async () => {});
    await expect(service.delete({
      botId: 'bot', filename: record.filename, expectedUpdatedAt: record.frontmatter.updatedAt,
    })).rejects.toThrow('COMPANION_STAGING_REVIEW_REQUIRED');
  });
});
