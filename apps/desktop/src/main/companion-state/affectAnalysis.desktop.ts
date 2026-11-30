import { app } from 'electron';
import type { Session } from '@cindy/maker-core';
import {
  activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending,
  onAppSessionInvalidated, ownerScopedUserDataPath,
} from '../appSessionState.js';
import { getDeviceId } from '../authManager.js';
import { companionHomes } from '../companion-cloud/homes.js';
import { getSelfDeviceId } from '../device-link/index.js';
import { getDbClient } from '../localDb/client/current.js';
import { withBotProfileLocks } from '../maker-ipc/botProfileLock.js';
import { localCompanionBindingId } from '../maker-ipc/companionStateAssembly.js';
import { getDesktopSelectableCatalog } from '../maker-host/createDesktopProviderService.js';
import { requestExplicitUtilityText } from '../utility-model/oneShotCandidates.js';
import { bindCompanionAffectAnalysis } from './affectAnalysis.js';
import { createDesktopCompanionAdapters } from './desktop.js';

const route = Object.freeze({ providerId: 'openai', agentKind: 'codex' as const, model: 'gpt-6.2-sol' });

function assertPersonalSubscription() {
  const provider = getDesktopSelectableCatalog().providers.find(entry => entry.id === route.providerId);
  const codex = provider?.routing.codex;
  if (provider?.source !== 'builtin' || provider.auth.method !== 'oauth'
    || provider.access?.kind !== 'subscription' || provider.access.product !== 'ChatGPT'
    || codex?.authStrategy !== 'oauth-passthrough' || codex.upstream !== 'https://chatgpt.com/backend-api/codex'
    || (codex.wireProtocol !== undefined && codex.wireProtocol !== 'openai-responses')
    || !provider.models.codex?.some(model => model.id === route.model))
    throw Error('COMPANION_AFFECT_SUBSCRIPTION_UNAVAILABLE');
}

/** Main-owned activation. The caller must supply live owner consent for this
 * exact bot, independent of the bot's chat engine or provider. No startup bind. */
export async function bindDesktopCompanionAffectAnalysis(input: {
  selection: 'local-openai-gpt-6.2-sol';
  ownerId: string;
  botId: string;
  session: Session;
  getSession(id: string): Session | undefined;
  assertAuthorized(): void;
  reportFailure(): void;
}) {
  if (process.platform !== 'darwin' || input.selection !== 'local-openai-gpt-6.2-sol')
    throw Error('COMPANION_AFFECT_ROUTE_NOT_APPROVED');
  const { ownerId, botId, session, getSession, assertAuthorized, reportFailure } = input;
  const ownerEpoch = activeOwnerScopeKey();
  const ownerRoot = ownerScopedUserDataPath();
  const profile = app.getPath('userData');
  const db = getDbClient(), instanceId = session.instanceId;
  const deviceId = localCompanionBindingId(profile, getDeviceId());
  const binding = { ownerId, botId, ownerEpoch, sessionId: session.id, instanceId, deviceId };
  let disposed = false;
  const assertCurrent = () => {
    if (disposed || isAppSessionBoundaryPending() || getActiveAppSession().dataOwnerId !== ownerId
      || activeOwnerScopeKey() !== ownerEpoch || db !== getDbClient() || ownerRoot !== ownerScopedUserDataPath()
      || app.getPath('userData') !== profile || localCompanionBindingId(profile, getDeviceId()) !== deviceId
      || getSession(session.id) !== session || session.instanceId !== instanceId
      || session.getStatus() !== 'active' || session.remoteHostId || session.agentDeviceId)
      throw Error('COMPANION_AFFECT_SCOPE_CHANGED');
    assertAuthorized();
    const homes = companionHomes.snapshot();
    const home = homes.actors.find(actor => actor.externalId === botId)?.homeDeviceId;
    if (homes.demotedBotIds.includes(botId) || (home && home !== getSelfDeviceId()))
      throw Error('COMPANION_AFFECT_SCOPE_CHANGED');
  };
  assertCurrent();
  const adapters = createDesktopCompanionAdapters(binding, { assertCurrent });
  await adapters.assertCanonical();
  const analysis = bindCompanionAffectAnalysis({
    session, binding, ownerRoot, assertCurrent, verify: adapters.verify, reportFailure,
    withCanonicalWrite: write => withBotProfileLocks([botId], async () => {
      await adapters.assertCanonical();
      return write();
    }),
    async request(prompt, signal) {
      await adapters.assertCanonical();
      assertCurrent(); signal.throwIfAborted(); assertPersonalSubscription();
      const response = await requestExplicitUtilityText(prompt, {
        ...route, source: 'companion-affect', sessionId: session.id, signal,
        timeoutMs: 30_000, maxTokens: 512, singleSubscriptionAttempt: true,
        async beforeDispatch(dispatch) {
          await adapters.assertCanonical();
          assertCurrent(); signal.throwIfAborted(); assertPersonalSubscription();
          if (dispatch.providerId !== route.providerId || dispatch.agentKind !== route.agentKind || dispatch.model !== route.model)
            throw Error('COMPANION_AFFECT_ROUTE_CHANGED');
          return true;
        },
      });
      await adapters.assertCanonical();
      assertCurrent(); signal.throwIfAborted(); assertPersonalSubscription();
      if (!response.ok || response.providerId !== route.providerId || response.model !== route.model)
        throw Error('COMPANION_AFFECT_SUBSCRIPTION_UNAVAILABLE');
      return response.text;
    },
  });
  const unsubscribe: Array<() => void> = [];
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    analysis.dispose();
    for (const release of unsubscribe) release();
  };
  unsubscribe.push(onAppSessionInvalidated(dispose), session.onStatusChange(status => {
    if (status !== 'active') dispose();
  }), companionHomes.onChange(() => {
    try { assertCurrent(); } catch { dispose(); }
  }));
  return { dispose, read: analysis.read };
}
