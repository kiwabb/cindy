import type { SessionSendResult } from '@cindy/maker-core';
import type { Binding, CompletedTurn } from './types.js';

interface NativeSession { id: string; instanceId: string; remoteHostId: string | null }
export interface CompanionTurnSource { logicalTurnId: string; userMessageId: string; userText: string; origin: 'user' }
export interface CompanionTurnObserver {
  binding: Binding; assertCurrent(): void;
  /** Must verify durable user/assistant rows before any analysis or state mutation. */
  completed(turn: CompletedTurn, source: CompanionTurnSource, assistantText: string | undefined): Promise<void>;
  reportFailure(error?: unknown): void;
}
export type CompanionPlanningSettlement =
  | { status: 'saved' | 'conflict' | 'unconfirmed' }
  | { status: 'not_saved'; reason: 'turn_failed' | 'assistant_missing' | 'messages_not_durable' | 'authority_revoked' | 'not_accepted' };

type StagedPlanningObserver = Omit<CompanionTurnObserver, 'reportFailure'> & {
  settled(result: CompanionPlanningSettlement): void;
};

function planningFailure(error: unknown): CompanionPlanningSettlement {
  const code = error instanceof Error ? error.message : undefined;
  if (code === 'COMPANION_CAS_CONFLICT') return { status: 'conflict' };
  if (code === 'COMPANION_PLANNING_TURN_NOT_DURABLE') return { status: 'not_saved', reason: 'messages_not_durable' };
  if (code === 'COMPANION_PLANNING_SCOPE_CHANGED' || code === 'COMPANION_TERMINAL_PROOF_REVOKED'
    || code === 'COMPANION_CANONICAL_CHANGED' || code === 'COMPANION_OWNER_CHANGED')
    return { status: 'not_saved', reason: 'authority_revoked' };
  // A generic storage exception does not prove whether the atomic write happened.
  return { status: 'unconfirmed' };
}

function settlePlanning(observer: StagedPlanningObserver, result: CompanionPlanningSettlement): void {
  try { observer.settled(result); } catch { /* Presentation cannot change or repeat the storage outcome. */ }
}

const completions = new WeakMap<CompletedTurn, () => void>();
/** In-process evidence minted only by the trusted wrapper plus product-terminal path. */
export function assertCompanionCompletion(proof: CompletedTurn, candidate: CompletedTurn = proof): void {
  const current = completions.get(proof);
  if (!current || (Object.keys(proof) as Array<keyof CompletedTurn>).some(key => candidate[key] !== proof[key]))
    throw new Error('COMPANION_TERMINAL_PROOF_REQUIRED');
  current();
}
type TurnBinding = { observer: CompanionTurnObserver; turns: Map<number, CompanionTurnSource> };
const bindings = new WeakMap<NativeSession, TurnBinding>();
const affectBindings = new WeakMap<NativeSession, TurnBinding>();
interface OwnerTurn {
  source: CompanionTurnSource;
  generation: number;
  instanceId: string;
  terminal: boolean;
  staged?: StagedPlanningObserver;
  affect?: TurnBinding;
}
const ownerTurns = new WeakMap<NativeSession, OwnerTurn>();

/** A separate observer for an explicitly approved tool operation; never activates analysis. */
export function captureCompanionOwnerTurn(session: NativeSession, generation: number) {
  const turn = ownerTurns.get(session);
  if (!turn || turn.terminal || turn.generation !== generation) return;
  const assertCurrent = () => {
    if (turn.terminal || ownerTurns.get(session) !== turn || session.instanceId !== turn.instanceId)
      throw Error('COMPANION_PLANNING_TURN_CHANGED');
  };
  const assertCanStage = () => {
    assertCurrent();
    if (turn.staged) throw Error('COMPANION_PLANNING_STAGE_INVALID');
  };
  return { userMessageId: turn.source.userMessageId, assertCurrent, assertCanStage, stage(observer: StagedPlanningObserver) {
    assertCanStage();
    if (session.id !== observer.binding.sessionId || turn.instanceId !== observer.binding.instanceId)
      throw Error('COMPANION_PLANNING_STAGE_INVALID');
    observer.assertCurrent();
    turn.staged = { ...observer, binding: Object.freeze({ ...observer.binding }) };
  } };
}

