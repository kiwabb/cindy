/**
 * 测试价值
 * - 生产入口与可观察结果：createDispatcherNoticeService 的 noteRemoteDispatch / onActivity / forwardQuestion /
 *   onPeerOnline / flushOutbox / restartScan，观察发往另一台电脑的投递、待发区和给主人的提醒。
 *   classifyInputRow 对远程来源的归类。派发方最终收到的就是这些投递。
 * - Bug／规则依据：docs/product-rules/dispatcher-notice.md「跨电脑」（主人 2026-12-02 选定：待发区最多 24 小时、
 *   最多 8 次，过期提醒主人后丢弃；远程提问转交伙伴，送不到退回问题卡）。
 * - 现有覆盖缺口：第一期只覆盖本机派发方，远程派发方的消息一律不建立归属。
 * - 最小失败输入：另一台电脑的伙伴新建任务 → 任务完成；期望经远程通道通知回那个对话，不走本机队列。
 * - tier：unit（内存假存储 + 注入的远程发送，无网络、无子进程）。
 * - 实测耗时：见 PR 描述（本地单独运行 < 1 秒）。
 */
import { describe, expect, it } from 'vitest';
import { classifyInputRow } from '../classify.js';
import { emptyRecord, OUTBOX_MAX_AGE_MS, OUTBOX_MAX_ATTEMPTS, type DispatcherRef, type TaskRecord } from '../core.js';
import type { DispatcherNoticeStore } from '../store.js';
import { createDispatcherNoticeService, type ActivityState, type RemoteOutcome } from '../service.js';
import { toPendingInteraction } from '../pendingInteraction.js';

const MAC_BOT: DispatcherRef = { deviceId: 'mac-1', sessionId: 'bot-main', botId: 'bot-1' };
const T0 = 1_000_000;
const remoteOrigin = (sender = 'mac-1::bot-main') => JSON.stringify({ origin: { kind: 'session', senderSessionId: sender, displayText: 'x' } });
const at = (phase: string, extra: Partial<ActivityState> = {}): ActivityState => ({ phase, startedAtMs: T0, currentTurnActive: false, ...extra });
const running = at('running', { currentTurnActive: true });

function harness(options: { outcomes?: RemoteOutcome[]; online?: boolean } = {}) {
  const records = new Map<string, TaskRecord>();
  const store: DispatcherNoticeStore = {
    read: async id => records.get(id) ?? emptyRecord(id),
    update: async (id, change) => {
      const next = change(records.get(id) ?? emptyRecord(id));
      if (next) records.set(id, next); else records.delete(id);
      return next;
    },
    list: async () => [...records.values()],
    remove: async id => { records.delete(id); },
  };
  const rows: Array<{ rowid: number; clientId: string; content: string; agentMeta: string | null }> = [];
  const remoteSends: Array<{ target: DispatcherRef; noticeId: string; text: string }> = [];
  const localSends: string[] = [];
  const alerts: string[] = [];
  const timers: Array<() => void> = [];
  const state = { now: T0, online: options.online ?? true, outcomes: [...(options.outcomes ?? [])], pending: [] as unknown[] };
  const service = createDispatcherNoticeService({
    now: () => state.now,
    store,
    log: { info: () => undefined, warn: () => undefined },
    language: () => 'en',
    readInputRows: async (_id, after) => rows.filter(row => after === null || row.rowid > after),
    readTaskTitle: async () => 'Build report',
    isTaskLive: async () => true,
    readResult: async () => 'All done',
    readLastError: async () => 'boom',
    readInterrupted: async () => false,
    pendingInteractions: () => state.pending.flatMap(item => { const parsed = toPendingInteraction(item); return parsed ? [parsed] : []; }),
    isSettled: () => true,
    isResumeQueued: async () => false,
    isActive: () => false,
    isEligibleTask: async () => true,
    turnStartedAt: () => T0,
    targetState: async () => 'available',
    queue: {
      isQueued: () => false,
      deliver: async ({ text }) => { localSends.push(text); return true; },
      replace: () => false,
      withdraw: () => undefined,
    },
    alertOwner: ({ body }) => { alerts.push(body); },
    remote: {
      send: async ({ target, noticeId, text }) => {
        remoteSends.push({ target, noticeId, text });
        return state.outcomes.shift() ?? 'delivered';
      },
      isOnline: () => state.online,
      selfDeviceId: () => 'win-1',
    },
    later: (_ms, run) => { timers.push(run); },
  });
  return { service, rows, records, remoteSends, localSends, alerts, timers, state };
}

