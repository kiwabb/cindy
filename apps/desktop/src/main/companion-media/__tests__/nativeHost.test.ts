import { describe, expect, it } from 'vitest';
import { createNativeCompanionMedia, type NativeTarget, type NativeMediaRow } from '../nativeHost.js';

const photo = { id: 'photo', mime: 'image/png', url: 'cindy-media://blobs/photo.png' };
const target: NativeTarget = {
  ownerId: 'owner-a', botId: 'bot-a', sessionId: 'chat-a', generation: 1, soul: 'effective SOUL',
  clearBoundary: null, rewindGeneration: 0, agentKind: 'pi',
};

function fixture() {
  let now = new Date('2026-11-30T07:30:00Z');
  let current = true;
  let session = target;
  let fail = false;
  let duringWrite: (() => void) | undefined;
  const rows = new Map<string, NativeMediaRow>();
  const committed = new Set<string>();
  const assets = new Map([[photo.id, photo]]);
  const host = createNativeCompanionMedia({
    isCurrent: () => current,
    readTarget: async () => session,
    now: () => now,
    readLifeSchedule: async (soul) => soul === target.soul ? {
      date: '2026-11-30', timezone: 'Asia/Shanghai', start: '15:00', end: '16:00', activity: '泡茶',
    } : undefined,
    readAsset: async (_target, id, purpose, _jobId, messageId) =>
      purpose !== 'committed' || (messageId && committed.has(messageId)) ? assets.get(id) : undefined,
    lock: async action => action(),
    readRow: async (clientId) => rows.get(clientId),
    listRows: async () => [...rows.values()],
    write: async (body, check, _target, _signal, newAssetId) => {
      await check();
      duringWrite?.();
      await check();
      if (fail) throw new Error('write failed');
      const row = { ...body, id: 'persisted-row' };
      rows.set(row.clientId, row);
      if (newAssetId) committed.add(row.id);
      return row;
    },
  });
  return {
    host, rows, assets, committed,
    switchAway: () => { current = false; },
    advanceSlot: () => { now = new Date('2026-11-30T08:00:00Z'); },
    clearChat: () => { session = { ...target, clearBoundary: 200 }; },
    during: (run: () => void) => { duringWrite = run; },
    failWrite: () => { fail = true; },
  };
}

describe('native companion media publication', () => {
  it('uses the saved assistant receipt to dedupe retries and project only visible photos', async () => {
    const { host, rows, assets } = fixture();
    const prepared = await host.prepare({ id: 'job-a', kind: 'candid', useLifeState: true });
    expect(prepared).toBeDefined();
    if (!prepared) return;
    expect(prepared.job.life.plan?.activity).toBe('泡茶');
    await expect(host.publish(prepared, photo.id, '窗边')).resolves.toMatchObject({ id: 'persisted-row' });
    await expect(host.publish(prepared, photo.id, '重试')).resolves.toMatchObject({ id: 'persisted-row' });
    expect(rows.size).toBe(1);
    expect(await host.readAlbum({ limit: 10 })).toMatchObject([{ jobId: 'job-a', assetId: photo.id }]);
    expect(await host.readAlbum({ limit: 10, visibleSince: Number.MAX_SAFE_INTEGER })).toEqual([]);
    expect(assets.has(photo.id)).toBe(true);
  });

  it.each(['switch', 'clear', 'slot', 'cancel', 'write-failure'] as const)(
    '%s blocks delivery and leaves an already attached asset untouched', async reason => {
      const f = fixture();
      const abort = new AbortController();
      const prepared = await f.host.prepare({ id: 'job-a', kind: 'candid', useLifeState: true }, abort.signal);
      expect(prepared).toBeDefined();
      if (!prepared) return;
      if (reason === 'switch') f.during(f.switchAway);
      if (reason === 'clear') f.during(f.clearChat);
      if (reason === 'slot') f.during(f.advanceSlot);
      if (reason === 'cancel') f.during(() => abort.abort());
      if (reason === 'write-failure') f.failWrite();
      await expect(f.host.publish(prepared, photo.id, '', abort.signal)).rejects.toThrow();
      expect(f.rows.size).toBe(0);
      expect(await f.host.readAlbum({ limit: 10 })).toEqual([]);
      expect(f.assets.has(photo.id)).toBe(true);
    },
  );

  it('recovers generated jobs only through a matching message reference', async () => {
    const { host, committed } = fixture();
    const prepared = await host.prepare({ id: 'job-a', kind: 'candid', useLifeState: false });
    if (!prepared) throw new Error('missing prepared job');
    const row = await host.publish(prepared, photo.id, '', undefined, true);
    expect(row.agentMeta.companionMedia.storage).toBe('message');
    expect(await host.findPublishedPhoto('job-a')).toEqual(row);
    committed.delete(row.id);
    expect(await host.findPublishedPhoto('job-a')).toBeUndefined();
    expect(await host.readAlbum({ limit: 10 })).toEqual([]);
  });

  it('leaves voice unavailable until a final assistant row can own the audio attachment', async () => {
    const { host, rows } = fixture();
    expect(await host.prepare({ id: 'job-a', kind: 'voice', useLifeState: false })).toBeUndefined();
    expect(rows.size).toBe(0);
  });

  it('rejects a colliding client ID with no matching host attachment receipt', async () => {
    const { host, rows } = fixture();
    const prepared = await host.prepare({ id: 'job-a', kind: 'candid', useLifeState: false });
    expect(prepared).toBeDefined();
    if (!prepared) return;
    const saved = await host.publish(prepared, photo.id, '');
    rows.set(saved.clientId, { ...saved, content: 'unrelated' });
    await expect(host.publish(prepared, photo.id, '')).rejects.toThrow('COMPANION_MEDIA_RECEIPT_MISMATCH');
    expect(await host.readAlbum({ limit: 10 })).toEqual([]);
  });
});
