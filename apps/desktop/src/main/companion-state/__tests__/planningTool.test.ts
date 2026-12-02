import Database from 'better-sqlite3';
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
    queryOne: vi.fn(async (_sql: string, _params: unknown[]): Promise<unknown> => undefined),
    letterProfile: true, characterTimezone: 'Asia/Shanghai', userTimezone: 'America/Los_Angeles', durable: true, durableLookups: 0, confirm: vi.fn(async () => true) };
  const select = (fields: Record<string, unknown>) => {
    const chain = { from: () => chain, innerJoin: () => chain, where: () => chain,
      limit: async () => {
        if (!fixture.canonical) return [];
        if ('identitySource' in fields) return fixture.letterProfile ? [{
          displayName: '入口', identitySource: `角色名：落款名\n时区：${fixture.characterTimezone}\nDo not return this line.`,
          capabilitiesJson: JSON.stringify({ userContextSource: `收信人：收信名\n时区：${fixture.userTimezone}\nDo not return this line.` }),
        }] : [];
        return [{ botId: 'bot', id: 'session' }];
      },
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
  fixture.db = { drizzle: { select }, queryOne: fixture.queryOne };
  return fixture;
});
vi.mock('electron', () => ({ app: { getPath: () => f.root } }));
vi.mock('../../authManager.js', () => ({ getDeviceId: () => 'stable-device' }));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => String(f.epoch),
  getActiveAppSession: () => ({ dataOwnerId: 'owner', generation: f.epoch }),
  isAppSessionBoundaryPending: () => false, onAppSessionInvalidated: () => () => {}, ownerScopedUserDataPath: () => f.root }));
