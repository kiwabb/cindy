import { createHash, randomUUID } from 'node:crypto';
import { appendCompletionNote } from './planningListFilter.js';
import { z } from 'zod';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import { assertTurn } from './affect.js';
import { assertCompanionCompletion } from './nativeTurns.js';
import { createScopedStateFile, type TransactionLock } from './store.js';
import type { Binding, CompletedTurn, Scope } from './types.js';

const id = z.string().trim().min(1).max(256);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const clock = z.number().int().min(0).max(8.64e15);
const revision = z.number().int().nonnegative();
const text = z.string().trim().min(1).max(1000);
const date = z.iso.date();
const wish = z.strictObject({ kind: z.literal('wish'), text, urgency: z.enum(['low', 'medium', 'high']).default('medium') });
const personalDate = z.strictObject({ kind: z.literal('date'), label: text, date, yearly: z.boolean().default(false) });
const bucket = z.strictObject({
  kind: z.literal('bucket'), text, category: z.enum(['general', 'travel', 'food', 'experience', 'milestone']).default('general'),
  note: z.string().max(1000).default(''), tags: z.array(z.string().trim().min(1).max(80)).max(16).default([]),
});
const letter = z.strictObject({
  kind: z.literal('letter'), text: text.max(160),
  occasion: z.enum(['anniversary', 'reunion', 'comfort', 'celebrate', 'apology', 'freeform']),
  content: z.string().trim().min(1).refine(value => [...value].length <= 4000),
});
const itemInput = z.discriminatedUnion('kind', [wish, personalDate, bucket, letter]);
const common = { id: digest, createdAt: clock, updatedAt: clock, closedAt: clock.optional(), sourceId: digest };
const item = z.discriminatedUnion('kind', [
  wish.extend({ ...common, status: z.enum(['pending', 'fulfilled', 'dismissed']), lastSurfacedAt: clock.optional(), surfaceCount: revision.optional() }),
  personalDate.extend({ ...common, status: z.literal('pending') }),
  bucket.extend({ ...common, status: z.enum(['pending', 'done', 'dropped']) }),
  letter.extend({ ...common, status: z.literal('pending') }),
]);
export type PrivatePlanningItem = z.infer<typeof item>;
const source = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('owner'), operationId: id }),
  z.strictObject({ kind: z.literal('delivery'), receiptId: id, deliveredAt: clock }),
  z.strictObject({
    kind: z.literal('completed-turn'), sessionId: id, logicalTurnId: id, userMessageId: id,
    assistantMessageId: id, generation: revision, completedAt: clock, ordinal: revision,
  }),
]);
const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('put'), id: digest.optional(), item: itemInput }),
  z.strictObject({ action: z.literal('delete'), id: digest }),
  z.strictObject({ action: z.literal('status'), id: digest, status: z.enum(['pending', 'fulfilled', 'dismissed', 'done', 'dropped']), note: z.string().max(1000).optional() }),
]);
export type PrivatePlanningCommand = z.infer<typeof command>;
export function parsePrivatePlanningCommand(input: unknown): PrivatePlanningCommand {
  const result = command.safeParse(input);
  if (!result.success) throw Error('COMPANION_PLANNING_INVALID_INPUT');
  return result.data;
}
const operationIdSchema = z.uuid();
const receiptScope = z.strictObject({ sessionId: id, instanceId: id, generation: revision, userMessageId: id });
const operation = receiptScope.extend({
  status: z.enum(['pending', 'saved', 'not_saved', 'conflict', 'unknown']),
  toolUseClientId: id.optional(),
});
export type PlanningOperation = z.infer<typeof operation>;
type PlanningReceiptScope = z.infer<typeof receiptScope>;
const file = z.strictObject({
  ownerId: id, botId: id, schema: z.literal(1), revision,
  items: z.record(digest, item),
  tombstones: z.record(digest, z.strictObject({ sourceId: digest, at: clock })),
  receipts: z.record(digest, z.strictObject({ id: digest, inputHash: digest, source })),
  operations: z.record(operationIdSchema, operation).optional(),
});
type PlanningFile = z.infer<typeof file>;

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function findDuplicatePlanningItem(items: Iterable<PrivatePlanningItem>, candidate: z.infer<typeof itemInput>, exclude?: string) {
  for (const entry of items) {
    if (entry.id === exclude) continue;
    if (entry.kind === 'date' && candidate.kind === 'date' && entry.date === candidate.date && entry.label === candidate.label) return entry;
    if (entry.status === 'pending' && ((entry.kind === 'wish' && candidate.kind === 'wish')
      || (entry.kind === 'bucket' && candidate.kind === 'bucket')) && entry.text === candidate.text) return entry;
  }
}

