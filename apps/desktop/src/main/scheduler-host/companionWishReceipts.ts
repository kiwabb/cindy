import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Message } from '../../renderer/lib/ccAgent.types.js';
import { WISH_OUTREACH_COOLDOWN_MS } from '../companion-state/originalOutreach.js';
import { createPrivatePlanning, readPrivatePlanningSnapshot } from '../companion-state/privatePlanning.js';
import { createScopedStateFile } from '../companion-state/store.js';
import { assertId, assertTime, type Binding } from '../companion-state/types.js';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import type { OriginalOutreachReceipt } from './companionOriginalDraft.js';
import { CompanionOutreachLedger } from './companionOutreachLedger.js';

const id = z.string().min(1).max(256);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const identity = z.strictObject({ slotId: id, wishId: digest, attemptId: id, sessionId: id, clientId: id });
const entry = z.discriminatedUnion('status', [
  identity.extend({ status: z.literal('unknown') }),
  identity.extend({ status: z.literal('confirmed-unsent') }),
  identity.extend({
    status: z.literal('delivered'), messageId: id, deliveredAt: z.number().int().min(0).max(8.64e15),
  }),
]);
const file = z.strictObject({ ownerId: id, botId: id, schema: z.literal(1), slots: z.record(digest, entry) });
type Entry = z.infer<typeof entry>;
type Delivered = Extract<Entry, { status: 'delivered' }>;
type NativeMessage = Pick<Message, 'id' | 'sessionId' | 'clientId' | 'createdAt' | 'role' | 'agentMeta'>;

declare const fallbackBrand: unique symbol;
export type WishFallbackCapability = { readonly [fallbackBrand]: true };

type FallbackBinding = Pick<Binding, 'ownerId' | 'botId'> & {
  ownerRoot: string;
  slotId: string;
  wishId: string;
  attemptId: string;
};
const fallbackCapabilities = new WeakMap<WishFallbackCapability, FallbackBinding & { assertCurrent(): void }>();

/** A persisted receipt is evidence, never a renewable fallback grant. */
export function takeWishFallback(capability: WishFallbackCapability, binding: FallbackBinding) {
  const grant = fallbackCapabilities.get(capability);
  if (!grant || grant.ownerRoot !== binding.ownerRoot || grant.ownerId !== binding.ownerId
    || grant.botId !== binding.botId || grant.slotId !== binding.slotId || grant.wishId !== binding.wishId
    || grant.attemptId !== binding.attemptId) return null;
  grant.assertCurrent();
  fallbackCapabilities.delete(capability);
  return grant.assertCurrent;
}

interface PublicationHost {
  ownerRoot: string;
  binding: Binding;
  ledger?: CompanionOutreachLedger;
  /** Assert owner epoch, companion, canonical session and proactive authority. */
  assertCurrent(): void;
  /** Use #41's admission and publication locks, spanning the native write. */
  withPublicationLock<T>(action: () => Promise<T>): Promise<T>;
  // A positive result is available only before the publisher has been invoked.
  beforeDispatch(attempt: Readonly<z.infer<typeof identity>>): Promise<'publish' | 'confirmed-unsent'>;
  /** The returned row must be the committed result of the guarded native
   * publication, including its scheduler run ID. A provisional row is insufficient. */
  publish(attempt: Readonly<z.infer<typeof identity>>): Promise<NativeMessage>;
  now?: () => number;
}

function keyFor(slotId: string) {
  assertId(slotId);
  return createHash('sha256').update(slotId).digest('hex');
}

function persistedDelivery(attempt: z.infer<typeof identity>, row: NativeMessage) {
  const origin = row.agentMeta?.origin;
  if (row.role !== 'assistant' || row.sessionId !== attempt.sessionId || row.clientId !== attempt.clientId
    || origin?.kind !== 'scheduler' || origin.scheduleId !== attempt.slotId || origin.runId !== attempt.attemptId) {
    throw Error('COMPANION_WISH_PUBLICATION_UNVERIFIED');
  }
  const deliveredAt = Date.parse(row.createdAt);
  assertTime(deliveredAt);
  assertId(row.id);
  return { ...attempt, status: 'delivered', messageId: row.id, deliveredAt } as const;
}

