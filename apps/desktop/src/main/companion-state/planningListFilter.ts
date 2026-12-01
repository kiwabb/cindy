import type { PrivatePlanningItem } from './privatePlanning.js';

export type BucketCategory = 'general' | 'travel' | 'food' | 'experience' | 'milestone';
export type BucketStatus = 'pending' | 'done' | 'dropped';
export type PlanningListStatus = BucketStatus | 'fulfilled' | 'dismissed';
export interface PlanningListFilter {
  kind?: 'wish' | 'date' | 'bucket';
  category?: BucketCategory;
  status?: PlanningListStatus;
}

/** Filter before pagination; never change or expose the host-owned scope. */
export function filterPlanningList<T extends Pick<PrivatePlanningItem, 'kind' | 'status'> & Partial<{category: BucketCategory}>>(
  items: readonly T[], filter: PlanningListFilter,
): T[] {
  if ((filter.category !== undefined && filter.kind !== 'bucket')
    || (filter.status !== undefined && filter.kind !== 'bucket' && filter.kind !== 'wish')
    || (filter.kind === 'bucket' && filter.status !== undefined && !['pending', 'done', 'dropped'].includes(filter.status))
    || (filter.kind === 'wish' && filter.status !== undefined && !['pending', 'fulfilled', 'dismissed'].includes(filter.status)))
    throw Error('COMPANION_PLANNING_INVALID_INPUT');
  return items.filter(item => (!filter.kind || item.kind === filter.kind)
    && (!filter.category || item.category === filter.category)
    && (!filter.status || item.status === filter.status));
}

/** Counts only shared-list entries, without returning their contents. */
export function bucketStatistics(items: readonly Pick<PrivatePlanningItem, 'kind' | 'status'>[]) {
  const stats = { pending: 0, done: 0, dropped: 0, total: 0 };
  for (const item of items) {
    if (item.kind !== 'bucket') continue;
    if (item.status !== 'pending' && item.status !== 'done' && item.status !== 'dropped')
      throw Error('COMPANION_PLANNING_INVALID_INPUT');
    stats[item.status]++;
    stats.total++;
  }
  return stats;
}

/** Preserve the existing note when an owner supplies a completion note. */
export function appendCompletionNote(existing: string, addition: string): string {
  const suffix = addition.trim();
  const result = suffix ? [existing.trim(), suffix].filter(Boolean).join(' — ') : existing;
  if (result.length > 1000) throw Error('COMPANION_PLANNING_INVALID_INPUT');
  return result;
}
