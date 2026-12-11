import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import type { CreateScheduleInput, Schedule } from '@cindy/maker-scheduler';
import type { Maker, Session } from '@cindy/maker-core';
import type { DbClient } from '../../localDb/client/DbClient.js';
import type * as LoggerModule from '../../logger.js';
import type * as CrossProcessLockModule from '../../device-link/crossProcessLock.js';
import type * as OutreachLedgerDesktopModule from '../companionOutreachLedger.desktop.js';

import { EMPTY_COMPANION_CLOUD_SNAPSHOT } from '../../../shared/companionCloud.js';
import { companionHomes } from '../../companion-cloud/homes.js';
import { runMigrationReplay } from '../../localDb/migrationRunner.js';
import { createPrivatePlanning } from '../../companion-state/privatePlanning.js';
import { botProfiles, botProfileVersions, botSessionLinks, messages, sessions } from '../../localDb/schema.js';
import { messageToCamel } from '../../localDb/mapper.js';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import { createDbTransportError, DB_TRANSPORT_OUTCOME_UNKNOWN } from '../../localDb/client/DbTransport.js';
import { writeMessageRow, type MessageWriteBody, type MessageWriteOptions } from '../../localDb/messageWrite.js';
import { readPiCompanionEmptyTranscriptProof, readPiCompanionTranscriptProof } from '../piCompanionTranscript.js';
import { CompanionOutreachLedger } from '../companionOutreachLedger.js';
import { createHash } from 'node:crypto';
import {
  companionAutonomousSettings, debugCompanionOutreachOnce, startCompanionAutonomous,
  createCompanionFollowUp, readCompanionOutreachNote, withCompanionFollowUps,
} from '../companionOutreachHost.js';
import { currentPersonalFollowUpBinding, withPersonalFollowUpBinding } from '../personalFollowUpBinding.js';
import { readOrCreateAutonomousSchedule } from '../companionAutonomousSchedule.js';

