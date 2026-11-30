import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Session } from '@cindy/maker-core';
import { createLiziMcpProviders } from '@cindy/mcps';
import { createDesktopPlanningTool, isDesktopPlanningToolAvailable } from '../planningTool.desktop.js';
import { finishCompanionStateTurn, withCompanionStateTurn } from '../nativeTurns.js';

const f = vi.hoisted(() => {
  const fixture = { root: '', db: {} as unknown, canonical: true, epoch: 1, generation: 0,
    durable: true, durableLookups: 0, settlementLog: vi.fn(), confirm: vi.fn(async () => true) };
  const select = (fields: Record<string, unknown>) => {
    const chain = { from: () => chain, innerJoin: () => chain, where: () => chain,
      limit: async () => fixture.canonical ? [{ botId: 'bot', id: 'session' }] : [],
      then: (resolve: (rows: unknown[]) => unknown) => {
        if ('clientId' in fields) fixture.durableLookups++;
        return resolve('clientId' in fields && fixture.durable ? [
          { clientId: 'user-' + fixture.generation, role: 'user' },
          { clientId: 'assistant-' + fixture.generation, role: 'assistant' },
        ] : []);
      },
    };
    return chain;
  };
  fixture.db = { drizzle: { select } };
  return fixture;
});
vi.mock('electron', () => ({ app: { getPath: () => f.root } }));
vi.mock('../../logger.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../logger.js')>();
  return { ...actual, createLogger: (category: string) => category === 'companion-planning'
    ? { ...actual.createLogger(category), warn: f.settlementLog }
    : actual.createLogger(category) };
});
vi.mock('../../authManager.js', () => ({ getDeviceId: () => 'stable-device' }));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => String(f.epoch),
  getActiveAppSession: () => ({ dataOwnerId: 'owner', generation: f.epoch }),
  isAppSessionBoundaryPending: () => false, ownerScopedUserDataPath: () => f.root }));
vi.mock('../../companion-cloud/homes.js', () => ({ companionHomes: { snapshot: () => ({ actors: [], enabled: false, demotedBotIds: [] }) } }));
vi.mock('../../device-link/index.js', () => ({ getSelfDeviceId: () => null }));
vi.mock('../../device-link/broadcast-tap.js', () => ({ captureDataOwnerBroadcastScope: () => ({ ownerId: 'owner' }) }));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => f.db }));
vi.mock('../../localDb/ipc/messages.js', () => ({ createMessage: vi.fn() }));
vi.mock('../../localDb/schema.js', () => ({ botProfiles: {}, botSessionLinks: {}, messages: {}, sessions: {} }));
vi.mock('../../messagePersistBroadcaster.desktop.js', () => ({ drainPersistQueue: async () => {} }));
vi.mock('../../maker-ipc/botReadStateStore.js', () => ({ readBotReadPosition: () => null }));
vi.mock('../../maker-ipc/companionStateAssembly.js', () => ({ localCompanionBindingId: () => 'local-device' }));

/** Production helper registration, canonical lane validation, terminal proof and
 * private-file transaction. Fixture supplies DB rows, owner and confirmation. */
