import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Session } from '@cindy/maker-core';
import { expect, it, vi } from 'vitest';
import { bindDesktopCompanionAffectAnalysis } from '../affectAnalysis.desktop.js';
import { finishCompanionStateTurn, withCompanionStateTurn } from '../nativeTurns.js';

const f = vi.hoisted(() => ({
  root: '', ownerId: 'owner', invalidate: undefined as (() => void) | undefined, db: {}, upstream: 'https://chatgpt.com/backend-api/codex',
  dispatch: vi.fn(), canonical: vi.fn(async () => {}), verify: vi.fn(async () => true),
}));
vi.mock('electron', () => ({ app: { getPath: () => f.root } }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => f.ownerId, getActiveAppSession: () => ({ dataOwnerId: f.ownerId }),
  isAppSessionBoundaryPending: () => false, onAppSessionInvalidated: (listener: () => void) => {
    f.invalidate = listener;
    return () => { f.invalidate = undefined; };
  },
  ownerScopedUserDataPath: () => f.root,
}));
vi.mock('../../authManager.js', () => ({ getDeviceId: () => 'device' }));
vi.mock('../../companion-cloud/homes.js', () => ({ companionHomes: {
  snapshot: () => ({ actors: [], demotedBotIds: [] }), onChange: () => () => {},
} }));
vi.mock('../../device-link/index.js', () => ({ getSelfDeviceId: () => null }));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => f.db }));
vi.mock('../../maker-ipc/companionStateAssembly.js', () => ({ localCompanionBindingId: () => 'local-device' }));
vi.mock('../desktop.js', () => ({ createDesktopCompanionAdapters: () => ({ assertCanonical: f.canonical, verify: f.verify }) }));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({
  getDesktopSelectableCatalog: () => ({ providers: [{
    id: 'openai', source: 'builtin', auth: { method: 'oauth' }, access: { kind: 'subscription', product: 'ChatGPT' },
    routing: { codex: { upstream: f.upstream, authStrategy: 'oauth-passthrough' } },
    models: { codex: [{ id: 'gpt-6.2-sol' }] },
  }] }),
}));
vi.mock('../../utility-model/oneShotCandidates.js', () => ({ requestExplicitUtilityText: f.dispatch }));

it.runIf(process.platform !== 'darwin')('rejects non-Mac deployment before binding', async () => {
  await expect(bindDesktopCompanionAffectAnalysis({
    selection: 'local-openai-gpt-6.2-sol', ownerId: 'owner', botId: 'bot',
    session: {} as Session, getSession: () => undefined, assertAuthorized() {}, reportFailure() {},
  })).rejects.toThrow('COMPANION_AFFECT_ROUTE_NOT_APPROVED');
  expect(f.dispatch).not.toHaveBeenCalled();
});

it.runIf(process.platform === 'darwin')('pins the Desktop analysis to one native subscription attempt and revokes late evidence', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'companion-affect-desktop-fixture-')));
  f.root = root;
  const session = {
    id: 'session', instanceId: 'instance', remoteHostId: null, agentDeviceId: null, agentKind: 'pi', model: 'ordinary-chat-model',
    getStatus: () => 'active', onStatusChange: () => () => {},
  } as unknown as Session;
  const selected = { providerId: 'openai', agentKind: 'codex', model: 'gpt-6.2-sol' };
  const reportFailure = vi.fn();
  const result = { ok: true, ...selected, text: JSON.stringify({
    sentiment: 'neutral', intensity: 0, topic: 'fixture', summary: '', followUp: false,
  }) };
  const accept = async (generation: number) => {
    await withCompanionStateTurn(session, {
      logicalTurnId: 'turn-' + generation, userMessageId: 'user-' + generation, userText: 'fixture input', origin: 'user',
    }, async reserve => { reserve?.(generation); return { accepted: true }; });
    finishCompanionStateTurn(session, generation, 'completed', 'assistant-' + generation, 'fixture output');
  };
  const bound = await bindDesktopCompanionAffectAnalysis({
    selection: 'local-openai-gpt-6.2-sol', ownerId: 'owner', botId: 'bot', session,
    getSession: () => session, assertAuthorized() {}, reportFailure,
  });
  try {
    expect(f.dispatch).not.toHaveBeenCalled();
    f.upstream = 'http://127.0.0.1:19000/v1';
    await accept(1);
    await vi.waitFor(() => expect(reportFailure).toHaveBeenCalledTimes(1));
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(await bound.read()).toEqual([]);

    f.upstream = 'https://chatgpt.com/backend-api/codex';
    f.dispatch.mockImplementationOnce(async (_prompt, options) => {
      expect(options).toMatchObject({ ...selected, singleSubscriptionAttempt: true });
      await expect(options.beforeDispatch({ ...selected, providerId: 'xd' })).rejects.toThrow('COMPANION_AFFECT_ROUTE_CHANGED');
      await expect(options.beforeDispatch({ ...selected, model: 'different-model' })).rejects.toThrow('COMPANION_AFFECT_ROUTE_CHANGED');
      await expect(options.beforeDispatch(selected)).resolves.toBe(true);
      await expect(options.beforeDispatch(selected)).resolves.toBe(true);
      return result;
    });
    await accept(2);
    await vi.waitFor(async () => expect(await bound.read()).toHaveLength(1));
    expect(session.model).toBe('ordinary-chat-model');

    f.dispatch.mockImplementationOnce(async (_prompt, options) => {
      await expect(options.beforeDispatch(selected)).resolves.toBe(true);
      // Model transport may return even after the owner was switched away.
      f.ownerId = 'other';
      return result;
    });
    await accept(3);
    await vi.waitFor(() => expect(reportFailure).toHaveBeenCalledTimes(2));
    f.ownerId = 'owner';
    expect(await bound.read()).toHaveLength(1);
    expect(f.dispatch).toHaveBeenCalledTimes(2);

    f.dispatch.mockImplementationOnce(async (_prompt, options) => {
      await expect(options.beforeDispatch(selected)).resolves.toBe(true);
      f.invalidate?.();
      expect(options.signal.aborted).toBe(true);
      return result;
    });
    await accept(4);
    await vi.waitFor(() => {
      expect(f.dispatch).toHaveBeenCalledTimes(3);
      expect(f.invalidate).toBeUndefined();
    }, { timeout: 4000 });
    await expect(bound.read()).rejects.toMatchObject({ name: 'AbortError' });
    await accept(5);
    expect(f.dispatch).toHaveBeenCalledTimes(3);
  } finally {
    bound.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
