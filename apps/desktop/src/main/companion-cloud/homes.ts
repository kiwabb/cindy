/** Which computer runs each companion (cloud-companions.md §3), fed by chatServer register(). */
import {
  EMPTY_COMPANION_CLOUD_SNAPSHOT,
  type CompanionCloudActor,
  type CompanionCloudSnapshot,
} from '../../shared/companionCloud.js';
import { chatRejection, errorCode, type CompanionApi, type CompanionLog } from './types.js';
import { beginPersonalHomeTransition } from '../scheduler-host/personalOutreachPublicationGate.js';

export type CompanionHomeListener = (snapshot: CompanionCloudSnapshot) => void;

export function createCompanionHomeRegistry() {
  let live = EMPTY_COMPANION_CLOUD_SNAPSHOT;
  // Shadowed ids persisted per owner: demotion holds even before the first successful
  // /me + /actors, while the server is unreachable, or when the feature is off.
  let persisted: readonly string[] = [];
  let snapshot = EMPTY_COMPANION_CLOUD_SNAPSHOT;
  const listeners = new Set<CompanionHomeListener>();
  // Mask old-owner reads immediately; the new owner's homes publish only after draining.
  let ownerBinding: { owner: () => string; loadPersisted: () => readonly string[] } | null = null;
  let boundOwner: string | null = null;
  let ownerPending = false;
  let resetPending = 0;
  let tail: Promise<void> = Promise.resolve();
  let lastOperation = tail;
  const pending: Array<{ gates: Array<{ drain(): Promise<void>; release(): void }>; commit(): void }> = [];
  const flush = (): Promise<void> => {
    const operation = tail.then(async () => {
      while (pending.length) {
        const item = pending[0]!;
        await Promise.all(item.gates.map(gate => gate.drain()));
        item.commit();
        for (const gate of item.gates) gate.release();
        pending.shift();
      }
    });
    lastOperation = operation;
    tail = operation.then(() => undefined, () => undefined);
    return operation;
  };
  const enqueue = (owners: readonly (string | null)[], commit: () => void): Promise<void> => {
    const gates = [...new Set(owners.filter((owner): owner is string => owner !== null))]
      .map(owner => beginPersonalHomeTransition(owner));
    pending.push({ gates, commit });
    return flush();
  };
  const sync = () => {
    if (!ownerBinding) return;
    const owner = ownerBinding.owner();
    if (owner === boundOwner) return;
    const previous = boundOwner;
    const binding = ownerBinding;
    const transition = enqueue([previous, owner], () => {
      if (ownerBinding !== binding || binding.owner() !== owner) return;
      live = EMPTY_COMPANION_CLOUD_SNAPSHOT;
      try { persisted = [...new Set(binding.loadPersisted())].sort(); } catch { persisted = []; }
      ownerPending = false;
      emit(true);
    });
    boundOwner = owner;
    // Do not expose either owner's homes while the old publications drain.
    ownerPending = true;
    snapshot = EMPTY_COMPANION_CLOUD_SNAPSHOT;
    void transition.catch(() => {});
  };
  const current = () => { sync(); return resetPending ? EMPTY_COMPANION_CLOUD_SNAPSHOT : snapshot; };
  const actorOf = (botId: string) => current().actors.find(actor => actor.externalId === botId);
  const emit = (force = false) => {
    const demotedBotIds = [...new Set([...live.demotedBotIds, ...persisted])].sort();
    const next = ownerPending || resetPending ? EMPTY_COMPANION_CLOUD_SNAPSHOT : { ...live, actors: live.actors.map(actor => ({ ...actor })), demotedBotIds };
    if (!force && JSON.stringify(next) === JSON.stringify(snapshot)) return;
    snapshot = next;
    for (const listener of listeners) {
      try { listener(snapshot); } catch { /* one listener never blocks the others */ }
    }
  };
  const registry = {
    /** Live state plus persisted shadows (demotedBotIds is their union). */
    snapshot: current,
    update(next: CompanionCloudSnapshot, expectedOwner?: string | null, isCurrent?: () => boolean): Promise<void> {
      sync();
      const owner = expectedOwner === undefined ? boundOwner : expectedOwner;
      const copy = { ...next, actors: next.actors.map(actor => ({ ...actor })), demotedBotIds: [...next.demotedBotIds] };
      return enqueue([owner], () => {
        if (owner !== boundOwner || (ownerBinding && ownerBinding.owner() !== owner) || (isCurrent && !isCurrent())) return;
        live = copy; emit();
      });
    },
    /** Replace the persisted shadow set (loaded at owner start, rewritten when demotion changes). */
    setPersistedShadows(ids: readonly string[], expectedOwner?: string | null, isCurrent?: () => boolean): Promise<void> {
      sync();
      const owner = expectedOwner === undefined ? boundOwner : expectedOwner;
      const next = [...new Set(ids)].sort();
      return enqueue([owner], () => {
        if (owner !== boundOwner || (ownerBinding && ownerBinding.owner() !== owner) || (isCurrent && !isCurrent())) return;
        persisted = next; emit();
      });
    },
    persistedShadows: () => { sync(); return ownerPending || resetPending ? [] : persisted; },
    reset(expectedOwner?: string | null): Promise<void> {
      sync();
      const owner = expectedOwner === undefined ? boundOwner : expectedOwner;
      if (owner !== boundOwner || (ownerBinding && ownerBinding.owner() !== owner)) return Promise.resolve();
      resetPending += 1;
      const transition = enqueue([owner], () => {
        resetPending -= 1;
        if (owner !== boundOwner || (ownerBinding && ownerBinding.owner() !== owner)) { emit(); return; }
        live = EMPTY_COMPANION_CLOUD_SNAPSHOT; persisted = []; emit();
      });
      emit();
      return transition;
    },
    ownerScope: () => { sync(); return boundOwner; },
    settled: () => { sync(); return pending.length ? flush() : lastOperation; },
    /** Scope the registry to the active data owner (process-wide instance). */
    bindOwner(owner: () => string, loadPersisted: () => readonly string[]) {
      const firstBinding = ownerBinding === null;
      ownerBinding = { owner, loadPersisted };
      if (firstBinding) boundOwner = owner();
      else sync();
    },
    isEnabled: () => current().enabled,
    /** Home device of a registered companion; undefined when this account has no actor for it. */
    homeOf: (botId: string): string | null | undefined => actorOf(botId)?.homeDeviceId,
    /** True when the feature is off, the companion has no home yet, or this computer is its home. */
    isHomeHere(botId: string): boolean {
      const view = current();
      if (ownerPending || resetPending) return false;
      if (!view.enabled) return true;
      const home = actorOf(botId)?.homeDeviceId;
      return !home || home === view.selfDeviceId;
    },
    actorIdFor: (botId: string): string | null => actorOf(botId)?.id ?? null,
    /** The local copy of a companion that runs elsewhere (or in another install): hidden, never runs here. */
    isShadowed: (botId: string): boolean => { const view = current(); return ownerPending || resetPending > 0 || view.demotedBotIds.includes(botId); },
    onChange(listener: CompanionHomeListener): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return registry;
}

export type CompanionHomeRegistry = ReturnType<typeof createCompanionHomeRegistry>;

/** Process-wide registry; chatServer resets it when its account/endpoint instance ends. */
export const companionHomes = createCompanionHomeRegistry();

/** True while this computer's copy of the companion is demoted (its home is elsewhere). */
export function isCompanionShadowed(botId: string): boolean {
  return companionHomes.isShadowed(botId);
}

/**
 * Copies already barred from running here do not occupy the local Cindy singleton. Absence
 * from the cloud alone proves nothing: a new local companion may not have registered yet.
 * A shadowed copy homed here (including a pending/failed take-over or another installation)
 * still reserves its identity. Keep this read-only; histories and profiles stay untouched.
 */
export function inactiveCompanionCopyIds(view: CompanionCloudSnapshot): string[] {
  if (!view.enabled || !view.selfDeviceId) return [];
  return view.demotedBotIds.filter(id => {
    const actor = view.actors.find(candidate => candidate.externalId === id);
    return !actor || (!!actor.homeDeviceId && actor.homeDeviceId !== view.selfDeviceId);
  });
}

interface HomeActor { id: string; kind: string; externalId: string; homeDeviceId?: string | null; disabled?: boolean }

/**
 * First registration only: claim companions whose home is still empty for this
 * computer (compare-and-set against null). A conflict means another computer won;
 * adopt its answer. Mutates `actors` with the resulting homes.
 */
export async function registerCompanionHomes(input: {
  api: CompanionApi;
  selfDeviceId: string;
  actors: HomeActor[];
  botIds: string[];
  isDemoted: (botId: string) => boolean;
  log?: CompanionLog;
}): Promise<void> {
  for (const botId of input.botIds) {
    const actor = input.actors.find(a => a.kind === 'bot' && a.externalId === botId);
    if (!actor || actor.disabled || actor.homeDeviceId != null || input.isDemoted(botId)) continue;
    try {
      const result = await input.api<{ homeDeviceId?: string | null }>(`/actors/${actor.id}`, 'PATCH',
        { homeDeviceId: input.selfDeviceId, expectedHomeDeviceId: null });
      actor.homeDeviceId = result?.homeDeviceId ?? input.selfDeviceId;
    } catch (error) {
      const conflict = chatRejection(error, 409, 'HOME_DEVICE_CONFLICT');
      if (conflict) actor.homeDeviceId = typeof conflict.homeDeviceId === 'string' ? conflict.homeDeviceId : null;
      else input.log?.warn('Companion home registration will retry', { actorId: actor.id, code: errorCode(error) });
    }
  }
}

export function companionSnapshot(input: {
  enabled: boolean;
  selfDeviceId: string | null;
  humanActorId: string | null;
  actors: Array<HomeActor & { name: string; avatar?: string | null }>;
  demotedBotIds?: string[];
  profileFailure?: (botId: string) => CompanionCloudActor['profileFailure'];
}): CompanionCloudSnapshot {
  // Retired actors (deleted on their home) are not companions any more.
  const actors: CompanionCloudActor[] = input.actors.filter(a => a.kind === 'bot' && !a.disabled).map(a => ({
    id: a.id, externalId: a.externalId, name: a.name, avatar: a.avatar ?? null, homeDeviceId: a.homeDeviceId ?? null,
    ...(input.profileFailure?.(a.externalId) ? { profileFailure: input.profileFailure(a.externalId) } : {}),
  }));
  return { enabled: input.enabled, selfDeviceId: input.selfDeviceId, humanActorId: input.humanActorId, actors,
    demotedBotIds: [...(input.demotedBotIds ?? [])].sort() };
}
