import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createCompanionLifeScheduleReader } from '../../maker-ipc/companionLifeSchedule.js';
import { createCompanionMedia } from '../../companion-media/index.js';
import { prepareCompanionScheduleScene } from '../scheduleAdapter.js';

const at = Date.parse('2026-12-31T15:30:00Z');
const minute = 60_000;
const slot = { date: '2026-12-31', timezone: 'Asia/Shanghai', start: '23:00', end: '24:00' };
const soul = 'Explicit fixture role';
const soulSha256 = createHash('sha256').update(soul).digest('hex');
const source = { id: 'public-fixture', version: 'v1', sampledAt: at - minute, validUntil: at + 15 * minute };
const event = {
  kind: 'public-event', id: 'fixture-record', cityId: 'cn-shanghai', timezone: slot.timezone,
  localDate: slot.date, startsAt: at - 30 * minute, endsAt: at + 30 * minute, summary: 'Public fixture', source,
};
const selection = {
  city: { id: event.cityId, timezone: slot.timezone }, capturedAt: at, records: [event],
  approvedSources: [{ id: source.id, version: source.version, kinds: ['public-event'] as const }],
};
const binding = { ownerRoot: 'test-owner', botHome: 'test-bot', soulSha256 };

/**
 * 测试价值
 * - 生产入口与可观察结果：prepareCompanionScheduleScene and createCompanionLifeScheduleReader share the exact approved scene.
 * - Bug／规则依据：H19 requires source provenance and native slot/owner fencing.
 * - 现有覆盖缺口：scene selection alone does not exercise actual optional reader attachment.
 * - 最小失败输入：a model-written scene field or a different slot attempts to reuse the accepted source.
 * - tier：unit plus existing plan-file shape on the local filesystem, no partner or database.
 * - 实测耗时：定向三文件 Vitest 约 1 秒。
 */
it('passes the exact capture through generation and same-slot reads, and revokes it', () => {
  let current = true;
  const prepared = prepareCompanionScheduleScene({ binding, slot, selection, isCurrent: () => current })!;
  expect(prepared.generatorInput.context.publicItems).toEqual([event]);
  expect(prepared.read({ ...binding, slot, at: at + minute })).toBe(prepared.generatorInput);
  expect(prepared.read({ ...binding, slot: { ...slot, start: '23:10' }, at })).toBeUndefined();
  expect(prepared.read({ ...binding, ownerRoot: 'other-owner', slot, at })).toBeUndefined();
  expect(prepared.read({ ...binding, botHome: 'other-bot', slot, at })).toBeUndefined();
  expect(prepared.read({ ...binding, soulSha256: 'a'.repeat(64), slot, at })).toBeUndefined();
  expect(prepared.read({ ...binding, slot, at: source.validUntil })).toBeUndefined();
  expect(prepared.read({ ...binding, slot, at: at + 30 * minute })).toBeUndefined();
  current = false;
  expect(prepared.read({ ...binding, slot, at })).toBeUndefined();
});

it('returns no generation input for an unmatched range or missing approved source', () => {
  expect(prepareCompanionScheduleScene({
    binding, slot: { ...slot, end: '23:30' }, selection, isCurrent: () => true,
  })).toBeUndefined();
  expect(prepareCompanionScheduleScene({
    binding, slot, selection: { ...selection, approvedSources: [] }, isCurrent: () => true,
  })).toBeUndefined();
});