function apply(state: PlanningFile, input: PrivatePlanningCommand, sourceId: string, now: number) {
  const itemId = input.id ?? hash(['planning-item-v1', sourceId]);
  const existing = state.items[itemId];
  if (input.id && !existing) throw Error('COMPANION_PLANNING_ITEM_MISSING');
  if (input.action === 'delete') {
    delete state.items[itemId];
    state.tombstones[itemId] = { sourceId, at: now };
    return itemId;
  }
  if (input.action === 'status') {
    if (!existing || existing.kind === 'date' || existing.kind === 'letter') throw Error('COMPANION_PLANNING_STATUS_INVALID');
    const allowed = existing.kind === 'wish' ? ['pending', 'fulfilled', 'dismissed'] : ['pending', 'done', 'dropped'];
    if (!allowed.includes(input.status)) throw Error('COMPANION_PLANNING_STATUS_INVALID');
    if (input.note !== undefined && (existing.kind !== 'bucket' || existing.status !== 'pending' || input.status !== 'done')) throw Error('COMPANION_PLANNING_INVALID_INPUT');
    const note = existing.kind === 'bucket' && input.note !== undefined ? appendCompletionNote(existing.note, input.note) : undefined;
    if (input.status === 'pending' && findDuplicatePlanningItem(Object.values(state.items), existing, itemId))
      throw Error('COMPANION_PLANNING_DUPLICATE');
    state.items[itemId] = item.parse({ ...existing, ...(note !== undefined ? { note } : {}), status: input.status, updatedAt: now, sourceId,
      closedAt: input.status === 'pending' ? undefined : now });
    return itemId;
  }
  if (existing && existing.kind !== input.item.kind) throw Error('COMPANION_PLANNING_KIND_CHANGED');
  const duplicate = findDuplicatePlanningItem(Object.values(state.items), input.item, existing?.id);
  if (!existing && duplicate && duplicate.kind !== 'date') return duplicate.id;
  if (existing && duplicate) throw Error('COMPANION_PLANNING_DUPLICATE');
  const savedId = existing?.id ?? duplicate?.id ?? itemId;
  if (state.tombstones[savedId]) throw Error('COMPANION_PLANNING_ITEM_DELETED');
  const previous = existing ?? duplicate;
  state.items[savedId] = item.parse({ ...previous, ...input.item, id: savedId, createdAt: previous?.createdAt ?? now,
    updatedAt: now, status: previous?.status ?? 'pending', sourceId });
  return savedId;
}

type PlanningNamespace = 'planning' | 'letters';
function planningDisk(root: string, scope: Scope, current: () => void, namespace: PlanningNamespace = 'planning') {
  const lock: TransactionLock = (filePath, run) =>
    withCrossProcessLock(filePath, { label: 'companion-planning', waitMs: 3000 }, async status => {
      if (!status.held) throw Error('COMPANION_STATE_BUSY');
      return run();
    });
  return createScopedStateFile<PlanningFile>(root, scope, namespace === 'letters' ? '-letters' : '-planning', current, lock, {
    initial: scope => ({ ...scope, schema: 1, revision: 0, items: {}, tombstones: {}, receipts: {} }),
    validate: value => {
        const parsed = file.parse(value);
        if (Object.values(parsed.items).some(item => (item.kind === 'letter') !== (namespace === 'letters')))
          throw Error('COMPANION_PLANNING_NAMESPACE_INVALID');
      },
  });
}

