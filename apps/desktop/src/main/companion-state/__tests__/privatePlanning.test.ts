import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import fs, { readdirSync } from 'node:fs';
import { mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { createPrivatePlanning } from '../privatePlanning.js';
import { selectOriginalOutreach, upcomingPersonalDates } from '../originalOutreach.js';
import { companionAffectEventId, companionAffectTimelinePage, companionAffectTopicDirectory, companionConversationRecap, recentCompanionThread, summarizeCompanionAffect, earliestRetainedDeepEmotion, parseCompanionRelationshipBaseline, companionRelationshipSummary, projectCompanionAffect, type CompanionAffectEvent } from '../affectTimeline.js';
import { bindCompanionStateTurns, finishCompanionStateTurn, withCompanionStateTurn } from '../nativeTurns.js';
import type { Binding, CompletedTurn } from '../types.js';
import { createScopedStateFile } from '../store.js';
import { createCompanionDocumentHost, MAX_COMPANION_DOCUMENT_BYTES, readSelectedDocument } from '../knowledgeDocumentHost.js';
import { BoundedFileReadChangedError } from '../../utils/readBoundedFile.js';
import { createCompanionDocumentStore } from '../knowledgeDocumentStore.js';
import type { Deleted, LateResult, Reserved, Updated } from './fixtures/knowledgeDocumentProcess.js';
import { prepareOriginalCompanionDraft, type OriginalOutreachReceipt } from '../../scheduler-host/companionOriginalDraft.js';
import { createCompanionWishReceipts } from '../../scheduler-host/companionWishReceipts.js';
import { CompanionOutreachLedger } from '../../scheduler-host/companionOutreachLedger.js';
import { withBotProfileLocks } from '../../maker-ipc/botProfileLock.js';
import { withCrossProcessLock } from '../../device-link/crossProcessLock.js';

const binding: Binding = { ownerId: 'owner', ownerEpoch: 'epoch', botId: 'bot', sessionId: 'session', instanceId: 'instance', deviceId: 'local' };
const at = Date.UTC(2026, 11, 1, 10);
const add = { action: 'put', item: { kind: 'wish', text: 'Fixture wish', urgency: 'high' } } as const;

async function fixture(run: (root: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'cindy-planning-unit-')));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}
function host(root: string, scope = binding) {
  let revoked = false;
  let verify = async (_turn: CompletedTurn) => true;
  const assertCurrent = () => { if (revoked) throw Error('revoked'); };
  const api = createPrivatePlanning({
    ownerRoot: root, binding: scope, assertCurrent,
    assertOwnerCommand: id => { if (!id.startsWith('approved:')) throw Error('not approved'); },
    assertStagedCommand: (_proof, ordinal) => { if (ordinal !== 0) throw Error('not staged'); },
    assertWishPublication: receipt => { if (receipt !== 'delivered') throw Error('no receipt'); },
    verifyCompletedTurn: proof => verify(proof), now: () => at,
  });
  return { api, assertCurrent, revoke: () => { revoked = true; }, verifyWith: (fn: typeof verify) => { verify = fn; } };
}

/** Unit: public companion planning port with temporary private file. Scope, receipt
 * idempotency and deletion must survive reopening; old plan tests have no object ledger. */
describe('private companion objects', () => {
  it('persists idempotent writes and forgets payload without reviving it on replay', () => fixture(async root => {
    const { api } = host(root);
    expect(await api.read()).toEqual({ revision: 0, items: [] });
    expect(await readdir(root)).toEqual([]);
    await expect(api.commitOwner('untrusted', 0, add)).rejects.toThrow('not approved');
    const saved = await api.commitOwner('approved:create', 0, add);
    expect(saved.changed).toBe(true);
    const second = host(root).api;
    expect(await second.commitOwner('approved:create', 0, add)).toMatchObject({ id: saved.id, changed: false, revision: 1 });
    await expect(second.commitOwner('approved:stale', 0, { action: 'delete', id: saved.id })).rejects.toThrow('COMPANION_CAS_CONFLICT');
    await second.commitOwner('approved:delete', 1, { action: 'delete', id: saved.id });
    expect(await api.read()).toEqual({ revision: 2, items: [] });
    expect((await api.commitOwner('approved:create', 0, add)).changed).toBe(false);
    await expect(api.commitOwner('approved:recreate', 2, { ...add, id: saved.id })).rejects.toThrow('COMPANION_PLANNING_ITEM_MISSING');
    const [file] = await readdir(path.join(root, 'companion-state'));
    expect(await readFile(path.join(root, 'companion-state', file), 'utf8')).not.toContain('Fixture wish');
    for (const other of [{ ...binding, botId: 'other' }, { ...binding, ownerId: 'other' }]) {
      expect(await host(root, other).api.read()).toEqual({ revision: 0, items: [] });
    }
  }));

  it('allows just one concurrent mutation with the same base revision', () => fixture(async root => {
    const a = host(root).api;
    const b = host(root).api;
    const results = await Promise.allSettled([
      a.commitOwner('approved:a', 0, add),
      b.commitOwner('approved:b', 0, { ...add, item: { ...add.item, text: 'Fixture other wish' } }),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected')).toMatchObject({
      reason: expect.objectContaining({ message: 'COMPANION_CAS_CONFLICT' }),
    });
    expect((await a.read()).items).toHaveLength(1);
  }));

  it('rejects a full sidecar before replacement and preserves the previous bytes', () => fixture(async root => {
    const scope = { ownerId: binding.ownerId, botId: binding.botId };
    const disk = createScopedStateFile(root, scope, '-planning', () => {}, (_file, run) => run(), {
      initial: value => ({ ...value, content: '' }),
      validate: value => { if (!value || typeof value !== 'object') throw Error('invalid fixture'); },
    });
    const directory = path.join(root, 'companion-state');
    const limit = 4 * 1024 * 1024;
    await disk.transact(() => {}, state => {
      state.content = 'x'.repeat(limit - Buffer.byteLength(JSON.stringify(state)));
      return { value: undefined, changed: true };
    });
    const [file] = await readdir(directory);
    const before = await readFile(path.join(directory, file));
    expect(before.byteLength).toBe(limit);
    await expect(disk.transact(() => {}, state => {
      state.content += 'x';
      return { value: undefined, changed: true };
    })).rejects.toThrow('COMPANION_STATE_FULL');
    expect((await readFile(path.join(directory, file))).equals(before)).toBe(true);
    expect(await readdir(directory)).toEqual([file]);
  }));

  it('discards staged bytes if the owner is revoked just before atomic replacement', () => fixture(async root => {
    const directory = path.join(root, 'companion-state');
    const h = host(root);
    await h.api.commitOwner('approved:initial', 0, add);
    const [file] = await readdir(directory);
    const before = await readFile(path.join(directory, file));
    let sawStage = false;
    const api = createPrivatePlanning({
      ownerRoot: root, binding, assertCurrent() {},
      assertOwnerCommand() {
        if (readdirSync(directory).some(name => name.endsWith('.tmp'))) {
          sawStage = true;
          throw Error('revoked at replacement');
        }
      },
      assertStagedCommand() {}, verifyCompletedTurn: async () => false, now: () => at,
    });
    await expect(api.commitOwner('approved:late', 1, { ...add, item: { ...add.item, text: 'Fixture late' } }))
      .rejects.toThrow('revoked at replacement');
    expect(sawStage).toBe(true);
    expect((await readFile(path.join(directory, file))).equals(before)).toBe(true);
    expect(await readdir(directory)).toEqual([file]);
  }));

  it('corrects dates in place and accepts cooldown only through a verified publication receipt', () => fixture(async root => {
    const { api } = host(root);
    const first = await api.commitOwner('approved:date', 0, {
      action: 'put', item: { kind: 'date', label: 'Fixture date', date: '2024-02-29', yearly: false },
    });
    const corrected = await api.commitOwner('approved:correction', 1, {
      action: 'put', item: { kind: 'date', label: 'Fixture date', date: '2024-02-29', yearly: true },
    });
    expect(corrected.id).toBe(first.id);
    const wish = await api.commitOwner('approved:wish', 2, add);
    await expect(api.recordWishDelivery('unknown', wish.id, at, 3)).rejects.toThrow('no receipt');
    expect(await api.recordWishDelivery('delivered', wish.id, at, 3)).toMatchObject({ revision: 4 });
    expect(await api.recordWishDelivery('delivered', wish.id, at, 3)).toMatchObject({ revision: 4, changed: false });
    const bucket = await api.commitOwner('approved:bucket', 4, {
      action: 'put', item: { kind: 'bucket', text: 'Fixture list', category: 'travel', note: '', tags: [] },
    });
    await api.commitOwner('approved:complete', 5, { action: 'status', id: bucket.id, status: 'done' });
    await api.commitOwner('approved:undo', 6, { action: 'status', id: bucket.id, status: 'pending' });
    expect((await api.read()).items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: first.id, yearly: true }),
      expect.objectContaining({ id: wish.id, lastSurfacedAt: at, surfaceCount: 1, status: 'pending' }),
      expect.objectContaining({ id: bucket.id, status: 'pending' }),
    ]));
  }));

  it('persists a durable completed turn once across retry attempts and ignores a failed terminal', () => fixture(async root => {
    const h = host(root);
    const session = { id: binding.sessionId, instanceId: binding.instanceId, remoteHostId: null };
    const expected = { logicalTurnId: 'fixture-root', userMessageId: 'fixture-user', userText: 'fixture', origin: 'user' } as const;
    let writing: ReturnType<typeof h.api.commitCompleted> | undefined;
    const off = bindCompanionStateTurns(session, {
      binding, assertCurrent: h.assertCurrent, reportFailure: () => {},
      completed(proof) { writing = h.api.commitCompleted(proof, 0, 0, add); return writing.then(() => {}); },
    });
    async function reserve(generation: number) {
      await withCompanionStateTurn(session, expected, async (onReserved) => { onReserved?.(generation); return { accepted: true }; });
    }
    try {
      await reserve(1);
      finishCompanionStateTurn(session, 1, 'failed');
      expect(writing).toBeUndefined();
      await reserve(2);
      finishCompanionStateTurn(session, 2, 'completed', 'fixture-reply');
      expect(await writing).toMatchObject({ revision: 1, changed: true });
      await reserve(3);
      finishCompanionStateTurn(session, 3, 'completed', 'fixture-retry-reply');
      expect(await writing).toMatchObject({ revision: 1, changed: false });
      const { items: [item] } = await h.api.read();
      await h.api.commitOwner('approved:delete', 1, { action: 'delete', id: item.id });
      await reserve(4);
      finishCompanionStateTurn(session, 4, 'completed', 'fixture-after-delete');
      expect(await writing).toMatchObject({ revision: 2, changed: false });
      expect(await h.api.read()).toEqual({ revision: 2, items: [] });
      h.revoke();
      await expect(h.api.commitOwner('approved:delete', 1, { action: 'delete', id: item.id })).rejects.toThrow('revoked');
    } finally { off(); }
  }));

  it('requires a live native completion proof and rejects a late durable check after revocation', () => fixture(async root => {
    const h = host(root);
    const session = { id: binding.sessionId, instanceId: binding.instanceId, remoteHostId: null };
    const forged: CompletedTurn = { ...binding, logicalTurnId: 'root', userMessageId: 'user', assistantMessageId: 'reply',
      completedAt: at, generation: 1, source: 'owner-private', status: 'completed' };
    await expect(h.api.commitCompleted(forged, 0, 0, add)).rejects.toThrow('COMPANION_TERMINAL_PROOF_REQUIRED');
    let entered!: () => void;
    let finish!: (durable: boolean) => void;
    const verifying = new Promise<void>(resolve => { entered = resolve; });
    h.verifyWith(() => new Promise(resolve => { finish = resolve; entered(); }));
    let writing!: ReturnType<typeof h.api.commitCompleted>;
    const off = bindCompanionStateTurns(session, {
      binding, assertCurrent: h.assertCurrent, reportFailure: () => {},
      completed(proof) { writing = h.api.commitCompleted(proof, 0, 0, add); return writing.then(() => {}); },
    });
    try {
      await withCompanionStateTurn(session, { logicalTurnId: 'root', userMessageId: 'user', userText: 'fixture', origin: 'user' },
        async reserve => { reserve?.(1); return { accepted: true }; });
      finishCompanionStateTurn(session, 1, 'completed', 'reply');
      await verifying;
      h.revoke();
      const rejected = expect(writing).rejects.toThrow('revoked');
      finish(true);
      await rejected;
      expect(await host(root).api.read()).toEqual({ revision: 0, items: [] });
    } finally { off(); }
  }));
});