it('attaches only host data after real plan validation and preserves activity after expiry', async () => {
  const ownerRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'life-scene-reader-')));
  const botHome = path.join(ownerRoot, 'bots', 'test-fixture');
  const workspace = path.join(botHome, 'workspace');
  const scene = prepareCompanionScheduleScene({ binding: { ownerRoot, botHome, soulSha256 }, slot, selection, isCurrent: () => true })!;
  try {
    await mkdir(path.join(workspace, '.cindy'), { recursive: true });
    await mkdir(path.join(workspace, 'life-schedule'));
    await writeFile(path.join(workspace, '.cindy', 'companion-life-schedule.json'), JSON.stringify({ version: 1, timezone: slot.timezone }));
    const file = path.join(workspace, 'life-schedule', slot.date + '.json');
    const plan = {
      kind: 'plan', date: slot.date, timezone: slot.timezone, provenance: { rule: 'current-soul-v1', soulSha256 },
      activities: [
        { start: '00:00', end: '23:00', activity: 'Fixture morning' },
        { start: slot.start, end: slot.end, activity: 'Fictional fixture', scene: { sceneId: 'forged' } },
      ],
    };
    await writeFile(file, JSON.stringify(plan));
    let now = at;
    const settings = { ownerRoot, botHome, isCurrent: () => true, now: () => new Date(now) };
    const ordinary = createCompanionLifeScheduleReader(settings);
    const read = createCompanionLifeScheduleReader({ ...settings, readScene: scene.read });
    expect((await ordinary(soul))?.scene).toBeUndefined();
    expect((await read(soul))?.scene).toBe(scene.generatorInput);
    const scope = { ownerId: 'owner', botId: 'bot', sessionId: 'session' };
    let context = { ...scope, generation: 1, soul };
    let readScene = scene.read;
    const sharedReader = createCompanionLifeScheduleReader({ ...settings, readScene: input => readScene(input) });
    const media = createCompanionMedia({
      getContext: () => context, now: settings.now, readLifeSchedule: sharedReader,
      getAsset: () => ({ ...scope, id: 'reply', producerJobId: 'job', purpose: 'reply', mime: 'image/png' }),
      getCommittedMedia: () => undefined,
    });
    const request = { id: 'job', kind: 'candid', useLifeState: true } as const;
    const job = (await media.prepare(request))!;
    expect(job.life.scene).toBe(scene.generatorInput);
    expect(await media.authorizeCommit(job, 'reply')).toBeDefined();
    const newerSource = { ...source, version: 'v2' };
    const newer = prepareCompanionScheduleScene({
      binding: { ownerRoot, botHome, soulSha256 }, slot, isCurrent: () => true,
      selection: { ...selection, records: [{ ...event, source: newerSource }],
        approvedSources: [{ ...selection.approvedSources[0], version: newerSource.version }] },
    })!;
    readScene = newer.read;
    expect((await media.prepare(request))?.life.scene).toBe(newer.generatorInput);
    expect(await media.authorizeCommit(job, 'reply')).toBeUndefined();
    readScene = () => ({ ...scene.generatorInput });
    expect((await sharedReader(soul))?.scene).toBeUndefined();
    const otherOwner = prepareCompanionScheduleScene({
      binding: { ownerRoot: 'different-owner', botHome, soulSha256 }, slot, selection, isCurrent: () => true,
    })!;
    readScene = () => otherOwner.generatorInput;
    expect((await sharedReader(soul))?.scene).toBeUndefined();
    readScene = scene.read;
    context = { ...context, generation: 2 };
    expect(await media.authorizeCommit(job, 'reply')).toBeUndefined();
    context = { ...context, generation: 1 };
    const unavailable = createCompanionLifeScheduleReader({
      ...settings, readScene() { throw Error('Optional scene unavailable'); },
    });
    expect(await unavailable(soul)).toEqual({ ...slot, activity: 'Fictional fixture' });
    expect(await read('Different profile')).toBeUndefined();
    now = source.validUntil;
    expect(await read(soul)).toEqual({ ...slot, activity: 'Fictional fixture' });
    expect(await media.authorizeCommit(job, 'reply')).toBeUndefined();
    expect((await media.prepare(request))?.life.scene).toBeUndefined();
    now = at;
    plan.activities[0].end = '22:58';
    await writeFile(file, JSON.stringify(plan));
    expect(await read(soul)).toBeUndefined();
  } finally {
    await rm(ownerRoot, { recursive: true, force: true });
  }
});