/** Main-only authority. Creating it does not register a timer or publish. */
export function createCompanionWishReceipts(host: PublicationHost) {
  const binding = Object.freeze({ ...host.binding });
  const scope = { ownerId: binding.ownerId, botId: binding.botId };
  const ledger = host.ledger ?? new CompanionOutreachLedger(host.ownerRoot, binding.botId);
  const current = () => host.assertCurrent();
  const disk = createScopedStateFile<z.infer<typeof file>>(host.ownerRoot, scope, '-wish-outreach', current,
    (path, run) => withCrossProcessLock(path, { label: 'companion-wish-outreach', waitMs: 3000 }, async lock => {
      if (!lock.held) throw Error('COMPANION_WISH_RECEIPT_BUSY');
      return run();
    }), {
      initial: scope => ({ ...scope, schema: 1, slots: {} }),
      validate: value => {
        for (const [key, receipt] of Object.entries(file.parse(value).slots)) {
          if (key !== keyFor(receipt.slotId) || receipt.clientId !== ledger.clientId(receipt.slotId)) {
            throw Error('COMPANION_WISH_PUBLICATION_UNVERIFIED');
          }
        }
      },
    });

  async function writeCooldown(receipt: Delivered) {
    current();
    await ledger.recordPublication(receipt.slotId, receipt.deliveredAt);
    const planning = createPrivatePlanning({
      ownerRoot: host.ownerRoot, binding, assertCurrent: current, now: host.now,
      assertOwnerCommand() { throw Error('COMPANION_WISH_DELIVERY_ONLY'); },
      assertStagedCommand() { throw Error('COMPANION_WISH_DELIVERY_ONLY'); },
      async verifyCompletedTurn() { return false; },
      assertWishPublication(receiptId, wishId, deliveredAt) {
        if (receiptId !== receipt.clientId || wishId !== receipt.wishId || deliveredAt !== receipt.deliveredAt) {
          throw Error('COMPANION_WISH_PUBLICATION_UNVERIFIED');
        }
      },
    });
    const { revision } = await planning.read();
    return planning.recordWishDelivery(receipt.clientId, receipt.wishId, receipt.deliveredAt, revision);
  }
  function blocked(state: z.infer<typeof file>, key: string, wishId: string) {
    const now = (host.now ?? Date.now)();
    assertTime(now);
    return !!state.slots[key] || Object.values(state.slots).some(previous =>
      previous.wishId === wishId && (previous.status === 'unknown'
        || previous.status === 'delivered' && now - previous.deliveredAt < WISH_OUTREACH_COOLDOWN_MS));
  }


  return {
    async readSlotReceipt(slotId: string): Promise<OriginalOutreachReceipt> {
      const saved = (await disk.read()).slots[keyFor(slotId)];
      if (saved) return { ...scope, slotId, status: saved.status, wishId: saved.wishId, attemptId: saved.attemptId };
      const claimed = await ledger.hasClaim(slotId);
      current();
      return { ...scope, slotId, status: claimed ? 'claimed' : 'open' };
    },
    async canAttempt(slotId: string, wishId: string) {
      digest.parse(wishId);
      const key = keyFor(slotId);
      return !blocked(await disk.read(), key, wishId) && !await ledger.hasClaim(slotId);
    },
    async repairCooldown(slotId: string) {
      const saved = await disk.read();
      const receipt = saved.slots[keyFor(slotId)];
      return receipt?.status === 'delivered' ? writeCooldown(receipt) : undefined;
    },
    async attempt(slotId: string, wishId: string, attemptId: string): Promise<
      { receipt: Entry; cooldown?: 'recorded' | 'pending'; fallback?: WishFallbackCapability } | null
    > {
      const key = keyFor(slotId);
      assertId(attemptId);
      const attempt = Object.freeze(identity.parse({
        slotId, wishId, attemptId, sessionId: binding.sessionId, clientId: ledger.clientId(slotId),
      }));
      const result = await host.withPublicationLock(async () => {
        current();
        if (blocked(await disk.read(), key, wishId) || !await ledger.claim(slotId)) return null;
        const unknown = { ...attempt, status: 'unknown' } as const;
        // Different slots can race across hosts. Recheck under the journal's
        // lock before creating an unknown attempt and invoking the publisher.
        const reserved = await disk.transact(current, state => {
          if (blocked(state, key, wishId)) return { value: false, changed: false };
          state.slots[key] = unknown;
          return { value: true, changed: true };
        });
        if (!reserved) return null;
        let receipt: Entry;
        try {
          const decision = await host.beforeDispatch(attempt);
          current();
          if (decision === 'confirmed-unsent') {
            receipt = { ...attempt, status: 'confirmed-unsent' };
          } else if (decision === 'publish') {
            const { items } = await readPrivatePlanningSnapshot(host.ownerRoot, scope, current);
            if (!items.some(item => item.id === wishId && item.kind === 'wish' && item.status === 'pending')) {
              throw Error('COMPANION_WISH_NO_LONGER_PENDING');
            }
            current();
            receipt = persistedDelivery(attempt, await host.publish(attempt));
          } else {
            throw Error('COMPANION_WISH_DISPATCH_UNVERIFIED');
          }
        } catch {
          current();
          return { receipt: unknown };
        }
        await disk.transact(current, state => {
          const previous = state.slots[key];
          if (previous?.status !== 'unknown' || previous.attemptId !== attemptId) {
            throw Error('COMPANION_WISH_PUBLICATION_UNVERIFIED');
          }
          state.slots[key] = receipt;
          return { value: undefined, changed: true };
        });
        if (receipt.status === 'confirmed-unsent') {
          current();
          const fallback = Object.freeze({}) as WishFallbackCapability;
          fallbackCapabilities.set(fallback, { ...scope, ownerRoot: host.ownerRoot, slotId, wishId, attemptId, assertCurrent: current });
          return { receipt, fallback };
        }
        return { receipt };
      });
      if (!result || result.receipt.status !== 'delivered') return result;
      try {
        await writeCooldown(result.receipt);
        return { ...result, cooldown: 'recorded' };
      } catch {
        // Durable delivery remains authoritative even when cooldown bookkeeping fails.
        current();
        return { ...result, cooldown: 'pending' };
      }
    },
  };
}
