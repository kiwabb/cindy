import { describe, expect, it } from 'vitest';
import {
  createCompanionMedia,
  type CompanionContext,
  type CompanionLifeSlot,
  type CompanionMediaAsset,
  type CommittedCompanionMedia,
} from '../index.js';

function fixture() {
  const context: CompanionContext = {
    ownerId: 'owner-a', botId: 'bot-a', sessionId: 'chat-a', generation: 1, soul: 'active role',
  };
  const slot: CompanionLifeSlot = {
    date: '2026-11-30', timezone: 'Asia/Shanghai', start: '15:00', end: '16:00', activity: '泡杯茶',
  };
  const claims = { jobId: 'job-a', messageId: 'msg-a', assetId: 'asset-a' };
  const { ownerId, botId, sessionId } = context;
  const scope = { ownerId, botId, sessionId };
  const committed: CommittedCompanionMedia = {
    ...scope, ...claims, kind: 'selfie', role: 'assistant', attachmentAssetIds: ['asset-a'],
    committedAt: 100,
  };
  const assets = new Map<string, CompanionMediaAsset>([
    ['asset-a', { ...scope, id: 'asset-a', purpose: 'reply', mime: 'image/png', producerJobId: 'job-a' }],
    ['portrait', { ...scope, id: 'portrait', purpose: 'reference', mime: 'image/jpeg' }],
  ]);
  const state = {
    now: new Date('2026-11-30T07:30:00Z'),
    context: context as CompanionContext | undefined,
    slot: slot as CompanionLifeSlot | undefined,
    committed: committed as CommittedCompanionMedia | undefined,
    readSlot: async (_soul: string, _at: Date): Promise<CompanionLifeSlot | undefined> => state.slot,
  };
  const media = createCompanionMedia({
    getContext: () => state.context,
    now: () => state.now,
    readLifeSchedule: (soul, at) => state.readSlot(soul, at),
    getAsset: (_scope, id) => assets.get(id),
    getCommittedMedia: (_scope, _messageId) => state.committed,
  });
  return { media, state, context, slot, claims, committed, assets };
}