const h = vi.hoisted(() => ({
  db: {} as unknown, client: {} as unknown, ownerDir: '', generate: vi.fn(), publish: vi.fn(), plan: vi.fn(), log: vi.fn(),
  mode: 'local' as 'local' | 'cloud', ownerScope: 'local:fixture:1', ownerId: 'owner-fixture',
  maker: undefined as Maker | undefined, sourcePath: null as string | null, revision: 0, pendingInput: false,
  writerBusy: false, recovery: null as { retire?(): Promise<void> } | null,
  oldTestDone: undefined as Promise<void> | undefined,
  fastHostPorts: false,
  lastUserActionAt: null as number | null,
  memory: vi.fn(),
  lockTails: new Map<string, Promise<void>>(),
  claims: new Set<string>(),
  publications: new Map<string, Map<string, number>>(),
}));
vi.mock('../../appSessionState.js', () => ({
  getActiveAppSession: () => ({ mode: h.mode, dataOwnerId: h.ownerId }), ownerScopedUserDataPath: () => h.ownerDir,
  activeOwnerScopeKey: () => h.ownerScope,
}));
vi.mock('../../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: () => h.ownerScope,
  isDataOwnerBroadcastScopeCurrent: (scope: string) => scope === h.ownerScope,
}));
// The long legacy host scenario exercises decisions, not cross-process locks.
// Keep per-path serialization while avoiding repeated durable lock operations;
// Pi journal/SQLite cases below continue to use the real lock implementation.
vi.mock('../../device-link/crossProcessLock.js', async importOriginal => {
  const original = await importOriginal<typeof CrossProcessLockModule>();
  async function local<T>(path: string, run: (status: { held: true }) => Promise<T>) {
    const previous = h.lockTails.get(path);
    const { promise, resolve } = Promise.withResolvers<void>();
    h.lockTails.set(path, promise);
    if (previous) await previous;
    try { return await run({ held: true }); }
    finally {
      if (h.lockTails.get(path) === promise) h.lockTails.delete(path);
      resolve();
    }
  }
  return {
    ...original,
    withCrossProcessLock: (...args: Parameters<typeof original.withCrossProcessLock>) =>
      h.fastHostPorts ? local(args[0], args[2]) : original.withCrossProcessLock(...args),
    withSecurityBoundaryLock: (...args: Parameters<typeof original.withSecurityBoundaryLock>) =>
      h.fastHostPorts ? local(args[0], args[2]) : original.withSecurityBoundaryLock(...args),
  };
});
vi.mock('../companionOutreachLedger.desktop.js', async importOriginal => {
  const original = await importOriginal<typeof OutreachLedgerDesktopModule>();
  return {
    ...original,
    createCompanionOutreachLedger(root: string, botId: string) {
      if (!h.fastHostPorts) return original.createCompanionOutreachLedger(root, botId);
      const scope = JSON.stringify([root, botId]);
      let ledger: CompanionOutreachLedger;
      ledger = new CompanionOutreachLedger(root, botId, {
        async readPublications(_botId, after) {
          return [...(h.publications.get(scope) ?? new Map<string, number>())].filter(([, at]) => at >= after);
        },
        async recordPublication(_botId, key, at) {
          let entries = h.publications.get(scope);
          if (!entries) h.publications.set(scope, entries = new Map());
          entries.set(ledger.clientId(key), at);
        },
        async hasClaim(_botId, key) { return h.claims.has(JSON.stringify([scope, key])); },
        async claim(_botId, key) {
          const claim = JSON.stringify([scope, key]);
          if (h.claims.has(claim)) return false;
          h.claims.add(claim);
          return true;
        },
      });
      return ledger;
    },
  };
});
vi.mock('../../logger.js', async importOriginal => {
  const original = await importOriginal<typeof LoggerModule>();
  return { ...original, createLogger: (scope: string) => scope === 'companion-follow-up'
    ? { ...original.createLogger(scope), info: h.log } : original.createLogger(scope) };
});
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => h.client }));
vi.mock('../../localDb/ipc/bots.js', () => ({
  readBotSettingsProfile: async () => ({ enabled: true, currentVersion: 1, identitySource: 'Fixture companion' }),
}));
vi.mock('../../localDb/ipc/messages.js', () => ({ createMessage: h.publish }));
vi.mock('../../maker-host/active-catalog.js', () => ({ getActiveCatalog: () => ({}) }));
vi.mock('../../cindy-media/invocationService.js', () => ({ callCindyMedia: vi.fn() }));
vi.mock('../companionOutreachMedia.desktop.js', () => ({
  queueCompanionOutreachMedia: vi.fn(),
  stopCompanionOutreachMedia: vi.fn(),
}));
vi.mock('../../maker-host/model-disable-store.js', () => ({ readModelDisableOverrides: () => ({}) }));
vi.mock('../../maker-host/index.js', () => ({ getMakerIfReady: () => h.maker }));
vi.mock('../../maker-host/companionOfflineContext.js', () => ({
  prepareColdPiCompanionOptions: async () => ({
    agentKind: 'pi', workingDir: h.ownerDir, botProfilePrompt: 'Fixture companion',
    resumeSessionId: h.sourcePath ?? undefined,
  }),
  readPiCompanionOutreachMemory: (...args: unknown[]) => h.memory(...args),
}));
vi.mock('../piCompanionStartupRecovery.js', () => ({
  getPiCompanionRuntimeClaim: () => 'fixture-claim',
  withPiCompanionWriterExclusion: async (_root: string, _owner: string, _session: string, _claim: string, run: () => Promise<unknown>) => {
    if (h.writerBusy) throw Error('PI_ADOPTION_WRITER_BUSY');
    return run();
  },
}));
vi.mock('../piCompanionRecovery.js', () => ({
  retainPiCompanionRecovery: (_key: string, job: { retire?(): Promise<void> }) => { h.recovery = job; },
}));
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
  getSessionLastUserActionAt: () => h.lastUserActionAt,
  isSchedulerTargetSessionBusy: () => false,
  hasPendingSchedulerTargetInput: () => h.pendingInput,
  captureCompanionRouteGuard: () => () => true,
  capturePiAdoptionInputRevision: () => ({ revision: h.revision }),
  isPiAdoptionInputRevisionCurrent: (_id: string, token: { revision: number }) => token.revision === h.revision,
  tryAcquirePiAdoptionInputBarrier: (_id: string, token: { revision: number }) =>
    token.revision === h.revision && !h.pendingInput
      ? { isCurrent: () => token.revision === h.revision && !h.pendingInput, release() {} } : null,
  withSendToSessionLock: async (_sessionId: string, run: () => Promise<unknown>) => run(),
}));

