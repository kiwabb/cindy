import { localClock } from './planning.js';
import type { PrivatePlanningItem } from './privatePlanning.js';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const MILESTONE_DAYS = [1, 7, 30, 100, 365, 730, 1095];
/** Render a known elapsed interval using the original conversational units and rounding. */
export function describeCompanionConversationGap(elapsedMs: number) {
  if (!Number.isSafeInteger(elapsedMs) || elapsedMs < 0) throw Error('COMPANION_DATE_INVALID');
  const minute = 60_000;
  const elapsedMinutes = Math.floor(elapsedMs / minute);
  const interval = elapsedMs < HOUR ? 'minutes' : elapsedMs < DAY ? 'hours' : 'days';
  const unit = interval === 'minutes' ? minute : interval === 'hours' ? HOUR : DAY;
  const whole = Math.floor(elapsedMs / unit);
  const twiceRemainder = (elapsedMs % unit) * 2;
  // Python's round rounds ties to the even integer. Minutes are truncated.
  const roundUp = interval !== 'minutes'
    && (twiceRemainder > unit || (twiceRemainder === unit && whole % 2 === 1));
  return { elapsedMinutes, interval, approximate: whole + Number(roundUp),
    noteworthyPause: elapsedMs >= 20 * minute };
}

export const WISH_OUTREACH_COOLDOWN_MS = 12 * HOUR;
const urgency = { low: .3, medium: .6, high: 1 } as const;
type Wish = Extract<PrivatePlanningItem, { kind: 'wish' }>;
type PersonalDate = Extract<PrivatePlanningItem, { kind: 'date' }>;

export interface DateOccurrence {
  id: string;
  label: string;
  day: string;
  daysUntil: number;
}

/** Calendar distance for an explicitly selected date; it does not establish relationship history. */
export function elapsedCalendarDays(start: string, today: string): { days: number; landmark: boolean; approximateAge?: { years: number; months: number; days: number } } {
  function parse(day: string): number {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw Error('COMPANION_DATE_INVALID');
    const value = Date.parse(day + 'T00:00:00Z');
    if (!Number.isFinite(value) || new Date(value).toISOString().slice(0, 10) !== day) throw Error('COMPANION_DATE_INVALID');
    return value;
  }
  const days = (parse(today) - parse(start)) / DAY;
  const landmark = MILESTONE_DAYS.includes(days) || (days > 365 && days % 365 === 0);
  if (days < 0) return { days, landmark };
  const years = Math.floor(days / 365);
  const remaining = days % 365;
  return { days, landmark, approximateAge: { years, months: Math.floor(remaining / 30), days: remaining % 30 } };
}

/** Use the original elapsed-day cadence for the explicitly chosen date. */
export function nextCompanionMilestone(start: string, today: string) {
  const elapsed = elapsedCalendarDays(start, today);
  const targetDays = MILESTONE_DAYS.find(day => day > elapsed.days)
    ?? (Math.floor(elapsed.days / 365) + 1) * 365;
  const daysUntil = targetDays - elapsed.days;
  const date = new Date(Date.parse(today + 'T00:00:00Z') + daysUntil * DAY).toISOString().split('T')[0]!;
  return { todayIsMilestone: elapsed.landmark, next: { date, targetDays, daysUntil } };
}

/** The start is an explicit owner declaration, never inferred from retained history. */
export function declaredRelationshipAge(start: string | undefined, today: string) {
  if (!start) return { status: 'unavailable' as const };
  try {
    const elapsed = elapsedCalendarDays(start, today);
    if (elapsed.days < 0) return { status: 'unavailable' as const };
    return { status: 'available' as const, firstChatDate: start, ...elapsed, ...nextCompanionMilestone(start, today) };
  } catch (error) {
    if (error instanceof Error && error.message === 'COMPANION_DATE_INVALID') return { status: 'unavailable' as const };
    throw error;
  }
}

export function upcomingPersonalDates(items: readonly PrivatePlanningItem[], today: string, days = 7): DateOccurrence[] {
  const base = Date.parse(today + 'T00:00:00Z');
  if (!Number.isFinite(base) || new Date(base).toISOString().slice(0, 10) !== today
    || !Number.isSafeInteger(days) || days < 0 || days > 366) throw Error('COMPANION_DATE_WINDOW_INVALID');
  const year = Number(today.slice(0, 4));
  const matches: DateOccurrence[] = [];
  for (const item of items) {
    if (item.kind !== 'date') continue;
    const candidates = item.yearly ? [inYear(item, year), inYear(item, year + 1)] : [item.date];
    for (const day of candidates) {
      const daysUntil = (Date.parse(day + 'T00:00:00Z') - base) / DAY;
      if (daysUntil >= 0 && daysUntil <= days) {
        matches.push({ id: item.id, label: item.label, day, daysUntil });
        break;
      }
    }
  }
  return matches.sort((a, b) => a.daysUntil - b.daysUntil);
}

