import { readPrivateAffectEvents } from '../companion-state/affectAnalysis.js';
import { projectCompanionAffect } from '../companion-state/affectTimeline.js';
import { selectOriginalOutreach, type OriginalOutreach, type WishAttempt } from '../companion-state/originalOutreach.js';
import { readPrivatePlanningSnapshot } from '../companion-state/privatePlanning.js';
import { assertId, assertTime, type Scope } from '../companion-state/types.js';
import { takeWishFallback, type WishFallbackCapability } from './companionWishReceipts.js';

export type OriginalOutreachReceipt = Scope & { slotId: string } & (
  | { status: 'open' | 'claimed' }
  | (WishAttempt & { attemptId: string })
);

type Selection = Omit<Parameters<typeof selectOriginalOutreach>[0], 'items' | 'recentSentiment' | 'wishAttempt'> & {
  slotId: string;
};

interface DraftAuthorization {
  ownerRoot: string;
  scope: Scope;
  /** Main captures the owner, bot, canonical lane and permission before calling. */
  assertCurrent(): void;
  /** Only an authoritative claim/publication reader may report an open slot
   * or confirmed non-delivery. A missing or unreadable receipt cannot do so. */
  readSlotReceipt(slotId: string): Promise<OriginalOutreachReceipt | null>;
}

interface PreparedDraft {
  candidate: OriginalOutreach;
  afterWish?(capability: WishFallbackCapability): Promise<OriginalOutreach | null>;
}

/** Read-only preparation for the scheduler. Neither an open receipt nor a
 * prepared draft claims a slot or grants permission to generate or publish. */
export async function prepareOriginalCompanionDraft(
  selection: Selection, authorization?: DraftAuthorization,
): Promise<PreparedDraft | null> {
  if (!authorization) return null;
  const { slotId, ...input } = selection;
  assertId(slotId);
  if (input.lastActivityAt !== undefined) assertTime(input.lastActivityAt);
  const authority = authorization;
  const { ownerRoot, assertCurrent } = authority;
  const scope = { ...authority.scope };
  async function readReceipt() {
    assertCurrent();
    const receipt = await authority.readSlotReceipt(slotId);
    assertCurrent();
    return receipt?.slotId === slotId && receipt.ownerId === scope.ownerId && receipt.botId === scope.botId
      ? receipt : null;
  }
  async function select(wishAttempt?: WishAttempt) {
    assertCurrent();
    const [{ items }, events] = await Promise.all([
      readPrivatePlanningSnapshot(ownerRoot, scope, assertCurrent),
      readPrivateAffectEvents(ownerRoot, scope, assertCurrent),
    ]);
    assertCurrent();
    const affect = projectCompanionAffect(scope, events, input.now);
    const latestActivity = Math.max(input.lastActivityAt ?? -1, affect.lastActivityAt ?? -1);
    return selectOriginalOutreach({
      ...input, items, wishAttempt, recentSentiment: affect.recentSentiment,
      lastActivityAt: latestActivity < 0 ? undefined : latestActivity,
    });
  }
  if ((await readReceipt())?.status !== 'open') return null;
  const candidate = await select();
  if (!candidate || (await readReceipt())?.status !== 'open') return null;
  if (candidate.kind !== 'wish') return { candidate };

  const wishId = candidate.id;
  return {
    candidate,
    async afterWish(capability) {
      const receipt = await readReceipt();
      if (receipt?.status !== 'confirmed-unsent' || receipt.wishId !== wishId) return null;
      const { attemptId } = receipt;
      const assertPublisherCurrent = takeWishFallback(capability, { ...scope, ownerRoot, slotId, wishId, attemptId });
      if (!assertPublisherCurrent) return null;
      // Re-read the private data so a revoked or deleted item cannot become
      // a fallback draft. Keep the same slot clock and draws.
      const fallback = await select({ wishId, status: 'confirmed-unsent' });
      const latest = await readReceipt();
      assertPublisherCurrent();
      return latest?.status === 'confirmed-unsent' && latest.wishId === wishId && latest.attemptId === attemptId ? fallback : null;
    },
  };
}