async function finishRemoteRequest(h: ReturnType<typeof harness>, created = true) {
  await h.service.noteRemoteDispatch({ taskId: 'task', dispatcher: MAC_BOT, created, clientId: 'remote-idempotent:mac-1:k1' });
  h.rows.push({ rowid: 1, clientId: 'remote-idempotent:mac-1:k1', content: 'do it', agentMeta: remoteOrigin() });
  await h.service.onActivity({ sessionId: 'task', previous: at('idle'), current: running });
  await h.service.onActivity({ sessionId: 'task', previous: running, current: at('completed') });
}

describe('remote dispatcher classification', () => {
  it('only a remote input the sender asked to be notified about, or the remote creator, is a dispatcher', () => {
    const row = { clientId: 'c1', content: 'x', agentMeta: remoteOrigin() };
    // 旧版电脑发来的（没请求通知）：保持现状，不建立归属。
    expect(classifyInputRow(row, emptyRecord('t')).kind).toBe('other');
    const noted: TaskRecord = { ...emptyRecord('t'), remoteInputs: [{ clientId: 'c1', sender: MAC_BOT, at: T0 }] };
    expect(classifyInputRow(row, noted)).toMatchObject({ kind: 'dispatcher', sender: MAC_BOT });
    // 同一个 clientId 但来源对不上（不是那台电脑的那个对话）：不认。
    expect(classifyInputRow({ ...row, agentMeta: remoteOrigin('other-pc::bot-main') }, noted).kind).toBe('other');
    const created: TaskRecord = { ...emptyRecord('t'), relation: { dispatcher: MAC_BOT, createdAt: T0, notify: true } };
    expect(classifyInputRow({ ...row, clientId: 'later' }, created)).toMatchObject({ kind: 'dispatcher', sender: MAC_BOT });
  });
});

describe('notifying a dispatcher on another computer', () => {
  it('a task created from another computer reports back over the remote channel, addressed as this-computer::task', async () => {
    const h = harness();
    await finishRemoteRequest(h);
    expect(h.localSends).toEqual([]);
    expect(h.remoteSends).toHaveLength(1);
    expect(h.remoteSends[0]!.target).toEqual(MAC_BOT);
    expect(h.remoteSends[0]!.text).toContain('All done');
    expect(h.remoteSends[0]!.text).toContain('win-1::task');
    expect(h.records.get('task')?.chain ?? null).toBeNull();
  });

  it('a teammate message to an existing task from another computer is reported the same way', async () => {
    const h = harness();
    await finishRemoteRequest(h, false);
    expect(h.remoteSends.map(send => send.target)).toEqual([MAC_BOT]);
  });

  it('an ordinary task on another computer messaging an existing task is not a dispatcher (same rule as locally)', async () => {
    const h = harness();
    const plainTask: DispatcherRef = { deviceId: 'mac-1', sessionId: 'some-task' };
    await h.service.noteRemoteDispatch({ taskId: 'task', dispatcher: plainTask, created: false, clientId: 'k1' });
    h.rows.push({ rowid: 1, clientId: 'k1', content: 'do it', agentMeta: remoteOrigin('mac-1::some-task') });
    await h.service.onActivity({ sessionId: 'task', previous: at('idle'), current: running });
    await h.service.onActivity({ sessionId: 'task', previous: running, current: at('completed') });
    expect(h.remoteSends).toEqual([]);
    expect(h.records.has('task')).toBe(false);
  });

  it('a task that already replied to the remote dispatcher gets no extra "done"', async () => {
    const h = harness();
    await h.service.noteRemoteDispatch({ taskId: 'task', dispatcher: MAC_BOT, created: true, clientId: 'k1' });
    h.rows.push({ rowid: 1, clientId: 'k1', content: 'do it', agentMeta: remoteOrigin() });
    await h.service.onActivity({ sessionId: 'task', previous: at('idle'), current: running });
    await h.service.noteTaskMessage('task', { deviceId: 'mac-1', sessionId: 'bot-main' });
    await h.service.onActivity({ sessionId: 'task', previous: running, current: at('completed') });
    expect(h.remoteSends).toEqual([]);
  });
});