it('selects original Wish, dates and draw in order, preserving both time multipliers', () => {
  const items = [
    { id: 'w', kind: 'wish', text: 'Fixture', urgency: 'high', status: 'pending', createdAt: at, updatedAt: at, sourceId: 'fixture-source' },
    { id: 'd', kind: 'date', label: 'Fixture', date: '2024-02-29', yearly: true, status: 'pending', createdAt: at, updatedAt: at, sourceId: 'fixture-source' },
  ] as const;
  const input = { items, timezone: 'Asia/Shanghai', now: Date.UTC(2027, 1, 28, 10), deliveredToday: 0,
    draw: 0, roll: .026, recentSentiment: 'negative' as const };
  const due = { ...items[0], createdAt: input.now };
  expect(selectOriginalOutreach({ ...input, items: [due, items[1]] })).toMatchObject({ kind: 'wish', id: 'w' });
  expect(selectOriginalOutreach({ ...input, items: [due, items[1]], wishAttempt: { wishId: 'w', status: 'confirmed-unsent' }, roll: 1 }))
    .toMatchObject({ kind: 'date', occurrences: [{ id: 'd', day: '2027-02-28' }] });
  expect(selectOriginalOutreach({ ...input, items: [{ ...due, lastSurfacedAt: input.now - 12 * 3600_000 + 1 }, items[1]] }))
    .toMatchObject({ kind: 'date', occurrences: [{ id: 'd', day: '2027-02-28' }] });
  expect(selectOriginalOutreach({ ...input, items: [{ ...due, lastSurfacedAt: input.now - 12 * 3600_000 }] })).toMatchObject({ kind: 'wish' });
  expect(selectOriginalOutreach({ ...input, items: [] })).toMatchObject({ kind: 'random' });
  expect(selectOriginalOutreach({ ...input, items: [], lastActivityAt: input.now - 12 * 3600_000 })).toBeNull();
  expect(selectOriginalOutreach({ ...input, deliveredToday: 6 })).toBeNull();
  expect(selectOriginalOutreach({ ...input, now: Date.UTC(2027, 1, 28, 23) })).toBeNull();
});

it('stops this tick after unknown or confirmed Wish delivery; only a matching confirmed non-delivery permits dates', () => {
  const now = Date.UTC(2026, 11, 1, 11);
  const items = [
    { id: 'wish', kind: 'wish', text: 'Fixture Wish', urgency: 'high', status: 'pending', createdAt: now, updatedAt: now, sourceId: 'source' },
    { id: 'date', kind: 'date', label: 'Fixture date', date: '2026-12-01', yearly: false, status: 'pending', createdAt: now, updatedAt: now, sourceId: 'source' },
  ] as const;
  const input = { items, timezone: 'Asia/Shanghai', now, deliveredToday: 0, draw: 0, roll: 0 };
  expect(selectOriginalOutreach({ ...input, wishAttempt: { wishId: 'wish', status: 'unknown' } })).toBeNull();
  expect(selectOriginalOutreach({ ...input, wishAttempt: { wishId: 'wish', status: 'delivered' } })).toBeNull();
  expect(selectOriginalOutreach({ ...input, wishAttempt: { wishId: 'another', status: 'confirmed-unsent' } })).toBeNull();
  expect(selectOriginalOutreach({ ...input, wishAttempt: { wishId: 'wish', status: 'confirmed-unsent' } })).toMatchObject({ kind: 'date' });
});

