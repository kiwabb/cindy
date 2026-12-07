import type { FactSource, FactTurnToken, SessionSendResult } from '@cindy/maker-core';

interface NativeFactSession { id: string; instanceId: string; remoteHostId: string | null }
interface NativeFactQueue {
  prepare(source: FactSource): FactTurnToken | Promise<FactTurnToken>;
  finish(token: FactTurnToken, outcome: 'completed' | 'failed' | 'cancelled', generation: number, assistantReply?: string): void | Promise<void>;
  drain(): Promise<void>;
  dispose(): void;
}
interface Binding {
  queue: NativeFactQueue;
  assertCurrent(): void;
  reportFailure(): void;
  afterDrain?(): Promise<unknown>;
  finishes: Promise<void>;
  turns: Map<number, Promise<FactTurnToken | null>>;
}
const bindings = new WeakMap<NativeFactSession, Binding>();

/** Host-only, exact live Session binding. No persisted global switch or renderer-supplied scope. */
export function bindNativeFactMemory(session: NativeFactSession, queue: NativeFactQueue,
  assertCurrent: () => void, reportFailure: () => void, afterDrain?: () => Promise<unknown>): () => void {
  assertCurrent();
  if (session.remoteHostId || bindings.has(session)) throw new Error('Unsupported fact memory binding');
  const binding: Binding = { queue, assertCurrent, reportFailure, afterDrain, turns: new Map(), finishes: Promise.resolve() };
  bindings.set(session, binding);
  return () => {
    if (bindings.get(session) === binding) bindings.delete(session);
    binding.turns.clear();
    queue.dispose();
  };
}

/** Compose with the real send transaction; preserve its UserMessage and all send callbacks. */
export async function withNativeFactMemoryTurn(
  session: NativeFactSession,
  source: Omit<FactSource, 'generation' | 'sessionId'> | undefined,
  dispatch: (reserved?: (generation: number) => void) => Promise<SessionSendResult>,
): Promise<SessionSendResult> {
  const binding = source && bindings.get(session);
  if (!binding) return dispatch();
  let generation: number | undefined;
  let accepted = false;
  try {
    const result = await dispatch(value => {
      try {
        binding.assertCurrent();
        generation = value;
        const prepared = Promise.resolve().then(() => {
          binding.assertCurrent();
          return binding.queue.prepare({ ...source!, sessionId: session.id, generation: value });
        }).catch(() => { binding.reportFailure(); return null; });
        binding.turns.set(value, prepared);
      } catch { binding.reportFailure(); }
    });
    accepted = result.accepted;
    return result;
  } finally {
    if (!accepted && generation !== undefined) finishNativeFactMemoryTurn(session, generation, 'failed');
  }
}

/** A successful transport receipt can still lack a user-facing assistant reply. */
export function settleNativeFactReply(
  session: NativeFactSession, generation: number, reply: string, resultKind: unknown,
): void {
  const synthetic = resultKind === 'pi/extension_command' || resultKind === 'pi/managed_package_receipt';
  finishNativeFactMemoryTurn(session, generation, reply.trim() && !synthetic ? 'completed' : 'failed', reply);
}

/** Called by the existing product-terminal classifier, never directly by a vendor done event. */
export function finishNativeFactMemoryTurn(session: NativeFactSession, generation: number,
  outcome: 'completed' | 'failed', assistantReply?: string): void {
  const binding = bindings.get(session);
  const prepared = binding?.turns.get(generation);
  if (!binding || !prepared) return;
  binding.turns.delete(generation);
  binding.finishes = binding.finishes.then(async () => {
    const token = await prepared;
    if (!token) return;
    binding.assertCurrent();
    await binding.queue.finish(token, outcome, generation, assistantReply);
    if (outcome === 'completed') {
      void binding.queue.drain().then(() => binding.afterDrain?.()).catch(() => binding.reportFailure());
    }
  }).catch(() => binding.reportFailure());
}

/** Accept only the host's verified desktop context (direct send or trusted queue receipt).
 * Never derive user facts from the final wire prompt, assistant text or channel metadata. */
export function readNativeFactUserSource(
  context: { origin: { kind: string }; rawChannelText?: string } | undefined,
  persisted: { clientId: string; autoResume?: boolean; sourcePlugin?: unknown; botTaskCoordination?: unknown; sharedTaskAuthor?: unknown } | null | undefined,
  retryUserClientId: string | undefined,
  queue?: { ordinary: boolean; authoredText: unknown; remote: boolean },
): { messageId: string; text: string } | undefined {
  if (!persisted?.clientId || persisted.autoResume || retryUserClientId || persisted.sourcePlugin
    || persisted.botTaskCoordination || persisted.sharedTaskAuthor || (context && context.origin.kind !== 'desktop')) return undefined;
  // Ordinary queue text is stamped by trusted input admission and carried in the Main-only
  // AUTO_REVIEW_SOURCE_CONTENT symbol. The Pi-command receipt is not a general chat identity.
  const text = context?.rawChannelText ?? (queue?.ordinary && !queue.remote ? queue.authoredText : undefined);
  if (typeof text !== 'string' || !text.trim()) return undefined;
  return { messageId: persisted.clientId, text };
}