describe('outbox: offline or unreachable dispatcher computer', () => {
  it('keeps the notice, does not spend attempts while offline, and delivers once when the computer comes online', async () => {
    const h = harness({ outcomes: ['retry'] });
    await finishRemoteRequest(h);
    expect(h.records.get('task')?.outbox).toHaveLength(1);
    // 对方离线：到期也不发、不计次数。
    h.state.online = false;
    h.state.now += 10 * 60_000;
    await h.service.flushOutbox();
    expect(h.remoteSends).toHaveLength(1);
    expect(h.records.get('task')?.outbox?.[0]?.attempts).toBe(1);
    // 对方上线：立即补送，同一个通知 id（对方据此去重），送到后清掉。
    h.state.online = true;
    await h.service.onPeerOnline('mac-1');
    expect(h.remoteSends).toHaveLength(2);
    expect(h.remoteSends[1]!.noticeId).toBe(h.remoteSends[0]!.noticeId);
    expect(h.remoteSends[1]!.text).toBe(h.remoteSends[0]!.text);
    expect(h.records.get('task')?.outbox ?? []).toEqual([]);
    expect(h.alerts).toEqual([]);
  });

  it(`gives up after ${OUTBOX_MAX_ATTEMPTS} attempts and alerts the owner on this computer`, async () => {
    const h = harness({ outcomes: Array<RemoteOutcome>(OUTBOX_MAX_ATTEMPTS).fill('retry') });
    await finishRemoteRequest(h);
    for (let i = 0; i < OUTBOX_MAX_ATTEMPTS + 2; i++) {
      h.state.now += 2 * 60 * 60_000 / 24;
      await h.service.onPeerOnline('mac-1');
    }
    expect(h.remoteSends).toHaveLength(OUTBOX_MAX_ATTEMPTS);
    expect(h.records.get('task')?.outbox ?? []).toEqual([]);
    expect(h.alerts).toEqual([expect.stringContaining('could not be notified')]);
  });

  it('drops a notice older than 24 hours with one owner alert, even if the computer never came back', async () => {
    const h = harness({ outcomes: ['retry'] });
    await finishRemoteRequest(h);
    h.state.online = false;
    h.state.now += OUTBOX_MAX_AGE_MS;
    h.timers.splice(0).forEach(run => run());
    await h.service.idle();
    expect(h.records.get('task')?.outbox ?? []).toEqual([]);
    expect(h.alerts).toHaveLength(1);
    expect(h.remoteSends).toHaveLength(1);
  });

  it('a restart re-sends what is still waiting', async () => {
    const h = harness({ outcomes: ['retry'] });
    await finishRemoteRequest(h);
    await h.service.restartScan();
    expect(h.remoteSends).toHaveLength(2);
    expect(h.records.get('task')?.outbox ?? []).toEqual([]);
  });

  it('a dispatcher computer that explicitly refuses is not retried; the owner is alerted at once', async () => {
    const h = harness({ outcomes: ['rejected'] });
    await finishRemoteRequest(h);
    expect(h.records.get('task')?.outbox ?? []).toEqual([]);
    expect(h.alerts).toHaveLength(1);
  });
});

describe('forwarding a question to a teammate on another computer', () => {
  const question = { id: 'q1', kind: 'question' as const, questions: [{ question: 'Which branch?', options: ['main', 'dev'] }] };
  async function asked(outcomes: RemoteOutcome[]) {
    const h = harness({ outcomes });
    await h.service.noteRemoteDispatch({ taskId: 'task', dispatcher: MAC_BOT, created: true, clientId: 'k1' });
    h.rows.push({ rowid: 1, clientId: 'k1', content: 'do it', agentMeta: remoteOrigin() });
    await h.service.onActivity({ sessionId: 'task', previous: at('idle'), current: running });
    return { h, forwarded: await h.service.forwardQuestion('task', question) };
  }

  it('forwards the question to the remote teammate when it is delivered', async () => {
    const { h, forwarded } = await asked(['delivered']);
    expect(forwarded).toBe(true);
    expect(h.remoteSends[0]!.text).toContain('Which branch?');
    expect(h.remoteSends[0]!.text).toContain('target_session_id=win-1::task');
  });

  it.each(['retry', 'rejected'] as const)('falls back to the question card when delivery is %s, without queuing it', async (outcome) => {
    const { h, forwarded } = await asked([outcome]);
    expect(forwarded).toBe(false);
    expect(h.records.get('task')?.outbox ?? []).toEqual([]);
  });
});
