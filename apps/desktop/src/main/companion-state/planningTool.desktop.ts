import { app, dialog } from 'electron';
import { randomUUID } from 'node:crypto';
import { closeSync, linkSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { and, eq, isNull } from 'drizzle-orm';
import type { LiziMcpSessionContext } from '@cindy/mcps';
import type { Session } from '@cindy/maker-core';
import { getDeviceId } from '../authManager.js';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { companionHomes } from '../companion-cloud/homes.js';
import { getSelfDeviceId } from '../device-link/index.js';
import { getDbClient } from '../localDb/client/current.js';
import { botProfiles, botProfileVersions, botSessionLinks, sessions } from '../localDb/schema.js';
import { readCompanionCharacterName, readCompanionFirstChatDate, readCompanionRelationshipBaseline, readCompanionProfileTimezone, readCompanionLetterAddressee } from '../maker-ipc/companionCharacterName.js';
import { hasNativeMemoryBinding } from '../maker-ipc/nativeMemoryTurn.js';
import { withBotProfileLocks } from '../maker-ipc/botProfileLock.js';
import { localCompanionBindingId } from '../maker-ipc/companionStateAssembly.js';
import { COMPANION_FOLLOW_UP_CLIENT_PREFIX } from '../../shared/companionFollowUpMessage.js';
import { createLogger } from '../logger.js';
import { createDesktopCompanionAdapters } from './desktop.js';
import { captureCompanionOwnerTurn } from './nativeTurns.js';
import { broadcastLocalPlanningReceipt } from '../localDb/ipc/messages.js';
import { capturePlanningReceiptOwner, noteLivePlanningReceipt } from './planningReceiptAccess.desktop.js';
import { appendCompletionNote, bucketStatistics, filterPlanningList, type BucketCategory, type PlanningListStatus, type WishUrgency } from './planningListFilter.js';
import { localClock } from './planning.js';
import { prepareLetterBrief, letterIndex, type LetterOccasion } from './letterBrief.js';
import { readPrivateAffectEvents } from './affectAnalysis.js';
import { projectCompanionAffect, recentAffect, companionAffectTimelinePage, companionAffectTopicDirectory, affectTopic, affectTrend, companionConversationRecap, recentCompanionThread, summarizeCompanionAffect, earliestRetainedDeepEmotion, parseCompanionRelationshipBaseline, companionRelationshipSummary } from './affectTimeline.js';
import { parsePlanningPatch, expandPlanningPatch, parsePlanningByName, resolvePlanningByName } from './planningPatch.js';
import { companionMemoryMilestoneProgress, companionOutreachMilestoneProgress, declaredRelationshipAge, describeCompanionConversationGap, elapsedCalendarDays, nextCompanionMilestone, upcomingPersonalDates } from './originalOutreach.js';
import { createPlanningReceiptStore, createPrivatePlanning, findDuplicatePlanningItem, parsePrivatePlanningCommand, readPrivatePlanningSnapshot } from './privatePlanning.js';

const log = createLogger('companion-planning');
const autonomousClientIdPattern = COMPANION_FOLLOW_UP_CLIENT_PREFIX + 'auto-' + '[0-9a-f]'.repeat(64);

// A history link alone does not prove a session was ever a canonical chat.
const previousCanonicalSession = `
  s.id <> ?
  AND s.source = 'bot' AND s.status = 'archived'
  AND s.remote_host_id IS NULL AND s.agent_device_id IS NULL
  AND EXISTS (
    SELECT 1 FROM bot_session_links l
    WHERE l.session_id = s.id AND l.bot_id = ? AND l.role = 'history'
  )
  AND EXISTS (
    SELECT 1 FROM bot_lifecycle_events e
    WHERE e.session_id = s.id AND e.bot_id = ?
      AND e.event_type IN ('canonical-created', 'canonical-recovered')
  )`;

function writeLetterExport(destination: string, title: string, content: string): void {
  const staging = path.join(path.dirname(destination), `.companion-letter-${randomUUID()}.tmp`);
  let staged = false;
  try {
    const file = openSync(staging, 'wx', 0o600);
    staged = true;
    try {
      writeFileSync(file, `# ${title.replace(/[\r\n]+/g, ' ')}\n\n${content}\n`, 'utf8');
    } finally {
      closeSync(file);
    }
    // Publish complete bytes without replacing any file, even after a save-panel race.
    linkSync(staging, destination);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    throw Error(code === 'EEXIST' ? 'COMPANION_LETTER_EXPORT_EXISTS' : 'COMPANION_LETTER_EXPORT_FAILED');
  } finally {
    if (staged) {
      try { unlinkSync(staging); }
      catch { log.warn('Could not remove a private letter export staging file'); }
    }
  }
}

async function readCanonicalPlanningBot(db: ReturnType<typeof getDbClient>, sessionId: string) {
  const [row] = await db.drizzle.select({ botId: botProfiles.id }).from(botProfiles)
    .innerJoin(botSessionLinks, eq(botSessionLinks.botId, botProfiles.id))
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(eq(botProfiles.canonicalSessionId, sessionId), eq(botSessionLinks.sessionId, sessionId),
      eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt), eq(botProfiles.status, 'active'),
      isNull(botProfiles.hiddenAt), eq(sessions.source, 'bot'), eq(sessions.status, 'active'))).limit(1);
  return row?.botId;
}

async function readPlanningProfile(db: ReturnType<typeof getDbClient>, botId: string, sessionId: string) {
  const [profile] = await db.drizzle.select({
    displayName: botProfiles.displayName,
    identitySource: botProfileVersions.identitySource,
    capabilitiesJson: botProfileVersions.capabilitiesJson,
  }).from(botSessionLinks)
    .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .innerJoin(botProfileVersions, and(eq(botProfileVersions.botId, botSessionLinks.botId),
      eq(botProfileVersions.version, botSessionLinks.profileVersion)))
    .where(and(eq(botSessionLinks.botId, botId), eq(botSessionLinks.sessionId, sessionId),
      eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt))).limit(1);
  return profile;
}

function readPlanningUserContext(profile: Awaited<ReturnType<typeof readPlanningProfile>>) {
  if (!profile) return '';
  try {
    const config = JSON.parse(profile.capabilitiesJson);
    return typeof config?.userContextSource === 'string' ? config.userContextSource : '';
  } catch { return ''; }
}