// Scheduler's read-only draft boundary uses the owner-scoped files. The pure
// selector tests cannot prove that real stored wishes and receipts reach it.
it('blocks a reopened slot and falls back only on its matching confirmed-unsent Wish', () => fixture(async root => {
  const { api, assertCurrent, revoke } = host(root);
  const selection = {
    slotId: 'autonomous:fixture', now: at, timezone: 'Asia/Shanghai', deliveredToday: 0, draw: 0, roll: 1,
  };
  expect(await prepareOriginalCompanionDraft(selection)).toBeNull();
  expect(await readdir(root)).toEqual([]);
  const wish = await api.commitOwner('approved:wish', 0, add);
  const date = await api.commitOwner('approved:date', 1, {
    action: 'put', item: { kind: 'date', label: 'Fixture date', date: '2026-12-01', yearly: false },
  });
  const scope = { ownerId: binding.ownerId, botId: binding.botId };
  const slot = { ...scope, slotId: selection.slotId };
  let receipt: OriginalOutreachReceipt = { ...slot, status: 'open' };
  const authorization = { ownerRoot: root, scope, assertCurrent, async readSlotReceipt() { return receipt; } };
  const first = await prepareOriginalCompanionDraft(selection, authorization);
  expect(first?.candidate).toMatchObject({ kind: 'wish', id: wish.id });
  const attemptId = 'attempt';
  const publish = vi.fn<Parameters<typeof createCompanionWishReceipts>[0]['publish']>();
  const options = {
    ownerRoot: root, binding, assertCurrent, publish,
    beforeDispatch: async () => 'confirmed-unsent' as const,
    withPublicationLock: <T,>(action: () => Promise<T>) => withBotProfileLocks([binding.botId], action),
  };
  const receipts = createCompanionWishReceipts(options);
  const durableAuthorization = { ...authorization, readSlotReceipt: receipts.readSlotReceipt };
  const matching = await prepareOriginalCompanionDraft(selection, durableAuthorization);
  const secondHandle = await prepareOriginalCompanionDraft(selection, durableAuthorization);
  const result = await receipts.attempt(selection.slotId, wish.id, attemptId);
  expect(result?.receipt.status).toBe('confirmed-unsent');
  const capability = result?.fallback;
  expect(capability).toBeDefined();
  if (!capability) throw Error('Missing confirmed non-delivery grant');

  receipt = { ...slot, status: 'unknown', wishId: wish.id, attemptId };
  expect(await first?.afterWish?.(capability)).toBeNull();
  receipt = { ...slot, status: 'claimed' };
  expect(await prepareOriginalCompanionDraft(selection, authorization)).toBeNull();
  for (const mismatch of [{ wishId: 'different' }, { slotId: 'other-slot' }, { ownerId: 'other-owner' }, { botId: 'other-bot' }, { attemptId: 'other-attempt' }]) {
    receipt = { ...slot, status: 'open' };
    const initial = await prepareOriginalCompanionDraft(selection, authorization);
    receipt = { ...slot, status: 'confirmed-unsent', wishId: wish.id, attemptId, ...mismatch };
    expect(await initial?.afterWish?.(capability)).toBeNull();
  }
  const reopened = createCompanionWishReceipts(options);
  expect(await reopened.readSlotReceipt(selection.slotId)).toMatchObject({ status: 'confirmed-unsent', attemptId });
  expect(await reopened.attempt(selection.slotId, wish.id, attemptId)).toBeNull();
  expect(await prepareOriginalCompanionDraft(selection, { ...authorization, readSlotReceipt: reopened.readSlotReceipt })).toBeNull();
  expect(await matching?.afterWish?.({ ...capability })).toBeNull();
  const fallbacks = await Promise.all([matching?.afterWish?.(capability), secondHandle?.afterWish?.(capability)]);
  expect(fallbacks.filter(Boolean)).toMatchObject([{ candidate: { kind: 'date', occurrences: [{ label: 'Fixture date' }] } }]);
  const fallback = fallbacks.find(Boolean);
  expect(await fallback?.isCurrent()).toBe(true);
  await api.commitOwner('approved:delete-date', 2, { action: 'delete', id: date.id });
  expect(await fallback?.isCurrent()).toBe(false);
  expect(await matching?.afterWish?.(capability)).toBeNull();
  expect(publish).not.toHaveBeenCalled();
  receipt = { ...slot, status: 'open' };
  await expect(prepareOriginalCompanionDraft(selection, {
    ...authorization, async readSlotReceipt() { revoke(); return receipt; },
  })).rejects.toThrow('revoked');
}));

// Unit through the host receipt authority with the existing isolated sidecar.
// A claim without a receipt or an interrupted publish must survive reopening
// without authorizing another delivery. Native publication uses a test port.
it('persists unknown before native publication and never turns a thrown write into permission to resend', () => fixture(async root => {
  const { api, assertCurrent, revoke } = host(root);
  const wish = await api.commitOwner('approved:wish', 0, add);
  const publish = vi.fn<Parameters<typeof createCompanionWishReceipts>[0]['publish']>()
    .mockRejectedValue(Error('publisher lost its acknowledgement'));
  const beforeDispatch = vi.fn<Parameters<typeof createCompanionWishReceipts>[0]['beforeDispatch']>()
    .mockResolvedValue('publish');
  const options = {
    ownerRoot: root, binding, assertCurrent, beforeDispatch, publish,
    withPublicationLock: <T,>(action: () => Promise<T>) => withBotProfileLocks([binding.botId], action),
  };
  const first = createCompanionWishReceipts(options);
  const legacyClaim = new CompanionOutreachLedger(root, binding.botId);
  await legacyClaim.claim('autonomous:old');
  expect(await first.readSlotReceipt('autonomous:old')).toMatchObject({ status: 'claimed' });
  expect(await first.attempt('autonomous:unknown', wish.id, 'attempt-1')).toMatchObject({ receipt: { status: 'unknown' } });
  const reopened = createCompanionWishReceipts(options);
  expect(await reopened.readSlotReceipt('autonomous:unknown')).toMatchObject({ status: 'unknown', wishId: wish.id, attemptId: 'attempt-1' });
  expect(await reopened.canAttempt('autonomous:later-slot', wish.id)).toBe(false);
  expect(await reopened.attempt('autonomous:unknown', wish.id, 'attempt-2')).toBeNull();
  expect(await reopened.attempt('autonomous:later-slot', wish.id, 'attempt-later')).toBeNull();
  expect(await reopened.readSlotReceipt('autonomous:later-slot')).toMatchObject({ status: 'open' });
  expect(await reopened.repairCooldown('autonomous:unknown')).toBeUndefined();
  expect(publish).toHaveBeenCalledOnce();
  expect((await api.read()).revision).toBe(1);

  const otherWish = await api.commitOwner('approved:other-wish', 1, {
    ...add, item: { ...add.item, text: 'Another fixture wish' },
  });
  beforeDispatch.mockResolvedValueOnce('confirmed-unsent');
  expect(await reopened.attempt('autonomous:unsent', otherWish.id, 'attempt-3')).toMatchObject({ receipt: { status: 'confirmed-unsent' } });
  expect(await reopened.attempt('autonomous:unsent', otherWish.id, 'attempt-4')).toBeNull();
  expect(publish).toHaveBeenCalledOnce();
  publish.mockResolvedValueOnce({
    id: 'wrong-row', role: 'assistant', clientId: legacyClaim.clientId('autonomous:wrong-origin'),
    sessionId: binding.sessionId, createdAt: new Date(at).toISOString(),
    agentMeta: { origin: { kind: 'scheduler', scheduleId: 'autonomous:wrong-origin', scheduleName: 'wish', runId: 'other-attempt' } },
  });
  expect(await reopened.attempt('autonomous:wrong-origin', otherWish.id, 'attempt-4')).toMatchObject({ receipt: { status: 'unknown' } });
  expect((await api.read()).revision).toBe(2);
  const revokedWish = await api.commitOwner('approved:revoked-wish', 2, {
    ...add, item: { ...add.item, text: 'Revoked fixture wish' },
  });
  beforeDispatch.mockImplementationOnce(async () => { revoke(); return 'publish'; });
  await expect(reopened.attempt('autonomous:revoked', revokedWish.id, 'attempt-5')).rejects.toThrow('revoked');
  expect(publish).toHaveBeenCalledTimes(2);
  const sameOwner = createCompanionWishReceipts({ ...options, assertCurrent() {} });
  expect(await sameOwner.readSlotReceipt('autonomous:revoked')).toMatchObject({ status: 'unknown', attemptId: 'attempt-5' });
  const anotherOwner = createCompanionWishReceipts({
    ...options, binding: { ...binding, ownerId: 'other-owner' }, assertCurrent() {},
  });
  // Even with the same fixture root, the other owner cannot read the Wish receipt.
  expect(await anotherOwner.readSlotReceipt('autonomous:revoked')).toMatchObject({ ownerId: 'other-owner', status: 'claimed' });
}));

