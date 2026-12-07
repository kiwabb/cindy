import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import type { CreateScheduleInput, Schedule } from '@cindy/maker-scheduler';

import { EMPTY_COMPANION_CLOUD_SNAPSHOT } from '../../../shared/companionCloud.js';
import { companionHomes } from '../../companion-cloud/homes.js';
import { runMigrationReplay } from '../../localDb/migrationRunner.js';
import { createPrivatePlanning } from '../../companion-state/privatePlanning.js';
import { botProfiles, botProfileVersions, botSessionLinks, messages, sessions } from '../../localDb/schema.js';
import {
  companionAutonomousSettings, startCompanionAutonomous, createCompanionFollowUp, readCompanionOutreachNote, withCompanionFollowUps,
} from '../companionOutreachHost.js';
import { currentPersonalFollowUpBinding, withPersonalFollowUpBinding } from '../personalFollowUpBinding.js';

const h = vi.hoisted(() => ({
  db: {} as unknown, client: {} as unknown, ownerDir: '', generate: vi.fn(), publish: vi.fn(), plan: vi.fn(),
  mode: 'local' as 'local' | 'cloud', ownerScope: 'local:fixture:1', ownerId: 'owner-fixture',
}));
vi.mock('../../appSessionState.js', () => ({
  getActiveAppSession: () => ({ mode: h.mode, dataOwnerId: h.ownerId }), ownerScopedUserDataPath: () => h.ownerDir,
  activeOwnerScopeKey: () => h.ownerScope,
}));
vi.mock('../../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: () => h.ownerScope,
  isDataOwnerBroadcastScopeCurrent: (scope: string) => scope === h.ownerScope,
}));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => h.client }));
vi.mock('../../localDb/ipc/bots.js', () => ({
  readBotSettingsProfile: async () => ({ enabled: true, currentVersion: 1, identitySource: 'Fixture companion' }),
}));
vi.mock('../../localDb/ipc/messages.js', () => ({ createMessage: h.publish }));
vi.mock('../../maker-host/active-catalog.js', () => ({ getActiveCatalog: () => ({}) }));
vi.mock('../../maker-host/model-disable-store.js', () => ({ readModelDisableOverrides: () => ({}) }));
vi.mock('../../utility-model/textOneshotPinOptions.js', () => ({
  buildTextOneshotPinOptions: () => [{ agentKind: 'codex', providerId: 'fixture-provider', modelId: 'fixture-model' }],
}));
vi.mock('../../utility-model/oneshotProviderUsability.js', () => ({ hasOneshotProviderCredential: () => true }));
vi.mock('../../utility-model/oneShotCandidates.js', () => ({ requestExplicitUtilityText: h.generate }));
vi.mock('../../maker-ipc/botProjectMemory.js', () => ({
  teammateWorkspaceDir: (root: string, id: string) => join(root, 'bots', id, 'workspace'),
}));
vi.mock('../../maker-ipc/botProfileFolder.js', () => ({
  botProfileDir: (root: string, id: string) => join(root, 'bots', id),
}));
vi.mock('../../maker-ipc/companionLifeSchedule.js', () => ({
  createCompanionLifeScheduleReader: () => h.plan,
}));
vi.mock('../../maker-ipc/register.js', () => ({
  ensureSchedulerQueueRestored: async () => true,
  getSessionLastUserActionAt: () => null,
  isSchedulerTargetSessionBusy: () => false,
  withSendToSessionLock: async (_sessionId: string, run: () => Promise<unknown>) => run(),
}));

afterEach(async () => {
  vi.useRealTimers();
  vi.clearAllMocks();
  h.plan.mockReset();
  await companionHomes.reset();
  h.mode = 'local';
  h.ownerScope = 'local:fixture:1';
  h.ownerId = 'owner-fixture';
});

it('expires a creation binding in detached asynchronous work', async () => {
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  let detached!: Promise<unknown>;
  await withPersonalFollowUpBinding({ botId: 'bot', ownerScope: 'owner', workingDir: '/fixture' }, async () => {
    detached = gate.then(() => currentPersonalFollowUpBinding());
    expect(currentPersonalFollowUpBinding()?.botId).toBe('bot');
  });
  release();
  expect(await detached).toBeUndefined();
});