function readLetterNames(profile: Awaited<ReturnType<typeof readPlanningProfile>>) {
  if (!profile) return {};
  const senderName = readCompanionCharacterName(profile.identitySource) ?? profile.displayName.trim();
  const recipientName = readCompanionLetterAddressee(readPlanningUserContext(profile));
  return { ...(senderName ? { senderName } : {}), ...(recipientName ? { recipientName } : {}) };
}

function companionCalendarDay(now: number, requested: string | undefined, soul: string) {
  if (requested !== undefined) {
    try {
      return { timezone: requested, today: localClock(now, requested).day, timezoneSource: 'requested' };
    } catch { throw Error('COMPANION_PLANNING_INVALID_INPUT'); }
  }
  const character = readCompanionProfileTimezone(soul);
  if (character) {
    try {
      return { timezone: character, today: localClock(now, character).day, timezoneSource: 'character' };
    } catch { /* An invalid stored time zone does not prevent calendar queries. */ }
  }
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return { timezone, today: localClock(now, timezone).day, timezoneSource: 'system' };
}

function readDeclaredLocalClock(now: number, profile: string) {
  const timezone = readCompanionProfileTimezone(profile);
  if (!timezone) return null;
  try {
    const { day: date, minute } = localClock(now, timezone);
    const weekday = new Intl.DateTimeFormat('en', { weekday: 'long', timeZone: 'UTC' })
      .format(new Date(`${date}T12:00:00Z`));
    const time = `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
    return { timezone, date, time, weekday };
  } catch { return null; }
}

export async function isDesktopPlanningToolAvailable(context: LiziMcpSessionContext): Promise<boolean> {
  if (!context.sessionId || isAppSessionBoundaryPending() || !getActiveAppSession().dataOwnerId) return false;
  const epoch = activeOwnerScopeKey();
  const db = getDbClient();
  const bot = await readCanonicalPlanningBot(db, context.sessionId);
  return !!bot && !isAppSessionBoundaryPending() && activeOwnerScopeKey() === epoch && db === getDbClient();
}

/** A private record tool uses the native confirmation card and the existing
 * successful product-terminal proof. No model/tool input supplies caller scope. */
export function createDesktopPlanningTool(deps: {
  getSession(sessionId: string): Session | undefined;
  isOwnerInput(sessionId: string): boolean;
  confirm(sessionId: string, tool: string, input: unknown): Promise<boolean>;
}) {
  return async (context: LiziMcpSessionContext, input: {
    action: 'history_open' | 'history_recall' | 'local_clocks' | 'life_today' | 'life_now' | 'photo_open' | 'photo_recap' | 'list' | 'stats' | 'upcoming' | 'elapsed' | 'milestone_next' | 'relationship_age' | 'memory_milestone' | 'outreach_milestone' | 'relationship_summary' | 'letter_prepare' | 'letter_get' | 'letter_export' | 'affect_recent' | 'conversation_recap' | 'conversation_gap' | 'open_thread' | 'affect_summary' | 'deep_emotion_milestone' | 'affect_topic' | 'affect_topics' | 'affect_trend' | 'affect_timeline' | 'bucket_overview' | 'capture' | 'fulfill_wish' | 'forget_date' | 'complete_bucket' | 'drop_bucket' | 'write'; kind?: 'wish' | 'date' | 'bucket' | 'letter'; offset?: number; category?: BucketCategory; status?: PlanningListStatus; urgency?: WishUrgency; days?: number; timezone?: string; date_id?: string; letter_id?: string; occasion?: LetterOccasion; topic?: string;
    timeline_query?: string;
    date_from?: string;
    date_to?: string;
    history_query?: string;
    history_message_id?: string;
    history_scope?: 'current' | 'previous';
    photo_message_id?: string;
    expected_revision?: number; command?: unknown;
  }, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const { sessionId, sessionInstanceId } = context;
    if (!sessionId || !sessionInstanceId || context.hostCaller || context.remoteHostId
      || !context.mcpCallerAttested || context.mcpCallerKind !== 'root') throw Error('COMPANION_PLANNING_PRIVATE_TURN_REQUIRED');
    const session = deps.getSession(sessionId);
    if (!session || session.instanceId !== sessionInstanceId || session.remoteHostId || session.agentDeviceId
      || !['codex', 'pi', 'claude-code'].includes(session.agentKind)) throw Error('COMPANION_PLANNING_PRIVATE_TURN_REQUIRED');
    const generation = session.getTurnControlSnapshot().turnGeneration;
    const ownerTurn = generation === null ? undefined : captureCompanionOwnerTurn(session, generation);
    const ownerId = getActiveAppSession().dataOwnerId;
    if (!ownerId || !ownerTurn || !deps.isOwnerInput(sessionId) || isAppSessionBoundaryPending())
      throw Error('COMPANION_PLANNING_PRIVATE_TURN_REQUIRED');

    const ownerEpoch = activeOwnerScopeKey();
    const root = ownerScopedUserDataPath();
    const profile = app.getPath('userData');
    const db = getDbClient();
    const assertSession = () => {
      if (isAppSessionBoundaryPending() || getActiveAppSession().dataOwnerId !== ownerId
        || activeOwnerScopeKey() !== ownerEpoch || root !== ownerScopedUserDataPath()
        || profile !== app.getPath('userData') || db !== getDbClient()
        || deps.getSession(sessionId) !== session || session.instanceId !== sessionInstanceId
        || session.getStatus() !== 'active') throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
    };
    const assertToolTurn = () => {
      signal?.throwIfAborted();
      assertSession(); ownerTurn.assertCurrent();
      if (!deps.isOwnerInput(sessionId) || session.getTurnControlSnapshot().turnGeneration !== generation)
        throw Error('COMPANION_PLANNING_PRIVATE_TURN_REQUIRED');
    };
    const readCanonical = async () => {
      const botId = await readCanonicalPlanningBot(db, sessionId);
      assertSession();
      return botId;
    };
    const botId = await readCanonical();
    assertToolTurn();
    if (!botId) throw Error('COMPANION_PLANNING_PRIVATE_TURN_REQUIRED');
    const binding = { ownerId, ownerEpoch, botId, sessionId, instanceId: sessionInstanceId,
      deviceId: localCompanionBindingId(profile, getDeviceId()) };
    const assertScope = () => {
      assertSession();
      const homes = companionHomes.snapshot();
      const home = homes.actors.find(actor => actor.externalId === botId)?.homeDeviceId;
      if (home && home !== getSelfDeviceId() || homes.demotedBotIds.includes(botId) || homes.enabled && !home)
        throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
    };
    assertScope();

    if (input.action !== 'affect_timeline' && (input.date_from !== undefined || input.date_to !== undefined || input.timeline_query !== undefined))
      throw Error('COMPANION_PLANNING_INVALID_INPUT');

    if (input.action === 'affect_timeline') {
      const { date_from: from, date_to: to } = input;
      if (typeof from !== 'string' || typeof to !== 'string' || Object.entries(input).some(([key, value]) =>
        value !== undefined && !['action', 'date_from', 'date_to', 'timezone', 'offset', 'timeline_query'].includes(key)))
        throw Error('COMPANION_PLANNING_INVALID_INPUT');
      return withBotProfileLocks([botId], async () => {
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        const profile = input.timezone === undefined ? await readPlanningProfile(db, botId, sessionId) : undefined;
        assertToolTurn(); assertScope();
        const now = Date.now();
        const { timezone } = companionCalendarDay(now, input.timezone, profile?.identitySource ?? '');
        const events = await readPrivateAffectEvents(root, binding, assertScope);
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        assertToolTurn(); assertScope();
        return { ...companionAffectTimelinePage(projectCompanionAffect(binding, events, now).timeline,
          now, timezone, from, to, input.offset, input.timeline_query), interpretation: '仅包含现存分析摘要，不是聊天原文。' };
      });
    }

    if (input.action === 'local_clocks') {
      if (Object.entries(input).some(([key, value]) => value !== undefined && key !== 'action'))
        throw Error('COMPANION_PLANNING_INVALID_INPUT');
      return withBotProfileLocks([botId], async () => {
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        const profile = await readPlanningProfile(db, botId, sessionId);
        assertToolTurn(); assertScope();
        const now = Date.now();
        const character = readDeclaredLocalClock(now, profile?.identitySource ?? '');
        const owner = readDeclaredLocalClock(now, readPlanningUserContext(profile));
        // Compare wall-clock readings for the same instant, including date changes.
        const wall = (reading: NonNullable<typeof owner>) => Date.parse(`${reading.date}T${reading.time}:00Z`);
        return { sampledAt: new Date(now).toISOString(), character, owner,
          ownerOffsetFromCharacterMinutes: character && owner ? (wall(owner) - wall(character)) / 60_000 : null };
      });
    }

    if (input.action === 'conversation_gap') {
      if (Object.entries(input).some(([key, value]) => value !== undefined && key !== 'action'))
        throw Error('COMPANION_PLANNING_INVALID_INPUT');
      return withBotProfileLocks([botId], async () => {
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        // Compare against the exact current user message, rather than the wall
        // clock or the latest row, which can include this message or an assistant.
        const row = await db.queryOne<{ currentAt: number; previousAt: number }>(`
          SELECT anchor.created_at AS currentAt, previous.created_at AS previousAt
          FROM messages AS anchor
          JOIN sessions s ON s.id = anchor.session_id
          JOIN messages AS previous ON previous.session_id = s.id
          WHERE anchor.session_id = ? AND anchor.client_id = ? AND anchor.role = 'user'
            AND anchor.rewind_at IS NULL AND anchor.created_at > coalesce(s.cleared_at, -1)
            AND previous.role = 'user' AND previous.rewind_at IS NULL
            AND previous.created_at > coalesce(s.cleared_at, -1)
            AND (previous.created_at < anchor.created_at OR
              (previous.created_at = anchor.created_at AND previous.rowid < anchor.rowid))
            AND CASE WHEN previous.agent_meta IS NULL THEN 1
              WHEN json_valid(previous.agent_meta) THEN
                json_type(previous.agent_meta, '$.autoResume') IS NOT 'true'
                AND coalesce(json_extract(previous.agent_meta, '$.origin.kind'), 'user') IN ('user', 'desktop')
                AND coalesce(json_extract(previous.agent_meta, '$.origin.surface'), '') <> 'im'
              ELSE 0 END
          ORDER BY previous.created_at DESC, previous.rowid DESC
          LIMIT 1
        `, [sessionId, ownerTurn.userMessageId]);
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        assertToolTurn(); assertScope();
        if (!row || !Number.isSafeInteger(row.currentAt) || !Number.isSafeInteger(row.previousAt)
          || row.previousAt < 0 || row.currentAt < row.previousAt) return { status: 'unavailable' };
        return { status: 'available', ...describeCompanionConversationGap(row.currentAt - row.previousAt) };
      });
    }

    if (input.action === 'history_recall' || input.action === 'history_open') {
      const open = input.action === 'history_open';
      const query = input.history_query?.trim() ?? '';
      const messageId = input.history_message_id ?? '';
      const scope = input.history_scope ?? 'current';
      const selector = open ? 'history_message_id' : 'history_query';
      const validSelector = open ? /^[A-Za-z0-9_-]{1,128}$/.test(messageId)
        : query.length > 0 && query.length <= 100;
      if (!validSelector || (scope !== 'current' && scope !== 'previous') ||
        Object.entries(input).some(([key, value]) =>
          value !== undefined && key !== 'action' && key !== selector && key !== 'history_scope'))
        throw Error('COMPANION_PLANNING_INVALID_INPUT');

      return withBotProfileLocks([botId], async () => {
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        const sessionFilter = scope === 'previous' ? previousCanonicalSession : 's.id = ?';
        const sessionArgs = scope === 'previous' ? [sessionId, botId, botId] : [sessionId];
        const visibleMessages = `
          (${sessionFilter}) AND m.role IN ('user', 'assistant')
          AND m.rewind_at IS NULL AND m.created_at > coalesce(s.cleared_at, -1)
          AND (s.id <> ? OR m.client_id <> ?)`;
        const visibleArgs = [...sessionArgs, sessionId, ownerTurn.userMessageId];

        if (open) {
          const { buildHistorySessionDeepLink } = await import('../deepLink.js');
          assertToolTurn(); assertScope();
          const row = await db.queryOne<{
            sessionId: string; role: 'user' | 'assistant'; createdAt: number; text: string | null;
          }>(`
            SELECT s.id AS sessionId, m.role, m.created_at AS createdAt,
              substr(CASE WHEN json_valid(m.content) THEN
                CASE WHEN json_type(m.content) = 'text' THEN json_extract(m.content, '$')
                     WHEN json_type(m.content, '$.text') = 'text' THEN json_extract(m.content, '$.text')
                END
              ELSE m.content END, 1, 4001) AS text
            FROM messages m JOIN sessions s ON s.id = m.session_id
            WHERE m.id = ? AND ${visibleMessages}
              AND EXISTS (
                SELECT 1 FROM messages_fts_rows r
                JOIN messages_fts f ON f.rowid = r.fts_rowid
                WHERE r.message_id = m.id AND f.message_id = m.id
              )
          `, [messageId, ...visibleArgs]);
          if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
          assertToolTurn(); assertScope();
          if (!row || row.text === null) return { status: 'unavailable' };
          const text = Array.from(row.text);
          return {
            status: 'available', messageId, role: row.role, createdAt: row.createdAt,
            text: text.slice(0, 4000).join(''), truncated: text.length > 4000,
            sessionUrl: buildHistorySessionDeepLink(row.sessionId, getDeviceId()),
          };
        }

        const { buildMessagesFtsMatch, extractMessagesFtsTokens } = await import('../localDb/chatHistorySearch.pure.js');
        const { buildSnippetFromContent, SNIPPET_SOURCE_MAX_CHARS } = await import('../localDb/cjkSeg.js');
        const match = buildMessagesFtsMatch(query, 'AND');
        assertToolTurn(); assertScope();
        if (!match) throw Error('COMPANION_PLANNING_INVALID_INPUT');
        const rows = await db.query<{
          messageId: string; sessionId: string; role: 'user' | 'assistant'; createdAt: number; content: string;
        }>(`
          SELECT m.id AS messageId, s.id AS sessionId, m.role, m.created_at AS createdAt,
            substr(m.content, 1, ?) AS content
          FROM messages_fts
          JOIN messages m ON m.id = messages_fts.message_id
          JOIN sessions s ON s.id = m.session_id
          WHERE messages_fts MATCH ?
            AND ${visibleMessages}
          ORDER BY bm25(messages_fts), m.created_at DESC, m.id DESC
          LIMIT 5
        `, [SNIPPET_SOURCE_MAX_CHARS, match, ...visibleArgs]);
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        assertToolTurn(); assertScope();
        const tokens = extractMessagesFtsTokens(query);
        return { scope, items: rows.map(({ content, ...row }) => ({ ...row, excerpt: buildSnippetFromContent(content, tokens) })) };
      });
    }

    if (input.history_query !== undefined || input.history_message_id !== undefined || input.history_scope !== undefined) throw Error('COMPANION_PLANNING_INVALID_INPUT');

    if (input.action === 'life_today' || input.action === 'life_now' || input.action === 'photo_recap' || input.action === 'photo_open') {
      const days = input.days ?? 30;
      const allowed = input.action === 'photo_recap' ? 'days'
        : input.action === 'photo_open' ? 'photo_message_id' : undefined;
      if (!Number.isSafeInteger(days) || days < 1 || days > 30 ||
        (input.action === 'photo_open' && !/^[A-Za-z0-9_-]{1,128}$/.test(input.photo_message_id ?? '')) ||
        Object.entries(input).some(([key, value]) => value !== undefined && key !== 'action' && key !== allowed))
        throw Error('COMPANION_PLANNING_INVALID_INPUT');
      return withBotProfileLocks([botId], async () => {
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        const { bindDesktopCompanionMedia } = await import('../companion-media/host.desktop.js');
        const createLifeScheduleReader = input.action === 'life_now'
          ? (await import('../maker-ipc/companionLifeSchedule.js')).createCompanionLifeScheduleReader
          : undefined;
        const media = bindDesktopCompanionMedia({
          botId, sessionId, createLifeScheduleReader, hasAssetGrant: () => false,
          isCurrent() { assertToolTurn(); assertScope(); return true; },
        });
        if (!media) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        if (input.action === 'life_today' || input.action === 'life_now') {
          const plan = input.action === 'life_today' ? await media.readLifeDay(signal)
            : (await media.readLifeState(signal))?.plan;
          if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
          assertToolTurn(); assertScope();
          return { kind: 'fictional', plan: plan ?? null };
        }
        if (input.action === 'photo_open' && input.photo_message_id) {
          const image = await media.reopenAlbumPhoto(input.photo_message_id, signal);
          if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
          assertToolTurn(); assertScope();
          return image ? { status: 'available', markdown: image } : { status: 'unavailable' };
        }
        const photos = await media.readAlbum({ limit: 30, visibleSince: Date.now() - days * 86_400_000 });
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        assertToolTurn(); assertScope();
        return {
          days,
          items: photos.slice(0, 5).map(({ messageId, kind, committedAt, caption }) =>
            ({ messageId, kind, committedAt, caption })),
        };
      });
    }

    if (input.photo_message_id !== undefined) throw Error('COMPANION_PLANNING_INVALID_INPUT');
    if (input.topic !== undefined && input.action !== 'affect_topic') throw Error('COMPANION_PLANNING_INVALID_INPUT');

    const capture = input.action === 'capture';
    const statusChange = input.action === 'fulfill_wish'
      ? { kind: 'wish', status: 'fulfilled', already: 'already_fulfilled' } as const
      : input.action === 'complete_bucket'
        ? { kind: 'bucket', status: 'done', already: 'already_done' } as const
        : input.action === 'drop_bucket'
          ? { kind: 'bucket', status: 'dropped', already: 'already_dropped' } as const
          : undefined;
    const forgetDate = input.action === 'forget_date';
    const conversationalWrite = capture || statusChange !== undefined || forgetDate;
    const named = (input.action === 'write' || statusChange || forgetDate) && typeof input.command === 'object' && input.command !== null
      && 'action' in input.command && input.command.action === 'by_name' ? parsePlanningByName(input.command) : undefined;
    if (named && input.kind !== undefined) throw Error('COMPANION_PLANNING_INVALID_INPUT');
    const patch = input.action === 'write' && typeof input.command === 'object' && input.command !== null
      && 'action' in input.command && input.command.action === 'patch' ? parsePlanningPatch(input.command) : undefined;
    const command = (input.action === 'write' || conversationalWrite) && !patch && !named
      ? parsePrivatePlanningCommand(input.command)
      : undefined;
    const capturedItem = capture && command?.action === 'put' && command.id === undefined
      && command.item.kind !== 'letter' ? command.item : undefined;
    if (conversationalWrite && Object.entries(input).some(([key, value]) =>
      value !== undefined && key !== 'action' && key !== 'command')) throw Error('COMPANION_PLANNING_INVALID_INPUT');
    if (capture && !capturedItem) throw Error('COMPANION_PLANNING_INVALID_INPUT');
    if (statusChange && !(named
      ? named.operation === 'status' && named.kind === statusChange.kind && named.status === statusChange.status
      : command?.action === 'status' && command.status === statusChange.status
        && (statusChange.status === 'done' || command.note === undefined))) {
      throw Error('COMPANION_PLANNING_INVALID_INPUT');
    }
    if (forgetDate && !(named
      ? named.operation === 'delete' && named.kind === 'date'
      : command?.action === 'delete')) throw Error('COMPANION_PLANNING_INVALID_INPUT');
    if ((patch && (patch.item.kind === 'letter') !== (input.kind === 'letter'))
      || (command?.action === 'put' && (command.item.kind === 'letter') !== (input.kind === 'letter'))
      || (command?.action === 'status' && input.kind === 'letter')) throw Error('COMPANION_PLANNING_INVALID_INPUT');
    const namespace = input.kind === 'letter' ? 'letters' : 'planning';
    const adapters = createDesktopCompanionAdapters(binding, { assertCurrent: assertScope });
    let approved: string | undefined;
    const store = createPrivatePlanning({
      ownerRoot: root, namespace, binding, assertCurrent: assertScope,
      assertOwnerCommand() { throw Error('COMPANION_PLANNING_PRIVATE_TURN_REQUIRED'); },
      assertStagedCommand(_proof, ordinal, revision, operation) {
        if (ordinal !== 0 || approved === undefined || approved !== JSON.stringify([revision, operation]))
          throw Error('COMPANION_PLANNING_APPROVAL_REQUIRED');
      },
      verifyCompletedTurn: turn => adapters.verify(turn, turn),
    });

    // Recheck the lane under the existing bot lock. Holding this lock is
    // synchronous wrt profile mutations but never spans a user interaction.
    // Match the original shared-list flow: pending entries and whole-list counts
    // come from the same owner-scoped snapshot, so progress cannot drift between calls.
    if (input.action === 'bucket_overview') {
      if ((input.kind !== undefined && input.kind !== 'bucket') || input.command !== undefined
        || input.expected_revision !== undefined || input.status !== undefined || input.urgency !== undefined
        || input.days !== undefined || input.timezone !== undefined || input.date_id !== undefined
        || input.letter_id !== undefined || input.occasion !== undefined) throw Error('COMPANION_PLANNING_INVALID_INPUT');
      return withBotProfileLocks([botId], async () => {
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        const result = await store.read();
        assertToolTurn(); assertScope();
        const items = filterPlanningList(result.items, { kind: 'bucket', status: 'pending', category: input.category });
        const offset = input.offset ?? 0;
        return { revision: result.revision, ...bucketStatistics(result.items),
          items: items.slice(offset, offset + 5).map(({ sourceId: _source, ...item }) => item),
          next_offset: offset + 5 < items.length ? offset + 5 : null };
      });
    }
    if (input.action === 'affect_trend') {
      if (input.kind !== undefined || input.command !== undefined || input.expected_revision !== undefined
        || input.offset !== undefined || input.days !== undefined || input.category !== undefined || input.status !== undefined
        || input.urgency !== undefined || input.date_id !== undefined || input.letter_id !== undefined || input.occasion !== undefined)
        throw Error('COMPANION_PLANNING_INVALID_INPUT');
      return withBotProfileLocks([botId], async () => {
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        const now = Date.now();
        const timezone = input.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
        try { localClock(now, timezone); } catch { throw Error('COMPANION_PLANNING_INVALID_INPUT'); }
        const events = await readPrivateAffectEvents(root, binding, assertScope);
        assertToolTurn(); assertScope();
        return { timezone, days: affectTrend(projectCompanionAffect(binding, events, now).timeline, now, timezone),
          interpretation: '情绪标签是分析结果，不是确定事实；无记录不代表中性。' };
      });
    }
    if (input.action === 'affect_topics') {
      if (Object.entries(input).some(([key, value]) => value !== undefined && key !== 'action' && key !== 'offset'))
        throw Error('COMPANION_PLANNING_INVALID_INPUT');
      return withBotProfileLocks([botId], async () => {
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        const now = Date.now();
        const events = await readPrivateAffectEvents(root, binding, assertScope);
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        assertToolTurn(); assertScope();
        const timeline = projectCompanionAffect(binding, events, now).timeline;
        return { ...companionAffectTopicDirectory(timeline, input.offset),
          interpretation: '仅统计当前伙伴仍保留的分析记录，次数不代表完整聊天历史。' };
      });
    }
    if (input.action === 'affect_topic') {
      if (typeof input.topic !== 'string' || !input.topic.trim() || [...input.topic.trim()].length > 50
        || input.kind !== undefined || input.command !== undefined || input.expected_revision !== undefined
        || input.offset !== undefined || input.days !== undefined || input.category !== undefined || input.status !== undefined
        || input.urgency !== undefined || input.timezone !== undefined || input.date_id !== undefined
        || input.letter_id !== undefined || input.occasion !== undefined) throw Error('COMPANION_PLANNING_INVALID_INPUT');
      return withBotProfileLocks([botId], async () => {
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        const now = Date.now();
        const events = await readPrivateAffectEvents(root, binding, assertScope);
        assertToolTurn(); assertScope();
        return { topic: input.topic!.trim(), ...affectTopic(projectCompanionAffect(binding, events, now).timeline, input.topic!),
          interpretation: '情绪标签是分析结果，不是确定事实。' };
      });
    }
    if (input.action === 'open_thread' || input.action === 'affect_summary' || input.action === 'deep_emotion_milestone') {
      if (Object.entries(input).some(([key, value]) => value !== undefined && key !== 'action'))
        throw Error('COMPANION_PLANNING_INVALID_INPUT');
      return withBotProfileLocks([botId], async () => {
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        const now = Date.now();
        const events = await readPrivateAffectEvents(root, binding, assertScope);
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        assertToolTurn(); assertScope();
        const timeline = projectCompanionAffect(binding, events, now).timeline;
        if (input.action === 'affect_summary') return { ...summarizeCompanionAffect(timeline, now),
          interpretation: '仅基于过去七天已有的分析记录，不能据此判断目前的心情。' };
        if (input.action === 'deep_emotion_milestone') return { ...earliestRetainedDeepEmotion(timeline),
          interpretation: '仅是保留分析记录中最早的高强度负向信号，不能证明第一次发生或描述当下心情。' };
        return recentCompanionThread(timeline, now);
      });
    }
    if (input.action === 'affect_recent' || input.action === 'conversation_recap') {
      const recap = input.action === 'conversation_recap';
      if (recap && Object.entries(input).some(([key, value]) =>
        value !== undefined && key !== 'action' && key !== 'days')) throw Error('COMPANION_PLANNING_INVALID_INPUT');
      if (input.kind !== undefined || input.command !== undefined || input.expected_revision !== undefined
        || input.category !== undefined || input.status !== undefined || input.urgency !== undefined
        || input.timezone !== undefined || input.date_id !== undefined || input.letter_id !== undefined || input.occasion !== undefined
        || (input.days !== undefined && (!Number.isSafeInteger(input.days) || input.days < 1 || input.days > 90)))
        throw Error('COMPANION_PLANNING_INVALID_INPUT');
      return withBotProfileLocks([botId], async () => {
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        const now = Date.now();
        const events = await readPrivateAffectEvents(root, binding, assertScope);
        assertToolTurn(); assertScope();
        const timeline = projectCompanionAffect(binding, events, now).timeline;
        if (recap) return { ...companionConversationRecap(timeline, now, input.days),
          interpretation: '基于本伙伴已有的分析记录；摘要不是对话原文，空结果不代表没有聊过。' };
        const items = recentAffect(timeline, now, input.days ?? 7);
        const offset = input.offset ?? 0;
        return { days: input.days ?? 7, items: items.slice(offset, offset + 5),
          next_offset: offset + 5 < items.length ? offset + 5 : null, interpretation: '情绪标签是分析结果，不是确定事实。' };
      });
    }
    if (input.action === 'letter_get' || input.action === 'letter_export') {
      if (input.kind !== 'letter' || !input.letter_id || !/^[a-f0-9]{64}$/.test(input.letter_id)
        || Object.entries(input).some(([key, value]) => value !== undefined &&
          key !== 'action' && key !== 'kind' && key !== 'letter_id'))
        throw Error('COMPANION_PLANNING_INVALID_INPUT');
      const readLetter = async () => {
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        const result = await store.read();
        assertToolTurn(); assertScope();
        const item = result.items.find(entry => entry.id === input.letter_id && entry.kind === 'letter');
        if (!item || item.kind !== 'letter') throw Error('COMPANION_PLANNING_ITEM_MISSING');
        return { revision: result.revision, item };
      };
      const { revision, item } = await withBotProfileLocks([botId], readLetter);
      if (input.action === 'letter_get') {
        const { sourceId: _source, ...letter } = item;
        return { revision, letter };
      }

      assertToolTurn(); assertScope();
      const picked = await dialog.showSaveDialog({
        defaultPath: 'companion-letter.md',
        filters: [{ name: 'Markdown', extensions: ['md'] }],
      });
      assertToolTurn(); assertScope();
      if (picked.canceled || !picked.filePath) return { status: 'cancelled' };
      const extension = path.extname(picked.filePath);
      if (extension && extension.toLowerCase() !== '.md') throw Error('COMPANION_LETTER_EXPORT_FORMAT');
      const destination = extension ? picked.filePath : picked.filePath + '.md';
      return withBotProfileLocks([botId], async () => {
        const current = await readLetter();
        if (current.revision !== revision) throw Error('COMPANION_CAS_CONFLICT');
        assertToolTurn(); assertScope();
        writeLetterExport(destination, current.item.text, current.item.content);
        return { status: 'saved', filename: path.basename(destination) };
      });
    }
    if (input.action === 'letter_prepare') {
      if (input.letter_id !== undefined || (input.kind !== undefined && input.kind !== 'letter') || !input.occasion
        || !['anniversary', 'reunion', 'comfort', 'celebrate', 'apology', 'freeform'].includes(input.occasion)
        || Object.entries(input).some(([key, value]) => value !== undefined
          && !['action', 'kind', 'occasion', 'date_id', 'timezone'].includes(key))
        || (input.date_id !== undefined && !/^[a-f0-9]{64}$/.test(input.date_id)))
        throw Error('COMPANION_PLANNING_INVALID_INPUT');
      return withBotProfileLocks([botId], async () => {
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        const now = Date.now();
        const profile = await readPlanningProfile(db, botId, sessionId);
        assertToolTurn(); assertScope();
        const calendar = companionCalendarDay(now, input.timezone, profile?.identitySource ?? '');
        const events = await readPrivateAffectEvents(root, binding, assertScope);
        assertToolTurn(); assertScope();
        let elapsedDays: number | undefined;
        if (input.date_id) {
          const snapshot = await readPrivatePlanningSnapshot(root, binding, assertScope);
          assertToolTurn(); assertScope();
          const date = snapshot.items.find(item => item.id === input.date_id && item.kind === 'date');
          if (!date || date.kind !== 'date') throw Error('COMPANION_PLANNING_ITEM_MISSING');
          elapsedDays = elapsedCalendarDays(date.date, calendar.today).days;
        }
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        assertToolTurn(); assertScope();
        return { ...calendar, ...prepareLetterBrief(input.occasion!, calendar.today, now,
          projectCompanionAffect(binding, events, now).timeline,
          { elapsedDays, firstChatDate: readCompanionFirstChatDate(readPlanningUserContext(profile)) },
          readLetterNames(profile)) };
      });
    }
    if (input.action === 'relationship_summary') {
      if (Object.entries(input).some(([key, value]) => value !== undefined && key !== 'action'))
        throw Error('COMPANION_PLANNING_INVALID_INPUT');
      return withBotProfileLocks([botId], async () => {
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        const profile = await readPlanningProfile(db, botId, sessionId);
        assertToolTurn(); assertScope();
        const now = Date.now();
        const baseline = parseCompanionRelationshipBaseline(
          readCompanionRelationshipBaseline(readPlanningUserContext(profile)), now);
        if (!baseline) return { status: 'unavailable' };
        const events = await readPrivateAffectEvents(root, binding, assertScope);
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        assertToolTurn(); assertScope();
        const { stage: _stage, ...summary } = companionRelationshipSummary(binding, events, now, baseline);
        return { ...summary,
          interpretation: '分数来自主人声明的基线和截止后仍保留的分析，仅作回顾，不能据此判断关系或当前感受。' };
      });
    }
    if (input.action === 'outreach_milestone') {
      if (Object.entries(input).some(([key, value]) => value !== undefined && key !== 'action'))
        throw Error('COMPANION_PLANNING_INVALID_INPUT');
      return withBotProfileLocks([botId], async () => {
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        assertToolTurn(); assertScope();
        // Claims and quota receipts may outlive the messages the owner can still see.
        const row = await db.queryOne<{ count: number; lastDeliveredAt: number | null }>(`
          SELECT count(DISTINCT m.client_id) AS count, max(m.created_at) AS lastDeliveredAt
          FROM messages m JOIN sessions s ON s.id = m.session_id
          WHERE (s.id = ? OR (${previousCanonicalSession}))
            AND m.role = 'assistant' AND m.client_id GLOB ?
            AND m.rewind_at IS NULL AND m.created_at > coalesce(s.cleared_at, -1)
            AND CASE WHEN json_valid(m.agent_meta)
              THEN json_extract(m.agent_meta, '$.origin.kind') = 'scheduler' ELSE 0 END
        `, [sessionId, sessionId, botId, botId, autonomousClientIdPattern]);
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        assertToolTurn(); assertScope();
        if (!row || !Number.isSafeInteger(row.count) || row.count < 0 ||
          (row.count === 0 ? row.lastDeliveredAt !== null
            : row.lastDeliveredAt === null || !Number.isFinite(new Date(row.lastDeliveredAt).getTime())))
          return { status: 'unavailable' };
        return { status: 'available', basis: 'retained_autonomous_publications',
          ...companionOutreachMilestoneProgress(row.count, row.lastDeliveredAt) };
      });
    }
    if (input.action === 'memory_milestone') {
      if (Object.entries(input).some(([key, value]) => value !== undefined && key !== 'action'))
        throw Error('COMPANION_PLANNING_INVALID_INPUT');
      return withBotProfileLocks([botId], async () => {
        const { getBotMemoryAccess } = await import('../localDb/ipc/bots.js');
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        assertToolTurn(); assertScope();
        if (!hasNativeMemoryBinding(sessionId)) return { status: 'unavailable' };
        const { store, owner } = await getBotMemoryAccess().resolveCompanion(botId);
        if (owner.canonicalSessionId !== sessionId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        assertToolTurn(); assertScope(); owner.assertCurrent();
        const records = await store.list();
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        assertToolTurn(); assertScope(); owner.assertCurrent();
        const count = records.filter(record => record.frontmatter.type === 'user').length;
        return { status: 'available', basis: 'retained_private_user_facts', ...companionMemoryMilestoneProgress(count) };
      });
    }
    if (input.action === 'relationship_age') {
      if (Object.entries(input).some(([key, value]) => value !== undefined && key !== 'action'))
        throw Error('COMPANION_PLANNING_INVALID_INPUT');
      return withBotProfileLocks([botId], async () => {
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        const profile = await readPlanningProfile(db, botId, sessionId);
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        assertToolTurn(); assertScope();
        const start = readCompanionFirstChatDate(readPlanningUserContext(profile));
        const calendar = companionCalendarDay(Date.now(), undefined, profile?.identitySource ?? '');
        const result = declaredRelationshipAge(start, calendar.today);
        return result.status === 'available' ? { ...calendar, ...result } : result;
      });
    }
    if (input.action === 'elapsed' || input.action === 'milestone_next') {
      if (input.letter_id !== undefined || input.occasion !== undefined || !input.date_id || !/^[a-f0-9]{64}$/.test(input.date_id)
        || (input.kind !== undefined && input.kind !== 'date') || input.command !== undefined
        || input.expected_revision !== undefined || input.offset !== undefined || input.category !== undefined
        || input.status !== undefined || input.urgency !== undefined || input.days !== undefined)
        throw Error('COMPANION_PLANNING_INVALID_INPUT');
      return withBotProfileLocks([botId], async () => {
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        const result = await store.read();
        assertToolTurn(); assertScope();
        const date = result.items.find(item => item.id === input.date_id && item.kind === 'date');
        if (!date || date.kind !== 'date') throw Error('COMPANION_PLANNING_ITEM_MISSING');
        const profile = input.timezone === undefined ? await readPlanningProfile(db, botId, sessionId) : undefined;
        assertToolTurn(); assertScope();
        const calendar = companionCalendarDay(Date.now(), input.timezone, profile?.identitySource ?? '');
        return { revision: result.revision, id: date.id, label: date.label, date: date.date, ...calendar,
          ...(input.action === 'milestone_next' ? nextCompanionMilestone(date.date, calendar.today)
            : elapsedCalendarDays(date.date, calendar.today)) };
      });
    }
    if (input.action === 'upcoming') {
      if (input.letter_id !== undefined || input.occasion !== undefined || input.date_id !== undefined || (input.kind !== undefined && input.kind !== 'date') || input.command !== undefined || input.expected_revision !== undefined || input.category !== undefined || input.status !== undefined || input.urgency !== undefined)
        throw Error('COMPANION_PLANNING_INVALID_INPUT');
      return withBotProfileLocks([botId], async () => {
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        const result = await store.read();
        assertToolTurn(); assertScope();
        const profile = input.timezone === undefined ? await readPlanningProfile(db, botId, sessionId) : undefined;
        assertToolTurn(); assertScope();
        const calendar = companionCalendarDay(Date.now(), input.timezone, profile?.identitySource ?? '');
        const occurrences = upcomingPersonalDates(result.items, calendar.today, input.days ?? 7);
        const offset = input.offset ?? 0;
        return { revision: result.revision, ...calendar, items: occurrences.slice(offset, offset + 5), next_offset: offset + 5 < occurrences.length ? offset + 5 : null };
      });
    }
    if (input.action === 'stats') {
      if (input.letter_id !== undefined || input.occasion !== undefined || input.date_id !== undefined || (input.kind !== undefined && input.kind !== 'bucket') || input.command !== undefined || input.expected_revision !== undefined || input.offset !== undefined || input.category !== undefined || input.status !== undefined || input.urgency !== undefined || input.days !== undefined || input.timezone !== undefined)
        throw Error('COMPANION_PLANNING_INVALID_INPUT');
      return withBotProfileLocks([botId], async () => {
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        const result = await store.read();
        assertToolTurn(); assertScope();
        return { revision: result.revision, ...bucketStatistics(result.items) };
      });
    }
    if (input.action === 'list') {
      if (input.letter_id !== undefined || input.occasion !== undefined || input.date_id !== undefined || input.command !== undefined || input.expected_revision !== undefined || input.days !== undefined || input.timezone !== undefined) throw Error('COMPANION_PLANNING_INVALID_INPUT');
      return withBotProfileLocks([botId], async () => {
        if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
        const result = await store.read();
        assertToolTurn(); assertScope();
        const filtered = filterPlanningList(result.items, input);
        const items = input.kind === 'letter' ? letterIndex(filtered) : filtered.map(({ sourceId: _source, ...item }) => item);
        const offset = input.offset ?? 0;
        return { revision: result.revision, items: items.slice(offset, offset + 5),
          next_offset: offset + 5 < items.length ? offset + 5 : null };
      });
    }

    if (input.letter_id !== undefined || input.occasion !== undefined || input.date_id !== undefined || (!command && !patch && !named) || (!conversationalWrite && input.expected_revision === undefined) || (input.kind !== undefined && input.kind !== 'letter') || input.offset !== undefined || input.category !== undefined || input.status !== undefined || input.urgency !== undefined || input.days !== undefined || input.timezone !== undefined)
      throw Error('COMPANION_PLANNING_INVALID_INPUT');
    ownerTurn.assertCanStage();
    const preview = await store.read();
    assertToolTurn(); assertScope();
    const expectedRevision = conversationalWrite ? preview.revision : input.expected_revision!;
    if (preview.revision !== expectedRevision) throw Error('COMPANION_CAS_CONFLICT');
    if (capturedItem) {
      // A conversational proposal can create a record. An existing record,
      // including a date with a different recurrence, needs an explicit edit.
      const duplicate = findDuplicatePlanningItem(preview.items, capturedItem);
      if (duplicate) return { status: 'already_recorded', id: duplicate.id, revision: preview.revision };
    }
    const namedResult = named ? resolvePlanningByName(named, preview.items) : undefined;
    const commandId = patch?.id ?? command?.id ?? namedResult?.item.id;
    const existing = commandId ? preview.items.find(item => item.id === commandId) : undefined;
    if (commandId && !existing) throw Error('COMPANION_PLANNING_ITEM_MISSING');
    if (forgetDate && existing?.kind !== 'date') throw Error('COMPANION_PLANNING_INVALID_INPUT');
    if (statusChange) {
      if (existing?.kind !== statusChange.kind) throw Error('COMPANION_PLANNING_INVALID_INPUT');
      if (existing.status === statusChange.status)
        return { status: statusChange.already, id: existing.id, revision: preview.revision };
      if (existing.status !== 'pending') throw Error('COMPANION_PLANNING_INVALID_INPUT');
    }
    const resolvedCommand = patch && existing ? expandPlanningPatch(patch, existing) : namedResult?.command ?? command;
    if (!resolvedCommand) throw Error('COMPANION_PLANNING_INVALID_INPUT');
    if (resolvedCommand.action === 'status' && resolvedCommand.note !== undefined) {
      if (existing?.kind !== 'bucket' || existing.status !== 'pending' || resolvedCommand.status !== 'done') throw Error('COMPANION_PLANNING_INVALID_INPUT');
      appendCompletionNote(existing.note, resolvedCommand.note);
    }
    const target = existing && (existing.kind === 'date'
      ? forgetDate ? `${existing.label}（${existing.date}，${existing.yearly ? '每年重复' : '仅此一次'}）` : existing.label
      : existing.text);
    // Host supplied target label makes correction/deletion meaningful even when the
    // model shows only an opaque item id. Do not approve or log provenance text.
    ownerTurn.assertCanStage();
    const allowed = await deps.confirm(sessionId, 'companion_planning', { command: resolvedCommand, target });
    assertToolTurn(); assertScope();
    if (!allowed) return { status: 'denied' };
    if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
    assertToolTurn(); assertScope();
    const receiptOwner = capturePlanningReceiptOwner();
    const receipts = createPlanningReceiptStore(root, binding, receiptOwner.current, namespace);
    const operationId = await receipts.issue({
      sessionId, instanceId: sessionInstanceId, generation: generation!, userMessageId: ownerTurn.userMessageId,
    }, () => { assertToolTurn(); assertScope(); ownerTurn.assertCanStage(); });
    const forgetPending = noteLivePlanningReceipt(operationId, assertScope);
    approved = JSON.stringify([expectedRevision, resolvedCommand]);
    try {
      ownerTurn.stage({
        binding, assertCurrent: assertScope,
        completed: turn => withBotProfileLocks([botId], async () => {
          if (await readCanonical() !== botId) throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
          await store.commitCompleted(turn, 0, expectedRevision, resolvedCommand, undefined, operationId);
        }),
        settled(result) {
          void (async () => {
            try {
              const clientId = result.status === 'saved'
                ? (await receipts.get(operationId))?.toolUseClientId
                : await receipts.settle(operationId, result.status === 'unconfirmed' ? 'unknown' : result.status);
              forgetPending();
              if (clientId) await broadcastLocalPlanningReceipt(receiptOwner, sessionId, clientId);
            } finally { forgetPending(); }
          })().catch(() => log.warn('Companion planning receipt will be reconciled on history read'));
        },
      });
    } catch (error) {
      forgetPending();
      await receipts.settle(operationId, 'not_saved');
      throw error;
    }
    return { status: 'staged', operationId, message: 'Confirmed by the owner. It is saved only after this turn finishes successfully. Do not report it as saved yet.' };
  };
}
