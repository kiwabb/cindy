import { isDbTransportOutcomeUnknown } from '../localDb/client/DbTransport.js';

interface PublicationGate {
  ownerScope: string;
  ownerId: string;
  requireLease?: () => Promise<void>;
  blocked: boolean;
  drained: boolean;
  releaseRequested: boolean;
  unknownOutcome: boolean;
  ownerWorkerTerminated: boolean;
  pending: Map<Promise<void>, PublicationBinding | undefined>;
  unknownBindings: Array<PublicationBinding | undefined>;
}

interface PublicationBinding {
  sessionId: string;
  scheduleId: string;
}
type Transition = { drain(): Promise<void>; release(): void };

export class PersonalOutreachUnknownOutcomeError extends Error {
  readonly code = 'PERSONAL_OUTREACH_OUTCOME_UNKNOWN';
  constructor() {
    super('Personal publication outcome remains unknown');
    this.name = 'PersonalOutreachUnknownOutcomeError';
  }
}

let current: PublicationGate | undefined;
let pendingOwnerWorkerFence = false;
let pendingOwnerId: string | undefined;
let ownerWorkerTerminationConfirmed = false;
const homeTransitions = new Map<string, number>();
const sessionTransitions = new Map<string, number>();
const scheduleTransitions = new Map<string, number>();
const transitionKey = (ownerScope: string, id: string) => JSON.stringify([ownerScope, id]);

export function isPersonalHomeTransitionPending(ownerScope: string): boolean {
  return homeTransitions.has(ownerScope);
}

/** Install only for the verified owner, and retain it until its worker is drained. */
export function installPersonalOutreachPublicationGate(
  ownerScope: string, ownerId: string, requireLease?: () => Promise<void>,
): () => void {
  if (current || (pendingOwnerWorkerFence && pendingOwnerId !== ownerId)) {
    throw new Error('Previous personal publication gate is not closed');
  }
  const gate: PublicationGate = { ownerScope, ownerId, requireLease, blocked: false, pending: new Map(), unknownBindings: [],
    drained: false, releaseRequested: false, unknownOutcome: false, ownerWorkerTerminated: false };
  current = gate;
  return () => {
    if (current !== gate) return;
    if (gate.pending.size || (gate.unknownOutcome && !gate.ownerWorkerTerminated)) {
      throw new Error('Personal publications are not safely drained');
    }
    if (pendingOwnerWorkerFence && !gate.ownerWorkerTerminated) {
      gate.releaseRequested = true;
      return;
    }
    current = undefined;
  };
}

/** Verify process ownership before any companion generation or ledger operation. */
export async function requirePersonalOutreachLease(ownerScope: string): Promise<void> {
  const gate = current;
  if (!gate || gate.blocked || gate.ownerScope !== ownerScope || !gate.requireLease) {
    throw new Error('Personal publication admission is closed');
  }
  await gate.requireLease();
  if (current !== gate || gate.blocked || gate.ownerScope !== ownerScope) {
    throw new Error('Personal publication admission is closed');
  }
}

/** Synchronously reject new work; return whether admission was already blocked. */
export function blockPersonalOutreachPublications(): boolean {
  const alreadyBlocked = current?.blocked ?? false;
  if (current) current.blocked = true;
  return alreadyBlocked;
}

/** Only after the old owner DbClient has confirmed all worker connections exited. */
export function confirmPersonalOutreachOwnerWorkerTerminated(): void {
  if (current && !current.blocked) throw new Error('Personal publication admission is not blocked');
  if (current) current.ownerWorkerTerminated = true;
  ownerWorkerTerminationConfirmed = true;
}

/** An accepted publication requires a worker-exit fence on owner change. */
export function personalOutreachNeedsWorkerFence(): boolean {
  return pendingOwnerWorkerFence;
}

/** Block new admissions synchronously; the caller commits home state only after drain. */
export function beginPersonalHomeTransition(ownerScope: string): { drain(): Promise<void>; release(): void } {
  homeTransitions.set(ownerScope, (homeTransitions.get(ownerScope) ?? 0) + 1);
  let drained = false;
  let released = false;
  return {
    async drain() {
      const gate = current?.ownerScope === ownerScope ? current : undefined;
      if (gate) {
        await Promise.all([...gate.pending.keys()]);
        if (gate.unknownOutcome && !gate.ownerWorkerTerminated) throw new PersonalOutreachUnknownOutcomeError();
      }
      drained = true;
    },
    release() {
      if (released) return;
      if (!drained) throw new Error('Home transition publications are not drained');
      released = true;
      const remaining = (homeTransitions.get(ownerScope) ?? 0) - 1;
      if (remaining > 0) homeTransitions.set(ownerScope, remaining);
      else homeTransitions.delete(ownerScope);
    },
  };
}

