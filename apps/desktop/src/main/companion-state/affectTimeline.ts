import { z } from 'zod';
import { createHash } from 'node:crypto';
import { assertId, assertTime, type Scope } from './types.js';
import { localClock } from './planning.js';

const DAY = 86_400_000;

export interface AffectEventSource { sessionId: string; logicalTurnId: string; userMessageId: string; assistantMessageId: string }

export function companionAffectEventId(scope: Scope, source: AffectEventSource): string {
  const ids = [scope.ownerId, scope.botId, source.sessionId, source.logicalTurnId, source.userMessageId];
  ids.forEach(assertId);
  assertId(source.assistantMessageId);
  return createHash('sha256').update(JSON.stringify(['companion-affect-v1', ...ids])).digest('hex');
}

interface EventIdentity extends Scope {
  id: string;
  version: number;
  completedAt: number;
  source: AffectEventSource;
}
export interface CompanionAffectEvent extends EventIdentity {
  deleted?: false;
  sentiment: 'positive' | 'neutral' | 'negative';
  intensity: number;
  topic: string;
  summary: string;
  followUp: boolean;
}
export type AffectRevision = CompanionAffectEvent | (EventIdentity & { deleted: true });
export interface RelationshipDimensions {
  temperature: number;
  trust: number;
  intimacy: number;
  understanding: number;
}

const dimensions = { temperature: 1, trust: .7, intimacy: .8, understanding: .6 } as const;
const keys = Object.keys(dimensions) as Array<keyof RelationshipDimensions>;
function updateRelationship(values: RelationshipDimensions, event: CompanionAffectEvent) {
  for (const key of keys) {
    const value = values[key];
    const delta = event.sentiment === 'neutral' ? event.intensity * .5 * Math.sign(50 - value)
      : event.intensity * (event.sentiment === 'positive' ? 3 : -2) * dimensions[key];
    values[key] = Math.min(100, Math.max(0, value + delta));
  }
}

function sameSource(left: AffectRevision, right: AffectRevision) {
  const a = left.source, b = right.source;
  return left.completedAt === right.completedAt && a.sessionId === b.sessionId && a.logicalTurnId === b.logicalTurnId
    && a.userMessageId === b.userMessageId && a.assistantMessageId === b.assistantMessageId;
}
function sameRevision(left: AffectRevision, right: AffectRevision) {
  if (left.deleted || right.deleted) return left.deleted === right.deleted;
  return left.sentiment === right.sentiment && left.intensity === right.intensity && left.topic === right.topic
    && left.summary === right.summary && left.followUp === right.followUp;
}

/** Pure projection over trusted owner-private event revisions.
 * Baseline is explicit and represents history predating the supplied events. */
export function projectCompanionAffect(scope: Scope, input: readonly AffectRevision[], now: number,
  baseline?: Readonly<RelationshipDimensions>) {
  assertTime(now);
  const indexed = new Map<string, AffectRevision>();
  for (const event of input) {
    if (event.ownerId !== scope.ownerId || event.botId !== scope.botId) throw Error('COMPANION_AFFECT_SCOPE_MISMATCH');
    assertTime(event.completedAt);
    if (event.id !== companionAffectEventId(scope, event.source) || !Number.isSafeInteger(event.version) || event.version < 1 || (!event.deleted &&
      (!['positive', 'neutral', 'negative'].includes(event.sentiment) || !Number.isFinite(event.intensity)
        || event.intensity < 0 || event.intensity > 1 || event.topic.length > 50 || event.summary.length > 120)))
      throw Error('COMPANION_AFFECT_EVENT_INVALID');
    const prior = indexed.get(event.id);
    if (prior && (!sameSource(prior, event) || (prior.version === event.version && !sameRevision(prior, event))))
      throw Error('COMPANION_AFFECT_EVENT_CONFLICT');
    if (!prior || prior.version < event.version) indexed.set(event.id, event);
  }
  const events = [...indexed.values()].filter((event): event is CompanionAffectEvent => !event.deleted && event.completedAt <= now)
    .sort((a, b) => a.completedAt - b.completedAt || (a.id < b.id ? -1 : a.id === b.id ? 0 : 1));
  const relationship = baseline && { ...baseline };
  if (relationship) {
    if (keys.some(key => !Number.isFinite(relationship[key]) || relationship[key] < 0 || relationship[key] > 100))
      throw Error('COMPANION_RELATIONSHIP_BASELINE_INVALID');
    for (const event of events) updateRelationship(relationship, event);
  }
  const recent = events.filter(event => event.completedAt >= now - DAY);
  const last = events.at(-1);
  const closeness = relationship && (relationship.trust + relationship.intimacy) / 2;
  const stage: 'getting-close' | 'warm' | 'bonded' | undefined =
    closeness === undefined ? undefined : closeness < 45 ? 'getting-close' : closeness < 70 ? 'warm' : 'bonded';
  return {
    relationship,
    stage,
    affect: events.filter(event => event.completedAt >= now - 90 * DAY).slice(-10_000),
    timeline: events.slice(-20_000),
    recentSentiment: recent.at(-1)?.sentiment ?? 'neutral',
    hasUnfinished: recent.some(event => event.sentiment === 'negative' && event.intensity > .6),
    lastActivityAt: last && last.completedAt >= now - 7 * DAY ? last.completedAt : undefined,
  };
}