export function bindCompanionStateTurns(session: NativeSession, observer: CompanionTurnObserver, lane: 'state' | 'affect' = 'state'): () => void {
  const registry = lane === 'affect' ? affectBindings : bindings;
  observer.assertCurrent();
  if (session.remoteHostId || session.id !== observer.binding.sessionId || session.instanceId !== observer.binding.instanceId || registry.has(session))
    throw new Error('COMPANION_SESSION_BINDING_INVALID');
  const binding = { observer: { ...observer, binding: Object.freeze({ ...observer.binding }) }, turns: new Map<number, CompanionTurnSource>() };
  registry.set(session, binding);
  return () => { if (registry.get(session) === binding) registry.delete(session); binding.turns.clear(); };
}
/** Uses the existing trusted source classifier; no new channel/text-based authority inference. */
export async function withCompanionStateTurn(session: NativeSession, source: CompanionTurnSource | undefined,
  dispatch: (reserved?: (generation: number) => void) => Promise<SessionSendResult>): Promise<SessionSendResult> {
  if (!source || session.remoteHostId) return dispatch();
  const binding = bindings.get(session);
  const affect = affectBindings.get(session);
  const frozenSource = Object.freeze(structuredClone(source));
  const instanceId = session.instanceId;
  let ownerTurn: OwnerTurn | undefined;
  let generation: number | undefined, accepted = false;
  try {
    const result = await dispatch(value => {
      if (Number.isSafeInteger(value) && value >= 0 && generation === undefined && session.instanceId === instanceId) {
        ownerTurn = { source: frozenSource, generation: value, instanceId, terminal: false, affect };
        ownerTurns.set(session, ownerTurn);
      }
      if (!binding) { generation = value; return; }
      try {
        binding.observer.assertCurrent();
        if (bindings.get(session) !== binding || session.instanceId !== binding.observer.binding.instanceId
          || !Number.isSafeInteger(value) || value < 0 || generation !== undefined || binding.turns.has(value))
          throw new Error('COMPANION_RESERVATION_INVALID');
        generation = value; binding.turns.set(value, frozenSource);
      } catch {
        if (generation !== undefined) binding.turns.delete(generation);
        binding.observer.reportFailure();
      }
    });
    accepted = result.accepted; return result;
  } finally {
    if (!accepted) {
      if (ownerTurn && ownerTurns.get(session) === ownerTurn && !ownerTurn.terminal) {
        ownerTurns.delete(session);
        if (ownerTurn.staged) settlePlanning(ownerTurn.staged, { status: 'not_saved', reason: 'not_accepted' });
      }
      if (generation !== undefined) binding?.turns.delete(generation);
    }
  }
}

function complete(session: NativeSession, observer: CompanionTurnObserver, stillBound: () => boolean,
  generation: number, source: CompanionTurnSource, assistantMessageId: string, completedAt: number, assistantText?: string, cleanup?: () => void) {
  try {
    const current = () => {
      if (!stillBound() || session.instanceId !== observer.binding.instanceId)
        throw new Error('COMPANION_TERMINAL_PROOF_REVOKED');
      observer.assertCurrent();
    };
    current();
    const turn: CompletedTurn = Object.freeze({ ...observer.binding, logicalTurnId: source.logicalTurnId, generation,
      userMessageId: source.userMessageId, assistantMessageId, status: 'completed', source: 'owner-private', completedAt });
    completions.set(turn, current);
    try {
      void observer.completed(turn, source, assistantText).catch(error => observer.reportFailure(error)).finally(() => {
        completions.delete(turn);
        cleanup?.();
      });
    } catch (error) { completions.delete(turn); throw error; }
  } catch (error) { cleanup?.(); observer.reportFailure(error); }
}

/** Only the existing product-terminal classifier calls this, never raw vendor done. */
export function finishCompanionStateTurn(session: NativeSession, generation: number,
  outcome: 'completed' | 'failed', assistantMessageId?: string, assistantText?: string): void {
  const bound = bindings.get(session), source = bound?.turns.get(generation);
  bound?.turns.delete(generation);
  const owner = ownerTurns.get(session);
  const activeOwner = owner?.generation === generation && !owner.terminal ? owner : undefined;
  const pending = activeOwner?.staged;
  if (activeOwner) {
    activeOwner.terminal = true;
    activeOwner.staged = undefined;
    if (!pending || outcome !== 'completed' || !assistantMessageId) ownerTurns.delete(session);
  }

  if (outcome !== 'completed' || !assistantMessageId) {
    if (pending) settlePlanning(pending, {
      status: 'not_saved', reason: outcome === 'failed' ? 'turn_failed' : 'assistant_missing',
    });
    return;
  }

  const at = Date.now();
  if (bound && source) complete(session, bound.observer, () => bindings.get(session) === bound, generation, source, assistantMessageId, at);
  if (activeOwner?.affect && assistantText?.trim()) {
    const affect = activeOwner.affect;
    complete(session, affect.observer, () => affectBindings.get(session) === affect, generation,
      activeOwner.source, assistantMessageId, at, assistantText);
  }
  if (activeOwner && pending) {
    complete(session, {
      ...pending,
      async completed(turn, source) {
        await pending.completed(turn, source, undefined);
        settlePlanning(pending, { status: 'saved' });
      },
      reportFailure: error => settlePlanning(pending, planningFailure(error)),
    }, () => ownerTurns.get(session) === activeOwner, generation, activeOwner.source, assistantMessageId, at, undefined,
    () => { if (ownerTurns.get(session) === activeOwner) ownerTurns.delete(session); });
  }
}