// Unit: a delivered receipt, not the optional cooldown write, prevents a second
// instance from sending the same wish after bookkeeping fails.
it('blocks another instance after delivery even when cooldown bookkeeping fails', () => fixture(async root => {
  const { api, assertCurrent } = host(root);
  const wish = await api.commitOwner('approved:wish', 0, add);
  const claims = new Set<string>();
  const ledger = new CompanionOutreachLedger(root, binding.botId, {
    async readPublications() { return []; },
    async recordPublication() { throw Error('receipt bookkeeping unavailable'); },
    async hasClaim(_botId, key) { return claims.has(key); },
    async claim(_botId, key) { if (claims.has(key)) return false; claims.add(key); return true; },
  });
  const publish = vi.fn(async (attempt: { slotId: string; attemptId: string; sessionId: string; clientId: string }) => ({
    id: 'committed-message', role: 'assistant' as const, sessionId: attempt.sessionId, clientId: attempt.clientId,
    createdAt: new Date(at).toISOString(),
    agentMeta: { origin: { kind: 'scheduler' as const, scheduleId: attempt.slotId, scheduleName: 'wish', runId: attempt.attemptId } },
  }));
  const options = {
    ownerRoot: root, binding, ledger, assertCurrent, now: () => at, publish,
    beforeDispatch: async () => 'publish' as const,
    withPublicationLock: <T,>(action: () => Promise<T>) => withBotProfileLocks([binding.botId], action),
  };
  expect(await createCompanionWishReceipts(options).attempt('autonomous:first', wish.id, 'first'))
    .toMatchObject({ receipt: { status: 'delivered' }, cooldown: 'pending' });
  const reopened = createCompanionWishReceipts(options);
  expect(await reopened.canAttempt('autonomous:second', wish.id)).toBe(false);
  expect(await reopened.attempt('autonomous:second', wish.id, 'second')).toBeNull();
  expect((await api.read()).items).toMatchObject([{ id: wish.id }]);
  expect(publish).toHaveBeenCalledOnce();
}));

// Real Node children exercise the production receipt entry and sidecar lock
// behind separate publication locks. The original cross-slot regression could
// reach the publisher twice. Hold the journal until both slots have claimed
// so the test cannot pass on the strength of the unlocked pre-check alone.
it('lets only one of two Node processes reach the publisher for the same Wish', () => fixture(async root => {
  const { api, assertCurrent } = host(root);
  const wish = await api.commitOwner('approved:wish', 0, add);
  const slots = ['autonomous:concurrent-1', 'autonomous:concurrent-2'];
  const ledger = new CompanionOutreachLedger(root, binding.botId);
  const script = fileURLToPath(new URL('./fixtures/wishReceiptProcess.ts', import.meta.url));
  const runChild = promisify(execFile);
  const children: ReturnType<typeof runChild>[] = [];
  const barrier = createScopedStateFile(root, binding, '-wish-outreach', assertCurrent,
    (file, run) => withCrossProcessLock(file, { label: 'wish-claim-fixture' }, async lock => {
      expect(lock.held).toBe(true);
      for (const slot of slots) {
        const child = runChild(process.execPath, ['--import', 'tsx', script, root, JSON.stringify(binding), wish.id, slot], {
          timeout: 4_000, windowsHide: true,
        });
        children.push(child);
        // Cleanup joins both processes after the lock is released, even on a
        // failed assertion. Observe rejections while the barrier is still held.
        void child.catch(() => {});
      }
      await vi.waitFor(async () => {
        expect(await Promise.all(slots.map(slot => ledger.hasClaim(slot)))).toEqual([true, true]);
      }, { timeout: 2_500 });
      return run();
    }), { initial: scope => scope, validate() {} });
  try {
    await barrier.transact(assertCurrent, () => ({ value: undefined, changed: false }));
    const results = (await Promise.all(children)).map(({ stdout }) => JSON.parse(stdout.toString()) as {
      pid: number; status: 'unknown' | null; publishCalls: number;
    });
    expect(new Set([process.pid, ...results.map(result => result.pid)]).size).toBe(3);
    expect(results.map(result => result.publishCalls).sort()).toEqual([0, 1]);
    expect(results.map(result => result.status)).toEqual(expect.arrayContaining(['unknown', null]));
    const receipts = createCompanionWishReceipts({
      ownerRoot: root, binding, assertCurrent,
      withPublicationLock: action => action(),
      async beforeDispatch() { throw Error('The later slot should stay blocked'); },
      async publish() { throw Error('Fixture must not publish'); },
    });
    const persisted = await Promise.all(slots.map(slot => receipts.readSlotReceipt(slot)));
    expect(persisted.map(receipt => receipt.status).sort()).toEqual(['claimed', 'unknown']);
    expect(await receipts.attempt('autonomous:later', wish.id, 'attempt-later')).toBeNull();
  } finally {
    await Promise.allSettled(children);
  }
}));

it('keeps confirmed delivery available for atomic, idempotent cooldown repair after reopening', () => fixture(async root => {
  const { api, assertCurrent } = host(root);
  const wish = await api.commitOwner('approved:wish', 0, add);
  let now = at;
  const deliveredAt = at + 200;
  let publicationTime = deliveredAt;
  const publish = vi.fn<Parameters<typeof createCompanionWishReceipts>[0]['publish']>(async attempt => ({
    id: 'persisted-row', clientId: attempt.clientId, sessionId: attempt.sessionId, role: 'assistant',
    createdAt: new Date(publicationTime).toISOString(),
    agentMeta: { origin: { kind: 'scheduler', scheduleId: attempt.slotId, scheduleName: 'wish', runId: attempt.attemptId } },
  }));
  const options = {
    ownerRoot: root, binding, assertCurrent,
    beforeDispatch: async () => 'publish' as const, publish, now: () => now,
    withPublicationLock: <T,>(action: () => Promise<T>) => withBotProfileLocks([binding.botId], action),
  };
  const slot = 'autonomous:wish';
  const first = createCompanionWishReceipts(options);
  expect(await first.attempt(slot, wish.id, 'attempt-1')).toMatchObject({
    receipt: { status: 'delivered', deliveredAt, messageId: 'persisted-row' }, cooldown: 'pending',
  });
  expect((await api.read()).revision).toBe(1);
  now = deliveredAt + 12 * 3600_000 - 1;
  const reopened = createCompanionWishReceipts(options);
  expect(await reopened.readSlotReceipt(slot)).toMatchObject({ status: 'delivered', attemptId: 'attempt-1' });
  expect(await reopened.attempt('autonomous:before-cooldown', wish.id, 'attempt-2')).toBeNull();
  expect((await api.read()).revision).toBe(1);
  expect(await reopened.attempt(slot, wish.id, 'duplicate')).toBeNull();
  expect(publish).toHaveBeenCalledOnce();
  // The fixture's second committed timestamp is also ahead of the planning
  // clock, leaving both cooldown writes pending at the exact deadline.
  now = deliveredAt + 12 * 3600_000;
  publicationTime = now + 1;
  expect(await reopened.attempt('autonomous:end-of-cooldown', wish.id, 'attempt-3')).toMatchObject({
    receipt: { status: 'delivered' }, cooldown: 'pending',
  });
  expect((await api.read()).revision).toBe(1);
  expect(publish).toHaveBeenCalledTimes(2);
  expect(await reopened.repairCooldown(slot)).toMatchObject({ changed: true, revision: 2 });
  expect(await reopened.repairCooldown(slot)).toMatchObject({ changed: false, revision: 2 });
  expect((await api.read()).items[0]).toMatchObject({ lastSurfacedAt: deliveredAt, surfaceCount: 1 });
}));

