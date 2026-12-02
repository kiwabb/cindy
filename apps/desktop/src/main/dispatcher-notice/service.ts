/**
 * 派发方通知 · 宿主适配层。把宿主里已有的信号接到 core 的纯函数上：
 * - 灵动岛的规范活动变化（运行 / 等交互 / 完成 / 出错 / 移除）——主进程里，灵动岛关掉也照常有；
 * - 输入协调器的投影（队列、续跑、投递失败的出错横幅）——判断「真正停下」与「投递前失败」；
 * - 任务里落库的用户行——判断这一轮的输入是谁发的（依据宿主写的来源标记）；
 * - send_to_session 的新建与发送——记派发关系、记「任务已自己回信」。
 * 所有 IO 经注入的 deps，便于单测；每件任务的处理串行，避免并发读改写。
 */
import {
  forwardTarget,
  LOCAL_DEVICE,
  noteRemoteInput,
  OUTBOX_MAX_AGE_MS,
  OUTBOX_MAX_ATTEMPTS,
  outboxRetryDelayMs,
  type OutboxEntry,
  type NoticeKind,
  onDispatchFailed,
  onQuestionForwarded,
  onInteractionResolved,
  onRestart,
  onSelfReport,
  onStopped,
  onStoppedByOwner,
  onTurnStarted,
  onWaiting,
  recordDispatch,
  sameDispatcher,
  type CoreEnv,
  type DispatcherRef,
  type NoticeAction,
  type PendingInteraction,
  type Step,
  type TaskRecord,
} from './core.js';
import { classifyInputRow, type PersistedInputRow } from './classify.js';
import { buildNoticeText, clip, type NoticeLanguage } from './noticeText.js';
import type { DispatcherNoticeStore } from './store.js';

export type ActivityPhase = 'idle' | 'running' | 'needs-interaction' | 'completed' | 'error' | string;

export interface ActivityState {
  phase: ActivityPhase;
  currentTurnActive?: boolean;
  interactionKind?: string;
  startedAtMs: number | null;
}

/** 活动快照变化很频繁（进度、摘要）；只有相位、是否在跑、等待种类或轮次开始时刻变了才值得处理。 */
export function isPhaseEdge(previous: ActivityState | null, current: ActivityState | null): boolean {
  if (!previous || !current) return previous !== current;
  return previous.phase !== current.phase || !!previous.currentTurnActive !== !!current.currentTurnActive
    || previous.interactionKind !== current.interactionKind || previous.startedAtMs !== current.startedAtMs;
}

export interface ActivityTransition {
  sessionId: string;
  previous: ActivityState | null;
  current: ActivityState | null;
}

export interface ProjectionFacts {
  sessionId: string;
  error: string | null;
  /** 投递前失败的那条排队输入（出错横幅 + queue-head 恢复）。 */
  failedHead: PersistedInputRow | null;
}

export type TargetState = 'available' | 'unavailable' | 'unsupported';

/** 发往另一台电脑的结果：送到了；没送到但可以再试（离线、没开远程控制、结果不确定）；对方明确不收。 */
export type RemoteOutcome = 'delivered' | 'retry' | 'rejected';



