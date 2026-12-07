import { describe, expect, it, vi } from 'vitest';
import { companionSnapshot, createCompanionHomeRegistry, inactiveCompanionCopyIds, registerCompanionHomes } from '../homes.js';
import { blockPersonalOutreachPublications, confirmPersonalOutreachOwnerWorkerTerminated,
  drainPersonalOutreachPublications, installPersonalOutreachPublicationGate,
  withPersonalOutreachPublication } from '../../scheduler-host/personalOutreachPublicationGate.js';
import { fakeApi, rejection } from './fakes.js';

const bot = (id: string, externalId: string, homeDeviceId: string | null) =>
  ({ id, kind: 'bot', externalId, name: externalId, homeDeviceId });

describe('companion home registry', () => {
  // #9960: only already shadowed copies with no local home can release the Cindy slot.
  // Plain cloud absence, disabled cloud support and a pending local restoration are not proof.
  it('distinguishes inactive old copies from a Cindy still reserved on this computer', () => {
    const view = companionSnapshot({ enabled: true, selfDeviceId: 'self', humanActorId: 'human',
      actors: [bot('remote', 'remote', 'other'), bot('local', 'local', 'self'), bot('pending', 'pending', null)],
      demotedBotIds: ['orphan', 'remote', 'local', 'pending'] });
    expect(inactiveCompanionCopyIds(view)).toEqual(['orphan', 'remote']);
    expect(inactiveCompanionCopyIds({ ...view, demotedBotIds: [] })).toEqual([]);
    expect(inactiveCompanionCopyIds({ ...view, enabled: false })).toEqual([]);
    expect(inactiveCompanionCopyIds({ ...view, selfDeviceId: null })).toEqual([]);
  });
  it('treats disabled, unhomed and own companions as home here', async () => {
    const homes = createCompanionHomeRegistry();
    expect(homes.isHomeHere('a')).toBe(true);
    const listener = vi.fn();
    homes.onChange(listener);
    await homes.update(companionSnapshot({ enabled: true, selfDeviceId: 'me', humanActorId: 'human', actors: [
      bot('actor-a', 'a', 'me'), bot('actor-b', 'b', 'other'), bot('actor-c', 'c', null),
    ] }));
    expect(listener).toHaveBeenCalledOnce();
    expect([homes.isHomeHere('a'), homes.isHomeHere('b'), homes.isHomeHere('c'), homes.isHomeHere('unknown')])
      .toEqual([true, false, true, true]);
    expect(homes.homeOf('b')).toBe('other');
    expect(homes.homeOf('unknown')).toBeUndefined();
    expect(homes.actorIdFor('c')).toBe('actor-c');
    // Same content does not notify again; disabling makes everything local again.
    await homes.update(homes.snapshot());
    expect(listener).toHaveBeenCalledOnce();
    await homes.reset();
    expect(homes.isEnabled()).toBe(false);
    expect(homes.isHomeHere('b')).toBe(true);
  });

  it('blocks new publication until accepted work drains and the home update commits', async () => {
    const homes = createCompanionHomeRegistry();
    homes.bindOwner(() => 'home-test-owner', () => []);
    const releaseGate = installPersonalOutreachPublicationGate('home-test-owner', 'owner');
    const { promise, resolve: finish } = Promise.withResolvers<void>();
    const pending = withPersonalOutreachPublication('home-test-owner', () => promise);
    const listener = vi.fn();
    homes.onChange(listener);
    try {
      const update = homes.update(companionSnapshot({ enabled: true, selfDeviceId: 'me', humanActorId: 'human', actors: [bot('a', 'a', 'other')] }));
      await expect(withPersonalOutreachPublication('home-test-owner', async () => {})).rejects.toThrow('admission is closed');
      expect(listener).not.toHaveBeenCalled();
      finish();
      await pending;
      await update;
      expect(listener).toHaveBeenCalledOnce();
      expect(homes.isHomeHere('a')).toBe(false);
    } finally {
      finish();
      await pending;
      blockPersonalOutreachPublications();
      confirmPersonalOutreachOwnerWorkerTerminated();
      await drainPersonalOutreachPublications();
      releaseGate();
    }
  });

  it('does not publish a delayed old-owner home after the owner changes', async () => {
    const homes = createCompanionHomeRegistry();
    let owner = 'old-home-owner';
    homes.bindOwner(() => owner, () => owner === 'new-home-owner' ? ['new-shadow'] : []);
    const releaseGate = installPersonalOutreachPublicationGate(owner, 'owner');
    const { promise, resolve: finish } = Promise.withResolvers<void>();
    const pending = withPersonalOutreachPublication(owner, () => promise);
    const listener = vi.fn();
    homes.onChange(listener);
    try {
      const update = homes.update(companionSnapshot({ enabled: true, selfDeviceId: 'me', humanActorId: 'old', actors: [bot('a', 'a', 'me')] }));
      owner = 'new-home-owner';
      finish();
      await pending;
      await update;
      expect(listener).not.toHaveBeenCalled();
      expect(homes.isShadowed('new-shadow')).toBe(true);
      await homes.settled();
      expect(homes.snapshot()).toMatchObject({ enabled: false, demotedBotIds: ['new-shadow'] });
    } finally {
      finish();
      await pending;
      blockPersonalOutreachPublications();
      confirmPersonalOutreachOwnerWorkerTerminated();
      await drainPersonalOutreachPublications();
      releaseGate();
    }
  });

  it('discards a drained update from a disposed same-owner service', async () => {
    const homes = createCompanionHomeRegistry();
    const owner = 'old-service-owner';
    homes.bindOwner(() => owner, () => []);
    const releaseGate = installPersonalOutreachPublicationGate(owner, 'owner');
    const { promise, resolve: finish } = Promise.withResolvers<void>();
    const pending = withPersonalOutreachPublication(owner, () => promise);
    const listener = vi.fn();
    homes.onChange(listener);
    let current = true;
    try {
      const update = homes.update(companionSnapshot({ enabled: true, selfDeviceId: 'me', humanActorId: 'old', actors: [bot('a', 'a', 'me')] }), owner, () => current);
      current = false;
      finish();
      await pending;
      await update;
      expect(listener).not.toHaveBeenCalled();
      expect(homes.isEnabled()).toBe(false);
    } finally {
      finish();
      await pending;
      blockPersonalOutreachPublications();
      confirmPersonalOutreachOwnerWorkerTerminated();
      await drainPersonalOutreachPublications();
      releaseGate();
    }
  });

  it('keeps a demotion blocked after an unknown outcome until worker termination', async () => {
    const homes = createCompanionHomeRegistry();
    const owner = 'unknown-home-owner';
    homes.bindOwner(() => owner, () => []);
    const releaseGate = installPersonalOutreachPublicationGate(owner, 'owner');
    const { promise, reject } = Promise.withResolvers<void>();
    const pending = withPersonalOutreachPublication(owner, () => promise);
    const demoted = companionSnapshot({ enabled: true, selfDeviceId: 'me', humanActorId: 'human', actors: [bot('a', 'a', 'other')] });
    try {
      const update = homes.update(demoted);
      reject(Object.assign(new Error('unknown'), { code: 'DB_TRANSPORT_OUTCOME_UNKNOWN' }));
      await expect(pending).rejects.toThrow('unknown');
      await expect(update).rejects.toThrow();
      expect(homes.isEnabled()).toBe(false);
      await expect(withPersonalOutreachPublication(owner, async () => {})).rejects.toThrow('admission is closed');
      blockPersonalOutreachPublications();
      confirmPersonalOutreachOwnerWorkerTerminated();
      await drainPersonalOutreachPublications();
      await homes.update(demoted);
      expect(homes.isHomeHere('a')).toBe(false);
    } finally {
      blockPersonalOutreachPublications();
      confirmPersonalOutreachOwnerWorkerTerminated();
      await drainPersonalOutreachPublications();
      releaseGate();
    }
  });
});

