import { afterEach, expect, it } from 'vitest';
import {
  captureSessionProviderStamp, clearAllSessionProviders, fenceSessionRouteChange, getSessionProvider, hydrateSessionProviderAfterFence, prepareSessionProviderChange,
  registerSessionProviderChangeFence, setSessionProvider, setSessionProviderAfterFence,
} from '../session-provider-store.js';

afterEach(() => clearAllSessionProviders());

it('never commits an old owner provider after the live route drain crosses an owner boundary', async () => {
  const sessionId = 'provider-fence-owner';
  setSessionProvider(sessionId, 'old');
  const drain = Promise.withResolvers<void>();
  let admitted = true;
  const unregister = registerSessionProviderChangeFence(sessionId, () => { admitted = false; return drain.promise; });
  const changing = setSessionProviderAfterFence(sessionId, 'target');
  expect(admitted).toBe(false);
  expect(() => setSessionProvider(sessionId, 'target')).toThrow('memory fence');
  expect(getSessionProvider(sessionId)).toBe('old');
  unregister();
  clearAllSessionProviders();
  setSessionProvider(sessionId, 'new-owner');
  drain.resolve();
  await expect(changing).rejects.toThrow('changed during memory fence');
  expect(getSessionProvider(sessionId)).toBe('new-owner');
});


it('does not publish the provider when the synchronous database commit fails', async () => {
  setSessionProvider('atomic', 'old');
  const publish = await prepareSessionProviderChange('atomic', 'new');
  expect(() => publish(() => { throw Error('db commit failed'); })).toThrow('db commit failed');
  expect(getSessionProvider('atomic')).toBe('old');
});

it('invalidates a guest provider stamp across same-value owner and route ABA writes', () => {
  setSessionProvider('guest', 'provider');
  const stamp = captureSessionProviderStamp('guest');
  expect(stamp()).toBe(true);
  setSessionProvider('guest', 'provider');
  expect(stamp()).toBe(false);
  const next = captureSessionProviderStamp('guest');
  clearAllSessionProviders();
  setSessionProvider('guest', 'provider');
  expect(next()).toBe(false);
});
it('does not overwrite a provider set while a guarded hydrate is draining', async () => {
  const sessionId = 'provider-fence-hydrate';
  const drain = Promise.withResolvers<void>();
  const unregister = registerSessionProviderChangeFence(sessionId, () => drain.promise);
  const hydrate = hydrateSessionProviderAfterFence(sessionId, 'stale');
  unregister();
  setSessionProvider(sessionId, 'newer');
  drain.resolve();
  await hydrate;
  expect(getSessionProvider(sessionId)).toBe('newer');
});

it('fences route mutations whose caller only has a session id', async () => {
  const drain = Promise.withResolvers<void>();
  let seen: unknown;
  const unregister = registerSessionProviderChangeFence('id-only', next => { seen = next; return drain.promise; });
  const transition = fenceSessionRouteChange('id-only', { agentKind: 'pi', agentDeviceId: null });
  expect(seen).toEqual({ agentKind: 'pi', agentDeviceId: null });
  unregister();
  drain.resolve();
  await transition;
});
