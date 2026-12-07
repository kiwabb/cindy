export interface PersonalMemorySessionAdmission {
  sessionId: string;
  accepting: boolean;
  pending: Set<Promise<void>>;
}
const sessions = new Map<string, PersonalMemorySessionAdmission>();

/** A binding owns this lease; closing admission is synchronous and drain never waits for queued gate work. */
export function registerPersonalMemorySession(sessionId: string) {
  if (sessions.has(sessionId)) throw new Error('COMPANION_SESSION_FENCE_EXISTS');
  const fence: PersonalMemorySessionAdmission = { sessionId, accepting: true, pending: new Set() };
  sessions.set(sessionId, fence);
  return {
    quiesce(): Promise<void> {
      fence.accepting = false;
      return Promise.allSettled([...fence.pending]).then(() => undefined);
    },
    close(): void {
      fence.accepting = false;
      if (sessions.get(sessionId) === fence) sessions.delete(sessionId);
    },
  };
}

export function capturePersonalMemorySession(sessionId: string): PersonalMemorySessionAdmission {
  const fence = sessions.get(sessionId);
  if (!fence?.accepting) throw new Error('COMPANION_SESSION_QUIESCING');
  return fence;
}

export function enterPersonalMemorySession(fence: PersonalMemorySessionAdmission): () => void {
  if (!fence.accepting || sessions.get(fence.sessionId) !== fence) throw new Error('COMPANION_SESSION_QUIESCING');
  const { promise, resolve } = Promise.withResolvers<void>();
  fence.pending.add(promise);
  return () => { fence.pending.delete(promise); resolve(); };
}
