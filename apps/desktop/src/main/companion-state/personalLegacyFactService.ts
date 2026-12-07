import { randomUUID } from 'node:crypto';
import {
  changesOf, factSourceHash, factSourceId, validateFactRoute, validateFactSelection,
  MemoryError, type FactMutation, type FactRoute, type FactSource, type MakerMemoryStore,
} from '@cindy/maker-core';
import type { PersonalLegacyMemoryOperation } from './personalLegacyMemoryProtocol.js';

export type PersonalLegacyFactOperation = Exclude<Extract<PersonalLegacyMemoryOperation, { op: `fact${string}` }>,
  { op: 'factRevoke' | 'factRetireBot' }>;
interface Journal {
  scope(): string;
  revision(): number;
  bump(): void;
  sourceRevision(id: string, sourceHash: string): number;
  enqueue(id: string, sourceHash: string, payload: unknown): void;
  next(): { id: string; payload: string } | undefined;
  transition(id: string, expected: string, next: string): void;
  state(id: string, status: string, detail?: string): void;
  cancelPending(): void;
  inspect(): Array<{ id: string; status: string; detail: string }>;
}
type Payload = { source: FactSource; revision: number; route: FactRoute; selectionGeneration: string; assistantReply?: string };

export interface PersonalLegacyFactServiceOptions {
  ownerId: string;
  botId: string;
  canonicalSessionId: string;
  store: MakerMemoryStore;
  /** Synchronous owner/session/schema/selection check, under the caller's SQLite write fence. */
  assertCurrent(): void;
  bindSelection(previewRevision: string, route: FactRoute): string;
  assertSelection(generation: string, route: FactRoute): void;
}

export interface PersonalLegacyFactService {
  execute(operation: PersonalLegacyFactOperation): Promise<unknown>;
  dispose(): void;
}