function beginScopedTransition(
  ownerScope: string, id: string, transitions: Map<string, number>, field: keyof PublicationBinding,
): Transition {
  const key = transitionKey(ownerScope, id);
  transitions.set(key, (transitions.get(key) ?? 0) + 1);
  let drained = false;
  let released = false;
  return {
    async drain() {
      const gate = current?.ownerScope === ownerScope ? current : undefined;
      if (gate) {
        const matches = (binding: PublicationBinding | undefined) => !binding || binding[field] === id;
        await Promise.all([...gate.pending].filter(([, binding]) => matches(binding)).map(([promise]) => promise));
        if (!gate.ownerWorkerTerminated && gate.unknownBindings.some(matches)) {
          throw new PersonalOutreachUnknownOutcomeError();
        }
      }
      drained = true;
    },
    release() {
      if (released) return;
      if (!drained) throw new Error('Personal publication transition is not drained');
      released = true;
      const remaining = (transitions.get(key) ?? 0) - 1;
      if (remaining > 0) transitions.set(key, remaining);
      else transitions.delete(key);
    },
  };
}

/** Close the session admission before mutating its queue or conversation epoch. */
export function beginPersonalSessionTransition(ownerScope: string, sessionId: string): Transition {
  return beginScopedTransition(ownerScope, sessionId, sessionTransitions, 'sessionId');
}

/** Close the schedule admission before completing pause, deletion or cancellation. */
export function beginPersonalScheduleTransition(ownerScope: string, scheduleId: string): Transition {
  return beginScopedTransition(ownerScope, scheduleId, scheduleTransitions, 'scheduleId');
}
export function personalOutreachHasUnknownOutcome(): boolean {
  return !!current?.unknownOutcome && !current.ownerWorkerTerminated;
}

/** Used only by a verified same-owner repair after admission is blocked and drained. */
export function releasePersonalOutreachForSameOwnerRepair(ownerScope: string): void {
  const gate = current;
  if (!gate) return;
  if (gate.ownerScope !== ownerScope || !gate.blocked || !gate.drained || gate.pending.size || gate.unknownOutcome) {
    throw new Error('Personal publication gate cannot be released for owner repair');
  }
  current = undefined;
}

/** Await after the old owner DbClient worker has been confirmed terminated. */
export async function drainPersonalOutreachPublications(): Promise<void> {
  const gate = current;
  if (!gate) {
    if (ownerWorkerTerminationConfirmed) {
      pendingOwnerWorkerFence = false;
      pendingOwnerId = undefined;
    }
    return;
  }
  if (!gate.blocked) throw new Error('Personal publication admission is not blocked');
  await Promise.all([...gate.pending.keys()]);
  if (gate.unknownOutcome && !gate.ownerWorkerTerminated) {
    throw new PersonalOutreachUnknownOutcomeError();
  }
  gate.drained = true;
  if (gate.ownerWorkerTerminated) {
    pendingOwnerWorkerFence = false;
    pendingOwnerId = undefined;
    if (gate.releaseRequested && current === gate) current = undefined;
  }
}

export async function withPersonalOutreachPublication<T>(
  ownerScope: string, action: () => Promise<T>, binding?: PublicationBinding,
): Promise<T> {
  const gate = current;
  if (gate?.requireLease) await gate.requireLease();
  if (!gate || current !== gate || gate.blocked || gate.ownerScope !== ownerScope || homeTransitions.has(ownerScope) ||
      (binding && (sessionTransitions.has(transitionKey(ownerScope, binding.sessionId)) ||
        scheduleTransitions.has(transitionKey(ownerScope, binding.scheduleId))))) {
    throw new Error('Personal publication admission is closed');
  }
  if (!binding) {
    const prefix = `[${JSON.stringify(ownerScope)},`;
    if ([...sessionTransitions.keys(), ...scheduleTransitions.keys()].some(key => key.startsWith(prefix))) {
      throw new Error('Personal publication admission is closed');
    }
  }
  if (!gate.ownerWorkerTerminated && gate.unknownBindings.some(previous =>
    !previous || !binding || previous.sessionId === binding.sessionId || previous.scheduleId === binding.scheduleId)) {
    throw new PersonalOutreachUnknownOutcomeError();
  }
  pendingOwnerWorkerFence = true;
  pendingOwnerId = gate.ownerId;
  ownerWorkerTerminationConfirmed = false;
  const { promise, resolve } = Promise.withResolvers<void>();
  gate.pending.set(promise, binding);
  try {
    return await action();
  } catch (error) {
    if (isDbTransportOutcomeUnknown(error)) {
      gate.unknownOutcome = true;
      gate.unknownBindings.push(binding);
    }
    throw error;
  } finally {
    gate.pending.delete(promise);
    resolve();
  }
}
