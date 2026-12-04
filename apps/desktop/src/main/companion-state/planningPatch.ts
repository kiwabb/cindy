import { z } from 'zod';
import { parsePrivatePlanningCommand, type PrivatePlanningItem } from './privatePlanning.js';

const patch = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('wish'), text: z.string().optional(), urgency: z.enum(['low', 'medium', 'high']).optional() }),
  z.strictObject({ kind: z.literal('date'), label: z.string().optional(), date: z.string().optional(), yearly: z.boolean().optional() }),
  z.strictObject({ kind: z.literal('letter'), text: z.string().optional(), occasion: z.enum(['anniversary', 'reunion', 'comfort', 'celebrate', 'apology', 'freeform']).optional(), content: z.string().optional() }),
  z.strictObject({ kind: z.literal('bucket'), text: z.string().optional(), category: z.enum(['general', 'travel', 'food', 'experience', 'milestone']).optional(), note: z.string().optional(), tags: z.array(z.string()).optional() }),
]);
const envelope = z.strictObject({ action: z.literal('patch'), id: z.string().regex(/^[a-f0-9]{64}$/), item: patch });

/** A patch is expanded to the existing validated put command before approval.
 * Never accept the model's scope, provenance or unchanged values as authority. */
export function parsePlanningPatch(input: unknown) {
  const result = envelope.safeParse(input);
  if (!result.success || Object.keys(result.data.item).length < 2) throw Error('COMPANION_PLANNING_INVALID_INPUT');
  return result.data;
}

export function expandPlanningPatch(input: ReturnType<typeof parsePlanningPatch>, existing: PrivatePlanningItem) {
  if (input.id !== existing.id || input.item.kind !== existing.kind) throw Error('COMPANION_PLANNING_INVALID_INPUT');
  const base = existing.kind === 'wish' ? { kind: existing.kind, text: existing.text, urgency: existing.urgency }
    : existing.kind === 'date' ? { kind: existing.kind, label: existing.label, date: existing.date, yearly: existing.yearly }
    : existing.kind === 'letter' ? { kind: existing.kind, text: existing.text, occasion: existing.occasion, content: existing.content }
    : { kind: existing.kind, text: existing.text, category: existing.category, note: existing.note, tags: existing.tags };
  return parsePrivatePlanningCommand({ action: 'put', id: existing.id, item: { ...base, ...input.item } });
}

const byName = z.discriminatedUnion('operation', [
  z.strictObject({ action: z.literal('by_name'), operation: z.literal('delete'), kind: z.enum(['wish', 'date', 'bucket']), name: z.string().trim().min(1).max(1000) }),
  z.strictObject({ action: z.literal('by_name'), operation: z.literal('patch'), kind: z.enum(['wish', 'date', 'bucket']), name: z.string().trim().min(1).max(1000), item: patch }),
  z.strictObject({ action: z.literal('by_name'), operation: z.literal('status'), kind: z.enum(['wish', 'bucket']), name: z.string().trim().min(1).max(1000), status: z.enum(['pending', 'fulfilled', 'dismissed', 'done', 'dropped']), note: z.string().max(1000).optional() }),
]);

export function parsePlanningByName(input: unknown) {
  const parsed = byName.safeParse(input);
  if (!parsed.success) throw Error('COMPANION_PLANNING_INVALID_INPUT');
  const value = parsed.data;
  if (value.operation === 'patch' && (value.item.kind !== value.kind || Object.keys(value.item).length < 2))
    throw Error('COMPANION_PLANNING_INVALID_INPUT');
  if (value.operation === 'status' && ((value.kind === 'wish' && !['pending', 'fulfilled', 'dismissed'].includes(value.status))
    || (value.kind === 'bucket' && !['pending', 'done', 'dropped'].includes(value.status))
    || (value.note !== undefined && (value.kind !== 'bucket' || value.status !== 'done'))))
    throw Error('COMPANION_PLANNING_INVALID_INPUT');
  return value;
}

/** Never guess when two records share a name. */
export function resolvePlanningByName(input: ReturnType<typeof parsePlanningByName>, items: readonly PrivatePlanningItem[]) {
  const matches = items.filter(item => item.kind === input.kind && (item.kind === 'date' ? item.label : item.text) === input.name);
  if (!matches.length) throw Error('COMPANION_PLANNING_ITEM_MISSING');
  if (matches.length !== 1) throw Error('COMPANION_PLANNING_AMBIGUOUS');
  const item = matches[0];
  if (input.operation === 'patch') return { item, command: expandPlanningPatch({ action: 'patch', id: item.id, item: input.item }, item) };
  if (input.operation === 'delete') return { item, command: parsePrivatePlanningCommand({ action: 'delete', id: item.id }) };
  return { item, command: parsePrivatePlanningCommand({ action: 'status', id: item.id, status: input.status, ...(input.note !== undefined ? { note: input.note } : {}) }) };
}