it('uses committed affect and trusted silence through the scheduler draft boundary', () => fixture(async root => {
  const { assertCurrent } = host(root);
  const scope = { ownerId: binding.ownerId, botId: binding.botId };
  const selection = {
    slotId: 'autonomous:fixture', now: at, timezone: 'Asia/Shanghai', deliveredToday: 0, draw: 0, roll: .016,
  };
  const authorization = {
    ownerRoot: root, scope, assertCurrent,
    async readSlotReceipt() { return { ...scope, slotId: selection.slotId, status: 'open' } as const; },
  };
  expect(await prepareOriginalCompanionDraft(selection, authorization)).toBeNull();
  expect((await prepareOriginalCompanionDraft({ ...selection, roll: .009 }, authorization))?.candidate.kind).toBe('random');
  expect(await prepareOriginalCompanionDraft({ ...selection, roll: .009, lastActivityAt: at }, authorization)).toBeNull();
  const source = { sessionId: 'session', logicalTurnId: 'root', userMessageId: 'user', assistantMessageId: 'reply' };
  const event: CompanionAffectEvent = {
    ...scope, id: companionAffectEventId(scope, source), completedAt: at, version: 1,
    source, sentiment: 'negative', intensity: 1, topic: 'Fixture', summary: 'Fixture summary', followUp: true,
  };
  const disk = createScopedStateFile(root, scope, '-affect', assertCurrent, (_file, run) => run(), {
    initial: value => ({ ...value, schema: 1, attempts: {} as Record<string, CompanionAffectEvent | 'reserved'> }),
    validate() {},
  });
  await disk.transact(assertCurrent, state => {
    state.attempts[event.id] = event;
    state.attempts['0'.repeat(64)] = 'reserved';
    return { value: undefined, changed: true };
  });
  const draft = await prepareOriginalCompanionDraft(selection, authorization);
  expect(draft).toMatchObject({
    candidate: { kind: 'random', probability: 2 / 288 * 2.5 },
    thread: { eventId: event.id, topic: 'Fixture', summary: 'Fixture summary' },
    emotion: { sentiment: 'negative', observedAt: at },
  });
  expect(await draft?.isCurrent()).toBe(true);
  const stale = await prepareOriginalCompanionDraft({ ...selection, now: at + 25 * 3_600_000, roll: 0 }, authorization);
  expect(stale?.candidate.kind).toBe('random');
  expect(stale?.emotion).toBeUndefined();
  await disk.transact(assertCurrent, state => {
    delete state.attempts[event.id];
    return { value: undefined, changed: true };
  });
  expect(await draft?.isCurrent()).toBe(false);
  const other = { ...scope, botId: 'other-bot' };
  expect(await prepareOriginalCompanionDraft(selection, {
    ...authorization, scope: other,
    async readSlotReceipt() { return { ...other, slotId: selection.slotId, status: 'open' }; },
  })).toBeNull();
}));

it('uses the partner calendar across UTC midnight, year boundary and leap recurrence', () => {
  const entry = { id: 'anniversary', kind: 'date', label: 'Fixture', date: '2024-01-01', yearly: true,
    status: 'pending', createdAt: at, updatedAt: at, sourceId: 'source' } as const;
  const leap = { ...entry, id: 'leap', date: '2024-02-29' };
  expect(upcomingPersonalDates([entry], '2026-12-30', 2)).toEqual([
    { id: entry.id, label: entry.label, day: '2027-01-01', daysUntil: 2 },
  ]);
  expect(upcomingPersonalDates([leap], '2027-02-28', 0)[0]?.day).toBe('2027-02-28');
  expect(upcomingPersonalDates([leap], '2028-02-28', 1)[0]?.day).toBe('2028-02-29');
  const now = Date.UTC(2027, 0, 1, 7, 30); // 23:30 Dec 31 in LA, 15:30 Jan 1 in Shanghai
  const select = (timezone: string) => selectOriginalOutreach({ items: [entry], timezone, now, deliveredToday: 0,
    quietStart: 0, quietEnd: 0, draw: 0, roll: 1 });
  expect(select('America/Los_Angeles')).toBeNull();
  expect(select('Asia/Shanghai')).toMatchObject({ kind: 'date', occurrences: [{ day: '2027-01-01' }] });
});