const relationshipScore = z.number().min(0).max(100);
const relationshipBaseline = z.strictObject({
  through: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  temperature: relationshipScore, trust: relationshipScore,
  intimacy: relationshipScore, understanding: relationshipScore,
});

export function parseCompanionRelationshipBaseline(declaration: string | undefined, now: number) {
  if (!declaration || declaration.length > 512) return undefined;
  try {
    const parsed = relationshipBaseline.safeParse(JSON.parse(declaration));
    if (parsed.success && parsed.data.through <= now) return parsed.data;
  } catch { /* Invalid declarations do not establish a baseline. */ }
  return undefined;
}

/** Scores only the retained revisions after the owner's explicit checkpoint. */
export function companionRelationshipSummary(scope: Scope, events: readonly AffectRevision[], now: number,
  baseline: z.infer<typeof relationshipBaseline>) {
  const { through, ...dimensions } = baseline;
  const afterCheckpoint = events.filter(event => event.completedAt > through);
  const { relationship, stage, timeline } = projectCompanionAffect(scope, afterCheckpoint, now, dimensions);
  return { status: 'available' as const, through, relationship, stage, retainedEventCount: timeline.length };
}

/** The caller must supply events from projectCompanionAffect for the current scope. */
export function recentAffect(events: readonly CompanionAffectEvent[], now: number, days = 7) {
  if (!Number.isFinite(now) || !Number.isSafeInteger(days) || days < 1 || days > 90)
    throw Error('COMPANION_PLANNING_INVALID_INPUT');
  return events.filter(event => event.completedAt <= now && event.completedAt >= now - days * DAY)
    .sort((a, b) => b.completedAt - a.completedAt || a.id.localeCompare(b.id))
    .map(({ id, completedAt, sentiment, intensity, topic, summary }) => ({ id, completedAt, sentiment, intensity, topic, summary }));
}

/** A bounded recap of existing, source-validated analysis records. */
export function companionConversationRecap(events: readonly CompanionAffectEvent[], now: number, days = 7) {
  const recent = recentAffect(events, now, days);
  type TopicRecap = { topic: string; count: number; latest: { id: string; completedAt: number; summary: string } };
  const byTopic = new Map<string, TopicRecap>();
  // First occurrence breaks equal counts, matching the original timeline recap.
  for (const { id, completedAt, topic, summary } of recent.reverse()) {
    if (!topic.trim()) continue;
    const previous = byTopic.get(topic);
    byTopic.set(topic, { topic, count: (previous?.count ?? 0) + 1, latest: { id, completedAt, summary } });
  }
  const topics = [...byTopic.values()].sort((left, right) => right.count - left.count).slice(0, 5);
  return { days, count: recent.length, topics };
}

