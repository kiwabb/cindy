import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { prepareCompanionScheduleScene } from '../../companion-life-context/scheduleAdapter.js';
import type { ScenePublicationWindow } from '../../companion-life-context/publicationWindow.js';
import { createNativeCompanionMedia, type NativeTarget, type NativeMediaRow } from '../nativeHost.js';

const photo = { id: 'photo', mime: 'image/png', url: 'cindy-media://blobs/photo.png' };
const target: NativeTarget = {
  ownerId: 'owner-a', botId: 'bot-a', sessionId: 'chat-a', generation: 1, soul: 'effective SOUL',
  clearBoundary: null, rewindGeneration: 0, agentKind: 'pi',
};

function fixture(withScene = false) {
  let now = new Date('2026-11-30T07:30:00Z');
  let current = true;
  let session = target;
  let fail = false;
  let duringWrite: (() => void) | undefined;
  let publicationWindow: ScenePublicationWindow | undefined;
  const rows = new Map<string, NativeMediaRow>();
  const committed = new Set<string>();
  const assets = new Map([[photo.id, photo]]);
  const slot = { date: '2026-11-30', timezone: 'Asia/Shanghai', start: '15:00', end: '16:00', activity: '泡茶' };
  const sceneBinding = { ownerRoot: 'owner-a', botHome: 'bot-a', soulSha256: createHash('sha256').update(target.soul).digest('hex') };
  const at = now.getTime();
  const until = at + 1_000;
  const scene = withScene ? prepareCompanionScheduleScene({
    binding: sceneBinding, slot, isCurrent: () => current,
    selection: { city: { id: 'cn-shanghai', timezone: slot.timezone }, capturedAt: at,
      approvedSources: [{ id: 'fixture', version: 'v1', kinds: ['public-event'] }],
      records: [{ kind: 'public-event', id: 'event', cityId: 'cn-shanghai', timezone: slot.timezone,
        localDate: slot.date, startsAt: at - 1_000, endsAt: until, summary: 'Fixture',
        source: { id: 'fixture', version: 'v1', sampledAt: at, validUntil: until } }],
    },
  }) : undefined;
  const host = createNativeCompanionMedia({
    isCurrent: () => current,
    readTarget: async () => session,
    now: () => now,
    readLifeSchedule: async (soul, time) => soul === target.soul
      ? { ...slot, scene: scene?.read({ ...sceneBinding, slot, at: time.getTime() }) } : undefined,
    readAsset: async (_target, id, purpose, _jobId, messageId) =>
      purpose !== 'committed' || (messageId && committed.has(messageId)) ? assets.get(id) : undefined,
    lock: async action => action(),
    readRow: async (clientId) => rows.get(clientId),
    listRows: async page => {
      const candidates = [...rows.values()].filter(row =>
        (page.messageId === undefined || row.id === page.messageId) &&
        (page.visibleSince === undefined || row.createdAt >= page.visibleSince) &&
        (!page.before || row.createdAt < page.before.createdAt ||
          (row.createdAt === page.before.createdAt && row.id < page.before.messageId)))
        .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
        .slice(0, page.limit);
      const last = candidates.at(-1);
      return { rows: candidates, before: candidates.length === page.limit && last
        ? { createdAt: last.createdAt, messageId: last.id } : undefined };
    },
    write: async (body, check, _target, _signal, newAssetId, window) => {
      publicationWindow = window;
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
    host, rows, assets, committed, scene,
    switchAway: () => { current = false; },
    advanceSlot: () => { now = new Date('2026-11-30T08:00:00Z'); },
    expireScene: () => { now = new Date(until); },
    publicationWindow: () => publicationWindow,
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
    expect(await host.readAlbum({ limit: 10 })).toMatchObject([{ jobId: 'job-a', assetId: photo.id, caption: '窗边' }]);
    expect(await host.reopenAlbumPhoto('persisted-row')).toBe('![照片](cindy-media://blobs/photo.png)');
    expect(await host.reopenAlbumPhoto('other-row')).toBeUndefined();
    assets.delete(photo.id);
    expect(await host.reopenAlbumPhoto('persisted-row')).toBeUndefined();
    assets.set(photo.id, photo);
    expect(await host.readAlbum({ limit: 10, visibleSince: Number.MAX_SAFE_INTEGER })).toEqual([]);
    expect(assets.has(photo.id)).toBe(true);
  });

  // Regression: unavailable recent assets must not hide an older visible photo (unit tier).
  it('continues through equal-timestamp pages of unavailable assets', async () => {
    const { host, rows } = fixture();
    for (let i = 0; i < 31; i++) {
      const id = String(i).padStart(2, '0');
      const assetId = i === 0 ? photo.id : `missing-${id}`;
      rows.set(`host-companion-media-job-${id}`, {
        id, clientId: `host-companion-media-job-${id}`, role: 'assistant', createdAt: 100,
        content: `caption\n\n![照片](${photo.url})`,
        agentMeta: { companionMedia: { version: 1, kind: 'candid', assetId } },
      });
    }
    expect(await host.readAlbum({ limit: 5 })).toMatchObject([{ messageId: '00', assetId: photo.id }]);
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

  it('blocks publication when approved scene sources expire during the guarded write in the same slot', async () => {
    const f = fixture(true);
    const job = await f.host.prepare({ id: 'job-a', kind: 'candid', useLifeState: true });
    expect(job?.job.life.scene).toBe(f.scene?.generatorInput);
    if (!job?.job.life.scene) throw Error('missing fixture scene');
    f.during(f.expireScene);
    await expect(f.host.publish(job, photo.id, '')).rejects.toThrow('COMPANION_MEDIA_STALE');
    expect(f.publicationWindow()).toEqual({ ...job.job.life.scene.slot, validUntil: Date.parse('2026-11-30T07:30:01Z') });
    expect(f.rows.size).toBe(0);
    expect((await f.host.readLifeState())?.plan?.activity).toBe('泡茶');
  });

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
