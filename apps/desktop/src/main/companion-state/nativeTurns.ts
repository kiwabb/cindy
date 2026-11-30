import type { SessionSendResult } from '@cindy/maker-core';
import type { Binding, CompletedTurn } from './types.js';

interface NativeSession { id: string; instanceId: string; remoteHostId: string | null }
export interface CompanionTurnSource { logicalTurnId: string; userMessageId: string; userText: string; origin: 'user' }
export interface CompanionTurnObserver {
  binding: Binding; assertCurrent(): void;
  /** Must verify durable user/assistant rows before any analysis or state mutation. */
  completed(turn: CompletedTurn, source: CompanionTurnSource): Promise<void>;
  reportFailure(): void;
}
const completions = new WeakMap<CompletedTurn, () => void>();
/** In-process evidence minted only by the trusted wrapper plus product-terminal path. */
export function assertCompanionCompletion(proof: CompletedTurn, candidate: CompletedTurn = proof): void {
  const current = completions.get(proof);
  if (!current || (Object.keys(proof) as Array<keyof CompletedTurn>).some(key => candidate[key] !== proof[key]))
    throw new Error('COMPANION_TERMINAL_PROOF_REQUIRED');
  current();
}
const bindings = new WeakMap<NativeSession, { observer: CompanionTurnObserver; turns: Map<number, CompanionTurnSource> }>();
interface OwnerTurn {
  source: CompanionTurnSource;
  generation: number;
  instanceId: string;
  terminal: boolean;
  staged?: CompanionTurnObserver;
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
  return { assertCurrent, assertCanStage, stage(observer: CompanionTurnObserver) {
    assertCanStage();
    if (session.id !== observer.binding.sessionId || turn.instanceId !== observer.binding.instanceId)
      throw Error('COMPANION_PLANNING_STAGE_INVALID');
    observer.assertCurrent();
    turn.staged = { ...observer, binding: Object.freeze({ ...observer.binding }) };
  } };
}

export function bindCompanionStateTurns(session: NativeSession, observer: CompanionTurnObserver): () => void {
  observer.assertCurrent();
  if (session.remoteHostId || session.id !== observer.binding.sessionId || session.instanceId !== observer.binding.instanceId || bindings.has(session))
    throw new Error('COMPANION_SESSION_BINDING_INVALID');
  const binding = { observer: { ...observer, binding: Object.freeze({ ...observer.binding }) }, turns: new Map<number, CompanionTurnSource>() };
  bindings.set(session, binding);
  return () => { if (bindings.get(session) === binding) bindings.delete(session); binding.turns.clear(); };
}
/** Uses the existing trusted source classifier; no new channel/text-based authority inference. */
export async function withCompanionStateTurn(session: NativeSession, source: CompanionTurnSource | undefined,
  dispatch: (reserved?: (generation: number) => void) => Promise<SessionSendResult>): Promise<SessionSendResult> {
  if (!source || session.remoteHostId) return dispatch();
  const binding = bindings.get(session);
  const frozenSource = Object.freeze(structuredClone(source));
  const instanceId = session.instanceId;
  let ownerTurn: OwnerTurn | undefined;
  let generation: number | undefined, accepted = false;
  try {
    const result = await dispatch(value => {
      if (Number.isSafeInteger(value) && value >= 0 && generation === undefined && session.instanceId === instanceId) {
        ownerTurn = { source: frozenSource, generation: value, instanceId, terminal: false };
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
      if (ownerTurn && ownerTurns.get(session) === ownerTurn) ownerTurns.delete(session);
      if (generation !== undefined) binding?.turns.delete(generation);
    }
  }
}

function complete(session: NativeSession, observer: CompanionTurnObserver, stillBound: () => boolean,
  generation: number, source: CompanionTurnSource, assistantMessageId: string, completedAt: number, cleanup?: () => void) {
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
      void observer.completed(turn, source).catch(() => observer.reportFailure()).finally(() => {
        completions.delete(turn);
        cleanup?.();
      });
    } catch (error) { completions.delete(turn); throw error; }
  } catch { cleanup?.(); observer.reportFailure(); }
}

/** Only the existing product-terminal classifier calls this, never raw vendor done. */
export function finishCompanionStateTurn(session: NativeSession, generation: number,
  outcome: 'completed' | 'failed', assistantMessageId?: string): void {
  const bound = bindings.get(session), source = bound?.turns.get(generation);
  bound?.turns.delete(generation);
  const owner = ownerTurns.get(session);
  const staged = owner?.generation === generation && !owner.terminal ? owner : undefined;
  if (staged) {
    staged.terminal = true;
    if (!staged.staged || outcome !== 'completed' || !assistantMessageId) ownerTurns.delete(session);
  }
  if (outcome !== 'completed' || !assistantMessageId) return;
  const at = Date.now();
  if (bound && source) complete(session, bound.observer, () => bindings.get(session) === bound, generation, source, assistantMessageId, at);
  if (staged?.staged) {
    const observer = staged.staged;
    staged.staged = undefined;
    complete(session, observer, () => ownerTurns.get(session) === staged, generation, staged.source, assistantMessageId, at,
      () => { if (ownerTurns.get(session) === staged) ownerTurns.delete(session); });
  }
}