/** Pick a recent conversation thread from existing, source-validated summaries. */
export function recentCompanionThread(events: readonly CompanionAffectEvent[], now: number) {
  const candidates = recentAffect(events, now, 2).reverse();
  let best: (typeof candidates)[number] | undefined;
  let bestScore = -Infinity;
  for (const candidate of candidates) {
    if (!candidate.summary.trim() || ['', 'general', 'greeting'].includes(candidate.topic.trim().toLowerCase())) continue;
    const score = candidate.intensity + (candidate.sentiment === 'negative' ? 0.5 : 0);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  if (!best) return { topic: null };
  const { topic, id, summary, completedAt } = best;
  return { topic, eventId: id, summary, completedAt };
}

/** The input is the scoped, chronological projection of retained analysis revisions. */
export function earliestRetainedDeepEmotion(timeline: readonly CompanionAffectEvent[]) {
  const event = timeline.find(item => item.sentiment === 'negative' && item.intensity > 0.7);
  if (!event) return { event: null };
  const { id, topic, summary, completedAt, intensity } = event;
  return { event: { eventId: id, topic, summary, completedAt, intensity } };
}

export function summarizeCompanionAffect(events: readonly CompanionAffectEvent[], now: number) {
  const recent = recentAffect(events, now);
  const byTopic = new Map<string, { topic: string; count: number; positive: number; neutral: number; negative: number }>();
  let weighted = 0;
  for (const event of recent.reverse()) {
    weighted += { positive: 1, neutral: 0, negative: -1 }[event.sentiment] * event.intensity;
    const topic = event.topic.trim() || 'general';
    const counts = byTopic.get(topic) ?? { topic, count: 0, positive: 0, neutral: 0, negative: 0 };
    counts.count++;
    counts[event.sentiment]++;
    byTopic.set(topic, counts);
  }
  const average = recent.length === 0 ? null : weighted / recent.length;
  return { days: 7, count: recent.length,
    sentiment: average === null ? null : average > 0.2 ? 'positive' : average < -0.2 ? 'negative' : 'neutral',
    topics: [...byTopic.values()].sort((a, b) => b.count - a.count).slice(0, 3) };
}

/** Aggregate only source-validated events; no match is unknown, not neutral. */
export function affectTopic(events: readonly CompanionAffectEvent[], topic: string) {
  const key = topic.trim().toLocaleLowerCase('und');
  if (!key || [...key].length > 50) throw Error('COMPANION_PLANNING_INVALID_INPUT');
  const matches = events.filter(event => event.topic.trim().toLocaleLowerCase('und') === key);
  if (!matches.length) return { count: 0, sentiment: null, intensity: null };
  const score = matches.reduce((sum, event) => sum + ({ positive: 1, neutral: 0, negative: -1 }[event.sentiment] * event.intensity), 0) / matches.length;
  const intensity = Math.round(matches.reduce((sum, event) => sum + event.intensity, 0) / matches.length * 1000) / 1000;
  return { count: matches.length, sentiment: score > .2 ? 'positive' : score < -.2 ? 'negative' : 'neutral', intensity };
}

/** Rank retained, source-validated topics by frequency, with stable ties. */
export function companionAffectTopicDirectory(timeline: readonly CompanionAffectEvent[], offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw Error('COMPANION_PLANNING_INVALID_INPUT');
  const counts = new Map<string, number>();
  for (const event of timeline) {
    if (!event.topic.trim()) continue;
    counts.set(event.topic, (counts.get(event.topic) ?? 0) + 1);
  }
  const ranked = [...counts].sort((left, right) => right[1] - left[1]);
  const topics = ranked.slice(offset, offset + 5).map(([topic, count]) => ({ topic, count }));
  return { count: counts.size, topics, next_offset: offset + topics.length < counts.size ? offset + topics.length : null };
}

/** Inclusive local-date browsing over the scoped chronological projection. */
export function companionAffectTimelinePage(timeline: readonly CompanionAffectEvent[], now: number,
  timezone: string, from: string, to: string, offset = 0, query?: string) {
  const dayStart = (date: string) => {
    const stamp = /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(date + 'T00:00:00Z') : NaN;
    if (!Number.isFinite(stamp) || new Date(stamp).toISOString().slice(0, 10) !== date)
      throw Error('COMPANION_PLANNING_INVALID_INPUT');
    return stamp;
  };
  const span = (dayStart(to) - dayStart(from)) / DAY;
  if (span < 0 || span >= 90 || !Number.isSafeInteger(offset) || offset < 0)
    throw Error('COMPANION_PLANNING_INVALID_INPUT');
  const normalizedQuery = query?.trim().toLowerCase();
  const tokens = normalizedQuery?.match(/[\p{L}\p{N}_]+/gu);
  if (query !== undefined && (query.length > 100 || !tokens?.length))
    throw Error('COMPANION_PLANNING_INVALID_INPUT');
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const items: Array<{ eventId: string; date: string; completedAt: number; topic: string; summary: string }> = [];
  let count = 0;
  for (let index = 0; index < timeline.length; index++) {
    const event = timeline[tokens ? timeline.length - index - 1 : index]!;
    if (event.completedAt > now) continue;
    if (tokens) {
      const text = `${event.topic} ${event.summary}`.toLowerCase();
      if (!tokens.some(token => text.includes(token))) continue;
    }
    const { year, month, day } = Object.fromEntries(
      format.formatToParts(event.completedAt).map(part => [part.type, part.value]),
    );
    const date = `${year.padStart(4, '0')}-${month}-${day}`;
    if (date < from || date > to) continue;
    if (count >= offset && items.length < 5) {
      const { id: eventId, completedAt, topic, summary } = event;
      items.push({ eventId, date, completedAt, topic, summary });
    }
    count++;
  }
  return { from, to, timezone, count, items, ...(query !== undefined ? { query: query.trim() } : {}), next_offset: offset + items.length < count ? offset + items.length : null };
}

/** Fourteen local calendar days, retaining empty days as unknown. */
export function affectTrend(events: readonly CompanionAffectEvent[], now: number, timezone: string) {
  const today = localClock(now, timezone).day;
  const todayUtc = Date.parse(today + 'T00:00:00Z');
  const days = Array.from({ length: 14 }, (_, index) => new Date(todayUtc - (13 - index) * DAY).toISOString().slice(0, 10));
  const groups = new Map(days.map(day => [day, [] as CompanionAffectEvent[]]));
  for (const event of events) {
    if (event.completedAt > now) continue;
    groups.get(localClock(event.completedAt, timezone).day)?.push(event);
  }
  return days.map(date => {
    const items = groups.get(date)!;
    if (!items.length) return { date, count: 0, sentiment: null, intensity: null };
    const score = items.reduce((sum, item) => sum + ({ positive: 1, neutral: 0, negative: -1 }[item.sentiment] * item.intensity), 0) / items.length;
    return { date, count: items.length, sentiment: score > .2 ? 'positive' : score < -.2 ? 'negative' : 'neutral',
      intensity: Math.round(items.reduce((sum, item) => sum + item.intensity, 0) / items.length * 1000) / 1000 };
  });
}