describe('companion media host contracts', () => {
  it('derives the fictional snapshot using current SOUL and the same Shanghai slot for chat and photo', async () => {
    const { media, state, slot } = fixture();
    state.readSlot = async (soul, at) => soul === 'active role' && at.toISOString() === '2026-11-30T07:30:00.000Z'
      ? slot : undefined;
    const life = await media.readLifeState();
    const job = await media.prepare({ id: 'job-a', kind: 'selfie', referenceAssetId: 'portrait', useLifeState: true });
    expect(life?.plan).toEqual({ ...slot, source: 'verified-life-plan' });
    expect(job?.life).toEqual(life);
    expect(JSON.stringify(life)).not.toContain('active role');
    state.slot = undefined;
    state.readSlot = async () => state.slot;
    expect(await media.readLifeState()).toMatchObject({ kind: 'fictional', plan: undefined });
    expect(await media.prepare({ id: 'job-a', kind: 'candid', useLifeState: true })).toBeUndefined();
    expect(await media.prepare({ id: 'job-a', kind: 'candid', useLifeState: false })).toBeDefined();
  });

  it.each(['slot', 'role', 'owner', 'generation', 'cancel', 'reference'] as const)(
    'refuses a prepared result after %s changes', async (change) => {
      const { media, state, context, slot, assets } = fixture();
      const abort = new AbortController();
      const job = await media.prepare({ id: 'job-a', kind: 'selfie', referenceAssetId: 'portrait', useLifeState: true }, abort.signal);
      expect(job).toBeDefined();
      if (!job) return;
      expect(await media.commitIfCurrent(job, 'asset-a', () => true, abort.signal)).toBe(true);
      switch (change) {
        case 'slot':
          state.now = new Date('2026-11-30T08:00:00Z');
          state.slot = { ...slot, start: '16:00', end: '17:00' };
          break;
        case 'role': state.context = { ...context, soul: 'new role' }; break;
        case 'owner': state.context = { ...context, ownerId: 'owner-b' }; break;
        case 'generation': state.context = { ...context, generation: 2 }; break;
        case 'cancel': abort.abort(); break;
        case 'reference': assets.delete('portrait'); break;
      }
      let published = false;
      expect(await media.commitIfCurrent(job, 'asset-a', () => {
        published = true;
        return true;
      }, abort.signal)).toBe(false);
      expect(published).toBe(false);
    },
  );

  it('discards a context read that overlaps an account switch, even if the slot lookup resolves', async () => {
    const { media, state, context, slot } = fixture();
    state.readSlot = async () => {
      state.context = { ...context, ownerId: 'owner-b' };
      return slot;
    };
    expect(await media.readLifeState()).toBeUndefined();
  });

  it('discards an old slot returned after the Shanghai slot boundary', async () => {
    const { media, state, slot } = fixture();
    state.readSlot = async () => {
      state.now = new Date('2026-11-30T08:00:00Z');
      return slot;
    };
    expect(await media.readLifeState()).toBeUndefined();
  });

  it('rejects model paths, missing reference IDs, and a reference from another bot', async () => {
    const { media, assets } = fixture();
    const request = { id: 'job-a', kind: 'selfie', useLifeState: true } as const;
    expect(await media.prepare({ ...request, referenceAssetId: '/tmp/portrait.png' })).toBeUndefined();
    expect(await media.prepare({ ...request, referenceAssetId: 'missing' })).toBeUndefined();
    const job = await media.prepare({ ...request, referenceAssetId: 'portrait' });
    expect(job).toBeDefined();
    if (job) {
      expect(await media.commitIfCurrent(job, '/tmp/result.mp3', () => true)).toBe(false);
      expect(await media.commitIfCurrent(job, 'portrait', () => true)).toBe(false);
    }
    assets.set('portrait', { ...assets.get('portrait')!, botId: 'bot-b' });
    expect(await media.prepare({ ...request, referenceAssetId: 'portrait' })).toBeUndefined();
  });

  it('returns the publisher result and requires a matching producer and media type', async () => {
    const { media, assets } = fixture();
    const job = await media.prepare({ id: 'job-a', kind: 'voice', useLifeState: false });
    expect(job).toBeDefined();
    if (!job) return;
    const asset = assets.get('asset-a')!;
    expect(await media.commitIfCurrent(job, asset.id, () => true)).toBe(false);
    assets.set(asset.id, { ...asset, mime: 'audio/mpeg', producerJobId: 'job-b' });
    expect(await media.commitIfCurrent(job, asset.id, () => true)).toBe(false);
    assets.set(asset.id, { ...asset, mime: 'audio/mpeg' });
    expect(await media.commitIfCurrent(job, asset.id, () => false)).toBe(false);
    expect(await media.commitIfCurrent(job, asset.id, current => current.mime === 'audio/mpeg')).toBe(true);
  });

  it('projects only durable assistant media and deduplicates by message and asset; retention is a view', () => {
    const { media, claims, state, committed, assets } = fixture();
    for (const row of [undefined, { ...committed, jobId: 'job-b' }, { ...committed, role: 'user' },
      { ...committed, attachmentAssetIds: [] }, { ...committed, ownerId: 'owner-b' },
      { ...committed, sessionId: 'chat-b' }, { ...committed, kind: 'voice' }] as const) {
      state.committed = row;
      expect(media.projectAlbum([claims])).toEqual([]);
    }
    state.committed = committed;
    expect(media.projectAlbum([claims, claims])).toEqual([
      { ...claims, kind: 'selfie', mime: 'image/png', committedAt: 100 },
    ]);
    expect(media.projectAlbum([claims], { visibleSince: 101 })).toEqual([]);
    expect(assets.has('asset-a')).toBe(true);
    expect(media.projectAlbum([claims])).toHaveLength(1);
    assets.delete('asset-a');
    expect(media.projectAlbum([claims])).toEqual([]);
  });
});