async function readPlanningSnapshot(disk: ReturnType<typeof planningDisk>) {
  const state = await disk.read();
  return { revision: state.revision, items: Object.values(state.items) };
}

export function readPrivatePlanningSnapshot(root: string, scope: Scope, assertCurrent: () => void) {
  return readPlanningSnapshot(planningDisk(root, scope, assertCurrent));
}

export function createPlanningReceiptStore(root: string, scope: Scope, current: () => void, namespace: PlanningNamespace = 'planning') {
  const disk = planningDisk(root, scope, current, namespace);
  return {
    async issue(input: PlanningReceiptScope, assertStage: () => void) {
      const captured = receiptScope.parse(input);
      const operationId = randomUUID();
      await disk.transact(assertStage, state => {
        (state.operations ??= {})[operationId] = { ...captured, status: 'pending' };
        return { value: undefined, changed: true };
      });
      return operationId;
    },
    async bind(operationId: string, turn: Omit<PlanningReceiptScope, 'userMessageId'>, toolUseClientId: string) {
      operationIdSchema.parse(operationId);
      id.parse(toolUseClientId);
      return disk.transact(current, state => {
        const row = state.operations?.[operationId];
        const valid = row && row.sessionId === turn.sessionId && row.instanceId === turn.instanceId && row.generation === turn.generation
          && (!row.toolUseClientId || row.toolUseClientId === toolUseClientId)
          && !Object.entries(state.operations ?? {}).some(([key, other]) => key !== operationId && other.toolUseClientId === toolUseClientId);
        if (!valid) return { value: false, changed: false };
        if (row.toolUseClientId) return { value: false, changed: false };
        row.toolUseClientId = toolUseClientId;
        return { value: true, changed: true };
      });
    },
    async settle(operationId: string, status: 'not_saved' | 'conflict' | 'unknown') {
      operationIdSchema.parse(operationId);
      return disk.transact(current, state => {
        const row = state.operations?.[operationId];
        if (row?.status !== 'pending') return { value: row?.toolUseClientId, changed: false };
        row.status = status;
        return { value: row.toolUseClientId, changed: true };
      });
    },
    async get(operationId: string) { return (await disk.read()).operations?.[operationId]; },
    async listForSession(sessionId: string) {
      return Object.entries((await disk.read()).operations ?? {})
        .filter(([, operation]) => operation.sessionId === sessionId);
    },
  };
}

/** Main-only API. A settings command must carry a host-authorized operation ID.
 * Chat commands require the live product-terminal proof AND durable-message verification.
 * The host validators must recheck the admitted payload and revision at commit time.
 * The caller assigns ordinals in the original logical turn, never from model output. */