it('uses an explicit relationship baseline and excludes removed or cross-scope affect events', async () => {
  const source = { sessionId: 'session', logicalTurnId: 'root', userMessageId: 'user', assistantMessageId: 'reply' };
  const event: CompanionAffectEvent = {
    ownerId: binding.ownerId, botId: binding.botId, id: companionAffectEventId(binding, source), completedAt: at, version: 1,
    source,
    sentiment: 'positive', intensity: 1, topic: 'Fixture', summary: 'Fixture summary', followUp: false,
  };
  const baseline = { temperature: 50, trust: 50, intimacy: 50, understanding: 50 };
  expect(projectCompanionAffect(binding, [event], at).relationship).toBeUndefined();
  const projected = projectCompanionAffect(binding, [event, event], at, baseline);
  expect(projected.relationship).toEqual({ temperature: 53, trust: 52.1, intimacy: 52.4, understanding: 51.8 });
  expect(projected.timeline).toHaveLength(1);
  const checkpoint = parseCompanionRelationshipBaseline(JSON.stringify({ ...baseline, through: at }), at)!;
  const { readCompanionRelationshipToneBaseline } = await import('../../maker-ipc/companionCharacterName.js');
  const declaration = '关系基线：' + JSON.stringify(checkpoint);
  expect(readCompanionRelationshipToneBaseline(declaration)).toBeUndefined();
  expect(readCompanionRelationshipToneBaseline(declaration + '\n对话关系语气：开启')).toBe(JSON.stringify(checkpoint));

  expect(parseCompanionRelationshipBaseline(undefined, at)).toBeUndefined();
  expect(parseCompanionRelationshipBaseline(JSON.stringify(checkpoint), at - 1)).toBeUndefined();
  expect(companionRelationshipSummary(binding, [event], at, checkpoint))
    .toMatchObject({ relationship: baseline, stage: 'warm', retainedEventCount: 0 });
  for (const [score, stage] of [[44, 'getting-close'], [45, 'warm'], [70, 'bonded']] as const) {
    expect(companionRelationshipSummary(binding, [event], at, { ...checkpoint, trust: score, intimacy: score }).stage)
      .toBe(stage);
  }
  expect(companionRelationshipSummary(binding, [event, event], at, { ...checkpoint, through: at - 1 }))
    .toMatchObject({ relationship: projected.relationship, retainedEventCount: 1 });
  expect(companionRelationshipSummary(binding, [event, { ...event, version: 2, deleted: true }],
    at, { ...checkpoint, through: at - 1 })).toMatchObject({ relationship: baseline, retainedEventCount: 0 });

  const more = (ordinal: number, topic: string, completedAt: number): CompanionAffectEvent => {
    const turnSource = { ...source, logicalTurnId: 'recap-' + ordinal };
    return { ...event, source: turnSource, id: companionAffectEventId(binding, turnSource),
      topic, completedAt, summary: 'Summary ' + ordinal };
  };
  const recentTopics = [more(1, 'Fixture', at + 1), more(2, 'Second', at + 2),
    ...Array.from({ length: 5 }, (_, idx) => more(idx + 3, 'Topic ' + idx, at + idx + 3)),
    more(8, 'Expired', at - 8 * 86_400_000), more(9, 'Future', at + 20)];
  const timeline = projectCompanionAffect(binding, [event, ...recentTopics,
    { ...recentTopics[1]!, version: 2, deleted: true }], at + 10).timeline;
  const recap = companionConversationRecap(timeline, at + 10);
  expect(companionAffectTopicDirectory(timeline)).toEqual({ count: 7, next_offset: 5,
    topics: [{ topic: 'Fixture', count: 2 }, { topic: 'Expired', count: 1 },
      ...Array.from({ length: 3 }, (_, index) => ({ topic: 'Topic ' + index, count: 1 }))] });
  expect(companionAffectTopicDirectory(timeline, 5))
    .toEqual({ count: 7, next_offset: null, topics: [{ topic: 'Topic 3', count: 1 }, { topic: 'Topic 4', count: 1 }] });
  expect(companionAffectTopicDirectory([])).toEqual({ count: 0, next_offset: null, topics: [] });

  const page = (timezone: string, day: string, offset = 0) =>
    companionAffectTimelinePage(timeline, at + 10, timezone, day, day, offset);
  expect(page('UTC', '2026-12-01')).toMatchObject({ count: 7, next_offset: 5 });
  expect(page('Pacific/Kiritimati', '2026-12-01')).toMatchObject({ count: 0, items: [] });
  const lastPage = page('Pacific/Kiritimati', '2026-12-02', 5);
  expect(lastPage).toMatchObject({ count: 7, items: [{ topic: 'Topic 3' }, { topic: 'Topic 4' }], next_offset: null });
  expect(() => page('UTC', '2026-02-30')).toThrow('COMPANION_PLANNING_INVALID_INPUT');
  const search = (query: string, day = '2026-12-01') =>
    companionAffectTimelinePage(timeline, at + 10, 'UTC', day, day, 0, query);
  expect(search('  FIXTURE  ')).toMatchObject({ query: 'FIXTURE', count: 2,
    items: [{ summary: 'Summary 1' }, { summary: 'Fixture summary' }] });
  expect(search('Fixture Second')).toMatchObject({ count: 2 }); // "Second" was deleted.
  expect(search('Fixture', '2026-12-02')).toMatchObject({ count: 0, items: [] });
  expect(() => search('。')).toThrow('COMPANION_PLANNING_INVALID_INPUT');
  const strong = more(10, 'Strong', at + 3);
  const follow = { ...more(11, 'Follow up', at + 4), sentiment: 'negative', intensity: 0.6 } as const;
  const greeting = { ...more(12, 'Greeting', at + 5), sentiment: 'negative' } as const;
  expect(recentCompanionThread([strong, follow, greeting], at + 10))
    .toMatchObject({ topic: 'Follow up', eventId: follow.id, summary: follow.summary });
  expect(recentCompanionThread([greeting, more(13, 'Old', at - 3 * 86_400_000)], at + 10))
    .toEqual({ topic: null });
  expect(summarizeCompanionAffect([strong, follow, greeting, ...recentTopics], at + 10))
    .toMatchObject({ days: 7, count: 10, sentiment: 'positive', topics: [
      { topic: 'Fixture', count: 1, positive: 1 },
      { topic: 'Second', count: 1, positive: 1 },
      { count: 1 },
    ] });
  expect(earliestRetainedDeepEmotion(projectCompanionAffect(binding, [greeting, follow, strong], at + 10).timeline))
    .toEqual({ event: { eventId: greeting.id, topic: greeting.topic, summary: greeting.summary,
      completedAt: greeting.completedAt, intensity: greeting.intensity } });
  expect(earliestRetainedDeepEmotion(projectCompanionAffect(binding,
    [greeting, { ...greeting, version: 2, deleted: true }, follow, strong], at + 10).timeline))
    .toEqual({ event: null });
  expect(summarizeCompanionAffect([follow], at + 10)).toMatchObject({
    sentiment: 'negative', topics: [{ topic: follow.topic, negative: 1, neutral: 0, positive: 0 }],
  });
  expect(summarizeCompanionAffect([], at)).toEqual({ days: 7, count: 0, sentiment: null, topics: [] });
  expect(recap).toMatchObject({ days: 7, count: 7, topics: [
    { topic: 'Fixture', count: 2, latest: { summary: 'Summary 1', completedAt: at + 1 } },
    ...Array.from({ length: 4 }, (_, idx) => ({ topic: 'Topic ' + idx, count: 1 })),
  ] });
  expect(projectCompanionAffect(binding, [{ ...event, version: 2, deleted: true }, event], at, baseline).timeline).toEqual([]);
  expect(() => projectCompanionAffect(binding, [{ ...event, botId: 'other' }], at)).toThrow('COMPANION_AFFECT_SCOPE_MISMATCH');
});