vi.mock('../../companion-cloud/homes.js', () => ({ companionHomes: { snapshot: () => ({ actors: [], enabled: false, demotedBotIds: [] }) } }));
vi.mock('../../device-link/index.js', () => ({ getSelfDeviceId: () => null }));
vi.mock('../../device-link/broadcast-tap.js', () => ({ captureDataOwnerBroadcastScope: () => ({ ownerId: 'owner' }) }));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => f.db }));
vi.mock('../../localDb/ipc/messages.js', () => ({ createMessage: vi.fn() }));
vi.mock('../../localDb/schema.js', () => ({ botProfiles: {}, botProfileVersions: {}, botSessionLinks: {}, messages: {}, sessions: {} }));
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
  const readDisk = async () => {
    const directory = path.join(root, 'companion-state');
    const filename = (await readdir(directory)).find(name => name.endsWith('-planning.json'));
    expect(filename).toBeDefined();
    return JSON.parse(await readFile(path.join(directory, filename!), 'utf8'));
  };
  const waitRevision = (revision: number) => vi.waitFor(async () => {
    expect((await readDisk()).revision).toBe(revision);
  }, { timeout: 2500 });
  const waitReceipt = (operationId: string, status: string) => vi.waitFor(async () => {
    expect((await readDisk()).operations[operationId].status).toBe(status);
  }, { timeout: 2500 });
  try {
    await reserve(1);
    expect((await call({ action: 'list' })).result).toMatchObject({ revision: 0, items: [] });
    expect((await call({ action: 'conversation_recap' })).result).toMatchObject({ days: 7, count: 0, topics: [] });
    const sqlite = new Database(':memory:');
    try {
      sqlite.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER);
        CREATE TABLE messages (session_id TEXT, client_id TEXT, role TEXT, created_at INTEGER, rewind_at INTEGER, agent_meta TEXT);
        INSERT INTO sessions VALUES ('session', 1000), ('other', NULL);
      `);
      f.queryOne.mockImplementation(async (sql, params) => sqlite.prepare(sql).get(...params));
      const readGap = async () => (await call({ action: 'conversation_gap' })).result;
      const insert = sqlite.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)');
      const currentAt = 6_000_000;
      insert.run('session', 'cleared', 'user', 1000, null, null);
      expect(await readGap()).toEqual({ status: 'unavailable' });
      insert.run('session', 'user-1', 'user', currentAt, null, null);
      expect(await readGap()).toEqual({ status: 'unavailable' });
      insert.run('session', 'assistant', 'assistant', currentAt - 1, null, null);
      insert.run('session', 'rewound', 'user', currentAt - 2, 9, null);
      insert.run('session', 'resume', 'user', currentAt - 3, null, '{"autoResume":true}');
      insert.run('session', 'scheduler', 'user', currentAt - 4, null, '{"origin":{"kind":"scheduler"}}');
      insert.run('session', 'im', 'user', currentAt - 5, null, '{"origin":{"kind":"user","surface":"im"}}');
      insert.run('session', 'corrupt', 'user', currentAt - 6, null, '{broken');
      insert.run('other', 'unrelated', 'user', currentAt - 7, null, null);
      insert.run('session', 'later-row', 'user', currentAt, null, null);
      insert.run('session', 'prior', 'user', currentAt - 95 * 60_000, null, '{}');
      expect(await readGap()).toEqual({ status: 'available', elapsedMinutes: 95, interval: 'hours', approximate: 2, noteworthyPause: true });
      sqlite.prepare("UPDATE messages SET created_at = ? WHERE client_id = 'prior'").run(currentAt);
      // At the same time, only a row positioned before the anchor is eligible.
      expect(await readGap()).toEqual({ status: 'unavailable' });
      sqlite.prepare("UPDATE messages SET rowid = 0 WHERE client_id = 'prior'").run();
      expect(await readGap()).toEqual({ status: 'available', elapsedMinutes: 0, interval: 'minutes', approximate: 0, noteworthyPause: false });
      expect(await call({ action: 'conversation_gap', history_scope: 'previous' }))
        .toMatchObject({ ok: false, errorCode: 'COMPANION_PLANNING_INVALID_INPUT' });
      expect(f.queryOne).toHaveBeenLastCalledWith(expect.not.stringMatching(/\bcontent\b/), ['session', 'user-1']);
    } finally {
      f.queryOne.mockReset();
      sqlite.close();
    }
    expect((await call({ action: 'open_thread' })).result).toEqual({ topic: null });
    expect(await call({ action: 'conversation_recap', offset: 1 }))
      .toMatchObject({ ok: false, errorCode: 'COMPANION_PLANNING_INVALID_INPUT' });
    const briefInput = { action: 'letter_prepare', occasion: 'anniversary', timezone: 'Asia/Shanghai' };
    const brief = (await call(briefInput)).result;
    expect(brief).toMatchObject({
      senderName: '落款名', recipientName: '收信名', targetLengthChars: [500, 1200],
      weekday: expect.any(String), writingRules: expect.arrayContaining([expect.stringContaining('落款')]),
    });
    expect(brief.elapsedDays).toBeUndefined();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-01T18:00:00Z'));
    try {
      expect((await call({ action: 'upcoming' })).result).toMatchObject({
        timezone: 'Asia/Shanghai', timezoneSource: 'character', today: '2026-12-02', items: [],
      });
      expect((await call({ action: 'upcoming', timezone: 'America/Los_Angeles' })).result).toMatchObject({
        timezone: 'America/Los_Angeles', timezoneSource: 'requested', today: '2026-12-01',
      });
      expect((await call({ action: 'letter_prepare', occasion: 'freeform' })).result).toMatchObject({
        timezoneSource: 'character', today: '2026-12-02', weekday: 'Wednesday',
      });
      const clocks = (await call({ action: 'local_clocks' })).result;
      expect(clocks).toMatchObject({
        sampledAt: '2026-12-01T18:00:00.000Z',
        character: { timezone: 'Asia/Shanghai', date: '2026-12-02', time: '02:00', weekday: 'Wednesday' },
        owner: { timezone: 'America/Los_Angeles', date: '2026-12-01', time: '10:00', weekday: 'Tuesday' },
        ownerOffsetFromCharacterMinutes: -960,
      });
      expect(await call({ action: 'local_clocks', timezone: 'UTC' }))
        .toMatchObject({ ok: false, errorCode: 'COMPANION_PLANNING_INVALID_INPUT' });
      expect(JSON.stringify(clocks)).not.toContain('Do not return this line.');
      f.userTimezone = 'Not/A_Zone';
      expect((await call({ action: 'local_clocks' })).result)
        .toMatchObject({ owner: null, ownerOffsetFromCharacterMinutes: null });
      f.characterTimezone = 'Not/A_Zone';
      expect((await call({ action: 'upcoming' })).result).toMatchObject({ timezoneSource: 'system' });
      expect(await call({ action: 'upcoming', timezone: 'Not/A_Zone' }))
        .toMatchObject({ ok: false, errorCode: 'COMPANION_PLANNING_INVALID_INPUT' });
    } finally {
      clock.mockRestore();
    }

    expect(JSON.stringify(brief)).not.toContain('Do not return this line.');
    expect(await call({ ...briefInput, history_query: 'irrelevant' }))
      .toMatchObject({ ok: false, errorCode: 'COMPANION_PLANNING_INVALID_INPUT' });
    f.letterProfile = false;
    expect((await call(briefInput)).result).not.toHaveProperty('recipientName');
    expect((await call(briefInput)).result).not.toHaveProperty('senderName');
    expect(f.confirm).not.toHaveBeenCalled();
    const item = { kind: 'wish', text: 'Fixture wish', urgency: 'high' };
    expect(await call({ action: 'write', expected_revision: 0, command: { action: 'put', item, ownerId: 'forged' } }))
      .toMatchObject({ ok: false, errorCode: 'COMPANION_PLANNING_INVALID_INPUT' });
    expect(f.confirm).not.toHaveBeenCalled();
    f.confirm.mockResolvedValueOnce(false);
    expect((await call({ action: 'write', expected_revision: 0, command: { action: 'put', item } })).result.status).toBe('denied');
    const proposal = { action: 'capture', command: { action: 'put', item } };
    const beforeCapture = f.confirm.mock.calls.length;
    expect(await call({ ...proposal, expected_revision: 0 }))
      .toMatchObject({ ok: false, errorCode: 'COMPANION_PLANNING_INVALID_INPUT' });
    expect(await call({ action: 'capture', command: { action: 'put', item: { kind: 'letter', text: 'Outside capture', occasion: 'freeform', content: 'Private text' } } }))
      .toMatchObject({ ok: false, errorCode: 'COMPANION_PLANNING_INVALID_INPUT' });
    expect(f.confirm).toHaveBeenCalledTimes(beforeCapture);
    const dateProposal = { action: 'capture', command: { action: 'put',
      item: { kind: 'date', label: 'Fixture interview', date: '2026-12-14', yearly: false } } };
    f.confirm.mockResolvedValueOnce(false);
    expect((await call(dateProposal)).result).toMatchObject({ status: 'denied' });
    expect(f.confirm).toHaveBeenLastCalledWith('session', 'companion_planning',
      expect.objectContaining({ command: dateProposal.command }));
    const approved = (await call(proposal)).result;
    expect(approved).toMatchObject({ status: 'staged', operationId: expect.any(String) });
    await waitReceipt(approved.operationId, 'pending');
    expect((await call({ action: 'list' })).result.items).toEqual([]);
    finish('completed');
    await waitRevision(1);
    const persisted = await readDisk();
    expect(persisted.operations[approved.operationId].status).toBe('saved');
    expect(Object.values(persisted.items)).toMatchObject([item]);

    await reserve(2);
    const created = (await call({ action: 'list', kind: 'wish' })).result.items[0];
    const beforeDuplicate = f.confirm.mock.calls.length;
    expect((await call(proposal)).result).toMatchObject({ status: 'already_recorded', id: created.id });
    expect(f.confirm).toHaveBeenCalledTimes(beforeDuplicate);
    expect(await call({ ...proposal, command: { action: 'put', id: created.id, item } }))
      .toMatchObject({ ok: false, errorCode: 'COMPANION_PLANNING_INVALID_INPUT' });
    expect(created).toMatchObject(item);
    expect(created.sourceId).toBeUndefined();
    expect((await call({ action: 'write', expected_revision: 1,
      command: { action: 'put', id: created.id, item: { ...item, text: 'Fixture corrected' } } })).result.status).toBe('staged');
    finish('completed');
    await waitRevision(2);

    await reserve(3);
    expect((await call({ action: 'list' })).result.items).toMatchObject([{ id: created.id, text: 'Fixture corrected' }]);
    const fulfill = { action: 'fulfill_wish', command: { action: 'status', id: created.id, status: 'fulfilled' } };
    expect(await call({ action: 'forget_date', command: { action: 'delete', id: created.id } }))
      .toMatchObject({ ok: false, errorCode: 'COMPANION_PLANNING_INVALID_INPUT' });
    const confirmCount = f.confirm.mock.calls.length;
    expect(await call({ ...fulfill, command: { ...fulfill.command, status: 'dismissed' } }))
      .toMatchObject({ ok: false, errorCode: 'COMPANION_PLANNING_INVALID_INPUT' });
    expect(f.confirm).toHaveBeenCalledTimes(confirmCount);
    const cancelled = (await call(fulfill)).result;
    expect(cancelled.status).toBe('staged');
    finish('failed');
    finish('completed');
    await waitReceipt(cancelled.operationId, 'not_saved');
    await reserve(4);
    expect((await call({ action: 'list' })).result.items).toHaveLength(1);
    const approvedFulfillment = (await call({ action: 'fulfill_wish', command: {
      action: 'by_name', operation: 'status', kind: 'wish', name: 'Fixture corrected', status: 'fulfilled',
    } })).result;
    expect(approvedFulfillment).toMatchObject({ status: 'staged' });
    expect(f.confirm).toHaveBeenLastCalledWith('session', 'companion_planning', {
      command: fulfill.command, target: 'Fixture corrected',
    });
    expect((await call({ action: 'list' })).result.items).toMatchObject([{ id: created.id, status: 'pending' }]);
    finish('completed');
    await waitRevision(3);
    await waitReceipt(approvedFulfillment.operationId, 'saved');

    await reserve(5);
    expect((await call({ action: 'list' })).result.items).toMatchObject([{ id: created.id, status: 'fulfilled' }]);
    const confirmationsBeforeRepeat = f.confirm.mock.calls.length;
    expect((await call(fulfill)).result).toMatchObject({ status: 'already_fulfilled', id: created.id });
    expect(f.confirm).toHaveBeenCalledTimes(confirmationsBeforeRepeat);
    expect((await call({ action: 'write', expected_revision: 3, command: { action: 'delete', id: created.id } })).result.status).toBe('staged');
    finish('completed');
    await waitRevision(4);

    await reserve(6);
    expect((await call({ action: 'list' })).result.items).toEqual([]);
    f.durable = false;
    const before = f.durableLookups;
    const missing = (await call({ action: 'write', expected_revision: 4, command: { action: 'put', item } })).result;
    expect(missing.status).toBe('staged');
    finish('completed');
    await waitReceipt(missing.operationId, 'not_saved');
    expect(f.durableLookups).toBe(before + 1);
    f.durable = true;
    await reserve(7);
    expect((await call({ action: 'list' })).result).toMatchObject({ revision: 4, items: [] });
    const write = { action: 'write', expected_revision: 4, command: { action: 'put', item } };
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

    await reserve(8);
    expect((await call({ action: 'write', expected_revision: 4, command: { action: 'put', item } })).result.status).toBe('staged');
    f.epoch++;
    finish('completed');
    expect(f.durableLookups).toBe(beforeRevocation);

    await reserve(9);
    expect((await call({ action: 'list' })).result).toMatchObject({ revision: 4, items: [] });
    const savedDate = (await call(dateProposal)).result;
    expect(savedDate).toMatchObject({ status: 'staged' });
    finish('completed');
    await waitRevision(5);

    await reserve(10);
    const date = (await call({ action: 'list', kind: 'date' })).result.items[0];
    const forget = { action: 'forget_date', command: { action: 'by_name', operation: 'delete', kind: 'date', name: date.label } };
    f.confirm.mockResolvedValueOnce(false);
    expect((await call(forget)).result).toMatchObject({ status: 'denied' });
    expect((await call({ action: 'list', kind: 'date' })).result.items).toMatchObject([{ id: date.id }]);
    const removed = (await call(forget)).result;
    expect(removed).toMatchObject({ status: 'staged' });
    expect(f.confirm).toHaveBeenLastCalledWith('session', 'companion_planning', {
      command: { action: 'delete', id: date.id },
      target: 'Fixture interview（2026-12-14，仅此一次）',
    });
    expect((await call({ action: 'list', kind: 'date' })).result.items).toMatchObject([{ id: date.id }]);
    finish('completed');
    await waitRevision(6);
    await waitReceipt(removed.operationId, 'saved');

    await reserve(11);
    expect((await call({ action: 'list', kind: 'date' })).result.items).toEqual([]);
    expect((await readDisk()).tombstones[date.id]).toBeDefined();
    const sharedPlan = { kind: 'bucket', text: '一起去看雪', category: 'travel', note: '等冬天' };
    const sharedProposal = { action: 'capture', command: { action: 'put', item: sharedPlan } };
    f.confirm.mockResolvedValueOnce(false);
    expect((await call(sharedProposal)).result).toMatchObject({ status: 'denied' });
    expect((await call({ action: 'list', kind: 'bucket' })).result.items).toEqual([]);
    const shared = (await call(sharedProposal)).result;
    expect(shared).toMatchObject({ status: 'staged' });
    expect((await call({ action: 'list', kind: 'bucket' })).result.items).toEqual([]);
    finish('completed');
    await waitRevision(7);
    await waitReceipt(shared.operationId, 'saved');

    await reserve(12);
    const sharedItem = (await call({ action: 'list', kind: 'bucket' })).result.items[0];
    expect(sharedItem).toMatchObject({ ...sharedPlan, status: 'pending' });
    expect((await call({ action: 'list', kind: 'wish' })).result.items).toEqual([]);
    const confirmCountBeforeDuplicate = f.confirm.mock.calls.length;
    expect((await call({ ...sharedProposal, command: { action: 'put', item: { ...sharedPlan, category: 'general' } } })).result)
      .toMatchObject({ status: 'already_recorded', id: sharedItem.id });
    expect(f.confirm).toHaveBeenCalledTimes(confirmCountBeforeDuplicate);
    expect((await call({ action: 'list', kind: 'bucket' })).result.items[0].category).toBe('travel');
    const finishShared = { action: 'complete_bucket', command: {
      action: 'by_name', operation: 'status', kind: 'bucket', name: sharedItem.text,
      status: 'done', note: '看到了第一场雪',
    } };
    const confirmCountBeforeInvalidCompletion = f.confirm.mock.calls.length;
    expect(await call({ ...finishShared, command: { ...finishShared.command, status: 'dropped' } }))
      .toMatchObject({ ok: false, errorCode: 'COMPANION_PLANNING_INVALID_INPUT' });
    expect(f.confirm).toHaveBeenCalledTimes(confirmCountBeforeInvalidCompletion);
    f.confirm.mockResolvedValueOnce(false);
    expect((await call(finishShared)).result).toMatchObject({ status: 'denied' });
    const finished = (await call(finishShared)).result;
    expect(finished).toMatchObject({ status: 'staged' });
    expect(f.confirm).toHaveBeenLastCalledWith('session', 'companion_planning', {
      command: { action: 'status', id: sharedItem.id, status: 'done', note: '看到了第一场雪' }, target: sharedItem.text,
    });
    expect((await call({ action: 'list', kind: 'bucket' })).result.items[0].status).toBe('pending');
    finish('completed');
    await waitRevision(8);
    await waitReceipt(finished.operationId, 'saved');

    await reserve(13);
    const done = (await call({ action: 'list', kind: 'bucket' })).result.items[0];
    expect(done).toMatchObject({ id: sharedItem.id, status: 'done' });
    expect(done.note).toContain(sharedPlan.note);
    expect(done.note).toContain('看到了第一场雪');
    const confirmCountBeforeRepeatedCompletion = f.confirm.mock.calls.length;
    expect((await call(finishShared)).result).toMatchObject({ status: 'already_done', id: sharedItem.id });
    expect(f.confirm).toHaveBeenCalledTimes(confirmCountBeforeRepeatedCompletion);
    expect((await call({ action: 'list', kind: 'bucket' })).result.items[0].note).toBe(done.note);
    const drop = (id: string) => ({ action: 'drop_bucket', command: { action: 'status', id, status: 'dropped' } });
    const beforeClosedDrop = f.confirm.mock.calls.length;
    expect(await call(drop(done.id))).toMatchObject({ ok: false, errorCode: 'COMPANION_PLANNING_INVALID_INPUT' });
    expect(f.confirm).toHaveBeenCalledTimes(beforeClosedDrop);

    const abandonedPlan = { ...sharedPlan, text: '一起坐火车看海' };
    expect((await call({ action: 'capture', command: { action: 'put', item: abandonedPlan } })).result.status).toBe('staged');
    finish('completed');
    await waitRevision(9);

    await reserve(14);
    const pending = (await call({ action: 'list', kind: 'bucket', status: 'pending' })).result.items[0];
    const dropByName = { action: 'drop_bucket', command: {
      action: 'by_name', operation: 'status', kind: 'bucket', name: pending.text, status: 'dropped',
    } };
    f.confirm.mockResolvedValueOnce(false);
    expect((await call(dropByName)).result).toMatchObject({ status: 'denied' });
    const dropped = (await call(dropByName)).result;
    expect(dropped).toMatchObject({ status: 'staged' });
    expect(f.confirm).toHaveBeenLastCalledWith('session', 'companion_planning', {
      command: drop(pending.id).command, target: pending.text,
    });
    expect((await call({ action: 'list', kind: 'bucket', status: 'pending' })).result.items).toHaveLength(1);
    finish('completed');
    await waitRevision(10);
    await waitReceipt(dropped.operationId, 'saved');

    await reserve(15);
    expect((await call({ action: 'list', kind: 'bucket', status: 'pending' })).result.items).toEqual([]);
    expect((await call({ action: 'list', kind: 'bucket', status: 'dropped' })).result.items)
      .toMatchObject([{ ...abandonedPlan, id: pending.id, status: 'dropped' }]);
    const beforeRepeatedDrop = f.confirm.mock.calls.length;
    expect((await call(drop(pending.id))).result).toMatchObject({ status: 'already_dropped', id: pending.id });
    expect(f.confirm).toHaveBeenCalledTimes(beforeRepeatedDrop);
    f.canonical = false;
    expect(await call({ action: 'list' })).toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
  } finally {
    await tool.close();
    await rm(root, { recursive: true, force: true });
  }
});