describe('registerCompanionHomes', () => {
  it('claims only empty homes with compare-and-set against null', async () => {
    const { api, calls } = fakeApi(() => ({ homeDeviceId: 'me' }));
    const actors = [bot('actor-a', 'a', null), bot('actor-b', 'b', 'other'), bot('actor-c', 'c', null)];
    await registerCompanionHomes({ api, selfDeviceId: 'me', actors, botIds: ['a', 'b', 'c', 'missing'], isDemoted: id => id === 'c' });
    expect(calls).toEqual([{ route: '/actors/actor-a', method: 'PATCH', data: { homeDeviceId: 'me', expectedHomeDeviceId: null }, actorId: undefined }]);
    expect(actors.map(a => a.homeDeviceId)).toEqual(['me', 'other', null]);
  });

  it('adopts the winner of a concurrent registration', async () => {
    const { api } = fakeApi(() => { throw rejection(409, 'HOME_DEVICE_CONFLICT', { homeDeviceId: 'laptop' }); });
    const actors = [bot('actor-a', 'a', null)];
    await registerCompanionHomes({ api, selfDeviceId: 'me', actors, botIds: ['a'], isDemoted: () => false });
    expect(actors[0]!.homeDeviceId).toBe('laptop');
  });

  it('keeps the home empty and logs when the request fails for another reason', async () => {
    const { api } = fakeApi(() => { throw rejection(500, 'UPSTREAM_FAILED'); });
    const log = { warn: vi.fn() };
    const actors = [bot('actor-a', 'a', null)];
    await registerCompanionHomes({ api, selfDeviceId: 'me', actors, botIds: ['a'], isDemoted: () => false, log });
    expect(actors[0]!.homeDeviceId).toBeNull();
    expect(log.warn).toHaveBeenCalledWith('Companion home registration will retry', { actorId: 'actor-a', code: 'UPSTREAM_FAILED' });
  });
});