it('registers private owner planning, stages CRUD, and saves only on verified product completion', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'cindy-planning-tool-fixture-')));
  f.root = root;
  const session = { id: 'session', instanceId: 'instance', remoteHostId: null, agentDeviceId: null, agentKind: 'pi',
    getStatus: () => 'active', getTurnControlSnapshot: () => ({ turnGeneration: f.generation }) } as unknown as Session;
  const context = { agentKind: 'pi' as const, workingDir: root, sessionId: session.id, sessionInstanceId: session.instanceId,
    mcpCallerAttested: true, mcpCallerKind: 'root' as const };
  const provider = createLiziMcpProviders({ xdtHelper: {
    resolveSurface: async () => 'bot-main', isCompanionPlanningAvailable: isDesktopPlanningToolAvailable,
    companionPlanning: createDesktopPlanningTool({ getSession: () => session, isOwnerInput: () => true, confirm: f.confirm }),
  } }).find(entry => entry.name === 'cindy_helper')!;
  const tool = provider.toHostTools!(context);
  const reserve = async (generation: number) => {
    f.generation = generation;
    await withCompanionStateTurn(session, { logicalTurnId: 'root-' + generation, userMessageId: 'user-' + generation,
      userText: 'fixture actual user input', origin: 'user' },
    async onReserved => { onReserved?.(generation); return { accepted: true }; });
  };
  const finish = (outcome: 'completed' | 'failed') => finishCompanionStateTurn(session, f.generation, outcome, 'assistant-' + f.generation);
  const call = async (args: Record<string, unknown>, signal?: AbortSignal) => {
    const response = await tool.call('companion_planning', args, signal);
    const first = response.content[0];
    if (first.type !== 'text') throw Error('Expected a tool payload');
    return JSON.parse(first.text);
  };
  const waitRevision = async (revision: number) => vi.waitFor(async () => {
    const directory = path.join(root, 'companion-state');
    const filename = (await readdir(directory)).find(name => name.endsWith('-planning.json'));
    expect(filename).toBeDefined();
    expect(JSON.parse(await readFile(path.join(directory, filename!), 'utf8')).revision).toBe(revision);
  });
  try {
    await reserve(1);
    expect((await call({ action: 'list' })).result).toMatchObject({ revision: 0, items: [] });
    const item = { kind: 'wish', text: 'Fixture wish', urgency: 'high' };
    expect(await call({ action: 'write', expected_revision: 0, command: { action: 'put', item, ownerId: 'forged' } }))
      .toMatchObject({ ok: false, errorCode: 'COMPANION_PLANNING_INVALID_INPUT' });
    expect(f.confirm).not.toHaveBeenCalled();
    f.confirm.mockResolvedValueOnce(false);
    expect((await call({ action: 'write', expected_revision: 0, command: { action: 'put', item } })).result.status).toBe('denied');
    expect((await call({ action: 'write', expected_revision: 0, command: { action: 'put', item } })).result.status).toBe('staged');
    expect((await call({ action: 'list' })).result.items).toEqual([]);
    finish('completed');
    await waitRevision(1);

    await reserve(2);
    const created = (await call({ action: 'list', kind: 'wish' })).result.items[0];
    expect(created).toMatchObject(item);
    expect(created.sourceId).toBeUndefined();
    expect((await call({ action: 'write', expected_revision: 1,
      command: { action: 'put', id: created.id, item: { ...item, text: 'Fixture corrected' } } })).result.status).toBe('staged');
    finish('completed');
    await waitRevision(2);

    await reserve(3);
    expect((await call({ action: 'list' })).result.items).toMatchObject([{ id: created.id, text: 'Fixture corrected' }]);
    expect((await call({ action: 'write', expected_revision: 2, command: { action: 'delete', id: created.id } })).result.status).toBe('staged');
    finish('failed');
    finish('completed');
    expect(f.settlementLog).toHaveBeenCalledExactlyOnceWith(
      'Companion planning save settled without success', { status: 'not_saved', reason: 'turn_failed' });
    await reserve(4);
    expect((await call({ action: 'list' })).result.items).toHaveLength(1);
    expect((await call({ action: 'write', expected_revision: 2, command: { action: 'delete', id: created.id } })).result.status).toBe('staged');
    finish('completed');
    await waitRevision(3);

    await reserve(5);
    expect((await call({ action: 'list' })).result.items).toEqual([]);
    f.durable = false;
    const before = f.durableLookups;
    expect((await call({ action: 'write', expected_revision: 3, command: { action: 'put', item } })).result.status).toBe('staged');
    finish('completed');
    await vi.waitFor(() => {
      expect(f.durableLookups).toBe(before + 1);
      expect(f.settlementLog).toHaveBeenLastCalledWith(
        'Companion planning save settled without success', { status: 'not_saved', reason: 'messages_not_durable' });
    });
    expect(f.settlementLog).toHaveBeenCalledTimes(2);
    f.durable = true;
    await reserve(6);
    expect((await call({ action: 'list' })).result).toMatchObject({ revision: 3, items: [] });
    const write = { action: 'write', expected_revision: 3, command: { action: 'put', item } };
    const controller = new AbortController();
    let decide!: (approved: boolean) => void;
    const confirmation = new Promise<boolean>(resolve => { decide = resolve; });
    const confirmationCount = f.confirm.mock.calls.length;
    f.confirm.mockReturnValueOnce(confirmation);
    const interrupted = call(write, controller.signal);
    await vi.waitFor(() => expect(f.confirm).toHaveBeenCalledTimes(confirmationCount + 1));
    controller.abort();
    decide(true);
    expect(await interrupted).toMatchObject({ ok: false });
    const beforeRevocation = f.durableLookups;
    finish('completed');

    await reserve(7);
    expect((await call({ action: 'write', expected_revision: 3, command: { action: 'put', item } })).result.status).toBe('staged');
    f.epoch++;
    finish('completed');
    expect(f.durableLookups).toBe(beforeRevocation);

    await reserve(8);
    expect((await call({ action: 'list' })).result).toMatchObject({ revision: 3, items: [] });
    f.canonical = false;
    expect(await call({ action: 'list' })).toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
  } finally {
    await tool.close();
    await rm(root, { recursive: true, force: true });
  }
});
