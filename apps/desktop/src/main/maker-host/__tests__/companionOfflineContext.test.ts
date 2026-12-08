import { createHash } from 'node:crypto';
import type * as ChildProcess from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildBotMemoryScopeKey, MemoryStorage, memoryScopeDirName } from '@cindy/maker-core';
import type { MakerSessionCreateOpts } from '../../maker-ipc/sessionRequest.js';

interface Binding {
  session: { id: string; source: string; status: string; agentKind: string; workingDir: string;
    workspaceKind: string; sdkSessionId: string | null; model: string; providerId: string; effort: string;
    fastMode: boolean; permissionMode: string; title: string; remoteHostId: string | null;
    agentDeviceId: string | null; clearedAt: number; extraDirs: string; writableDirs: string };
  link: { botId: string; role: string; routeKey: string | null; profileVersion: number };
  profile: { id: string; displayName: string; description: string; currentVersion: number; status: string };
  version: { version: number; identitySource: string; capabilitiesJson: string };
}
interface Query {
  from(value: Record<symbol, string>): Query;
  innerJoin(): Query;
  where(): Query;
  orderBy(): Query;
  limit(): Promise<unknown[]>;
}

const state = vi.hoisted(() => ({ root: '', binding: null as Binding | null, valid: true, ready: true, tx: vi.fn(),
  tracker: vi.fn(), stage: undefined as undefined | (() => void) }));
const processCalls = vi.hoisted(() => ({ spawn: vi.fn<typeof ChildProcess.spawn>() }));
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof ChildProcess>();
  processCalls.spawn.mockImplementation(actual.spawn);
  return { ...actual, spawn: processCalls.spawn, default: { ...actual, spawn: processCalls.spawn } };
});
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => 'owner:1:1',
  getActiveAppSession: () => ({ dataOwnerId: 'owner' }), isAppSessionBoundaryPending: () => false,
  ownerScopedUserDataPath: () => state.root }));
vi.mock('../../authManager.js', () => ({ getAuthState: () => ({ user: { name: 'Alex' } }) }));
vi.mock('../../localDb/client/current.js', () => {
  const db = { select: (projection?: Record<string, unknown>) => {
    let table = '';
    const q: Query = { from: (value) => { table = value[Symbol.for('drizzle:Name')]; return q; },
      innerJoin: () => q, where: () => q, orderBy: () => q,
      limit: async () => {
        state.stage?.();
        const b = state.binding;
        if (!b) return [];
        if (projection?.session) return [b];
        if (table === 'bot_session_links') return [{ botId: b.link.botId, role: b.link.role,
          routeKey: b.link.routeKey, profileVersion: b.link.profileVersion }];
        if (table === 'bot_profiles') return [b.profile];
        if (table === 'bot_profile_versions') return [b.version];
        return [];
      } };
    return q;
  } };
  return { getDbClient: () => ({ drizzle: db, tx: state.tx }) };
});
vi.mock('../../maker-ipc/botLearningTracker.js', () => ({ botLearningTracker: { prepareProjectTeammate: state.tracker } }));
vi.mock('../../localDb/botHistoryScope.js', () => ({ listBotTeammates: async () => [] }));
vi.mock('../../companion-cloud/memoryCloudGate.js', () => ({
  withLegacyMemoryAccess: async (_scope: string, work: () => Promise<unknown>) => work(),
}));
vi.mock('../account-provider-readiness-barrier.js', () => ({ accountProviderReadinessBarrier: {
  hasScope: () => true, isCurrentAdoptable: () => true, waitForScope: async () => state.ready,
} }));
vi.mock('../session-provider-store.js', () => ({ captureSessionProviderStamp: () => () => state.valid }));
vi.mock('../active-catalog.js', () => ({ getActiveCatalogRevision: () => 1,
  getActiveCatalog: () => ({ providers: [{ id: 'p', models: { pi: [{ id: 'm' }] } }] }) }));
vi.mock('../model-context-settings.js', () => ({ resolveDesktopModelContextProviderId: () => 'p',
  applySessionContextWindowBudgetToCreateOpts: async (_: string, opts: { contextWindowBudget?: number | null }) => { opts.contextWindowBudget = 4096; } }));
vi.mock('../newMakerDefaultsCache.js', () => ({ getThinkingEnabledFromMemory: () => false }));

import { prepareColdPiCompanionOptions } from '../companionOfflineContext.js';
import { hydrateBotProfileRuntime } from '../../maker-ipc/botProfileRuntime.js';
import { createCompanionLifeContextReader } from '../../maker-ipc/companionLifeSchedule.js';