it.skipIf(process.platform !== 'darwin' && process.platform !== 'win32')('uses the current canonical route and stores only one assistant row across repeated host dispatch', async () => {
  const sqlite = new Database(':memory:');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cindy-follow-up-host-')));
  h.ownerDir = root;
  companionHomes.bindOwner(() => h.ownerScope, () => []);
  try {
    sqlite.loadExtension(join(process.cwd(), 'native', 'sqlite-vec',
      `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'vec0.dll' : 'vec0.dylib'));
    runMigrationReplay(sqlite, { drizzleDir: join(process.cwd(), 'drizzle') });
    const db = drizzle(sqlite);
    h.db = db;
    const botId = 'bot_fixture';
    const sessionId = 'session-fixture';
    const start = Date.parse('2026-11-20T12:00:00+08:00');
    vi.useFakeTimers({ toFake: ['Date'] });
    h.client = { drizzle: db, tx: async (_name: string, args: { sessionId: string }) => ({
      sessionId: args.sessionId, userSendAt: null, clearedAt: null, userMessageCount: 0,
      latestUserRowid: null, latestUserCreatedAt: null,
    }) };
    vi.setSystemTime(start);
    const createdAt = start;
    db.insert(sessions).values({
      id: sessionId, source: 'bot', agentKind: 'codex', model: 'fixture-model',
      providerId: 'fixture-provider', createdAt, updatedAt: createdAt,
    }).run();
    db.insert(botProfiles).values({
      id: botId, displayName: 'Fixture', canonicalSessionId: sessionId, createdAt, updatedAt: createdAt,
    }).run();
    db.insert(botProfileVersions).values({
      id: 'profile-fixture', botId, version: 1, identitySource: 'Active companion snapshot', createdAt,
    }).run();
    db.insert(botSessionLinks).values({
      id: 'link-fixture', botId, sessionId, role: 'canonical', createdAt,
    }).run();

    const dueAt = start + 60_000;
    const create = async (input: CreateScheduleInput, at: number): Promise<Schedule> => {
      expect(currentPersonalFollowUpBinding()).toMatchObject({
        botId, ownerScope: 'local:fixture:1', workingDir: join(h.ownerDir, 'bots', botId, 'workspace'),
      });
      return {
        ...input,
        expireAt: input.expireAt ?? undefined,
        preRunHook: undefined,
        preRunPlugin: undefined,
        webhookTrigger: undefined,
        scriptConfig: undefined,
        manual: false, workspaceKind: 'project', status: 'active',
        id: 'follow-up-fixture', companionFollowUpAt: at, createdAt, updatedAt: createdAt,
      };
    };
    const schedule = await createCompanionFollowUp(create, botId, 'Check in about reading', dueAt);
    expect(currentPersonalFollowUpBinding()).toBeUndefined();
    const fallbackRunner = { fire: vi.fn() };
    const runner = withCompanionFollowUps(fallbackRunner, async () => schedule);
    const ctx = { runId: 'run-fixture', firedAt: dueAt, signal: new AbortController().signal };
    vi.setSystemTime(dueAt);

    await companionHomes.update({ ...EMPTY_COMPANION_CLOUD_SNAPSHOT, demotedBotIds: [botId] });
    expect(await runner.fire(schedule, ctx)).toMatchObject({ skipped: true });
    expect(h.generate).not.toHaveBeenCalled();
    await companionHomes.reset();

    h.generate.mockImplementation(async (prompt, request) => {
      const route = { agentKind: 'codex', providerId: 'fixture-provider', model: 'fixture-model' };
      expect(request).toMatchObject(route);
      expect(await request.beforeDispatch(route)).toBe(true);
      expect(await request.beforeDispatch({ ...route, providerId: 'unselected-provider' })).toBe(false);
      return { ...route, ok: true, text: prompt.includes('greeting') ? '晚上好呀，想跟你打个招呼。' : 'How did your reading go?' };
    });
    h.publish.mockImplementation(async (id, body, options) => {
      await options.beforePublish();
      db.insert(messages).values({
        id: body.clientId, sessionId: id, role: body.role, clientId: body.clientId,
        content: body.content, agentMeta: JSON.stringify(body.agentMeta), createdAt: body.createdAt,
      }).run();
      await options.beforePublish();
      return { id: body.clientId, sessionId: id, clientId: body.clientId, role: body.role,
        agentMeta: body.agentMeta, createdAt: new Date(body.createdAt).toISOString() };
    });
    expect(await runner.fire(schedule, ctx)).toMatchObject({ sessionId });
    expect(await runner.fire(schedule, { ...ctx, runId: 'retry-fixture' })).toMatchObject({ skipped: true });
    expect(db.select().from(messages).all()).toMatchObject([{
      sessionId, role: 'assistant', content: 'How did your reading go?',
      agentMeta: JSON.stringify({ origin: { kind: 'scheduler', scheduleId: schedule.id,
        scheduleName: schedule.name, runId: ctx.runId } }),
    }]);
    expect(await readCompanionOutreachNote(sessionId)).toContain('How did your reading go?');
    expect(h.generate).toHaveBeenCalledOnce();
    expect(h.publish).toHaveBeenCalledOnce();
    expect(fallbackRunner.fire).not.toHaveBeenCalled();

    const evening = Date.parse('2026-11-23T19:00:00+08:00');
    vi.setSystemTime(evening);
    const fiveMinutes = 300_000;
    let engine = startCompanionAutonomous(() => true);
    try {
      await engine.tick();
      await companionAutonomousSettings(botId, { sharing: true });
      vi.setSystemTime(evening + fiveMinutes);
      await engine.tick();
      expect(h.publish).toHaveBeenCalledOnce();
      await companionAutonomousSettings(botId, { greeting: true });
      vi.setSystemTime(evening + 2 * fiveMinutes);
      await engine.tick();
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(2);
      engine.stop();
      engine = startCompanionAutonomous(() => true);
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(2);
      vi.setSystemTime(evening + 3 * fiveMinutes);
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(3);
      expect(await companionAutonomousSettings(botId)).toMatchObject({ paused: false });

      vi.setSystemTime(evening + 4 * fiveMinutes);
      h.generate.mockImplementationOnce(async (_prompt, request) => {
        await companionAutonomousSettings(botId, { greeting: false });
        expect(request.signal.aborted).toBe(true);
        return { ok: true, providerId: 'fixture-provider', model: 'fixture-model', text: '晚上好呀。' };
      });
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(3);

      await companionAutonomousSettings(botId, { greeting: true });
      vi.setSystemTime(evening + 5 * fiveMinutes);
      await companionHomes.update({ ...EMPTY_COMPANION_CLOUD_SNAPSHOT, enabled: true });
      await engine.tick();
      expect(await companionAutonomousSettings(botId)).toMatchObject({ canEdit: false });
      expect(h.publish).toHaveBeenCalledTimes(3);
      await companionHomes.reset();
      engine.stop();
      engine = startCompanionAutonomous(() => true);

      h.plan.mockResolvedValue({
        date: '2026-11-23', timezone: 'Asia/Shanghai', start: '19:00', end: '20:00', activity: '整理还没画完的插画草图',
      });
      h.plan.mockClear();
      db.update(botProfiles).set({ currentVersion: 2 }).run();
      await engine.tick();
      expect(h.plan).not.toHaveBeenCalled();
      expect(h.publish).toHaveBeenCalledTimes(3);
      db.update(botProfiles).set({ currentVersion: 1 }).run();
      vi.setSystemTime(evening + 6 * fiveMinutes);
      h.generate.mockImplementationOnce(async (prompt, request) => {
        expect(h.plan).toHaveBeenLastCalledWith('Active companion snapshot');
        expect(request.systemPrompt).toContain('Active companion snapshot');
        expect(request.systemPrompt).toContain('Do not claim a plan happened');
        expect(prompt).toContain('整理还没画完的插画草图');
        return { ok: true, providerId: 'fixture-provider', model: 'fixture-model', text: '我待会儿打算整理一下插画草图。' };
      });
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(4);
      expect(await readCompanionOutreachNote(sessionId)).toContain('我待会儿打算整理一下插画草图。');

      const previousSlot = {
        date: '2026-11-23', timezone: 'Asia/Shanghai', start: '19:00', end: '19:36',
        activity: '整理插画草图',
      };
      vi.setSystemTime(evening + 7 * fiveMinutes);
      h.plan.mockResolvedValue(previousSlot);
      const generatedBeforeGuards = h.generate.mock.calls.length;
      h.generate.mockImplementationOnce(async () => {
        vi.setSystemTime(evening + 36 * 60_000);
        h.plan.mockResolvedValue({ ...previousSlot, start: '19:36', end: '20:00', activity: '准备晚饭' });
        return { ok: true, providerId: 'fixture-provider', model: 'fixture-model', text: '我打算整理插画草图。' };
      });
      await engine.tick();
      expect(h.generate).toHaveBeenCalledTimes(generatedBeforeGuards + 1);
      expect(h.publish).toHaveBeenCalledTimes(4);

      vi.setSystemTime(evening + 8 * fiveMinutes);
      h.generate.mockImplementationOnce(async () => {
        vi.setSystemTime(evening + 9 * fiveMinutes);
        return { ok: true, providerId: 'fixture-provider', model: 'fixture-model', text: '我打算准备晚饭。' };
      });
      await engine.tick();
      expect(h.generate).toHaveBeenCalledTimes(generatedBeforeGuards + 2);
      expect(h.publish).toHaveBeenCalledTimes(4);

      // The host must re-read the private wish after generation. Deleting it
      // while the model is running must not send the stale draft.
      vi.setSystemTime(evening + 24 * 3_600_000);
      await companionAutonomousSettings(botId, { greeting: false, sharing: false, contextual: true });
      const planning = createPrivatePlanning({
        ownerRoot: root,
        binding: { ownerId: 'owner-fixture', botId, sessionId, ownerEpoch: 'local:fixture:1',
          instanceId: 'fixture', deviceId: 'local' },
        assertCurrent() {}, assertOwnerCommand() {}, assertStagedCommand() {},
        async verifyCompletedTurn() { return false; },
      });
      const wish = await planning.commitOwner('owner-wish', 0, {
        action: 'put', item: { kind: 'wish', text: 'A private wish', urgency: 'high' },
      });
      h.generate.mockImplementationOnce(async (prompt, request) => {
        expect(prompt).toContain('A private wish');
        expect(await request.beforeDispatch({ agentKind: 'codex', providerId: 'fixture-provider', model: 'fixture-model' })).toBe(true);
        await planning.commitOwner('owner-delete', 1, { action: 'delete', id: wish.id });
        return { ok: true, providerId: 'fixture-provider', model: 'fixture-model', text: 'About that wish...' };
      });
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(4);
      const nextWish = await planning.commitOwner('owner-another-wish', 2, {
        action: 'put', item: { kind: 'wish', text: 'Another private wish', urgency: 'high' },
      });
      vi.setSystemTime(evening + 24 * 3_600_000 + fiveMinutes);
      h.generate.mockImplementationOnce(async () => ({
        ok: true, providerId: 'fixture-provider', model: 'fixture-model', text: 'How is that wish going?',
      }));
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(5);
      expect((await planning.read()).items).toMatchObject([{ text: 'Another private wish', surfaceCount: 1 }]);
      vi.setSystemTime(evening + 48 * 3_600_000);
      const revision = (await planning.read()).revision;
      await planning.commitOwner('owner-remove-wish', revision, { action: 'delete', id: nextWish.id });
      const thirdWish = await planning.commitOwner('owner-third-wish', revision + 1, {
        action: 'put', item: { kind: 'wish', text: 'Wish with revoked permission', urgency: 'high' },
      });
      h.generate.mockImplementationOnce(async (_prompt, request) => {
        await companionAutonomousSettings(botId, { contextual: false });
        expect(request.signal.aborted).toBe(true);
        return { ok: true, providerId: 'fixture-provider', model: 'fixture-model', text: 'This must not be sent.' };
      });
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(5);
      // Date candidates use a stable occurrence identity, including after an
      // ambiguous native write; a later tick must not publish the same date.
      await planning.commitOwner('owner-remove-third', revision + 2, { action: 'delete', id: thirdWish.id });
      await planning.commitOwner('owner-date', revision + 3, {
        action: 'put', item: { kind: 'date', label: 'A private date', date: '2026-11-26', yearly: false },
      });
      await planning.commitOwner('owner-second-date', revision + 4, {
        action: 'put', item: { kind: 'date', label: 'A second date', date: '2026-11-26', yearly: false },
      });
      await companionAutonomousSettings(botId, { contextual: true });
      vi.setSystemTime(evening + 72 * 3_600_000);
      h.generate.mockImplementationOnce(async () => ({
        ok: true, providerId: 'fixture-provider', model: 'fixture-model', text: 'Thinking of this date.',
      }));
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(6);
      vi.setSystemTime(evening + 72 * 3_600_000 + fiveMinutes);
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(6);
      const priorDates = await planning.read();
      await planning.commitOwner('owner-third-date', priorDates.revision, {
        action: 'put', item: { kind: 'date', label: 'A third date', date: '2026-11-26', yearly: false },
      });
      vi.setSystemTime(evening + 72 * 3_600_000 + 2 * fiveMinutes);
      h.generate.mockImplementationOnce(async prompt => {
        expect(prompt).toContain('A third date');
        expect(prompt).not.toContain('A private date');
        return { ok: true, providerId: 'fixture-provider', model: 'fixture-model', text: 'Another date today.' };
      });
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(7);
      const afterDate = await planning.read();
      const firstDate = afterDate.items.find(item => item.kind === 'date')!;
      await planning.commitOwner('owner-remove-date', afterDate.revision, { action: 'delete', id: firstDate.id });
      await planning.commitOwner('owner-next-date', afterDate.revision + 1, {
        action: 'put', item: { kind: 'date', label: 'Another date', date: '2026-11-27', yearly: false },
      });
      vi.setSystemTime(evening + 96 * 3_600_000);
      h.generate.mockImplementationOnce(async () => ({
        ok: true, providerId: 'fixture-provider', model: 'fixture-model', text: 'About another date.',
      }));
      h.publish.mockRejectedValueOnce(Error('publication acknowledgement lost'));
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(8);
      vi.setSystemTime(evening + 96 * 3_600_000 + fiveMinutes);
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(8);

      // Production tick/settings regression (DB tier): logged-in homes were globally
      // blocked; an absent/foreign actor or a changed home/owner must never publish.
      h.mode = 'cloud';
      h.ownerScope = 'cloud:owner-fixture:2';
      await companionHomes.settled();
      const home = {
        ...EMPTY_COMPANION_CLOUD_SNAPSHOT, enabled: true, selfDeviceId: 'this-device',
        actors: [{ id: 'actor', externalId: botId, name: 'Fixture', avatar: null, homeDeviceId: 'this-device' }],
      };
      engine.stop();
      engine = startCompanionAutonomous(() => true);
      h.generate.mockClear();
      h.publish.mockClear();
      vi.setSystemTime(evening + 7 * 24 * 3_600_000);
      await companionHomes.update({ ...home, actors: [] });
      expect(await companionAutonomousSettings(botId)).toMatchObject({ canEdit: false });
      await expect(companionAutonomousSettings(botId, { greeting: true })).rejects.toThrow();
      await engine.tick();
      expect(h.generate).not.toHaveBeenCalled();
      await companionHomes.update({ ...home, actors: [{ ...home.actors[0], homeDeviceId: 'other-device' }] });
      expect(await companionAutonomousSettings(botId)).toMatchObject({ canEdit: false });
      vi.setSystemTime(evening + 7 * 24 * 3_600_000 + fiveMinutes);
      await engine.tick();
      expect(h.generate).not.toHaveBeenCalled();
      await companionHomes.update({ ...home, demotedBotIds: [botId] });
      expect(await companionAutonomousSettings(botId)).toMatchObject({ canEdit: false });
      vi.setSystemTime(evening + 7 * 24 * 3_600_000 + 2 * fiveMinutes);
      await engine.tick();
      expect(h.generate).not.toHaveBeenCalled();
      await companionHomes.update(home);
      expect(await companionAutonomousSettings(botId, { greeting: true, sharing: false, contextual: false }))
        .toMatchObject({ canEdit: true, greeting: true });
      h.plan.mockReset();
      h.publish.mockClear();
      h.generate.mockClear();
      engine.stop();
      engine = startCompanionAutonomous(() => true);
      const cloudStart = evening + 8 * 24 * 3_600_000;
      vi.setSystemTime(cloudStart);
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(1);

      vi.setSystemTime(cloudStart + fiveMinutes);
      h.generate.mockImplementationOnce(async (_prompt, request) => {
        await companionAutonomousSettings(botId, { greeting: false });
        expect(request.signal.aborted).toBe(true);
        return { ok: true, providerId: 'fixture-provider', model: 'fixture-model', text: 'Stale switch' };
      });
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(1);
      expect(h.generate).toHaveBeenCalledTimes(2);
      await companionAutonomousSettings(botId, { greeting: true });

      vi.setSystemTime(cloudStart + 2 * fiveMinutes);
      h.generate.mockImplementationOnce(async () => {
        await companionHomes.update({ ...home, actors: [{ ...home.actors[0], homeDeviceId: 'other-device' }] });
        await companionHomes.update(home);
        return { ok: true, providerId: 'fixture-provider', model: 'fixture-model', text: 'Stale home' };
      });
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(1);
      expect(h.generate).toHaveBeenCalledTimes(3);
      await companionAutonomousSettings(botId, { greeting: false, contextual: true });
      const cloudPlanning = createPrivatePlanning({
        ownerRoot: root,
        binding: { ownerId: 'owner-fixture', botId, sessionId, ownerEpoch: h.ownerScope,
          instanceId: 'fixture', deviceId: 'local' },
        assertCurrent() {}, assertOwnerCommand() {}, assertStagedCommand() {},
        async verifyCompletedTurn() { return false; },
      });
      const cloudRevision = (await cloudPlanning.read()).revision;
      const cloudWish = await cloudPlanning.commitOwner('cloud-wish', cloudRevision, {
        action: 'put', item: { kind: 'wish', text: 'A cloud private wish', urgency: 'high' },
      });
      vi.setSystemTime(cloudStart + 3 * fiveMinutes);
      h.generate.mockImplementationOnce(async (prompt, request) => {
        expect(prompt).toContain('A cloud private wish');
        expect(await request.beforeDispatch({ agentKind: 'codex', providerId: 'fixture-provider', model: 'fixture-model' })).toBe(true);
        await cloudPlanning.commitOwner('cloud-delete', cloudRevision + 1, { action: 'delete', id: cloudWish.id });
        return { ok: true, providerId: 'fixture-provider', model: 'fixture-model', text: 'Stale private wish' };
      });
      await engine.tick();
      expect(h.generate).toHaveBeenCalledTimes(4);
      expect(h.publish).toHaveBeenCalledTimes(1);
      await cloudPlanning.commitOwner('cloud-new-wish', cloudRevision + 2, {
        action: 'put', item: { kind: 'wish', text: 'A current cloud wish', urgency: 'high' },
      });
      vi.setSystemTime(cloudStart + 4 * fiveMinutes);
      h.generate.mockImplementationOnce(async (prompt, request) => {
        expect(prompt).toContain('A current cloud wish');
        expect(await request.beforeDispatch({ agentKind: 'codex', providerId: 'fixture-provider', model: 'fixture-model' })).toBe(true);
        return { ok: true, providerId: 'fixture-provider', model: 'fixture-model', text: 'A cloud wish reply' };
      });
      await engine.tick();
      expect(h.generate).toHaveBeenCalledTimes(5);
      expect(h.publish).toHaveBeenCalledTimes(2);
      await companionAutonomousSettings(botId, { greeting: true, contextual: false });

      vi.setSystemTime(cloudStart + 5 * fiveMinutes);
      h.generate.mockImplementationOnce(async () => {
        h.ownerScope = 'cloud:another-owner:3';
        h.ownerId = 'another-owner';
        return { ok: true, providerId: 'fixture-provider', model: 'fixture-model', text: 'Stale account' };
      });
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(2);
      expect(h.generate).toHaveBeenCalledTimes(6);

      // With homes disabled, an explicit local switch still works in a signed-in
      // session; this does not establish exclusivity with any other device.
      await companionHomes.settled();
      await companionHomes.reset();
      expect(await companionAutonomousSettings(botId, { greeting: true })).toMatchObject({ canEdit: true });
      engine.stop();
      engine = startCompanionAutonomous(() => true);
      vi.setSystemTime(cloudStart + 24 * 3_600_000);
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(3);
    } finally {
      engine.stop();
    }
  } finally {
    sqlite.close();
    await rm(root, { recursive: true, force: true });
  }
});
