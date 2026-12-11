import { COMPANION_MEDIA_CLIENT_PREFIX } from '../../shared/companionMediaReceipt.js';
import { createId } from '@paralleldrive/cuid2';
import { and, eq } from 'drizzle-orm';
import type { CompanionPhotoPublication, PiSessionAdoption, UserActivitySnapshot } from './client/tx/types.js';
import type { ScenePublicationWindow } from '../companion-life-context/publicationWindow.js';
import { isDbTransportOutcomeUnknown } from './client/DbTransport.js';
import type { DbClient } from './client/DbClient.js';
import { messages, sessions } from './schema.js';
import { messageCreateToRow } from './mapper.js';
import type { MessageRole, AgentMeta } from '../../renderer/lib/ccAgent.types.js';

type MessageRow = typeof messages.$inferSelect;
export interface MessageWriteBody {
  clientId: string;
  role: MessageRole;
  content: unknown;
  toolUseId?: string;
  agentMeta?: AgentMeta | null;
  agentKind?: 'cc' | 'codex' | 'pi' | 'acp' | null;
  createdAt?: number;
}
export interface MessageWriteOptions {
  expectedClearBoundaryMs?: number | null;
  beforePublish?: () => Promise<void>;
  /** Host-only final admission for staged publications. */
  finalAdmission?: true;
  userActivitySnapshot?: UserActivitySnapshot;
  /** Exclusive publication deadline, checked in the insert transaction. */
  publicationDeadline?: number;
  piSessionAdoption?: PiSessionAdoption;
  companionMedia?: CompanionPhotoPublication;
  sceneWindow?: ScenePublicationWindow;
  requireNoUserMessage?: boolean;
}

/** The single durable insert transaction for every runtime. Presentation,
 * media delivery and indexing hooks remain with the caller. Never obtains a
 * different owner database after an await. */
