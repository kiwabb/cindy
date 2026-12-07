import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { CompanionOutreachLedger } from '../companionOutreachLedger.js';
import { runCompanionOutreach } from '../companionOutreachRun.js';
import { createDbTransportError, DB_TRANSPORT_OUTCOME_UNKNOWN } from '../../localDb/client/DbTransport.js';
import {
  beginPersonalHomeTransition, beginPersonalScheduleTransition, beginPersonalSessionTransition,
  blockPersonalOutreachPublications, confirmPersonalOutreachOwnerWorkerTerminated,
  drainPersonalOutreachPublications, installPersonalOutreachPublicationGate, personalOutreachNeedsWorkerFence,
  releasePersonalOutreachForSameOwnerRepair,
  withPersonalOutreachPublication,
} from '../personalOutreachPublicationGate.js';

test('a user message during generation suppresses publication and consumed event does not rerun', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cindy-outreach-run-'));
  try {
    const now = Date.parse('2026-11-20T12:00:00+08:00');
    const event = { key: 'follow-1', occurredAt: now };
    let epoch = 'before';
    let generated = 0;
    let locked = false;
    const deps = {
      ledger: new CompanionOutreachLedger(root, 'bot-a'),
      async withPublicationLock<T>(action: () => Promise<T>) {
        assert.equal(locked, false);
        locked = true;
        try { return await action(); } finally { locked = false; }
      },
      async readAdmission() {
        assert.equal(locked, true);
        return { enabled: true, isHome: true, busy: false, now, conversationEpoch: epoch, publishedAt: [] };
      },
      async generate() {
        assert.equal(locked, false);
        generated++;
        epoch = 'user-sent';
        return '想和你聊聊。';
      },
      async publish() {
        assert.fail('User input should win publication');
      },
    };
    assert.deepEqual(await runCompanionOutreach(deps, event), {
      status: 'suppressed', reason: 'conversation-changed',
    });
    assert.deepEqual(await runCompanionOutreach(deps, event), { status: 'skipped', reason: 'duplicate' });
    assert.equal(generated, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('reopening the receipt directory preserves claims and counts only confirmed publications', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cindy-outreach-receipts-'));
  try {
    const first = new CompanionOutreachLedger(root, 'bot-a');
    assert.equal(await first.claim('failed'), true);
    assert.equal(await first.claim('delivered'), true);
    await first.recordPublication('delivered', 123_000);
    const reopened = new CompanionOutreachLedger(root, 'bot-a');
    assert.equal(await reopened.claim('failed'), false);
    assert.deepEqual(await reopened.readPublications(0), [[reopened.clientId('delivered'), 123_000]]);
    assert.deepEqual(await reopened.readPublications(123_001), []);
    assert.deepEqual(await new CompanionOutreachLedger(root, 'bot-b').readPublications(0), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('home transitions drain accepted publications and unknown outcomes fence owner changes', async () => {
  const releaseGate = installPersonalOutreachPublicationGate('owner-epoch', 'owner');
  const held = Promise.withResolvers<void>();
  const publication = withPersonalOutreachPublication('owner-epoch', () => held.promise);
  const first = beginPersonalHomeTransition('owner-epoch');
  const second = beginPersonalHomeTransition('owner-epoch');
  await assert.rejects(withPersonalOutreachPublication('owner-epoch', async () => {}));
  held.resolve();
  await publication;
  await Promise.all([first.drain(), second.drain()]);
  first.release();
  await assert.rejects(withPersonalOutreachPublication('owner-epoch', async () => {}));
  second.release();
  await assert.rejects(withPersonalOutreachPublication('owner-epoch', async () => {
    throw createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'reply lost');
  }));
  const uncertainHome = beginPersonalHomeTransition('owner-epoch');
  await assert.rejects(uncertainHome.drain(), /outcome remains unknown/);
  assert.throws(() => uncertainHome.release());
  blockPersonalOutreachPublications();
  await assert.rejects(drainPersonalOutreachPublications(), /outcome remains unknown/);
  assert.equal(personalOutreachNeedsWorkerFence(), true);
  confirmPersonalOutreachOwnerWorkerTerminated();
  await uncertainHome.drain();
  uncertainHome.release();
  await drainPersonalOutreachPublications();
  assert.equal(personalOutreachNeedsWorkerFence(), false);
  releaseGate();
});

test('a drained owner gate remains closed until worker exit or explicit same-owner repair', async () => {
  const release = installPersonalOutreachPublicationGate('same-owner', 'owner');
  await withPersonalOutreachPublication('same-owner', async () => {});
  blockPersonalOutreachPublications();
  await drainPersonalOutreachPublications();
  release();
  assert.throws(() => installPersonalOutreachPublicationGate('other-owner', 'other'));
  releasePersonalOutreachForSameOwnerRepair('same-owner');
  assert.equal(personalOutreachNeedsWorkerFence(), true);
  const releaseRepair = installPersonalOutreachPublicationGate('same-owner-new-epoch', 'owner');
  blockPersonalOutreachPublications();
  await drainPersonalOutreachPublications();
  releaseRepair();
  assert.throws(() => installPersonalOutreachPublicationGate('other-owner', 'other'));
  confirmPersonalOutreachOwnerWorkerTerminated();
  await drainPersonalOutreachPublications();
  const releaseOther = installPersonalOutreachPublicationGate('other-owner', 'other');
  blockPersonalOutreachPublications();
  await drainPersonalOutreachPublications();
  releaseOther();
});

test('session and schedule transitions fence only matching publications and drain accepted work', async () => {
  const release = installPersonalOutreachPublicationGate('scoped-owner', 'owner');
  const held = Promise.withResolvers<void>();
  const binding = { sessionId: 'session-a', scheduleId: 'schedule-a' };
  const publication = withPersonalOutreachPublication('scoped-owner', () => held.promise, binding);
  const session = beginPersonalSessionTransition('scoped-owner', 'session-a');
  const schedule = beginPersonalScheduleTransition('scoped-owner', 'schedule-a');
  await assert.rejects(withPersonalOutreachPublication('scoped-owner', async () => {}, binding));
  await assert.rejects(withPersonalOutreachPublication('scoped-owner', async () => {},
    { sessionId: 'session-b', scheduleId: 'schedule-a' }));
  await assert.rejects(withPersonalOutreachPublication('scoped-owner', async () => {},
    { sessionId: 'session-a', scheduleId: 'schedule-b' }));
  await assert.rejects(withPersonalOutreachPublication('scoped-owner', async () => {}));
  await withPersonalOutreachPublication('scoped-owner', async () => {},
    { sessionId: 'session-b', scheduleId: 'schedule-b' });
  let drained = false;
  const drains = Promise.all([session.drain(), schedule.drain()]).then(() => { drained = true; });
  await Promise.resolve();
  assert.equal(drained, false);
  held.resolve();
  await publication;
  await drains;
  session.release();
  schedule.release();
  await assert.rejects(withPersonalOutreachPublication('scoped-owner', async () => {
    throw createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'reply lost');
  }, binding));
  await assert.rejects(withPersonalOutreachPublication('scoped-owner', async () => {}, binding), /outcome remains unknown/);
  const unknown = beginPersonalSessionTransition('scoped-owner', 'session-a');
  await assert.rejects(unknown.drain(), /outcome remains unknown/);
  assert.throws(() => unknown.release());
  blockPersonalOutreachPublications();
  confirmPersonalOutreachOwnerWorkerTerminated();
  await unknown.drain();
  unknown.release();
  await drainPersonalOutreachPublications();
  release();
  confirmPersonalOutreachOwnerWorkerTerminated();
  await drainPersonalOutreachPublications();
});

test('a transition started while lease acquisition waits still blocks publication', async () => {
  const acquiring = Promise.withResolvers<void>();
  const release = installPersonalOutreachPublicationGate('lease-owner', 'owner', () => acquiring.promise);
  let published = false;
  const publication = withPersonalOutreachPublication('lease-owner', async () => { published = true; },
    { sessionId: 's', scheduleId: 'a' });
  const transition = beginPersonalSessionTransition('lease-owner', 's');
  await transition.drain();
  acquiring.resolve();
  await assert.rejects(publication, /admission is closed/);
  assert.equal(published, false);
  transition.release();
  blockPersonalOutreachPublications();
  await drainPersonalOutreachPublications();
  release();
});