describe('retired actors', () => {
  it('drops disabled actors from the snapshot and never registers them', async () => {
    const snapshot = companionSnapshot({ enabled: true, selfDeviceId: 'me', humanActorId: 'human', actors: [
      { ...bot('actor-a', 'a', null), disabled: true }, bot('actor-b', 'b', 'me')] });
    expect(snapshot.actors.map(actor => actor.externalId)).toEqual(['b']);
    const { api, calls } = fakeApi(() => ({}));
    await registerCompanionHomes({ api, selfDeviceId: 'me', actors: [{ ...bot('actor-a', 'a', null), disabled: true }], botIds: ['a'], isDemoted: () => false });
    expect(calls).toEqual([]);
  });
});

describe('owner scoping', () => {
  it('drops the previous owner\'s homes and loads the new owner\'s persisted shadows on first read', async () => {
    const homes = createCompanionHomeRegistry();
    let owner = 'a';
    const persisted: Record<string, string[]> = { a: [], b: ['mia'] };
    homes.bindOwner(() => owner, () => persisted[owner]!);
    await homes.update(companionSnapshot({ enabled: true, selfDeviceId: 'me', humanActorId: 'human', actors: [bot('actor-a', 'mia', 'me')] }));
    expect(homes.isShadowed('mia')).toBe(false);
    expect(homes.snapshot().actors).toHaveLength(1);
    owner = 'b';
    expect(homes.isShadowed('mia')).toBe(true);
    await homes.settled();
    expect(homes.snapshot()).toMatchObject({ enabled: false, actors: [], demotedBotIds: ['mia'] });
  });
});

describe('persisted shadows', () => {
  it('keep a demoted copy shadowed while the server is unknown or the feature is off', async () => {
    const homes = createCompanionHomeRegistry();
    const listener = vi.fn();
    homes.onChange(listener);
    await homes.setPersistedShadows(['mia']);
    expect(homes.isShadowed('mia')).toBe(true);
    expect(homes.snapshot()).toMatchObject({ enabled: false, demotedBotIds: ['mia'] });
    expect(listener).toHaveBeenCalledOnce();
    await homes.update(companionSnapshot({ enabled: false, selfDeviceId: null, humanActorId: null, actors: [] }));
    expect(homes.isShadowed('mia')).toBe(true);
    await homes.reset();
    expect(homes.isShadowed('mia')).toBe(false);
  });
});