export function createPrivatePlanning(host: {
  ownerRoot: string;
  namespace?: PlanningNamespace;
  binding: Binding;
  assertCurrent(): void;
  assertOwnerCommand(operationId: string, expectedRevision: number, input: Readonly<PrivatePlanningCommand>): void;
  assertStagedCommand(proof: CompletedTurn, ordinal: number, expectedRevision: number, input: Readonly<PrivatePlanningCommand>): void;
  assertWishPublication?(receiptId: string, wishId: string, deliveredAt: number): void;
  verifyCompletedTurn(proof: CompletedTurn): Promise<boolean>;
  now?: () => number;
}) {
  const binding = Object.freeze({ ...host.binding });
  const disk = planningDisk(host.ownerRoot, binding, host.assertCurrent, host.namespace);
  async function commit(evidence: z.infer<typeof source>, sourceId: string, expectedRevision: number,
    inputHash: string, assertAuthorized: () => void, mutate: (state: PlanningFile, now: number) => string,
    onSaved?: (state: PlanningFile) => boolean) {
    revision.parse(expectedRevision);
    const now = clock.parse((host.now ?? Date.now)());
    return disk.transact(assertAuthorized, state => {
      const prior = state.receipts[sourceId];
      if (prior) {
        if (prior.inputHash !== inputHash) throw Error('COMPANION_PLANNING_SOURCE_CONFLICT');
        return { value: { id: prior.id, changed: false, revision: state.revision }, changed: onSaved?.(state) ?? false };
      }
      if (state.revision !== expectedRevision) throw Error('COMPANION_CAS_CONFLICT');
      const itemId = mutate(state, now);
      state.receipts[sourceId] = { id: itemId, inputHash, source: evidence };
      state.revision++;
      onSaved?.(state);
      return { value: { id: itemId, changed: true, revision: state.revision }, changed: true };
    });
  }
  return {
    read: () => readPlanningSnapshot(disk),
    /** Optional host port accepts only a reconciled publication receipt. */
    async recordWishDelivery(receiptId: string, rawWishId: string, deliveredAt: number, expectedRevision: number) {
      const wishId = digest.parse(rawWishId);
      const evidence = source.parse({ kind: 'delivery', receiptId, deliveredAt });
      const authorized = () => {
        host.assertCurrent();
        if (!host.assertWishPublication) throw Error('COMPANION_WISH_PUBLICATION_REQUIRED');
        host.assertWishPublication(receiptId, wishId, deliveredAt);
      };
      const sourceId = hash(['wish-delivery-v1', binding.ownerId, binding.botId, receiptId]);
      return commit(evidence, sourceId, expectedRevision, hash([wishId, deliveredAt]), authorized, (state, now) => {
        const existing = state.items[wishId];
        if (existing?.kind !== 'wish') throw Error('COMPANION_PLANNING_ITEM_MISSING');
        if (deliveredAt < existing.createdAt || deliveredAt > now) throw Error('COMPANION_WISH_PUBLICATION_TIME_INVALID');
        state.items[wishId] = { ...existing, lastSurfacedAt: Math.max(existing.lastSurfacedAt ?? 0, deliveredAt),
          surfaceCount: (existing.surfaceCount ?? 0) + 1 };
        return wishId;
      });
    },
    async commitOwner(operationId: string, expectedRevision: number, raw: PrivatePlanningCommand, signal?: AbortSignal) {
      const input = command.parse(raw);
      const evidence = source.parse({ kind: 'owner', operationId });
      const authorized = () => { signal?.throwIfAborted(); host.assertCurrent(); host.assertOwnerCommand(operationId, expectedRevision, structuredClone(input)); };
      const sourceId = hash(['owner-planning-v1', binding.ownerId, binding.botId, operationId]);
      return commit(evidence, sourceId, expectedRevision, hash(input), authorized,
        (state, now) => apply(state, input, sourceId, now));
    },
    async commitCompleted(proof: CompletedTurn, ordinal: number, expectedRevision: number, raw: PrivatePlanningCommand, signal?: AbortSignal, operationId?: string) {
      const input = command.parse(raw);
      const authorized = () => {
        signal?.throwIfAborted(); host.assertCurrent(); assertCompanionCompletion(proof); assertTurn(proof, binding);
        host.assertStagedCommand(proof, ordinal, expectedRevision, structuredClone(input));
      };
      revision.parse(ordinal);
      authorized();
      if (!await host.verifyCompletedTurn(proof)) throw Error('COMPANION_PLANNING_TURN_NOT_DURABLE');
      authorized();
      const { sessionId, logicalTurnId, userMessageId, assistantMessageId, generation, completedAt } = proof;
      const evidence = source.parse({ kind: 'completed-turn', sessionId, logicalTurnId, userMessageId,
        assistantMessageId, generation, completedAt, ordinal });
      const sourceId = hash(['turn-planning-v1', binding.ownerId, binding.botId, sessionId, logicalTurnId, userMessageId, ordinal]);
      return commit(evidence, sourceId, expectedRevision, hash(input), authorized,
        (state, now) => apply(state, input, sourceId, now), operationId ? state => {
          const operation = state.operations?.[operationId];
          if (!operation || operation.sessionId !== sessionId || operation.instanceId !== proof.instanceId
            || operation.userMessageId !== userMessageId || operation.generation !== generation
            || (operation.status !== 'pending' && operation.status !== 'saved'))
            throw Error('COMPANION_PLANNING_APPROVAL_REQUIRED');
          if (operation.status === 'saved') return false;
          operation.status = 'saved';
          return true;
        } : undefined);
    },
  };
}