const soul = '我是小满，主人的老搭档。\n时区：Asia/Shanghai';
beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-08T10:00:00Z'));
  state.root = await mkdtemp(path.join(os.tmpdir(), 'cold-pi-context-'));
  state.valid = true; state.ready = true; state.stage = undefined; state.tx.mockClear(); state.tracker.mockClear();
  processCalls.spawn.mockClear();
  const home = path.join(state.root, 'bots', 'bot');
  const cwd = path.join(home, 'workspace');
  await mkdir(path.join(cwd, '.cindy'), { recursive: true });
  await mkdir(path.join(cwd, 'life-schedule'), { recursive: true });
  const date = new Date().toISOString().slice(0, 10);
  await writeFile(path.join(cwd, '.cindy', 'companion-life-schedule.json'), JSON.stringify({ version: 1, timezone: 'UTC' }));
  await writeFile(path.join(cwd, 'life-schedule', `${date}.json`), JSON.stringify({ kind: 'plan', date, timezone: 'UTC',
    provenance: { rule: 'current-soul-v1', soulSha256: createHash('sha256').update(soul).digest('hex') },
    activities: [{ start: '00:00', end: '12:00', activity: 'morning work' },
      { start: '12:00', end: '24:00', activity: 'evening rest' }] }));
  state.binding = { session: { id: 's', source: 'bot', status: 'active', agentKind: 'pi', workingDir: cwd,
    workspaceKind: 'project', sdkSessionId: '/history.jsonl', model: 'm', providerId: 'p', effort: 'high',
    fastMode: true, permissionMode: 'ask', title: 'chat', remoteHostId: null, agentDeviceId: null, clearedAt: 3,
    extraDirs: '[]', writableDirs: '[]' },
    link: { botId: 'bot', role: 'canonical', routeKey: null, profileVersion: 1 },
    profile: { id: 'bot', displayName: '小满', description: '老搭档', currentVersion: 1, status: 'active' },
    version: { version: 1, identitySource: soul, capabilitiesJson: JSON.stringify({ projectMode: true, memory: false,
      userContextSource: '时区：America/Los_Angeles\n对话时钟：开启' }) } };
});
afterEach(async () => { vi.useRealTimers(); await rm(state.root, { recursive: true, force: true }); });

it('resolves the real canonical identity and full day without preparing runtime state', async () => {
  const opts = await prepareColdPiCompanionOptions('s', () => { if (!state.valid) throw Error('cancelled'); });
  expect(opts).toMatchObject({ id: 's', agentKind: 'pi', resumeSessionId: '/history.jsonl', model: 'm',
    providerId: 'p', effort: 'high', fastMode: true, permissionMode: 'ask', contextWindowBudget: 4096,
    thinkingEnabled: false, botProfilePrompt: soul, piCompanionCharacterTimezone: 'Asia/Shanghai',
    piCompanionOwnerTimezone: 'America/Los_Angeles', botRuntimeProfile: { projectContext: true } });
  const life = await opts!.readPiCompanionLifeSlot!();
  expect(life?.activities).toEqual([{ start: '00:00', end: '12:00', activity: 'morning work' },
    { start: '12:00', end: '24:00', activity: 'evening rest' }]);
  expect(state.tx).not.toHaveBeenCalled();
  expect(state.tracker).not.toHaveBeenCalled();
  expect(processCalls.spawn).not.toHaveBeenCalled();
  const ordinary: MakerSessionCreateOpts = { id: 's', agentKind: 'pi', workingDir: state.binding!.session.workingDir, model: 'm' };
  const homeDir = path.join(state.root, 'bots', 'bot');
  await hydrateBotProfileRuntime(ordinary, { getUserName: () => 'Alex', readProfileFolder: async () => ({ homeDir,
    systemPromptOverride: '', readLifeSchedule: createCompanionLifeContextReader({ ownerRoot: state.root, botHome: homeDir, isCurrent: () => true }) }) },
  { persistSnapshot: false });
  expect(opts!.botProfilePrompt).toBe(ordinary.botProfilePrompt);
  expect(opts!.botProfileContextPrompt).toBe(ordinary.botProfileContextPrompt);
  expect(opts!.botUserProfilePrompt).toBe(ordinary.botUserProfilePrompt);
  expect(await ordinary.readPiCompanionLifeSlot!()).toEqual(life);
  expect(state.tx).not.toHaveBeenCalled();
  expect(state.tracker).toHaveBeenCalledOnce();
});

