import { validateFactRoute } from '@cindy/maker-core';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { assertPrivateCompanionStore } from './privateCompanionStore.js';
import type { FactAnalysisPort, FactRoute, MakerMemoryStore, Session } from '@cindy/maker-core';
import { bindNativeMemoryTurn } from './nativeMemoryTurn.js';
import { bindNativeFactMemory } from './nativeFactMemory.js';
import type { CompanionStateAssemblyInput, bindDesktopCompanionState } from './companionStateAssembly.js';
import type { createProtectedMemoryRuntimeBinding } from './protectedMemoryRuntimeBinding.js';
import { isPersonalSharedSchema155 } from '../cindy-make/personalSharedSchema.js';
import { registerPersonalMemorySession } from '../companion-state/personalMemorySessionFence.js';
import { registerSessionProviderChangeFence } from '../maker-host/session-provider-store.js';

export interface CompanionMemorySelection { ownerId: string; botId: string; sessionId: string; route: FactRoute; companionState?: boolean; authorizationGeneration?: string }
export interface CompanionMemoryRuntimeDeps {
  owner(): { id: string; epoch: string; root: string } | null;
  session(id: string): Session | undefined;
  readBot(id: string): Promise<{ canonicalSessionId: string | null; deleting: boolean; projectMode: boolean } | null>;
  store(botId: string): Promise<MakerMemoryStore>;
  provider(sessionId: string): string | null;
  analysis(sessionId: string, route: FactRoute, assertCurrent: () => void): FactAnalysisPort;
  protectedBinding?(input: { botId: string; route: FactRoute; authorizationGeneration?: string; analysis: FactAnalysisPort; assertCurrent(): void; onCommitted(): void }): Promise<Awaited<ReturnType<typeof createProtectedMemoryRuntimeBinding>> | null>;
  state?(input: CompanionStateAssemblyInput): ReturnType<typeof bindDesktopCompanionState>;
  refresh(sessionId: string): Promise<unknown>;
  revokeRoute?(selection: CompanionMemorySelection): Promise<void>;
  reportFailure(): void;
}
/** Only explicit Main activation populates selections. No startup configuration scan or model calls. */
export class CompanionMemoryRuntime {
  private readonly selections = new Map<string, { selection: CompanionMemorySelection; epoch: string }>();
  private readonly bindings = new Map<string, { instanceId: string; routeKey: string; isQuiescing(): boolean; dispose(): void; revoke(): Promise<void>; authorizationEpoch: string; assertCurrent(): void }>();
  private readonly preparing = new Map<string, Promise<void>>();
  constructor(private readonly deps: CompanionMemoryRuntimeDeps) {}
  async activate(input: CompanionMemorySelection): Promise<void> {
    const owner = this.deps.owner();
    validateFactRoute(input.route);
    if (!owner || owner.id !== input.ownerId) throw new Error('COMPANION_MEMORY_SCOPE_OR_ROUTE_INVALID');
    if (input.route.protocol === 'openai-responses' && !['127.0.0.1','localhost','[::1]'].includes(new URL(input.route.baseUrl!).hostname))
      throw new Error('COMPANION_MEMORY_SCOPE_OR_ROUTE_INVALID');
    if (this.selections.has(input.sessionId)) throw new Error('COMPANION_MEMORY_ALREADY_ENABLED');
    const selected = { selection: structuredClone(input), epoch: owner.epoch };
    this.selections.set(input.sessionId, selected);
    try { await this.ensure(input.sessionId); }
    catch (error) { if (this.selections.get(input.sessionId) === selected) this.selections.delete(input.sessionId); throw error; }
  }
  hasSelection(sessionId: string): boolean { return this.selections.has(sessionId); }
  /** Local document settings borrow an existing private binding, never activate it. */
  captureDocumentAuthorization(ownerId: string, botId: string, sessionId: string) {
    const entry = this.selections.get(sessionId);
    const active = this.bindings.get(sessionId);
    if (!entry || !active || entry.selection.ownerId !== ownerId || entry.selection.botId !== botId) return;
    const isLocal = () => {
      const session = this.deps.session(sessionId);
      return !!session && !session.remoteHostId && !session.agentDeviceId && !entry.selection.route.agentDeviceId;
    };
    if (!isLocal()) return;
    const assertCurrent = () => {
      active.assertCurrent();
      if (!isLocal()) throw Error('COMPANION_DOCUMENT_LOCAL_BINDING_REQUIRED');
    };
    assertCurrent();
    return { authorizationEpoch: active.authorizationEpoch, assertCurrent };
  }
  ensure(sessionId: string): Promise<void> {
    if (!this.selections.has(sessionId)) return Promise.resolve();
    const pending = this.preparing.get(sessionId);
    if (pending) return pending;
    const work = this.bind(sessionId).finally(() => { if (this.preparing.get(sessionId) === work) this.preparing.delete(sessionId); });
    this.preparing.set(sessionId, work); return work;
  }
  private async bind(sessionId: string): Promise<void> {
    const config = this.selections.get(sessionId)!;
    const { selection, epoch } = config;
    const session = this.deps.session(sessionId);
    const owner = this.deps.owner();
    const chat = session && {
      engine: session.agentKind, model: session.model, providerId: this.deps.provider(sessionId),
      device: session.agentDeviceId ?? null,
    };
    const independentAnalysis = selection.route.protocol === 'cindy-subscription' && !selection.route.agentDeviceId;
    let boundStore: MakerMemoryStore | undefined;
    let disposed = false;
    let quiescing = false;
    const current = () => {
      const live = this.deps.owner();
      if (disposed || quiescing || !session || !owner || this.selections.get(sessionId) !== config || live?.id !== selection.ownerId
        || live.epoch !== epoch || this.deps.session(sessionId) !== session || session.getStatus() !== 'active'
        || !chat || session.remoteHostId || !['codex', 'pi'].includes(session.agentKind)
        || session.agentKind !== chat.engine || session.model !== chat.model
        || this.deps.provider(sessionId) !== chat.providerId || (session.agentDeviceId ?? null) !== chat.device
        || (!independentAnalysis && (chat.engine !== 'codex' || chat.model !== selection.route.model
          || chat.providerId !== selection.route.providerId || chat.device !== (selection.route.agentDeviceId ?? null)))
        || (chat.engine === 'pi' && chat.device)) throw new Error('COMPANION_MEMORY_BINDING_STALE');
      if (boundStore) assertPrivateCompanionStore(owner!.root, selection.botId, boundStore.getStorageIdentity());
    };
    current();
    // Older peers can still serve ordinary chat. Do not attach unsupported recall
    // or extraction, and retry capability negotiation on a later real send.
    if (session!.supportsHostTurnContext === false) {
      this.bindings.get(sessionId)?.dispose();
      return;
    }
    const verifyCanonicalSession = async () => {
      const bot = await this.deps.readBot(selection.botId);
      current();
      if (!bot || bot.deleting || !bot.projectMode || bot.canonicalSessionId !== sessionId
        || path.resolve(session!.workDir) !== path.join(owner!.root, 'bots', selection.botId, 'workspace'))
        throw new Error('COMPANION_PRIVATE_BOT_REQUIRED');
    };
    await verifyCanonicalSession();
    const binding = this.bindings.get(sessionId);
    const routeKey = JSON.stringify(chat);
    if (binding?.instanceId === session!.instanceId && binding.routeKey === routeKey && !binding.isQuiescing()) return;
    binding?.dispose();
    const sessionFence = isPersonalSharedSchema155() ? registerPersonalMemorySession(sessionId) : undefined;
    let unregisterQuiesce: (() => void) | undefined;
    let unregisterRoute: (() => void) | undefined;
    let unregisterProvider: (() => void) | undefined;
    let routeRevocation: Promise<void> | undefined;
    try {
      if (sessionFence) unregisterQuiesce = session!.registerStatusQuiesce(() => {
        quiescing = true;
        return sessionFence.quiesce();
      });
      if (sessionFence) {
        if (!this.deps.revokeRoute) throw new Error('COMPANION_ROUTE_FENCE_REQUIRED');
        unregisterRoute = session!.registerRouteChangeFence(next => {
          if ((next.model === undefined || next.model === chat!.model) &&
              (next.providerId === undefined || next.providerId === chat!.providerId) &&
              (next.agentKind === undefined || next.agentKind === chat!.engine) &&
              (next.agentDeviceId === undefined || next.agentDeviceId === chat!.device)) return Promise.resolve();
          quiescing = true;
          routeRevocation ??= sessionFence.quiesce().then(() => this.deps.revokeRoute!(selection));
          return routeRevocation;
        });
        unregisterProvider = registerSessionProviderChangeFence(sessionId, next => session!.fenceRouteChange(next));
      }
    } catch (error) { unregisterQuiesce?.(); unregisterRoute?.(); unregisterProvider?.(); sessionFence?.close(); throw error; }
    let installed = false;
    try {
    let refreshing = false;
    const analysis = this.deps.analysis(sessionId, selection.route, current);
    const protectedBinding = await this.deps.protectedBinding?.({ botId: selection.botId, route: selection.route,
      authorizationGeneration: selection.authorizationGeneration, analysis, assertCurrent: current, onCommitted: () => { refreshing = chat?.engine === 'codex'; } });
    current();
    const store = protectedBinding ? undefined : await this.deps.store(selection.botId);
    if (store) { boundStore = store; current(); }
    const queue = protectedBinding?.queue ?? await store!.createFactMemory({
      scope: { ownerId: selection.ownerId, botId: selection.botId },
      selectedRoute: selection.route,
      port: {
        route: analysis.route,
        analyze: async input => {
          await verifyCanonicalSession();
          const result = await analysis.analyze(input);
          await verifyCanonicalSession();
          return result;
        },
      },
      assertCurrentScope: current,
      onCommitted: () => { refreshing = chat?.engine === 'codex'; },
      selectionGeneration: selection.authorizationGeneration,
      reportFailure: this.deps.reportFailure,
    });
    const key = (value: string) => createHash('sha256').update(value).digest('hex');
    let unbindHidden: (() => void) | undefined;
    let unbindFacts: (() => void) | undefined;
    let state: Awaited<ReturnType<typeof bindDesktopCompanionState>> | undefined;
    let unsubscribe = () => {};
    const dispose = () => {
      if (disposed) return; disposed = true;
      state?.dispose(); unbindFacts?.(); unbindHidden?.(); queue.dispose(); protectedBinding?.dispose(); unsubscribe(); unregisterQuiesce?.(); unregisterRoute?.(); unregisterProvider?.(); sessionFence?.close();
      if (this.bindings.get(sessionId)?.instanceId === session!.instanceId) this.bindings.delete(sessionId);
    };
    const revoke = async () => {
      quiescing = true;
      if ('revoke' in queue && typeof queue.revoke === 'function') await queue.revoke();
      dispose();
    };
    try {
      current();
      if (selection.companionState === true) {
        if (!this.deps.state) throw Error('COMPANION_STATE_ASSEMBLY_UNAVAILABLE');
        state = await this.deps.state({ ownerId: selection.ownerId, ownerEpoch: epoch, botId: selection.botId,
          session: session!, route: selection.route, assertCurrent: current, reportFailure: this.deps.reportFailure });
      }
      await verifyCanonicalSession();
      unbindHidden = bindNativeMemoryTurn({ session: session!, ownerId: selection.ownerId, botId: selection.botId,
        directory: path.join(owner!.root, 'companion-memory', key(selection.botId), key(sessionId)), memory: protectedBinding?.memory ?? store!, assertCurrent: current, contribute: state?.contribute });
      unbindFacts = bindNativeFactMemory(session!, queue, current, this.deps.reportFailure, async () => {
        if (!refreshing) return;
        refreshing = false;
        current();
        await this.deps.refresh(sessionId);
      });
      unsubscribe = session!.onStatusChange(status => { if (status !== 'active') dispose(); });
      current();
      this.bindings.set(sessionId, { instanceId: session!.instanceId, routeKey, isQuiescing: () => quiescing, dispose, revoke,
        authorizationEpoch: randomUUID(), assertCurrent: current });
      installed = true;
    } catch (error) { dispose(); throw error; }
    } finally {
      if (!installed) { unregisterQuiesce?.(); unregisterRoute?.(); unregisterProvider?.(); sessionFence?.close(); }
    }
  }
  async deactivate(sessionId: string, revoke = false): Promise<void> {
    const binding = this.bindings.get(sessionId);
    if (revoke && binding) await binding.revoke();
    this.selections.delete(sessionId);
    binding?.dispose();
  }
  async deleteBot(botId: string): Promise<void> {
    for (const [id, entry] of this.selections) if (entry.selection.botId === botId) await this.deactivate(id);
  }
  dispose(): void {
    for (const id of [...this.selections.keys()]) { this.selections.delete(id); this.bindings.get(id)?.dispose(); }
  }
}