export interface DispatcherNoticeDeps {
  now(): number;
  store: DispatcherNoticeStore;
  log: { info(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };
  language(): NoticeLanguage;

  /** 这件任务 rowid > afterRowId 的用户行；afterRowId 为 null 时取 createdAt >= sinceMs 的行。按 rowid 升序。 */
  readInputRows(taskId: string, afterRowId: number | null, sinceMs: number | null): Promise<Array<PersistedInputRow & { rowid: number }>>;
  readTaskTitle(taskId: string): Promise<string>;
  /** 任务是否还存在且未归档（归档或删除后清掉记录）。 */
  isTaskLive(taskId: string): Promise<boolean>;
  /** 这一串请求开始之后的最后一段正式回复（不含过程说明）。 */
  readResult(taskId: string, sinceMs: number): Promise<string | null>;
  /** 最近一条出错行的说明。 */
  readLastError(taskId: string, sinceMs: number): Promise<string | null>;
  /** 这件任务能不能作为派发方通知的对象（伙伴对话、协同成员、复核等宿主内部任务不算）。 */
  isEligibleTask?(taskId: string): Promise<boolean>;
  /** 当前这一轮开始的时刻（灵动岛活动快照）；没有在跑时为 null。 */
  turnStartedAt?(taskId: string): number | null;
  /** 启动扫描：上一轮开始了但没收尾。 */
  readInterrupted(taskId: string): Promise<boolean>;
  pendingInteractions(taskId: string): PendingInteraction[];
  /** 没有在跑、没有挂起交互、没有排着的续跑、队列里没有可执行的消息。 */
  isSettled(taskId: string): boolean;
  /** 启动扫描用：宿主已经排了续跑（先等队列恢复）。 */
  isResumeQueued(taskId: string): Promise<boolean>;
  isActive(taskId: string): boolean;
  targetState(target: DispatcherRef): Promise<TargetState>;
  queue: {
    isQueued(target: DispatcherRef, clientId: string): boolean;
    deliver(input: { target: DispatcherRef; clientId: string; text: string; taskId: string; taskTitle: string }): Promise<boolean>;
    replace(target: DispatcherRef, clientId: string, text: string): boolean;
    withdraw(target: DispatcherRef, clientId: string): void;
  };
  alertOwner(input: { taskId: string; title: string; body: string; eventId: string }): void;
  /** 另一台电脑上的派发方：经远程控制通道投递（noticeId 重试时不变，对方据此去重）。缺省 = 本机不支持跨电脑通知。 */
  remote?: {
    send(input: { target: DispatcherRef; noticeId: string; text: string; taskId: string; taskTitle: string }): Promise<RemoteOutcome>;
    /** 对方电脑当前是否在线（离线时待发区不白试，等它上线）。 */
    isOnline(deviceId: string): boolean;
    /** 本机在对方眼里的设备 id：通知里用 `本机id::任务id` 指代任务，对方才能直接回信或查看。 */
    selfDeviceId(): string | null;
  };
  /** 稍后再做一次（默认 setTimeout）；测试注入以便同步推进。 */
  later?(ms: number, run: () => void): void;
}

const OWNER_ALERT = {
  zh: {
    unavailable: (title: string) => `任务「${title}」有状态变化，但派发它的对话已归档、删除或暂停，请直接查看任务。`,
    remoteFailed: (title: string) => `任务「${title}」有状态变化，但没能通知到另一台电脑上派发它的对话，请直接查看任务。`,
  },
  en: {
    unavailable: (title: string) => `Task "${title}" changed state, but the conversation that dispatched it is archived, deleted or paused. Check the task.`,
    remoteFailed: (title: string) => `Task "${title}" changed state, but the conversation on another computer that dispatched it could not be notified. Check the task.`,
  },
} as const;

/** 对方离线时，待发区多久醒一次（只核对是否过期，不发）。 */
const OUTBOX_OFFLINE_CHECK_MS = 30 * 60_000;

export function createDispatcherNoticeService(deps: DispatcherNoticeDeps) {
  const chains = new Map<string, Promise<void>>();
  const later = deps.later ?? ((ms: number, run: () => void) => { const timer = setTimeout(run, ms); timer.unref?.(); });
  /** 待发区里有通知的任务 → 最早该处理的时刻（内存索引；启动扫描时从磁盘补齐）。 */
  const outboxDue = new Map<string, number>();
  let flushTimerAt: number | null = null;
  /** 还挂着请求的任务（内存索引，给高频的投影回调做快速过滤）。 */
  const open = new Set<string>();
  /** 已处理过的投递失败（同一条输入只通知一次；进程内即可，重启后横幅也会重来一次由去重 id 兜住）。 */
  const failedInputs = new Set<string>();

  const serial = (taskId: string, run: () => Promise<void>): Promise<void> => {
    const previous = chains.get(taskId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(run).catch((error: unknown) => {
      deps.log.warn('dispatcher notice step failed', { taskId, error: error instanceof Error ? error.message : String(error) });
    });
    chains.set(taskId, next);
    void next.finally(() => { if (chains.get(taskId) === next) chains.delete(taskId); });
    return next;
  };

  const queued = (target: DispatcherRef, clientId: string) => target.deviceId === LOCAL_DEVICE && deps.queue.isQueued(target, clientId);

  /** 每一步的环境：排队探测。 */
  const env: CoreEnv = { queued };

  const taskRefFor = (target: DispatcherRef, taskId: string): string => {
    if (target.deviceId === LOCAL_DEVICE) return taskId;
    const self = deps.remote?.selfDeviceId();
    return self ? `${self}::${taskId}` : taskId;
  };

  async function sendRemote(taskId: string, entry: { id: string; kind: NoticeKind; target: DispatcherRef; text: string; title: string }): Promise<RemoteOutcome> {
    if (!deps.remote) return 'rejected';
    let outcome: RemoteOutcome;
    try {
      outcome = await deps.remote.send({ target: entry.target, noticeId: entry.id, text: entry.text, taskId, taskTitle: entry.title });
    } catch {
      outcome = 'retry';
    }
    // 与本机投递同一行日志（不记正文），多记目标电脑与结果。
    deps.log.info('dispatcher notice delivered', { taskId, targetDeviceId: entry.target.deviceId,
      targetSessionId: entry.target.sessionId, kind: entry.kind, remote: true, outcome, at: deps.now() });
    return outcome;
  }

  function trackOutbox(taskId: string, entries: readonly OutboxEntry[] | undefined): void {
    if (!entries?.length) { outboxDue.delete(taskId); return; }
    outboxDue.set(taskId, Math.min(...entries.map(entry => Math.min(entry.nextAt, entry.createdAt + OUTBOX_MAX_AGE_MS))));
    scheduleFlush();
  }

  function scheduleFlush(): void {
    if (!outboxDue.size) return;
    const due = Math.min(...outboxDue.values());
    if (flushTimerAt !== null && flushTimerAt <= due) return;
    flushTimerAt = due;
    later(Math.max(1_000, due - deps.now()), () => {
      if (flushTimerAt === due) flushTimerAt = null;
      void flushOutbox();
    });
  }

  /** 执行动作；返回所有投递是否都被接收（转交提问据此决定是否退回卡片）。 */
  async function apply(taskId: string, actions: NoticeAction[], options: { alertOnFailure?: boolean; outboxOnFailure?: boolean } = {}): Promise<boolean> {
    if (!actions.length) return true;
    let allDelivered = true;
    const alertOnFailure = options.alertOnFailure ?? true;
    const title = await deps.readTaskTitle(taskId);
    const lang = deps.language();
    for (const action of actions) {
      if (action.type === 'withdraw') {
        if (action.target.deviceId === LOCAL_DEVICE) deps.queue.withdraw(action.target, action.clientId);
        continue;
      }
      const { notice } = action;
      const text = buildNoticeText(notice, { title, lang, taskRef: taskRefFor(notice.target, taskId) });
      if (notice.target.deviceId !== LOCAL_DEVICE) {
        // 另一台电脑：经远程控制通道送进那边的对话；没送到就进待发区，对方上线或本机重启时补送。
        const outcome = await sendRemote(taskId, { id: notice.id, kind: notice.kind, target: notice.target, text, title });
        if (outcome === 'delivered') continue;
        allDelivered = false;
        if (outcome === 'retry' && (options.outboxOnFailure ?? true)) {
          const now = deps.now();
          const entry: OutboxEntry = { id: notice.id, kind: notice.kind, target: notice.target, text, title,
            createdAt: now, attempts: 1, nextAt: now + outboxRetryDelayMs(1) };
          const written = await deps.store.update(taskId, current => ({ ...current,
            outbox: [...(current.outbox ?? []).filter(item => item.id !== entry.id), entry] }));
          trackOutbox(taskId, written?.outbox);
          continue;
        }
        if (alertOnFailure) deps.alertOwner({ taskId, title, body: OWNER_ALERT[lang].remoteFailed(clip(title, 80)), eventId: notice.id });
        continue;
      }
      const state = await deps.targetState(notice.target);
      if (state !== 'available') {
        // 派发方对话已归档 / 删除 / 伙伴暂停：改给主人发系统提醒。
        allDelivered = false;
        if (alertOnFailure) deps.alertOwner({ taskId, title, body: OWNER_ALERT[lang].unavailable(clip(title, 80)), eventId: notice.id });
        continue;
      }
      if (action.replaceClientId && deps.queue.replace(notice.target, action.replaceClientId, text)) continue;
      const accepted = await deps.queue.deliver({ target: notice.target, clientId: notice.id, text, taskId, taskTitle: title });
      // 每条投递记一行（不记正文）：以后若出现伙伴与任务来回转圈，靠它能看出来。
      deps.log.info('dispatcher notice delivered', { taskId, targetSessionId: notice.target.sessionId,
        kind: notice.kind, ...(notice.forwarded ? { forwarded: true } : {}), accepted, at: deps.now() });
      if (!accepted) {
        allDelivered = false;
        deps.log.warn('dispatcher notice not accepted', { taskId, kind: notice.kind });
        if (alertOnFailure) deps.alertOwner({ taskId, title, body: OWNER_ALERT[lang].unavailable(clip(title, 80)), eventId: notice.id });
      }
    }
    return allDelivered;
  }

  async function update(taskId: string, change: (record: TaskRecord, env: CoreEnv) => Step | TaskRecord): Promise<void> {
    let actions: NoticeAction[] = [];
    const written = await deps.store.update(taskId, record => {
      const result = change(record, env);
      if ('actions' in result) {
        actions = result.actions;
        return result.record;
      }
      return result;
    });
    if (written?.chain) open.add(taskId);
    else open.delete(taskId);
    await apply(taskId, actions);
  }

  /** 把这件任务新落库的用户行归入当前这一轮。没有记录且没有派发方消息时不建记录。 */
  async function syncInputs(taskId: string, current: Pick<ActivityState, 'startedAtMs'>): Promise<void> {
    const before = await deps.store.read(taskId);
    // 派发方新建的任务从第一条消息读起；别的任务第一次被看到时只读这一轮开始以来的行，不翻旧历史。
    const afterRowId = before.inputCursor ?? (before.relation ? 0 : null);
    const rows = await deps.readInputRows(taskId, afterRowId,
      afterRowId === null ? (current.startedAtMs ?? deps.now()) - 2_000 : null);
    if (!rows.length) return;
    const inputs = rows.map(row => classifyInputRow(row, before));
    const hasDispatcher = inputs.some(input => input.kind === 'dispatcher');
    if (!hasDispatcher && !before.relation && !before.chain) return;
    if (!before.relation && !before.chain && deps.isEligibleTask && !(await deps.isEligibleTask(taskId))) return;
    const cursor = rows[rows.length - 1]!.rowid;
    await update(taskId, record => ({ ...onTurnStarted(record, inputs, deps.now()), inputCursor: cursor }));
  }

  async function checkWaiting(taskId: string): Promise<void> {
    const record = await deps.store.read(taskId);
    const notified = record.sent.some(entry => entry.kind === 'waiting');
    if (!record.chain && !notified) return;
    const pending = deps.pendingInteractions(taskId);
    const ids = new Set(pending.map(item => item.id));
    const waitingIds = new Set(record.sent.filter(entry => entry.kind === 'waiting' && entry.interactionId)
      .map(entry => entry.interactionId!));
    for (const id of waitingIds) {
      if (!ids.has(id)) await update(taskId, (current, env) => onInteractionResolved(current, id, deps.now(), env));
    }
    if (!record.chain) return;
    for (const interaction of pending) {
      await update(taskId, (current, env) => onWaiting(current, interaction, deps.now(), env));
    }
  }

  async function checkStopped(taskId: string, phase: 'completed' | 'error'): Promise<void> {
    const record = await deps.store.read(taskId);
    const chain = record.chain;
    if (!chain) return;
    const settled = deps.isSettled(taskId);
    const result = settled && phase === 'completed' ? await deps.readResult(taskId, chain.startedAt) : null;
    const error = phase === 'error' ? await deps.readLastError(taskId, chain.startedAt) : null;
    await update(taskId, (current, env) => onStopped(current, { phase, settled,
      ...(result ? { result } : {}), ...(error ? { error } : {}) }, deps.now(), env));
  }

  /**
   * 补送待发区：deviceId 给定时是那台电脑刚上线，它的通知不等重试时刻立即补送；all 是本机刚重启，全部补送一轮；
   * 否则只处理到期的。
   * 对方离线时不发（不计次数），只核对是否已满 24 小时。发满 8 次或满 24 小时：提醒主人后丢弃。
   */
  function flushOutbox(scope: { deviceId?: string; all?: boolean } = {}): Promise<void> {
    const { deviceId } = scope;
    return Promise.all([...outboxDue.keys()].map(taskId => serial(taskId, async () => {
      const record = await deps.store.read(taskId);
      const entries = record.outbox ?? [];
      if (!entries.length) { trackOutbox(taskId, entries); return; }
      const lang = deps.language();
      const changes = new Map<string, OutboxEntry | null>();
      for (const entry of entries) {
        const now = deps.now();
        const drop = () => {
          changes.set(entry.id, null);
          deps.log.warn('dispatcher notice dropped', { taskId, targetDeviceId: entry.target.deviceId, kind: entry.kind, attempts: entry.attempts });
          deps.alertOwner({ taskId, title: entry.title, body: OWNER_ALERT[lang].remoteFailed(clip(entry.title, 80)), eventId: entry.id });
        };
        if (now - entry.createdAt >= OUTBOX_MAX_AGE_MS) { drop(); continue; }
        const forced = scope.all === true || (deviceId !== undefined && entry.target.deviceId === deviceId);
        if (!forced && entry.nextAt > now) continue;
        if (!deps.remote?.isOnline(entry.target.deviceId)) {
          changes.set(entry.id, { ...entry, nextAt: now + OUTBOX_OFFLINE_CHECK_MS });
          continue;
        }
        const outcome = await sendRemote(taskId, entry);
        const attempts = entry.attempts + 1;
        if (outcome === 'delivered') { changes.set(entry.id, null); continue; }
        if (outcome === 'rejected' || attempts >= OUTBOX_MAX_ATTEMPTS) { drop(); continue; }
        changes.set(entry.id, { ...entry, attempts, nextAt: deps.now() + outboxRetryDelayMs(attempts) });
      }
      if (!changes.size) { trackOutbox(taskId, entries); return; }
      const written = await deps.store.update(taskId, current => ({ ...current,
        outbox: (current.outbox ?? []).flatMap(item => {
          if (!changes.has(item.id)) return [item];
          const next = changes.get(item.id);
          return next ? [next] : [];
        }) }));
      trackOutbox(taskId, written?.outbox);
    }))).then(() => undefined);
  }

  return {
    /** 灵动岛规范活动变化。 */
    onActivity(transition: ActivityTransition): Promise<void> {
      const { sessionId, previous, current } = transition;
      if (!isPhaseEdge(previous, current)) return Promise.resolve();
      return serial(sessionId, async () => {
        if (!current) {
          // 运行中或等待中被移除：主人停止（或任务被关闭）。先把这一轮的输入归类掉（推进游标，
          // 免得被停掉的派发方消息算进主人下一轮），再静默结清。
          if (previous && (previous.phase === 'running' || previous.phase === 'needs-interaction')) {
            await syncInputs(sessionId, previous);
            const record = await deps.store.read(sessionId);
            if (record.chain) await update(sessionId, onStoppedByOwner);
          }
          return;
        }
        if (current.phase === 'running' && current.currentTurnActive) {
          // 一轮开始就归属：中途自己回信、重启时被打断、主人停止都需要先知道这是谁的请求。
          await syncInputs(sessionId, current);
          if (previous?.phase === 'needs-interaction') await checkWaiting(sessionId);
          return;
        }
        if (current.phase === 'needs-interaction') {
          await syncInputs(sessionId, current);
          await checkWaiting(sessionId);
          return;
        }
        if ((current.phase === 'completed' || current.phase === 'error') && !current.currentTurnActive) {
          await syncInputs(sessionId, current);
          await checkWaiting(sessionId);
          await checkStopped(sessionId, current.phase);
          return;
        }
      });
    },

    /** 输入协调器投影变化：补判「真正停下」，以及派发方消息投递前失败。 */
    onProjection(facts: ProjectionFacts): Promise<void> {
      const { sessionId } = facts;
      return serial(sessionId, async () => {
        if (facts.error && facts.failedHead && !failedInputs.has(`${sessionId}:${facts.failedHead.clientId}`)) {
          failedInputs.add(`${sessionId}:${facts.failedHead.clientId}`);
          const record = await deps.store.read(sessionId);
          const input = classifyInputRow(facts.failedHead, record);
          if (input.kind === 'dispatcher' || record.chain) {
            await update(sessionId, (current, env) => onDispatchFailed(current, input, facts.error!, deps.now(), env));
            return;
          }
        }
        const record = await deps.store.read(sessionId);
        if (record.chain?.lastTerminal && deps.isSettled(sessionId)) await checkStopped(sessionId, record.chain.lastTerminal);
      });
    },

    /** send_to_session 在本机新建任务成功。 */
    noteTaskCreated(taskId: string, dispatcher: DispatcherRef, notify = true): Promise<void> {
      return serial(taskId, () => update(taskId, record => recordDispatch(record, dispatcher, notify, deps.now())));
    },

    /**
     * 另一台电脑发来的请求带了「停下时通知回来」：投递前记下（新建任务时同时记派发关系）。
     * 必须先于这一轮的归类，调用方在把消息交给本机投递之前同步调用。
     */
    noteRemoteDispatch(note: { taskId: string; dispatcher: DispatcherRef; created: boolean; clientId: string }): Promise<void> {
      return serial(note.taskId, async () => {
        if (note.dispatcher.deviceId === LOCAL_DEVICE) return;
        // 与本机同一条规则：普通任务之间互发不建立归属，只认伙伴发来的消息和新建这件任务的对话。
        if (!note.created && !note.dispatcher.botId) return;
        if (!note.created && deps.isEligibleTask && !(await deps.isEligibleTask(note.taskId))) return;
        const now = deps.now();
        await update(note.taskId, record => noteRemoteInput(note.created ? recordDispatch(record, note.dispatcher, true, now) : record,
          { clientId: note.clientId, sender: note.dispatcher, at: now }));
      });
    },

    /** 另一台电脑上线：把发给它的待发通知立即补送。 */
    onPeerOnline(deviceId: string): Promise<void> {
      return flushOutbox({ deviceId });
    },

    /** 处理到期的待发通知（定时器与测试用）。 */
    flushOutbox(): Promise<void> {
      return flushOutbox();
    },

    /** 某个任务用 send_to_session 给另一个对话发了消息：如果它正替这个对话干活，就算已自己回信。 */
    noteTaskMessage(senderTaskId: string, target: DispatcherRef): Promise<void> {
      return serial(senderTaskId, async () => {
        // 回信可能早于本轮的归属判定（行刚落库）：先补一次归类。
        await syncInputs(senderTaskId, { startedAtMs: deps.turnStartedAt?.(senderTaskId) ?? null });
        const record = await deps.store.read(senderTaskId);
        if (!record.chain?.owners.some(owner => sameDispatcher(owner, target))) return;
        await update(senderTaskId, current => onSelfReport(current, target));
      });
    },

    /** Cindy 启动后补判还挂着请求的任务；归档或删除的任务清掉记录。 */
    async restartScan(): Promise<void> {
      const records = await deps.store.list();
      for (const record of records) if (record.chain) open.add(record.taskId);
      // 本机重启：待发区里的通知立即补送一轮（对方离线的跳过、不计次数）。
      for (const record of records) if (record.outbox?.length) outboxDue.set(record.taskId, 0);
      await Promise.all(records.map(record => serial(record.taskId, async () => {
        if (!(await deps.isTaskLive(record.taskId))) {
          await deps.store.remove(record.taskId);
          return;
        }
        if (!record.chain) return;
        const facts = {
          interrupted: await deps.readInterrupted(record.taskId),
          resumeQueued: await deps.isResumeQueued(record.taskId),
          active: deps.isActive(record.taskId),
        };
        await update(record.taskId, (current, env) => onRestart(current, facts, deps.now(), env));
      })));
      await flushOutbox({ all: true });
    },

    /**
     * 任务正要提问（问题 / 让选选项）。这串请求归派发方且主人没插过话时，宿主转交派发方、不弹卡片：
     * 返回 true 表示已转交（调用方给任务返回「已转交、结束这一轮」）；false 表示照旧弹卡片给主人。
     * 派发方不可用、投递失败、来回保护已暂停时都退回卡片。
     */
    forwardQuestion(taskId: string, interaction: PendingInteraction): Promise<boolean> {
      let forwarded = false;
      return serial(taskId, async () => {
        if (interaction.kind !== 'question') return;
        // 提问可能早于本轮的归属判定：先补一次归类。
        await syncInputs(taskId, { startedAtMs: deps.turnStartedAt?.(taskId) ?? null });
        const record = await deps.store.read(taskId);
        const target = forwardTarget(record);
        if (!target || (await deps.targetState(target)) !== 'available') return;
        // 另一台电脑上的伙伴：本机不支持跨电脑投递时照旧弹卡片。
        if (target.deviceId !== LOCAL_DEVICE && !deps.remote) return;
        let actions: NoticeAction[] = [];
        const written = await deps.store.update(taskId, current => {
          const step = onQuestionForwarded(current, interaction, deps.now(), env);
          actions = step.actions;
          return step.record;
        });
        if (written?.chain) open.add(taskId);
        const carriesQuestion = actions.some(action => action.type === 'deliver' && action.notice.forwarded === true);
        // 转交没送到（包括另一台电脑离线）就退回卡片给主人，不进待发区：问题不能没人接。
        const delivered = await apply(taskId, actions, { alertOnFailure: false, outboxOnFailure: false }) && carriesQuestion;
        if (!delivered) {
          // 没送到：撤掉转交标记，照旧弹卡片给主人。
          await deps.store.update(taskId, current => current.chain
            ? { ...current, chain: { ...current.chain, forwardedAt: undefined } } : current);
          return;
        }
        forwarded = true;
      }).then(() => forwarded);
    },

    hasOpenRequest(taskId: string): boolean {
      return open.has(taskId);
    },

    /** 任务归档或删除。 */
    forgetTask(taskId: string): Promise<void> {
      open.delete(taskId);
      return serial(taskId, () => deps.store.remove(taskId));
    },

    /** 测试与关闭用：等所有排队步骤结束。 */
    async idle(): Promise<void> {
      while (chains.size) await Promise.all([...chains.values()]);
    },
  };
}

export type DispatcherNoticeService = ReturnType<typeof createDispatcherNoticeService>;