it('resolves identity and the full day for a canonical Pi with no native transcript', async () => {
  state.binding!.session.sdkSessionId = null;
  const workspace = state.binding!.session.workingDir;
  const before = await readdir(workspace);
  const schedule = path.join(workspace, 'life-schedule', '2026-12-08.json');
  const scheduleBefore = await readFile(schedule, 'utf8');
  const opts = await prepareColdPiCompanionOptions('s', () => {});
  expect(opts).toMatchObject({ id: 's', botProfilePrompt: soul, resumeSessionId: undefined,
    botRuntimeProfile: { piOwnerPrivateChat: true, projectContext: true } });
  expect((await opts!.readPiCompanionLifeSlot!())?.activities).toEqual([
    { start: '00:00', end: '12:00', activity: 'morning work' },
    { start: '12:00', end: '24:00', activity: 'evening rest' },
  ]);
  expect(state.binding!.session.sdkSessionId).toBeNull();
  expect(await readdir(workspace)).toEqual(before);
  expect(await readFile(schedule, 'utf8')).toBe(scheduleBefore);
  expect(state.tx).not.toHaveBeenCalled();
  expect(state.tracker).not.toHaveBeenCalled();
  expect(processCalls.spawn).not.toHaveBeenCalled();
});

it('projects existing legacy memory and migration conflicts without writing either store', async () => {
  state.binding!.version.capabilitiesJson = JSON.stringify({ memory: true });
  const home = path.join(state.root, 'bots', 'bot', 'memories');
  const legacy = path.join(state.root, 'maker-memory', memoryScopeDirName(buildBotMemoryScopeKey('bot')));
  const current = new MemoryStorage(home);
  const old = new MemoryStorage(legacy);
  await current.init('bot:bot');
  await old.init('bot:bot');
  await current.write({ type: 'user', name: 'tea', title: 'Current tea', description: 'Current', body: 'Tea' });
  await old.write({ type: 'user', name: 'tea', title: 'Old tea', description: 'Old', body: 'Old' });
  await old.write({ type: 'project', name: 'plan', title: 'Plan', description: 'From history', body: 'Work' });
  const homeBefore = await readdir(home);
  const legacyBefore = await readdir(legacy);
  const oldIndex = await readFile(path.join(home, 'MEMORY.md'), 'utf8');
  const opts = await prepareColdPiCompanionOptions('s', () => {});
  expect(opts?.makerMemoryIndexSnapshot).toContain('[user_tea.md] Current tea — Current');
  expect(opts?.makerMemoryIndexSnapshot).toContain('[project_plan.md] Plan — From history');
  expect(opts?.makerMemoryIndexSnapshot).not.toContain('Old tea');
  expect(await readdir(home)).toEqual(homeBefore);
  expect(await readdir(legacy)).toEqual(legacyBefore);
  expect(await readFile(path.join(home, 'MEMORY.md'), 'utf8')).toBe(oldIndex);
  expect(state.tx).not.toHaveBeenCalled();
  expect(state.tracker).not.toHaveBeenCalled();
});

it.each(['route', 'profile', 'owner', 'clear', 'provider', 'remote'] as const)('rejects changed or unavailable %s', async kind => {
  if (kind === 'provider') state.ready = false;
  if (kind === 'remote') state.binding!.session.agentDeviceId = 'other-device';
  let reads = 0;
  state.stage = () => {
    if (++reads !== 3) return;
    if (kind === 'route' || kind === 'owner') state.valid = false;
    if (kind === 'profile') state.binding!.profile = { ...state.binding!.profile, currentVersion: 2 };
    if (kind === 'clear') state.binding!.session = { ...state.binding!.session, clearedAt: 4 };
  };
  expect(await prepareColdPiCompanionOptions('s', () => { if (!state.valid) throw Error('cancelled'); })).toBeNull();
  expect(state.tx).not.toHaveBeenCalled();
  expect(state.tracker).not.toHaveBeenCalled();
});

it('invalidates the delayed full-day reader when the bound profile changes', async () => {
  const opts = await prepareColdPiCompanionOptions('s', () => {});
  expect(opts).not.toBeNull();
  state.binding!.profile = { ...state.binding!.profile, currentVersion: 2 };
  await expect(opts!.readPiCompanionLifeSlot!()).rejects.toThrow('COMPANION_SCOPE_CHANGED');
});
