import { createHash } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { readCompanionPhotoProjection } from '../photoProjection.desktop.js';

const fixture = vi.hoisted(() => {
  const limit = vi.fn();
  const query = { from: () => query, innerJoin: () => query, where: () => query, limit };
  return { limit, snapshot: { client: { drizzle: { select: () => query } } }, revoked: false };
});
vi.mock('../../appSessionState.js', () => ({ isAppSessionBoundaryPending: () => fixture.revoked }));
vi.mock('../../cindy-media/blobStore.desktop.js', () => ({
  blobUrl: (hash: string, ext: string) => `cindy-media://blobs/${hash}${ext}`,
  mimeForExt: (ext: string) => ext === '.png' ? 'image/png' : ext === '.jpg' ? 'image/jpeg' : null,
}));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => fixture.snapshot }));

const hash = 'a'.repeat(64);
const content = '原来的江晶晶回复，不含照片链接';
const digest = createHash('sha256').update(content).digest('hex');
const row = {
  id: 'same-assistant-row', content, hash, jobId: 'prepared-invocation', digest,
  ext: '.png', mimeType: 'image/png', size: 2048,
  metadata: JSON.stringify({ companionPhoto: { version: 1, assetId: hash, jobId: 'prepared-invocation' } }),
};
const read = (authorizeAttachment = () => true) => readCompanionPhotoProjection({
  sessionId: 'canonical', clientId: 'same-client-id',
  isCurrent: () => !fixture.revoked, authorizeAttachment,
});

beforeEach(() => {
  fixture.revoked = false;
  fixture.limit.mockReset().mockResolvedValue([row]);
});

it('projects only the original row and its matching managed photo receipt', async () => {
  await expect(read()).resolves.toEqual({ messageId: 'same-assistant-row',
    url: `cindy-media://blobs/${hash}.png`, mimeType: 'image/png', size: 2048,
    receipt: JSON.stringify(['same-assistant-row', 'prepared-invocation', hash, digest]),
  });
});

it('rejects missing, forged, edited and non-image attachments', async () => {
  for (const changed of [
    { metadata: null },
    { metadata: JSON.stringify({ companionPhoto: { version: 1, assetId: hash, jobId: 'wrong-invocation' } }) },
    { hash: 'b'.repeat(64) },
    { content: 'edited assistant response' },
    { mimeType: 'audio/mpeg' },
    { ext: '.gif' },
    { size: 0 },
  ]) {
    fixture.limit.mockReset().mockResolvedValueOnce([{ ...row, ...changed }]);
    await expect(read()).resolves.toBeUndefined();
  }
  await expect(read(() => false)).resolves.toBeUndefined();
});

it('does not return a receipt if its owner is revoked during the read', async () => {
  fixture.limit.mockImplementationOnce(async () => { fixture.revoked = true; return [row]; });
  await expect(read()).resolves.toBeUndefined();
});
