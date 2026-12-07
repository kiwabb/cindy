import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { SessionRouteChange } from '@cindy/maker-core';
import { capturePersonalMemorySession, enterPersonalMemorySession } from '../../companion-state/personalMemorySessionFence.js';

vi.mock('../../cindy-make/personalSharedSchema.js', () => ({ isPersonalSharedSchema155: () => true }));
vi.mock('../privateCompanionStore.js', () => ({ assertPrivateCompanionStore: () => {} }));
vi.mock('../nativeMemoryTurn.js', () => ({ bindNativeMemoryTurn: () => () => {} }));
vi.mock('../nativeFactMemory.js', () => ({ bindNativeFactMemory: () => () => {} }));
import { CompanionMemoryRuntime } from '../companionMemoryRuntime.js';

it.each(['independent', 'chat-bound'] as const)('drains an in-flight fact commit before revoking a changed %s route', async kind => {
  const root = path.resolve('/route-fence-owner');
  let routeHook: ((next: SessionRouteChange) => Promise<void>) | undefined;
  const session = {
    id: 'session', instanceId: 'instance', workDir: path.join(root, 'bots', 'bot', 'workspace'),
    agentKind: 'codex', model: 'chat-model', getStatus: () => 'active',
    registerStatusQuiesce: () => () => {},
    registerRouteChangeFence: (hook: (next: SessionRouteChange) => Promise<void>) => { routeHook = hook; return () => { routeHook = undefined; }; },
    onStatusChange: () => () => {},
  };
  const route = kind === 'independent'
    ? { providerId: 'openai', model: 'analysis-model', protocol: 'cindy-subscription' as const }
    : { providerId: 'openai', model: 'chat-model', protocol: 'openai-responses' as const, baseUrl: 'http://127.0.0.1:1/v1' };
  const queue = { dispose: vi.fn() };
  const revokeRoute = vi.fn(async () => {});
  const runtime = new CompanionMemoryRuntime({
    owner: () => ({ id: 'owner', epoch: 'epoch', root }), session: () => session as never,
    readBot: async () => ({ canonicalSessionId: 'session', deleting: false, projectMode: true }),
    store: async () => ({ getStorageIdentity: () => ({}), createFactMemory: async () => queue } as never),
    provider: () => 'openai', analysis: () => ({ route, analyze: async () => ({ route, changes: [] }) }),
    revokeRoute, refresh: async () => true, reportFailure: vi.fn(),
  });
  try {
    await runtime.activate({ ownerId: 'owner', botId: 'bot', sessionId: 'session', route, authorizationGeneration: 'preview-revision' });
    const hook = routeHook!;
    await hook({ model: 'chat-model' });
    expect(revokeRoute).not.toHaveBeenCalled();
    const leave = enterPersonalMemorySession(capturePersonalMemorySession('session'));
    const changing = hook({ model: 'new-chat-model' });
    await Promise.resolve();
    expect(revokeRoute).not.toHaveBeenCalled();
    expect(() => capturePersonalMemorySession('session')).toThrow('COMPANION_SESSION_QUIESCING');
    leave();
    await changing;
    expect(revokeRoute).toHaveBeenCalledOnce();
    expect(revokeRoute).toHaveBeenCalledWith(expect.objectContaining({ route, authorizationGeneration: 'preview-revision' }));
  } finally { runtime.dispose(); }
});
