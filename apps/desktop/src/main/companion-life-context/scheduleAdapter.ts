import { createHash } from 'node:crypto';
import type { CompanionLifeScheduleSlot } from '../maker-ipc/companionLifeSchedule.js';
import {
  selectCompanionLifeContext, type CompanionLifeContextSnapshot, type LifeContextInput,
} from './sceneInput.js';

type Slot = Readonly<Pick<CompanionLifeScheduleSlot, 'date' | 'timezone' | 'start' | 'end'>>;
interface Binding {
  readonly ownerRoot: string;
  readonly botHome: string;
  readonly soulSha256: string;
}

export interface CompanionSceneForGeneration {
  readonly version: 1;
  readonly sceneId: string;
  readonly soulSha256: string;
  readonly slot: Slot;
  readonly context: CompanionLifeContextSnapshot;
}

type ReadRequest = Binding & {
  readonly slot: Slot;
  readonly at: number;
};
export type ReadCompanionScheduleScene = (input: ReadRequest) => CompanionSceneForGeneration | undefined;

const sceneAuthorities = new WeakMap<CompanionSceneForGeneration, { binding: Binding; read: ReadCompanionScheduleScene }>();

/** Recheck the original host grant. A serialized or cloned scene cannot carry it. */
export function isCurrentCompanionScene(
  scene: CompanionSceneForGeneration,
  request: Pick<ReadRequest, 'soulSha256' | 'slot' | 'at'>,
  owner?: Pick<Binding, 'ownerRoot' | 'botHome'>,
): boolean {
  const authority = sceneAuthorities.get(scene);
  return authority?.read({ ...authority.binding, ...owner, ...request }) === scene;
}

const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function contains(slot: Slot, at: number): boolean {
  if (!Number.isSafeInteger(at) || !timePattern.test(slot.start)
    || !(timePattern.test(slot.end) || slot.end === '24:00') || slot.end <= slot.start) return false;
  // The caller reaches here only after validating the matching named zone through Intl.
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: slot.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(at).map(({ type, value }) => [type, value]));
  const time = `${parts.hour}:${parts.minute}`;
  return slot.date === `${parts.year}-${parts.month}-${parts.day}` && slot.start <= time && time < slot.end;
}

function sameSlot(left: Slot, right: Slot): boolean {
  return left.date === right.date && left.timezone === right.timezone
    && left.start === right.start && left.end === right.end;
}

/**
 * Managed-host port before generation. Capture one approved slot and retain it
 * outside the model-written plan. Only the generator payload is portable.
 */
export function prepareCompanionScheduleScene(input: {
  readonly binding: Binding;
  readonly slot: Slot;
  readonly selection: LifeContextInput;
  readonly isCurrent: () => boolean;
}): { readonly generatorInput: CompanionSceneForGeneration; readonly read: ReadCompanionScheduleScene } | undefined {
  const binding = { ...input.binding };
  if (!binding.ownerRoot || !binding.botHome || !/^[a-f0-9]{64}$/.test(binding.soulSha256) || !input.isCurrent()) return;
  const context = selectCompanionLifeContext(input.selection);
  if (!context || input.slot.timezone !== context.city.timezone || !contains(input.slot, context.targetAt)) return;
  const { date, timezone, start, end } = input.slot;
  const slot = Object.freeze({ date, timezone, start, end });
  const sceneId = createHash('sha256').update(JSON.stringify([binding, slot, context])).digest('hex');
  const generatorInput = Object.freeze({ version: 1 as const, sceneId, soulSha256: binding.soulSha256, slot, context });
  const records = context.weather ? [context.weather, ...context.publicItems] : context.publicItems;
  const read: ReadCompanionScheduleScene = (request) => {
    if (!input.isCurrent() || request.ownerRoot !== binding.ownerRoot || request.botHome !== binding.botHome
      || request.soulSha256 !== binding.soulSha256 || !sameSlot(request.slot, slot)
      || request.at < context.capturedAt || !Number.isFinite(new Date(request.at).getTime()) || !contains(slot, request.at)) return;
    // Expiry discards the entire shared snapshot. Neither consumer can silently
    // retrieve or select different sources for the same generation.
    if (records.some(record => request.at >= record.source.validUntil
      || request.at < record.startsAt || request.at >= record.endsAt
      || (record.kind === 'weather-observation' && request.at < record.source.sampledAt))) return;
    return generatorInput;
  };
  sceneAuthorities.set(generatorInput, { binding, read });
  return Object.freeze({ generatorInput, read });
}
