import type { PrivatePlanningItem } from './privatePlanning.js';

export type BucketCategory = 'general' | 'travel' | 'food' | 'experience' | 'milestone';
export type BucketStatus = 'pending' | 'done' | 'dropped';
export interface PlanningListFilter {
  kind?: 'wish' | 'date' | 'bucket';
  category?: BucketCategory;
  status?: BucketStatus;
}

/** Filter before pagination; never change or expose the host-owned scope. */
export function filterPlanningList<T extends Pick<PrivatePlanningItem, 'kind' | 'status'> & Partial<{category: BucketCategory}>>(
  items: readonly T[], filter: PlanningListFilter,
): T[] {
  if ((filter.category !== undefined || filter.status !== undefined) && filter.kind !== 'bucket')
    throw Error('COMPANION_PLANNING_INVALID_INPUT');
  return items.filter(item => (!filter.kind || item.kind === filter.kind)
    && (!filter.category || item.category === filter.category)
    && (!filter.status || item.status === filter.status));
}