// H20 local file contract, existing scoped-store fixture tier. Publication,
// references and tombstones must survive reopening and use the real file lock.
// The memory-core tests miss the reserve–delete–reopen–late commit sequence.
describe('durable companion knowledge documents', () => {
  const scope = { ownerId: 'owner', botId: 'bot' };
  const text = (body: string) => ({ filename: '同名.md', text: body });
  const open = (root: string, authorizationEpoch = 'auth-1', assertCurrent = () => {}) =>
    createCompanionDocumentStore({ ownerRoot: root, scope, authorizationEpoch, assertCurrent });
  async function publish(store: ReturnType<typeof open>, documentId: string, version: number, body: string) {
    const ticket = await store.begin(scope, documentId, version, text(body));
    expect(ticket).toBeDefined();
    expect(await store.commit(ticket!, text(body))).toBe(true);
    return ticket!;
  }

  it('rebuilds current approved text and same-name citations after reopening', () => fixture(async root => {
    const a = open(root);
    await publish(a, 'one', 1, 'shared first');
    await publish(a, 'two', 1, 'shared second');
    const reopened = open(root, 'auth-2');
    const both = await reopened.search(scope, 'shared');
    expect(both.mode).toBe('lexical-bm25');
    expect(both.hits.map(hit => hit.citation.documentId)).toEqual(['one', 'two']);
    const citation = both.hits[0]!.citation;
    expect(await a.openCitation(scope, citation)).toMatchObject({ text: 'shared first', filename: '同名.md' });
    const pending = await reopened.begin(scope, 'one', 2, text('updated'));
    expect(await reopened.openCitation(scope, citation)).toMatchObject({ text: 'shared first' });
    expect(await reopened.commit(pending!, text('unapproved substitution'))).toBe(false);
    expect(await reopened.commit(pending!, text('updated'))).toBe(true);
    expect(await a.openCitation(scope, citation)).toBeUndefined();
    expect((await a.search(scope, 'shared updated')).hits.map(hit => hit.text).sort()).toEqual(['shared second', 'updated']);
  }));

  it('keeps a deleted snapshot, old citation and late commit invisible after reopening', () => fixture(async root => {
    const a = open(root);
    const original = await publish(a, 'doc', 1, 'originalfixture');
    const before = (await a.search(scope, 'originalfixture')).hits[0]!.citation;
    const late = await a.begin(scope, 'doc', 2, text('latefixture'));
    const b = open(root);
    expect(await b.remove(scope, 'doc', 1)).toBe(false);
    expect(await b.remove(scope, 'doc', 2)).toBe(true);
    const reopened = open(root);
    expect(await reopened.commit(late!, text('latefixture'))).toBe(false);
    expect(await reopened.commit(original, text('originalfixture'))).toBe(false);
    expect(await reopened.begin(scope, 'doc', 2, text('originalfixture'))).toBeUndefined();
    expect(await reopened.openCitation(scope, before)).toBeUndefined();
    expect((await reopened.search(scope, 'originalfixture latefixture')).hits).toEqual([]);
    const directory = path.join(root, 'companion-state');
    const [filename] = await readdir(directory);
    expect(await readFile(path.join(directory, filename!), 'utf8')).not.toMatch(/originalfixture|latefixture/);
    await publish(reopened, 'doc', 3, 'newfixture');
    expect(await reopened.openCitation(scope, before)).toBeUndefined();
  }));

  it('resolves concurrent instances under the on-disk lock and binds tickets to the captured epoch', () => fixture(async root => {
    const a = open(root);
    const b = open(root);
    const [first, second] = await Promise.all([
      a.begin(scope, 'doc', 1, text('candidatefirst')),
      b.begin(scope, 'doc', 1, text('candidatesecond')),
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    const winner = first ?? second!;
    const winnerText = text(first ? 'candidatefirst' : 'candidatesecond');
    const newEpoch = open(root, 'auth-2');
    expect(await newEpoch.commit(winner, winnerText)).toBe(false);
    const outcomes = await Promise.all([a.commit(winner, winnerText), b.commit(winner, winnerText)]);
    expect(outcomes.sort()).toEqual([false, true]);
    expect((await newEpoch.search(scope, winnerText.text)).hits).toHaveLength(1);
    expect((await readdir(path.join(root, 'companion-state'))).every(name => name.endsWith('.json'))).toBe(true);
  }));

  // Real same-disk processes catch regressions that an in-memory tombstone or
  // an owner-epoch-only check across adapters hides.
  it('rejects a stale document reservation after another Node process deletes it', () => fixture(async root => {
    const script = fileURLToPath(new URL('./fixtures/knowledgeDocumentProcess.ts', import.meta.url));
    const runChild = promisify(execFile);
    const children: ReturnType<typeof runChild>[] = [];

    function start<Ready, Finished>(role: string, input?: Reserved) {
      const run = runChild(process.execPath, ['--import', 'tsx', script, role, root, ...(input ? [JSON.stringify(input)] : [])], {
        timeout: 4_000, windowsHide: true, maxBuffer: 16_384,
      });
      children.push(run);
      const lines = createInterface({ input: run.child.stdout! });
      const ready = Promise.race([
        once(lines, 'line').then(([line]) => JSON.parse(line) as Ready),
        run.then(() => { throw Error('Fixture exited before acknowledging the barrier'); }),
      ]);
      const finished = run.then(({ stdout }) => JSON.parse(stdout.toString().trim().split('\n').at(-1)!) as Finished);
      void finished.catch(() => {});
      return { ready, finished, resume: () => run.child.stdin!.end('continue\n') };
    }

    try {
      const older = start<Reserved, LateResult>('older');
      const reserved = await older.ready;
      const newer = start<Deleted, Updated>('newer', reserved);
      const deleted = await newer.ready;
      expect(new Set([process.pid, reserved.pid, deleted.pid]).size).toBe(3);
      expect(deleted).toMatchObject({ wrongEpochCommitted: false, removed: true, oldVisible: false });
      older.resume();
      expect(await older.finished).toEqual({ pid: reserved.pid, committed: false, originalHits: 0, delayedHits: 0, oldVisible: false });
      newer.resume();
      expect(await newer.finished).toEqual({ pid: deleted.pid, committed: true, reopenedText: 'updatedfixture', oldVisible: false });
      const directory = path.join(root, 'companion-state');
      const files = await readdir(directory);
      expect(files).toHaveLength(1);
      const contents = await readFile(path.join(directory, files[0]!), 'utf8');
      expect(contents).toContain('updatedfixture');
      expect(contents).not.toMatch(/originalfixture|delayedfixture/);
    } finally {
      for (const run of children) {
        if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill();
      }
      await Promise.allSettled(children);
    }
  }));

  it('rejects wrong scope and a revoked owner without changing the private ledger', () => fixture(async root => {
    let revoked = false;
    const store = open(root, 'auth-1', () => { if (revoked) throw Error('revoked'); });
    await publish(store, 'doc', 1, 'privatefixture');
    const citation = (await store.search(scope, 'privatefixture')).hits[0]!.citation;
    const pending = await store.begin(scope, 'doc', 2, text('latefixture'));
    for (const wrong of [{ ...scope, ownerId: 'other' }, { ...scope, botId: 'other' }]) {
      await expect(store.search(wrong, 'privatefixture')).rejects.toThrow('COMPANION_DOCUMENT_SCOPE_CHANGED');
      await expect(store.openCitation(wrong, citation)).rejects.toThrow('COMPANION_DOCUMENT_SCOPE_CHANGED');
      await expect(store.commit({ ...pending!, ...wrong }, text('latefixture'))).rejects.toThrow('COMPANION_DOCUMENT_SCOPE_CHANGED');
    }
    const directory = path.join(root, 'companion-state');
    const [filename] = await readdir(directory);
    const file = path.join(directory, filename!);
    const before = await readFile(file);
    revoked = true;
    await expect(store.commit(pending!, text('latefixture'))).rejects.toThrow('revoked');
    await expect(store.openCitation(scope, citation)).rejects.toThrow('revoked');
    expect(await readFile(file)).toEqual(before);

    const interrupted = open(root, 'auth-1', () => {
      if (readdirSync(directory).some(name => name.endsWith('.tmp'))) throw Error('revoked before rename');
    });
    await expect(interrupted.commit(pending!, text('latefixture'))).rejects.toThrow('revoked before rename');
    expect(await readFile(file)).toEqual(before);
    expect(await readdir(directory)).toEqual([filename]);
  }));

  it('leaves missing roots and corrupt sidecars untouched', () => fixture(async root => {
    const missing = path.join(root, 'missing');
    const absent = open(missing);
    await expect(absent.search(scope, 'word')).rejects.toThrow();
    await expect(absent.begin(scope, 'doc', 1, text('word'))).rejects.toThrow();
    expect(await readdir(root)).toEqual([]);
    const store = open(root);
    await publish(store, 'doc', 1, 'oldtext');
    const directory = path.join(root, 'companion-state');
    const [filename] = await readdir(directory);
    const file = path.join(directory, filename!);
    const valid = await readFile(file, 'utf8');
    for (const corrupt of [Buffer.alloc(0), Buffer.from('{}'), Buffer.from(valid.replace('oldtext', 'badtext')),
      Buffer.concat([Buffer.from(valid.split('oldtext')[0]!), Buffer.from([0xff]), Buffer.from(valid.split('oldtext')[1]!)])]) {
      await writeFile(file, corrupt);
      const reopened = open(root);
      await expect(reopened.search(scope, 'word')).rejects.toThrow();
      await expect(reopened.begin(scope, 'doc', 2, text('word'))).rejects.toThrow();
      expect(await readFile(file)).toEqual(corrupt);
    }
  }));
});

/** Host contract with injected dialog, file and private authorization, and the existing real scoped sidecar. */
describe('companion document host', () => {
  function documentHost(root: string) {
    const scope = { ownerId: 'owner', botId: 'bot' };
    const assertCurrent = vi.fn<() => void>();
    const assertAuthorized = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const resolve = vi.fn(async (botId: string) => {
      if (botId !== scope.botId) throw Error('unapproved');
      return { scope, ownerRoot: root, authorizationEpoch: 'test-epoch', assertCurrent, assertAuthorized };
    });
    const choose = vi.fn<() => Promise<string | null>>().mockResolvedValue(path.join(root, 'note.md'));
    const read = vi.fn<(file: string) => Promise<Uint8Array | null>>().mockResolvedValue(Buffer.from('开头\nalpha beta'));
    const hosted = createCompanionDocumentHost({ resolve, read });
    const host = { ...hosted, async import(request: unknown, picker: () => Promise<string | null>) {
      const review = await hosted.prepareImport(request, picker);
      return review ? review.publish() : { status: 'canceled' as const };
    } };
    return { host, choose, read, resolve, assertCurrent, assertAuthorized };
  }

  it('imports a selected snapshot, replaces by version, invalidates old citations, then deletes and rebuilds', () => fixture(async root => {
    const { host, choose, read } = documentHost(root);
    const saved = await host.import({ botId: 'bot' }, choose);
    expect(saved.status).toBe('imported');
    if (saved.status !== 'imported') throw Error('snapshot was not imported');
    expect(read).toHaveBeenCalledWith(path.join(root, 'note.md'));
    expect(await host.list({ botId: 'bot' })).toEqual([saved.document]);
    expect(saved.document).toEqual({ documentId: expect.any(String), version: 1, filename: 'note.md' });
    const lookup = await host.search({ botId: 'bot', query: 'alpha' });
    expect(lookup.mode).toBe('lexical-bm25');
    const citation = lookup.hits[0]!.citation;
    expect(await host.open({ botId: 'bot', citation })).toMatchObject({ text: '开头\nalpha beta', location: { startOffset: 0, endOffset: 13 } });
    const revision = { documentId: saved.document.documentId, version: 1 };
    read.mockResolvedValue(Buffer.from('gamma'));
    expect(await host.import({ botId: 'bot', replace: revision }, choose)).toMatchObject({ status: 'imported', document: { version: 2 } });
    expect(await host.import({ botId: 'bot', replace: revision }, choose)).toEqual({ status: 'stale' });
    expect(await host.open({ botId: 'bot', citation })).toBeNull();
    expect(await host.delete({ botId: 'bot', ...revision })).toBe(false);
    expect(await host.delete({ botId: 'bot', ...revision, version: 2 })).toBe(true);
    expect(await host.rebuild({ botId: 'bot' })).toEqual({ mode: 'lexical-bm25', documentCount: 0 });
    expect(await host.search({ botId: 'bot', query: 'gamma' })).toEqual({ mode: 'lexical-bm25', hits: [] });
  }));

  it('rejects injected paths and authority, wrong bots, cancellation, invalid UTF-8 and excess bytes before persistence', () => fixture(async root => {
    const { host, choose, read, resolve } = documentHost(root);
    for (const field of ['path', 'ownerRoot', 'authorizationEpoch', 'ticket']) {
      await expect(host.import({ botId: 'bot', [field]: 'injected' }, choose)).rejects.toThrow('INVALID_PARAMS');
    }
    expect(resolve).not.toHaveBeenCalled();
    await expect(host.import({ botId: 'another' }, choose)).rejects.toThrow('unapproved');
    expect(choose).not.toHaveBeenCalled();
    choose.mockResolvedValueOnce(null);
    expect(await host.import({ botId: 'bot' }, choose)).toEqual({ status: 'canceled' });
    expect(read).not.toHaveBeenCalled();
    choose.mockResolvedValueOnce(path.join(root, 'note.pdf'));
    await expect(host.import({ botId: 'bot' }, choose)).rejects.toThrow('INVALID_PARAMS');
    expect(read).not.toHaveBeenCalled();
    for (const bytes of [null, Buffer.from([0xff]), Buffer.from([0x00]), Buffer.alloc(MAX_COMPANION_DOCUMENT_BYTES + 1)]) {
      read.mockResolvedValueOnce(bytes);
      await expect(host.import({ botId: 'bot' }, choose)).rejects.toThrow('INVALID_PARAMS');
    }
    expect(await readdir(root)).toEqual([]);
  }));

  it('drops old-scope results during native selection and file read', () => fixture(async root => {
    const { host, choose, read, assertCurrent, assertAuthorized } = documentHost(root);
    const revoke = () => assertCurrent.mockImplementation(() => { throw Error('scope changed'); });
    choose.mockImplementationOnce(async () => { revoke(); return path.join(root, 'note.md'); });
    await expect(host.import({ botId: 'bot' }, choose)).rejects.toThrow('scope changed');
    expect(read).not.toHaveBeenCalled();
    assertCurrent.mockReset();
    read.mockImplementationOnce(async () => {
      assertAuthorized.mockRejectedValue(new Error('canonical changed'));
      return Buffer.from('late');
    });
    await expect(host.import({ botId: 'bot' }, choose)).rejects.toThrow('canonical changed');
    expect(await readdir(root)).toEqual([]);
  }));

  it('does not make staged text visible if the canonical grant expires before rename', () => fixture(async root => {
    const { host, choose, assertAuthorized } = documentHost(root);
    const failures = vi.fn();
    assertAuthorized.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        const files = await readdir(path.join(root, 'companion-state'));
        expect(files.some(file => file.endsWith('.tmp'))).toBe(true);
        failures();
        throw Error('canonical changed before publish');
      });
    await expect(host.import({ botId: 'bot' }, choose)).rejects.toThrow('canonical changed before publish');
    expect(failures).toHaveBeenCalledOnce();
    expect(await readdir(path.join(root, 'companion-state'))).toEqual([]);
    expect(await host.list({ botId: 'bot' })).toEqual([]);
  }));

  it('preserves approved snapshots when the cumulative ledger budget is full', () => fixture(async root => {
    const { host, choose, read } = documentHost(root);
    // Backslashes are two bytes when JSON-escaped, so four maximum input files exceed the 4 MiB ledger.
    read.mockResolvedValue(Buffer.alloc(MAX_COMPANION_DOCUMENT_BYTES, 92));
    for (let i = 0; i < 3; i++) expect((await host.import({ botId: 'bot' }, choose)).status).toBe('imported');
    const before = await host.list({ botId: 'bot' });
    await expect(host.import({ botId: 'bot' }, choose)).rejects.toThrow('COMPANION_STATE_FULL');
    expect(await host.list({ botId: 'bot' })).toEqual(before);
    expect(new Set(before.map(document => document.documentId)).size).toBe(3);
  }));

  it('shows the real same-name replacement snapshot and saves precisely the previewed bytes', () => fixture(async root => {
    const { resolve, assertAuthorized } = documentHost(root);
    const host = createCompanionDocumentHost({ resolve, read: readSelectedDocument });
    const chosen = path.join(root, 'note.md');
    const incoming = path.join(root, 'replacement.md');
    await writeFile(chosen, 'selection-original');
    await writeFile(incoming, 'review-approved');
    assertAuthorized.mockImplementationOnce(async () => { await rename(incoming, chosen); });
    const prepared = await host.prepareImport({ botId: 'bot' }, async () => chosen);
    if (!prepared) throw Error('expected a preview');
    expect(prepared.preview).toEqual({ filename: 'note.md', text: 'review-approved' });
    expect(await readdir(root)).toEqual(['note.md']);
    await writeFile(chosen, 'after-preview');
    await prepared.publish();
    expect((await host.search({ botId: 'bot', query: 'approved' })).hits).toHaveLength(1);
    expect((await host.search({ botId: 'bot', query: 'after' })).hits).toHaveLength(0);
  }));

  it('discards a real selected file replaced during a bounded read', () => fixture(async root => {
    const { resolve } = documentHost(root);
    const host = createCompanionDocumentHost({ resolve, read: readSelectedDocument });
    const chosen = path.join(root, 'note.md');
    const incoming = path.join(root, 'incoming.md');
    const aside = path.join(root, 'moved.md');
    await writeFile(chosen, 'first text');
    await writeFile(incoming, 'other text');
    const open = fs.promises.open;
    let replaced = false;
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[0] !== chosen) return handle;
      const read = handle.read.bind(handle);
      return new Proxy(handle, {
        get(target, key) {
          if (key === 'read') return async (buffer: Buffer, offset: number, length: number, position: number) => {
            const result = await read(buffer, offset, length, position);
            if (!replaced) {
              await rename(chosen, aside);
              await rename(incoming, chosen);
              replaced = true;
            }
            return result;
          };
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    });
    try {
      await expect(host.prepareImport({ botId: 'bot' }, async () => chosen)).rejects.toBeInstanceOf(BoundedFileReadChangedError);
      expect(replaced).toBe(true);
      expect((await readdir(root)).sort()).toEqual(['moved.md', 'note.md']);
    } finally { spy.mockRestore(); }
  }));
});