afterEach(async () => {
  // Vitest can time out an I/O-heavy case before its async body finishes.
  // Do not reuse this file's shared mocks/owner until its cleanup has settled.
  await h.oldTestDone;
  h.oldTestDone = undefined;
  h.fastHostPorts = false;
  h.lockTails.clear();
  h.claims.clear();
  h.publications.clear();
  vi.useRealTimers();
  vi.clearAllMocks();
  h.plan.mockReset();
  await companionHomes.reset();
  h.mode = 'local';
  h.ownerScope = 'local:fixture:1';
  h.ownerId = 'owner-fixture';
  h.maker = undefined;
  h.lastUserActionAt = null;
  h.sourcePath = null;
  h.revision = 0;
  h.pendingInput = false;
  h.writerBusy = false;
  h.recovery = null;
  h.memory.mockReset();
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

// Unit: the settings IPC view must not create a schedule or leak a previous
// owner's decisions. A corrupt schedule must not make a successful save fail.
it('reports actual local monitor state without changing schedules or leaking owners', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'companion-monitor-')));
  h.ownerDir = root;
  h.fastHostPorts = true;
  companionHomes.bindOwner(() => h.ownerScope, () => []);
  vi.useFakeTimers({ toFake: ['Date'] });
  const start = Date.parse('2026-11-23T15:00:00+08:00');
  vi.setSystemTime(start);
  const botId = 'monitor_bot';
  const engine = startCompanionAutonomous();
  try {
    expect((await companionAutonomousSettings(botId)).monitor).toEqual({
      active: true, nextAt: null, readError: false, lastDecision: null,
    });
    expect((await companionAutonomousSettings(botId, { greeting: true, paused: true })).monitor.nextAt).toBeNull();
    await engine.tick();
    expect((await companionAutonomousSettings(botId)).monitor.lastDecision).toEqual({ at: start, reason: 'paused' });
    expect(await debugCompanionOutreachOnce(botId)).toEqual({ status: 'skipped', reason: 'paused' });
    expect((await companionAutonomousSettings(botId)).monitor.nextAt).toBeNull();
    vi.setSystemTime(start + 60_000);
    await engine.tick();
    expect((await companionAutonomousSettings(botId)).monitor.lastDecision).toEqual({ at: start + 60_000, reason: 'paused' });
    expect(h.log.mock.calls.filter(call => call[1]?.reason === 'paused')).toHaveLength(1);
    await companionAutonomousSettings(botId, { resume: true });
    vi.setSystemTime(Date.parse('2026-11-24T02:00:00+08:00'));
    expect(await debugCompanionOutreachOnce(botId)).toEqual({ status: 'skipped', reason: 'quiet-hours' });
    expect((await companionAutonomousSettings(botId)).monitor.nextAt).toBeNull();

    const scheduleDir = join(root, 'companion-autonomous-schedules');
    const schedule = join(scheduleDir, `${createHash('sha256').update(botId).digest('hex')}.json`);
    await mkdir(scheduleDir, { recursive: true });
    await writeFile(schedule, '{');
    expect(await companionAutonomousSettings(botId, { greeting: false })).toMatchObject({
      greeting: false, monitor: { active: true, nextAt: null, readError: true },
    });
    expect(await readFile(schedule, 'utf8')).toBe('{');

    h.ownerScope = 'local:other:2';
    expect((await companionAutonomousSettings(botId)).monitor).toMatchObject({ active: false, lastDecision: null });
    h.ownerScope = 'local:fixture:1';
    expect((await companionAutonomousSettings(botId)).monitor).toMatchObject({ active: false, lastDecision: null });
    engine.stop();
    expect((await companionAutonomousSettings(botId)).monitor.active).toBe(false);
    expect(() => debugCompanionOutreachOnce(botId)).toThrow('unavailable');
  } finally {
    engine.stop();
    await rm(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== 'darwin' && process.platform !== 'win32')('uses the current canonical route and stores only one assistant row across repeated host dispatch', async () => {
  const sqlite = new Database(':memory:');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cindy-follow-up-host-')));
  const completion = Promise.withResolvers<void>();
  h.oldTestDone = completion.promise;
  h.fastHostPorts = true;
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
      await options.beforePublish();
      db.insert(messages).values({
        id: body.clientId, sessionId: id, role: body.role, clientId: body.clientId,
        content: body.content, agentMeta: JSON.stringify(body.agentMeta), createdAt: body.createdAt,
      }).run();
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

    const evening = Date.parse('2026-11-23T15:00:00+08:00');
    vi.setSystemTime(evening);
    const idleInterval = 40 * 60_000;
    let due = true;
    const takeEveryTick = async () => due;
    let engine = startCompanionAutonomous(takeEveryTick);
    expect((await companionAutonomousSettings(botId)).monitor).toEqual({
      active: true, nextAt: null, readError: false, lastDecision: null,
    });
    try {
      await engine.tick();
      await companionAutonomousSettings(botId, { sharing: true });
      const nextAt = await readOrCreateAutonomousSchedule(root, botId, evening);
      engine.stop();
      engine = startCompanionAutonomous(async () => false);
      vi.setSystemTime(evening + idleInterval);
      await engine.tick();
      expect((await companionAutonomousSettings(botId)).monitor).toEqual({
        active: true, nextAt, readError: false, lastDecision: { at: evening + idleInterval, reason: 'waiting' },
      });
      expect(h.generate).toHaveBeenCalledOnce();
      expect(h.publish).toHaveBeenCalledOnce();
      engine.stop();
      engine = startCompanionAutonomous(takeEveryTick);
      vi.setSystemTime(evening + idleInterval);
      await engine.tick();
      expect(h.log).toHaveBeenCalledWith('Autonomous companion decision', expect.objectContaining({ reason: 'no-sharing-plan' }));
      expect((await companionAutonomousSettings(botId)).monitor.lastDecision)
        .toEqual({ at: evening + idleInterval, reason: 'no-sharing-plan' });
      due = false;
      vi.setSystemTime(evening + idleInterval + 60_000);
      await engine.tick();
      expect((await companionAutonomousSettings(botId)).monitor.lastDecision)
        .toEqual({ at: evening + idleInterval, reason: 'no-sharing-plan' });
      expect(await debugCompanionOutreachOnce(botId)).toEqual({ status: 'skipped', reason: 'no-sharing-plan' });
      expect((await companionAutonomousSettings(botId)).monitor.nextAt).toBe(nextAt);
      due = true;
      expect(h.publish).toHaveBeenCalledOnce();
      await companionAutonomousSettings(botId, { greeting: true });
      vi.setSystemTime(evening + 2 * idleInterval);
      await engine.tick();
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(2);
      expect(h.log).toHaveBeenCalledWith('Autonomous companion decision', expect.objectContaining({ reason: 'delivered' }));
      expect((await companionAutonomousSettings(botId)).monitor.lastDecision)
        .toEqual({ at: evening + 2 * idleInterval, reason: 'delivered' });
      engine.stop();
      engine = startCompanionAutonomous(takeEveryTick);
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(2);
      vi.setSystemTime(evening + 3 * idleInterval);
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(3);
      expect(await companionAutonomousSettings(botId)).toMatchObject({ paused: false });

      vi.setSystemTime(evening + 4 * idleInterval);
      h.generate.mockImplementationOnce(async (_prompt, request) => {
        await companionAutonomousSettings(botId, { greeting: false });
        expect(request.signal.aborted).toBe(true);
        return { ok: true, providerId: 'fixture-provider', model: 'fixture-model', text: '晚上好呀。' };
      });
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(3);

      await companionAutonomousSettings(botId, { greeting: true });
      vi.setSystemTime(evening + 5 * idleInterval);
      await companionHomes.update({ ...EMPTY_COMPANION_CLOUD_SNAPSHOT, enabled: true });
      await engine.tick();
      expect(await companionAutonomousSettings(botId)).toMatchObject({ canEdit: false });
      expect(h.publish).toHaveBeenCalledTimes(3);
      await companionHomes.reset();
      engine.stop();
      engine = startCompanionAutonomous(takeEveryTick);

      h.plan.mockResolvedValue({
        date: '2026-11-23', timezone: 'Asia/Shanghai', start: '19:00', end: '20:00', activity: '整理还没画完的插画草图',
      });
      h.plan.mockClear();
      db.update(botProfiles).set({ currentVersion: 2 }).run();
      await engine.tick();
      expect(h.plan).not.toHaveBeenCalled();
      expect(h.publish).toHaveBeenCalledTimes(3);
      db.update(botProfiles).set({ currentVersion: 1 }).run();
      vi.setSystemTime(evening + 6 * idleInterval);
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
        date: '2026-11-23', timezone: 'Asia/Shanghai', start: '19:00', end: '19:41',
        activity: '整理插画草图',
      };
      vi.setSystemTime(evening + 7 * idleInterval);
      h.plan.mockResolvedValue(previousSlot);
      const generatedBeforeGuards = h.generate.mock.calls.length;
      h.generate.mockImplementationOnce(async () => {
        vi.setSystemTime(evening + 7 * idleInterval + 60_000);
        h.plan.mockResolvedValue({ ...previousSlot, start: '19:41', end: '20:00', activity: '准备晚饭' });
        return { ok: true, providerId: 'fixture-provider', model: 'fixture-model', text: '我打算整理插画草图。' };
      });
      await engine.tick();
      expect(h.generate).toHaveBeenCalledTimes(generatedBeforeGuards + 1);
      expect(h.publish).toHaveBeenCalledTimes(4);

      vi.setSystemTime(evening + 7 * idleInterval + 5 * 60_000);
      h.generate.mockImplementationOnce(async () => {
        vi.setSystemTime(evening + 7 * idleInterval + 10 * 60_000);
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
      vi.setSystemTime(evening + 24 * 3_600_000 + idleInterval);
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
      vi.setSystemTime(evening + 72 * 3_600_000 + idleInterval);
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(6);
      const priorDates = await planning.read();
      await planning.commitOwner('owner-third-date', priorDates.revision, {
        action: 'put', item: { kind: 'date', label: 'A third date', date: '2026-11-26', yearly: false },
      });
      vi.setSystemTime(evening + 72 * 3_600_000 + 2 * idleInterval);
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
      h.log.mockClear();
      h.publish.mockRejectedValueOnce(Error('publication acknowledgement lost'));
      await engine.tick();
      expect(h.log).toHaveBeenCalledWith('Autonomous companion decision', expect.objectContaining({ reason: 'publication-failed' }));
      expect(h.log).not.toHaveBeenCalledWith('Autonomous companion decision', expect.objectContaining({ reason: 'unknown-failure' }));
      expect(h.publish).toHaveBeenCalledTimes(8);
      vi.setSystemTime(evening + 96 * 3_600_000 + idleInterval);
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
      engine = startCompanionAutonomous(takeEveryTick);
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
      vi.setSystemTime(evening + 7 * 24 * 3_600_000 + idleInterval);
      await engine.tick();
      expect(h.generate).not.toHaveBeenCalled();
      await companionHomes.update({ ...home, demotedBotIds: [botId] });
      expect(await companionAutonomousSettings(botId)).toMatchObject({ canEdit: false });
      vi.setSystemTime(evening + 7 * 24 * 3_600_000 + 2 * idleInterval);
      await engine.tick();
      expect(h.generate).not.toHaveBeenCalled();
      await companionHomes.update(home);
      expect(await companionAutonomousSettings(botId, { greeting: true, sharing: false, contextual: false }))
        .toMatchObject({ canEdit: true, greeting: true });
      h.plan.mockReset();
      h.publish.mockClear();
      h.generate.mockClear();
      engine.stop();
      engine = startCompanionAutonomous(takeEveryTick);
      const cloudStart = evening + 8 * 24 * 3_600_000;
      vi.setSystemTime(cloudStart);
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(1);

      vi.setSystemTime(cloudStart + idleInterval);
      h.generate.mockImplementationOnce(async (_prompt, request) => {
        await companionAutonomousSettings(botId, { greeting: false });
        expect(request.signal.aborted).toBe(true);
        return { ok: true, providerId: 'fixture-provider', model: 'fixture-model', text: 'Stale switch' };
      });
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(1);
      expect(h.generate).toHaveBeenCalledTimes(2);
      await companionAutonomousSettings(botId, { greeting: true });

      vi.setSystemTime(cloudStart + 2 * idleInterval);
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
      vi.setSystemTime(cloudStart + 3 * idleInterval);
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
      vi.setSystemTime(cloudStart + 4 * idleInterval);
      h.generate.mockImplementationOnce(async (prompt, request) => {
        expect(prompt).toContain('A current cloud wish');
        expect(await request.beforeDispatch({ agentKind: 'codex', providerId: 'fixture-provider', model: 'fixture-model' })).toBe(true);
        return { ok: true, providerId: 'fixture-provider', model: 'fixture-model', text: 'A cloud wish reply' };
      });
      await engine.tick();
      expect(h.generate).toHaveBeenCalledTimes(5);
      expect(h.publish).toHaveBeenCalledTimes(2);
      await companionAutonomousSettings(botId, { greeting: true, contextual: false });

      vi.setSystemTime(cloudStart + 5 * idleInterval);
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
      engine = startCompanionAutonomous(takeEveryTick);
      vi.setSystemTime(cloudStart + 24 * 3_600_000);
      await engine.tick();
      expect(h.publish).toHaveBeenCalledTimes(3);

      // Production tick -> visible message (DB tier). The former per-tick
      // lottery could generate before the durable deadline or during recent
      // conversation; exercise both gaps with a one-hour in-memory schedule.
      engine.stop();
      const scheduledStart = cloudStart + 48 * 3_600_000;
      let nextDue = scheduledStart + 3_600_000;
      const takeDue = async (_root: string, _botId: string, now: number) => {
        if (now < nextDue) return false;
        nextDue = now + 3_600_000;
        return true;
      };
      engine = startCompanionAutonomous(takeDue);
      h.generate.mockClear();
      h.publish.mockClear();
      vi.setSystemTime(scheduledStart);
      await engine.tick();
      vi.setSystemTime(nextDue - 60_000);
      await engine.tick();
      expect(h.generate).not.toHaveBeenCalled();
      expect(h.publish).not.toHaveBeenCalled();
      vi.setSystemTime(nextDue + 60_000);
      await engine.tick();
      expect(h.generate).toHaveBeenCalledTimes(1);
      expect(h.publish).toHaveBeenCalledTimes(1);

      const activityAt = nextDue - 20 * 60_000;
      h.lastUserActionAt = activityAt;
      db.update(sessions).set({ userSendAt: activityAt }).run();
      vi.setSystemTime(nextDue);
      await engine.tick();
      expect(h.generate).toHaveBeenCalledTimes(1);
      expect(h.publish).toHaveBeenCalledTimes(1);
      vi.setSystemTime(activityAt + 40 * 60_000);
      await engine.tick();
      expect(h.generate).toHaveBeenCalledTimes(2);
      expect(h.publish).toHaveBeenCalledTimes(2);
    } finally {
      engine.stop();
    }
  } finally {
    try {
      sqlite.close();
      await rm(root, { recursive: true, force: true });
    } finally {
      completion.resolve();
    }
  }
});

// Production tick -> journal/bridge -> message.insert SQLite transaction (db tier).
// Regression: the old host generated Pi outreach as a utility one-shot, losing
// native history; adjacent host cases mock publication, and bridge cases fake DB.
// Minimal inputs: one old native user entry or NULL source, an input/permission
// change, a profile CAS race, or a lost commit reply. No profile or network access.
it.skipIf(process.platform !== 'darwin' && process.platform !== 'win32').each([
  ['cold', 'success'], ['live', 'success'], ['empty', 'success'], ['cold', 'patch-valid'], ['empty', 'patch-valid'],
  ['cold', 'input'], ['cold', 'revoke'], ['cold', 'cancel'], ['cold', 'profile-cas'], ['cold', 'lost-reply'], ['cold', 'lost-wish-reply'], ['cold', 'memory-revoked'],
  ['cold', 'writer-busy'], ['cold', 'source-unavailable'], ['cold', 'unverified'], ['cold', 'unexpected'], ['cold', 'patch-forged'], ['empty', 'patch-forged'], ['cold', 'recovery-pending'], ['cold', 'silent'], ['cold', 'manual-abort'],
] as const)('adopts Pi %s source safely with %s', async (kind, scenario) => {
  const sqlite = new Database(':memory:');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cindy-pi-outreach-')));
  const sourcePath = join(root, 'source.jsonl');
  const forkPath = join(root, 'fork.jsonl');
  const botId = 'bot_pi_fixture';
  const sessionId = 'pi-business-session';
  const now = Date.parse('2026-11-23T11:00:00Z');
  const text = scenario === 'silent' ? '[沉默]' : 'Hello from the native Pi fork.';
  const base = [{ type: 'message', id: 'base', parentId: null, message: { role: 'user', content: 'Earlier conversation' } }];
  const lines = (rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
  h.memory.mockResolvedValue('Fixture private memory');
  if (scenario === 'memory-revoked') h.memory.mockResolvedValueOnce('Fixture private memory').mockResolvedValueOnce(undefined);
  h.ownerDir = root;
  h.sourcePath = kind === 'empty' ? null : sourcePath;
  companionHomes.bindOwner(() => h.ownerScope, () => []);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  let engine: { tick(): Promise<void>; stop(): void } | undefined;
  const manualAbort = new AbortController();
  try {
    sqlite.loadExtension(join(process.cwd(), 'native', 'sqlite-vec',
      `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'vec0.dll' : 'vec0.dylib'));
    runMigrationReplay(sqlite, { drizzleDir: join(process.cwd(), 'drizzle') });
    const db = drizzle(sqlite);
    const client = createDbClientForHandle({ db: sqlite, drizzle: db });
    h.client = client;
    db.insert(sessions).values({
      id: sessionId, source: 'bot', agentKind: 'pi', model: 'fixture-model', providerId: 'fixture-provider',
      sdkSessionId: h.sourcePath, createdAt: now - 3_600_000, updatedAt: now - 3_600_000,
    }).run();
    db.insert(botProfiles).values({
      id: botId, displayName: 'Fixture', status: 'active', currentVersion: 1,
      canonicalSessionId: sessionId, createdAt: now, updatedAt: now,
    }).run();
    db.insert(botProfileVersions).values({ id: 'profile-pi', botId, version: 1, identitySource: 'Active companion snapshot', createdAt: now }).run();
    db.insert(botSessionLinks).values({ id: 'link-pi', botId, sessionId, role: 'canonical', profileVersion: 1, createdAt: now }).run();
    if (kind !== 'empty') {
      await writeFile(sourcePath, lines([{ type: 'session', version: 3, id: 'source' }, ...base]));
      db.insert(messages).values({
        id: 'old-user', clientId: 'old-user', sessionId, role: 'user',
        content: JSON.stringify('Earlier conversation'), createdAt: now - 3_600_000,
      }).run();
    }
    let nativePath = sourcePath;
    let nativeLeaf = 'base';
    let leased = false;
    const stage = async (input: { hostTurnContext?: { text: string }; beforeDispatch?: () => Promise<void> }) => {
      if (scenario === 'lost-wish-reply' || scenario === 'memory-revoked') {
        expect(input.hostTurnContext?.text).toBe('Fixture private memory');
      } else {
        expect(input.hostTurnContext).toBeUndefined();
      }
      await input.beforeDispatch?.();
      const source = kind === 'empty' ? null : sourcePath;
      const patch = scenario.startsWith('patch-') ? { type: 'message', id: 'native-patch', parentId: source ? 'base' : null,
        message: { role: 'system', content: '', sections: { preamble: 'Trusted Pi identity' }, timestamp: now } } : null;
      const systemPatchHash = patch ? createHash('sha256').update(JSON.stringify(patch.message)).digest('hex') : null;
      if (patch && scenario === 'patch-forged') patch.message.sections.preamble = 'Forged prompt text';
      await writeFile(forkPath, lines([
        { type: 'session', version: 3, id: 'fork', timestamp: new Date(now).toISOString(), cwd: root, ...(source ? { parentSession: source } : {}) },
        ...(source ? base : []),
        ...(patch ? [patch] : []),
        { type: 'message', id: 'trigger', parentId: patch ? patch.id : source ? 'base' : null, message: { role: 'user', content: 'internal prompt' } },
        ...(scenario === 'unexpected' ? [{ type: 'message', id: 'extra', parentId: 'trigger',
          message: { role: 'toolResult', content: 'private tool result' } }] : []),
        { type: 'message', id: 'assistant', parentId: scenario === 'unexpected' ? 'extra' : 'trigger', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: scenario === 'unverified' ? 'tampered private reply' : text }] } },
        { type: 'context_edit', id: 'edit', parentId: 'assistant', targetId: 'trigger', replacement: null },
      ]));
      if (scenario === 'input') {
        h.revision++;
        h.pendingInput = true;
        db.insert(messages).values({
          id: 'accepted-user', clientId: 'accepted-user', sessionId, role: 'user',
          content: JSON.stringify('Please keep this input'), createdAt: now,
        }).run();
      } else if (scenario === 'revoke') {
        await companionAutonomousSettings(botId, { greeting: false });
      } else if (scenario === 'cancel') {
        engine!.stop();
        h.revision++;
        db.insert(messages).values({
          id: 'accepted-user', clientId: 'accepted-user', sessionId, role: 'user',
          content: JSON.stringify('Please keep this input'), createdAt: now,
        }).run();
      }
      if (scenario === 'manual-abort') manualAbort.abort();
      return {
        sourcePid: process.pid, producerPid: 2147483647, sourcePath: source, sourceLeafId: source ? 'base' : null,
        forkPath, forkLeafId: 'edit', triggerEntryId: 'trigger', assistantEntryId: 'assistant', text,
        systemPatchHash,
        discard: async () => { await rm(forkPath, { force: true }); },
      };
    };
    const native = {
      stageCompanionProactive: stage,
      observeCompanionNative: async () => ({ path: nativePath, leafId: nativeLeaf, settled: true }),
      switchCompanionNative: async (input: { targetPath: string; targetLeafId: string }) => {
        nativePath = input.targetPath; nativeLeaf = input.targetLeafId;
      },
      restoreCompanionNative: async (input: { targetPath: string; targetLeafId: string }) => {
        nativePath = input.targetPath; nativeLeaf = input.targetLeafId;
      },
      confirmCompanionNative: async () => {},
      tryAcquireCompanionTurnLease: () => () => {},
      close: async () => {},
    };
    let live = kind === 'live' ? native as unknown as Session : undefined;
    h.maker = {
      getSession: () => live,
      closeSessionIfCurrent: async (session: Session) => { if (live === session) live = undefined; },
      tryAcquireColdPiCommit: () => {
        if (leased) return null;
        leased = true;
        return { release: () => { leased = false; } };
      },
      stageEmptyPiCompanion: async (_options: unknown, input: { beforeDispatch?: () => Promise<void> }) => stage(input),
      openPiCompanionOfflineSource: async (options: { resumeSessionId: string; onPiCompanionWriterSpawned(pid: number): Promise<void> }) => {
        nativePath = options.resumeSessionId;
        await options.onPiCompanionWriterSpawned(process.pid);
        return native;
      },
    } as unknown as Maker;
    if (scenario === 'writer-busy') h.writerBusy = true;
    if (scenario === 'source-unavailable') h.maker = undefined;
    const tx = client.tx.bind(client);
    let publishAttempts = 0;
    client.tx = (async (name: string, args: Record<string, unknown>) => {
      if (name === 'message.insert' && args.publication === 'publish') {
        publishAttempts++;
        expect(args.piSessionAdoption).toEqual({
          expectedSourcePath: h.sourcePath, forkPath, botId, profileVersion: 1,
        });
        if (scenario === 'recovery-pending') {
          throw createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'fixture commit status unknown');
        }
        if (scenario === 'profile-cas') db.update(botProfiles).set({ currentVersion: 2 }).run();
      }
      const result = await Reflect.apply(tx, client, [name, args]);
      if (scenario === 'lost-reply' && name === 'message.insert' && args.publication === 'publish') {
        db.insert(messages).values({
          id: 'accepted-user', clientId: 'accepted-user', sessionId, role: 'user',
          content: JSON.stringify('Please keep this input'), createdAt: now,
        }).run();
        throw createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'fixture reply lost after commit');
      }
      return result;
    }) as DbClient['tx'];
    h.publish.mockImplementation(async (id: string, body: MessageWriteBody, options: MessageWriteOptions) => {
      const { row } = await writeMessageRow(client, id, body, options);
      if (scenario === 'lost-wish-reply') throw createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'publisher reply lost after commit');
      return messageToCamel(row);
    });
    h.generate.mockClear();
    const planning = scenario === 'lost-wish-reply' || scenario === 'memory-revoked' ? createPrivatePlanning({
      ownerRoot: root,
      binding: { ownerId: 'owner-fixture', botId, sessionId, ownerEpoch: 'local:fixture:1',
        instanceId: 'fixture', deviceId: 'local' },
      assertCurrent() {}, assertOwnerCommand() {}, assertStagedCommand() {},
      async verifyCompletedTurn() { return false; },
    }) : undefined;
    if (planning) await planning.commitOwner('owner-wish', 0, {
      action: 'put', item: { kind: 'wish', text: 'A private wish', urgency: 'high' },
    });
    await companionAutonomousSettings(botId, { greeting: !planning, sharing: false, contextual: !!planning });
    h.log.mockClear();
    engine = startCompanionAutonomous(async () => true);
    if (scenario === 'manual-abort') {
      expect(await debugCompanionOutreachOnce(botId, manualAbort.signal)).toEqual({ status: 'skipped', reason: 'cancelled' });
    } else {
      await engine.tick();
      await engine.tick();
    }
    expect(h.generate).not.toHaveBeenCalled();
    const expectedReason = scenario === 'writer-busy' ? 'pi-writer-busy'
      : scenario === 'source-unavailable' ? 'pi-source-unavailable'
      : scenario === 'unverified' || scenario === 'unexpected' || scenario === 'patch-forged' ? 'pi-transcript-unverified'
      : scenario === 'manual-abort' ? 'cancelled'
      : scenario === 'recovery-pending' ? 'pi-recovery-pending' : null;
    if (expectedReason) {
      expect(h.log).toHaveBeenCalledWith('Autonomous companion decision', expect.objectContaining({ reason: expectedReason }));
      if (scenario === 'unverified' || scenario === 'unexpected' || scenario === 'patch-forged') {
        const companion = createHash('sha256').update(botId).digest('hex').slice(0, 16);
        expect(h.log).toHaveBeenCalledWith(`Pi companion transcript proof failed ${JSON.stringify({
          companion, code: 'UNVERIFIED', stage: scenario === 'unexpected' ? 'unexpected-entry' : scenario === 'patch-forged' ? 'system-patch' : 'assistant',
          entryType: scenario === 'unexpected' ? 'message' : null, role: scenario === 'unexpected' ? 'toolResult' : null,
          position: scenario === 'unexpected' ? 'after-trigger' : null,
        })}`);
        expect(h.log).toHaveBeenCalledWith('Autonomous companion decision', { companion, reason: 'pi-transcript-unverified' });
      }
      expect(h.log).not.toHaveBeenCalledWith('Autonomous companion decision', expect.objectContaining({ reason: 'unknown-failure' }));
      const diagnostics = JSON.stringify(h.log.mock.calls);
      expect(diagnostics).not.toContain(root);
      expect(diagnostics).not.toContain(text);
      expect(diagnostics).not.toContain('Earlier conversation');
      expect(diagnostics).not.toContain('tampered private reply');
      expect(diagnostics).not.toContain('private tool result');
      expect(diagnostics).not.toContain('Forged prompt text');
    }
    const rows = db.select().from(messages).all();
    const assistant = rows.filter(row => row.role === 'assistant');
    const pointer = db.select().from(sessions).get()!.sdkSessionId;
    if (kind !== 'empty') {
      expect(rows.find(row => row.id === 'old-user')?.content).toBe(JSON.stringify('Earlier conversation'));
    }
    if (scenario === 'lost-reply') {
      expect(rows.find(row => row.id === 'accepted-user')?.content).toBe(JSON.stringify('Please keep this input'));
    }
    if (scenario === 'success' || scenario === 'patch-valid' || scenario === 'lost-reply' || scenario === 'lost-wish-reply') {
      expect(publishAttempts).toBe(1);
      expect(pointer).toBe(forkPath);
      expect(assistant).toHaveLength(1);
      expect(assistant[0]!.content).toBe(text);
      if (planning) {
        expect(h.recovery).toBeNull();
        expect((await planning.read()).items).toMatchObject([{ text: 'A private wish', surfaceCount: 1 }]);
      }
      const proofArgs = {
        forkPath, forkLeafId: 'edit', triggerEntryId: 'trigger', assistantEntryId: 'assistant',
        responseHash: createHash('sha256').update(text).digest('hex'),
        systemPatchHash: scenario === 'patch-valid'
          ? createHash('sha256').update(JSON.stringify({ role: 'system', content: '', sections: { preamble: 'Trusted Pi identity' }, timestamp: now })).digest('hex') : null,
      };
      const proof = kind === 'empty'
        ? await readPiCompanionEmptyTranscriptProof(proofArgs)
        : await readPiCompanionTranscriptProof({ ...proofArgs, sourcePath, sourceLeafId: 'base' });
      expect(proof.forkContentVerified).toBe(true);
      expect(await readFile(pointer!, 'utf8')).toContain(text);
    } else {
      expect(pointer).toBe(kind === 'empty' ? null : sourcePath);
      expect(assistant).toHaveLength(0);
      if (kind !== 'empty') expect(rows.find(row => row.id === 'old-user')?.content).toBe(JSON.stringify('Earlier conversation'));
      if (scenario === 'profile-cas') expect(publishAttempts).toBe(1);
      if (scenario === 'input' || scenario === 'cancel') {
        expect(rows.find(row => row.id === 'accepted-user')?.content).toBe(JSON.stringify('Please keep this input'));
      }
    }
  } finally {
    engine?.stop();
    await h.recovery?.retire?.();
    sqlite.close();
    await rm(root, { recursive: true, force: true });
  }
});