function inYear(item: PersonalDate, year: number): string {
  const prefix = String(year).padStart(4, '0');
  const day = prefix + item.date.slice(4);
  if (!day.endsWith('-02-29')) return day;
  return new Date(Date.parse(day + 'T00:00:00Z')).getUTCMonth() === 1 ? day : prefix + '-02-28';
}

function wishScore(wish: Wish, now: number, minute: number) {
  if (wish.status !== 'pending' || (wish.lastSurfacedAt !== undefined && now - wish.lastSurfacedAt < WISH_OUTREACH_COOLDOWN_MS)) return 0;
  const hour = Math.floor(minute / 60);
  const time = hour < 8 || hour >= 23 ? 0 : hour < 12 ? .5 : hour < 18 ? .7 : 1;
  return urgency[wish.urgency] * time * Math.max(.3, .5 ** (Math.max(0, now - wish.createdAt) / (30 * DAY)));
}

export interface WishAttempt {
  wishId: string;
  status: 'unknown' | 'delivered' | 'confirmed-unsent';
}

export type OriginalOutreach =
  | { kind: 'wish'; id: string; text: string; score: number }
  | { kind: 'date'; occurrences: DateOccurrence[] }
  | { kind: 'random'; probability: number };

/** Original decision order only. The host must separately authorize inputs,
 * acquire a tick, confirm delivery and account for successful publications.
 * Dates deliberately repeat across eligible ticks, as in the original. */
export function selectOriginalOutreach(input: {
  items: readonly PrivatePlanningItem[];
  timezone: string;
  now: number;
  deliveredToday: number;
  maxDaily?: number;
  maxDateOccurrences?: number;
  quietStart?: number;
  quietEnd?: number;
  draw: number;
  roll: number;
  recentSentiment?: 'positive' | 'neutral' | 'negative';
  lastActivityAt?: number;
  /** Outcome of the selected Wish in this same tick. Undefined is the initial evaluation. */
  wishAttempt?: WishAttempt;
}): OriginalOutreach | null {
  const { day, minute } = localClock(input.now, input.timezone);
  const start = input.quietStart ?? 0;
  const end = input.quietEnd ?? 8;
  const limit = input.maxDaily ?? 6;
  const maxDates = input.maxDateOccurrences ?? 2;
  if (![start, end].every(v => Number.isSafeInteger(v) && v >= 0 && v <= 24)
    || !Number.isSafeInteger(limit) || limit < 0 || !Number.isSafeInteger(maxDates) || maxDates < 1
    || !Number.isSafeInteger(input.deliveredToday) || input.deliveredToday < 0
    || ![input.draw, input.roll].every(v => Number.isFinite(v) && v >= 0 && v <= 1)) throw Error('COMPANION_OUTREACH_INPUT_INVALID');
  const hour = Math.floor(minute / 60);
  const quiet = start <= end ? start <= hour && hour < end : hour >= start || hour < end;
  if (quiet || input.deliveredToday >= limit) return null;
  if (input.wishAttempt && input.wishAttempt.status !== 'confirmed-unsent') return null;
  let due: Extract<OriginalOutreach, { kind: 'wish' }> | undefined;
  for (const item of input.items) {
    if (item.kind !== 'wish') continue;
    const score = wishScore(item, input.now, minute);
    if (score >= .55 && (!due || score > due.score)) due = { kind: 'wish', id: item.id, text: item.text, score };
  }
  if (!input.wishAttempt && due) return due;
  if (input.wishAttempt && input.wishAttempt.wishId !== due?.id) return null;
  const occurrences = upcomingPersonalDates(input.items, day, 0).slice(0, maxDates);
  if (occurrences.length) return { kind: 'date', occurrences };
  const probability = (2 + 3 * input.draw) / 288
    * (input.recentSentiment === 'negative' ? 2.5 : 1)
    * (input.lastActivityAt === undefined || input.now - input.lastActivityAt > 12 * HOUR ? 1.5 : 1);
  return input.roll <= probability ? { kind: 'random', probability } : null;
}

const MEMORY_MILESTONES = [50, 100, 200, 500, 1000] as const;

/** HerAndHim's count thresholds applied to the currently retained private facts. */
export function companionMemoryMilestoneProgress(count: number) {
  return countMilestoneProgress(count, MEMORY_MILESTONES);
}

const OUTREACH_MILESTONES = [10, 50, 100, 200, 500] as const;

export function companionOutreachMilestoneProgress(count: number, lastDeliveredAt: number | null) {
  return {
    ...countMilestoneProgress(count, OUTREACH_MILESTONES),
    lastDeliveredAt: lastDeliveredAt === null ? null : new Date(lastDeliveredAt).toISOString(),
  };
}

function countMilestoneProgress(count: number, milestones: readonly number[]) {
  const reached = milestones.filter(threshold => threshold <= count);
  const next = milestones.find(threshold => threshold > count) ?? null;
  return { count, reached, next, remaining: next === null ? null : next - count };
}