/** Lives for one child-process owner, bot and canonical session. Model analysis stays in Main. */
export function createPersonalLegacyFactService(options: PersonalLegacyFactServiceOptions): PersonalLegacyFactService {
  const scope = Object.freeze({ ownerId: options.ownerId, botId: options.botId });
  const turns = new Map<string, Payload>();
  const claims = new Map<string, Payload>();
  let journal: Journal | undefined;
  let binding: { generation: string; route: FactRoute } | undefined;
  let disposed = false;

  const check = () => {
    if (disposed) throw new MemoryError('not-ready', 'Fact memory disposed');
    options.assertCurrent();
  };
  const bound = (generation: string): { journal: Journal; route: FactRoute } => {
    check();
    if (!binding || !journal || !generation || binding.generation !== generation)
      throw new MemoryError('not-ready', 'Fact memory selection changed');
    options.assertSelection(generation, binding.route);
    if (journal.scope() !== JSON.stringify([scope.ownerId, scope.botId]))
      throw new MemoryError('not-ready', 'Fact memory scope mismatch');
    return { journal, route: binding.route };
  };
  const retire = () => {
    // Other processes can already have pending work under the new generation.
    // Never cancel their shared journal; persisted jobs check their generation.
    turns.clear();
    claims.clear();
    binding = undefined;
  };

  async function execute(input: PersonalLegacyFactOperation): Promise<unknown> {
    check();
    if (input.op === 'factBind') {
      validateFactRoute(input.route);
      if (!input.previewRevision) throw new MemoryError('not-ready', 'Fact memory selection missing');
      const generation = options.bindSelection(input.previewRevision, input.route);
      check();
      if (binding && binding.generation === generation) {
        validateFactSelection(binding.route, input.route);
        options.assertSelection(generation, binding.route);
        return { selectionGeneration: generation };
      }
      if (binding) retire();
      await options.store.init();
      check();
      options.assertSelection(generation, input.route);
      if (!journal) journal = options.store.bindLegacyFactJournal(scope);
      binding = { generation, route: Object.freeze({ ...input.route }) };
      return { selectionGeneration: generation };
    }
    const current = bound(input.selectionGeneration);
    const ledger = current.journal;
    switch (input.op) {
      case 'factPrepare': {
        validateFactSelection(current.route, input.route);
        const source = input.source;
        if (source.origin !== 'user' || source.sessionId !== options.canonicalSessionId ||
            !source.logicalTurnId || !source.userMessageId || !Number.isSafeInteger(source.generation) ||
            source.generation < 1 || !source.userText.trim() || Buffer.byteLength(source.userText) > 32_768)
          throw new MemoryError('invalid-frontmatter', 'Invalid fact source');
        const token = randomUUID();
        const revision = ledger.sourceRevision(factSourceId(scope, source), factSourceHash(source));
        turns.set(token, { source: { ...source }, revision, route: current.route, selectionGeneration: input.selectionGeneration });
        check();
        return { token, generation: source.generation };
      }
      case 'factFinish': {
        if (!['completed', 'failed', 'cancelled'].includes(input.outcome))
          throw new Error('COMPANION_REQUEST_INVALID');
        const payload = turns.get(input.token);
        if (!payload || payload.source.generation !== input.generation)
          throw new MemoryError('version-conflict', 'Unknown or stale fact turn');
        turns.delete(input.token);
        if (input.outcome === 'completed' && payload.revision === ledger.revision()) {
          ledger.enqueue(factSourceId(scope, payload.source), factSourceHash(payload.source), {
            ...payload, assistantReply: input.assistantReply?.slice(0, 4096),
          });
        }
        check();
        return null;
      }
      case 'factClaim': {
        validateFactSelection(current.route, input.route);
        const job = ledger.next();
        if (!job) return null;
        const payload = JSON.parse(job.payload) as Payload;
        try { validateFactSelection(current.route, payload.route); }
        catch { ledger.state(job.id, 'conflict', 'route-changed'); return null; }
        if (payload.selectionGeneration !== input.selectionGeneration || payload.source.sessionId !== options.canonicalSessionId || payload.revision !== ledger.revision()) {
          ledger.state(job.id, 'conflict', 'memory-changed');
          return null;
        }
        try {
          const records = await options.store.list();
          bound(input.selectionGeneration);
          if (payload.revision !== ledger.revision()) {
            ledger.state(job.id, 'conflict', 'memory-changed');
            return null;
          }
          ledger.transition(job.id, 'preparing', 'analyzing');
          check();
          claims.set(job.id, payload);
          return { jobId: job.id, revision: payload.revision, route: payload.route,
            userText: payload.source.userText, assistantReply: payload.assistantReply,
            facts: records.filter(record => record.frontmatter.type === 'user') };
        } catch (error) {
          check();
          ledger.state(job.id, error instanceof MemoryError && error.code === 'version-conflict' ? 'conflict' : 'review', 'not-applied-or-partial');
          throw error;
        }
      }
      case 'factComplete': {
        const payload = claims.get(input.jobId);
        if (!payload) throw new MemoryError('version-conflict', 'Fact job is not analyzing');
        validateFactSelection(current.route, input.route);
        validateFactSelection(payload.route, input.route);
        if (payload.revision !== input.revision || payload.revision !== ledger.revision())
          throw new MemoryError('version-conflict', 'Fact source changed');
        try {
          const records = await options.store.list();
          bound(input.selectionGeneration);
          if (payload.revision !== ledger.revision()) throw new MemoryError('version-conflict', 'Fact source changed');
          const changes = changesOf(input.changes, payload.source, records);
          const mutations: FactMutation[] = [];
          for (const change of changes) {
            if (change.action === 'NOOP') continue;
            if (change.action === 'DELETE') { mutations.push({ delete: change.filename }); continue; }
            const name = change.action === 'ADD' ? `fact_${input.jobId.slice(0, 24)}_${change.name}` : change.filename.slice(5, -3);
            const provenance = JSON.stringify({ sessionId: payload.source.sessionId, turnId: payload.source.logicalTurnId,
              messageId: payload.source.userMessageId, quote: change.quote });
            mutations.push({ write: { type: 'user', name, title: change.title, description: change.description,
              body: `${change.body}\n\nSource: ${provenance}`, mode: change.action === 'ADD' ? 'create' : 'update' } });
          }
          ledger.transition(input.jobId, 'analyzing', 'applying');
          await options.store.commitLegacyFactMutations(payload.revision, mutations, () => { bound(input.selectionGeneration); });
          bound(input.selectionGeneration);
          ledger.state(input.jobId, 'done');
          claims.delete(input.jobId);
          return null;
        } catch (error) {
          check();
          const status = ledger.inspect().find(job => job.id === input.jobId)?.status;
          if (status === 'analyzing' || status === 'applying')
            ledger.state(input.jobId, error instanceof MemoryError && error.code === 'version-conflict' ? 'conflict' : 'review', 'not-applied-or-partial');
          claims.delete(input.jobId);
          throw error;
        }
      }
      case 'factFail':
        if (input.reason !== 'conflict' && input.reason !== 'review') throw new Error('COMPANION_REQUEST_INVALID');
        if (!claims.has(input.jobId)) throw new MemoryError('version-conflict', 'Fact job is not analyzing');
        ledger.transition(input.jobId, 'analyzing', input.reason);
        ledger.state(input.jobId, input.reason, 'not-applied');
        claims.delete(input.jobId);
        return null;
      case 'factInspect':
        return ledger.inspect();
      case 'factInvalidate':
        ledger.bump();
        ledger.cancelPending();
        return null;
      default:
        throw new Error('COMPANION_REQUEST_INVALID');
    }
  }

  return { execute, dispose() { disposed = true; turns.clear(); claims.clear(); binding = undefined; } };
}