export async function writeMessageRow(
  dbClient: DbClient,
  sessionId: string,
  body: MessageWriteBody,
  opts?: MessageWriteOptions,
): Promise<{ row: MessageRow; created: boolean }> {
  const db = dbClient.drizzle;
  // Host media jobs stage and seal only TEMP state. Readers see them after final admission.
  const finalAdmission = opts?.finalAdmission === true ||
    body.clientId.startsWith(COMPANION_MEDIA_CLIENT_PREFIX) || opts?.companionMedia !== undefined;
  if (finalAdmission && !opts?.beforePublish) throw new Error('Final admission requires guarded publication');
  if (opts?.userActivitySnapshot && !finalAdmission) throw new Error('User activity snapshot requires final admission');
  if (opts?.sceneWindow && !finalAdmission) throw new Error('Scene window requires final admission');
  if (opts?.publicationDeadline !== undefined && (!finalAdmission ||
      !Number.isSafeInteger(opts.publicationDeadline) || opts.publicationDeadline < 0)) {
    throw new Error('Invalid publication deadline');
  }
  if (opts?.piSessionAdoption) {
    const { expectedSourcePath, forkPath, botId, profileVersion } = opts.piSessionAdoption;
    if (opts.finalAdmission !== true || !opts.beforePublish || !opts.userActivitySnapshot ||
        opts.publicationDeadline === undefined || body.role !== 'assistant' || body.agentKind !== 'pi' ||
        (expectedSourcePath !== null && (typeof expectedSourcePath !== 'string' || !expectedSourcePath.trim())) ||
        typeof forkPath !== 'string' || !forkPath.trim() || expectedSourcePath === forkPath ||
        typeof botId !== 'string' || !botId.trim() || !Number.isSafeInteger(profileVersion) || profileVersion < 1) {
      throw new Error('Invalid Pi session adoption');
    }
  }
  const guarded =
    opts !== undefined && Object.prototype.hasOwnProperty.call(opts, 'expectedClearBoundaryMs');
  const expected = guarded ? opts?.expectedClearBoundaryMs : undefined;
  if (
    guarded &&
    expected !== null &&
    (typeof expected !== 'number' || !Number.isFinite(expected) || expected < 0)
  ) {
    throw new Error('expectedClearBoundaryMs must be null or a non-negative finite number');
  }

  // The unguarded API keeps its historical fast idempotency read. Guarded
  // optimistic sends must skip it: a pre-clear row can otherwise be returned
  // before the compare-and-set boundary is checked.
  if (!guarded && !opts?.piSessionAdoption) {
    const existing = await db
      .select()
      .from(messages)
      .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, body.clientId)))
      .limit(1);
    if (existing.length > 0) return { row: existing[0], created: false };
  }

  if (guarded && opts?.beforePublish)
    throw new Error('Publication guard cannot be combined with optimistic input');
  const id = createId();
  const now = Date.now();
  const visibleCreatedAt =
    guarded && expected !== null && expected !== undefined
      ? Math.max(body.createdAt ?? now, expected + 1)
      : (body.createdAt ?? now);
  const agentMeta = body.agentMeta ? { ...body.agentMeta } : body.agentMeta;
  if (agentMeta) {
    const value = agentMeta as AgentMeta & { companionVoice?: unknown; companionPhoto?: unknown; companionPhotoAttempt?: unknown };
    delete value.companionVoice;
    delete value.companionPhoto;
    delete value.companionPhotoAttempt;
  }
  const insertRow = messageCreateToRow(id, sessionId, { ...body, agentMeta }, visibleCreatedAt);
  const insertArgs = {
    id: insertRow.id,
    clientId: insertRow.clientId,
    sessionId,
    role: insertRow.role,
    content: insertRow.content,
    toolUseId: insertRow.toolUseId ?? null,
    agentMeta: insertRow.agentMeta ?? null,
    agentKind: insertRow.agentKind ?? null,
    createdAt: insertRow.createdAt,
    guarded,
    expectedClearBoundaryMs: guarded ? (expected ?? null) : undefined,
    ...(finalAdmission ? { finalAdmission: true } : {}),
    ...(opts?.userActivitySnapshot ? { userActivitySnapshot: opts.userActivitySnapshot } : {}),
    ...(opts?.publicationDeadline !== undefined ? { publicationDeadline: opts.publicationDeadline } : {}),
    ...(opts?.piSessionAdoption ? { piSessionAdoption: opts.piSessionAdoption } : {}),
    ...(opts?.companionMedia ? { companionMedia: opts.companionMedia } : {}),
    ...(opts?.sceneWindow ? { sceneWindow: opts.sceneWindow } : {}),
    ...(opts?.requireNoUserMessage ? { requireNoUserMessage: true } : {}),
  };
  try {
    const inserted = await dbClient.tx('message.insert', {
      ...insertArgs,
      ...(opts?.beforePublish ? { publication: 'stage' as const } : {}),
    });
    if (opts?.beforePublish) {
      await opts.beforePublish();
      if (finalAdmission) {
        const sealed = await dbClient.tx('message.insert', { ...insertArgs, publication: 'seal' });
        if (sealed.changes !== 1) throw new Error('Message publication lost its pending row');
        await opts.beforePublish();
      }
      try {
        const published = await dbClient.tx('message.insert', {
          ...insertArgs,
          publication: 'publish',
        });
        if (published.changes !== 1) throw new Error('Message publication lost its pending row');
      } catch (error) {
        // The worker can commit before its receipt is lost. Recover only this
        // exact publication, then run the same delivery/indexing hooks below.
        const readCommitted = opts?.piSessionAdoption
          ? db.select({ row: messages }).from(messages)
            .innerJoin(sessions, eq(messages.sessionId, sessions.id))
            .where(and(eq(messages.id, id), eq(messages.sessionId, sessionId),
              eq(messages.clientId, body.clientId), eq(sessions.sdkSessionId, opts.piSessionAdoption.forkPath)))
            .limit(1).then(rows => rows.map(result => result.row))
          : db.select().from(messages)
            .where(and(eq(messages.id, id), eq(messages.sessionId, sessionId), eq(messages.clientId, body.clientId)))
            .limit(1);
        const [committed] = await readCommitted.catch(readError => {
          if (finalAdmission && isDbTransportOutcomeUnknown(error)) throw error;
          throw readError;
        });
        if (
          !committed ||
          committed.role !== insertArgs.role ||
          committed.content !== insertArgs.content ||
          committed.toolUseId !== insertArgs.toolUseId ||
          committed.agentMeta !== insertArgs.agentMeta ||
          committed.agentKind !== insertArgs.agentKind ||
          committed.createdAt !== insertArgs.createdAt ||
          committed.rewindAt !== null
        )
          throw error;
      }
      // Legacy guarded callers retain their existing post-commit compensation.
      // With final admission, publish itself is the visibility point.
      if (!finalAdmission) {
        try {
          await opts.beforePublish();
        } catch (error) {
          await dbClient.tx('message.insert', { ...insertArgs, publication: 'rollback' });
          throw error;
        }
      }
    }
    if (guarded && inserted.changes === 0) {
      const [existingAfterGuard] = await db
        .select()
        .from(messages)
        .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, body.clientId)))
        .limit(1);
      const [sessionAfterGuard] = await db
        .select({ clearedAt: sessions.clearedAt })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      const actual = sessionAfterGuard?.clearedAt ?? null;
      if (
        existingAfterGuard &&
        actual === expected &&
        existingAfterGuard.rewindAt === null &&
        (expected === null || existingAfterGuard.createdAt > expected)
      ) {
        return { row: existingAfterGuard, created: false };
      }
      if (actual !== expected) {
        throw Object.assign(
          new Error(
            `REMOTE_OPTIMISTIC_INPUT_CLEARED: expectedClearBoundaryMs=${expected ?? 'null'}; currentClearBoundaryMs=${actual ?? 'null'}`,
          ),
          { code: 'REMOTE_OPTIMISTIC_INPUT_CLEARED' },
        );
      }
      throw new Error('Message insert skipped without a clear-boundary change');
    }
  } catch (err) {
    if (opts?.beforePublish) {
      if (finalAdmission && isDbTransportOutcomeUnknown(err)) throw err;
      await dbClient.tx('message.insert', { ...insertArgs, publication: 'discard' });
      throw err;
    }
    const after = await db
      .select()
      .from(messages)
      .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, body.clientId)))
      .limit(1);
    if (guarded) {
      const [sessionAfterError] = await db
        .select({ clearedAt: sessions.clearedAt })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      const actual = sessionAfterError?.clearedAt ?? null;
      const existingAfterError = after[0];
      if (
        existingAfterError &&
        actual === expected &&
        existingAfterError.rewindAt === null &&
        (expected === null || existingAfterError.createdAt > expected)
      ) {
        return { row: existingAfterError, created: false };
      }
      if (actual !== expected) {
        throw Object.assign(
          new Error(
            `REMOTE_OPTIMISTIC_INPUT_CLEARED: expectedClearBoundaryMs=${expected ?? 'null'}; currentClearBoundaryMs=${actual ?? 'null'}`,
          ),
          { code: 'REMOTE_OPTIMISTIC_INPUT_CLEARED' },
        );
      }
    } else if (after.length > 0) {
      return { row: after[0], created: false };
    }
    throw err;
  }
  // 插入成功后不再整行回读:大 content(tool_result 全文)会经 DB worker 的
  // postMessage 再送回主进程一次。insertRow 就是刚写入的行(新行 rewind_at 恒
  // NULL);必须过 messageToCamel 走与回读完全相同的解析路径(JSON.parse 失败
  // 回退裸串、assistant 引文剥离),否则返回值/广播行的类型语义会漂移。幂等命中
  // 与 UNIQUE / guarded 回退路径仍保留各自的回读(上方),不受影响。
  const row: MessageRow = {
    id: insertRow.id,
    clientId: insertRow.clientId,
    sessionId: insertRow.sessionId,
    role: insertRow.role,
    content: insertRow.content,
    toolUseId: insertRow.toolUseId ?? null,
    agentMeta: insertRow.agentMeta ?? null,
    agentKind: insertRow.agentKind ?? null,
    createdAt: insertRow.createdAt,
    rewindAt: null,
  };
  return { row, created: true };
}
