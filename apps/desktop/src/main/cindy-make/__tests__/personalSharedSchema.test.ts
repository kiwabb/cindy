import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ owner: 'a' as string | null, generation: 1, pending: false, personal: true }));
vi.mock('../../appSessionState.js', () => ({
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: state.owner, ownerGeneration: state.generation }),
  isAppSessionBoundaryPending: () => state.pending,
}));
vi.mock('../versionRuntimeIdentity.js', () => ({ isCindyPersonalRuntime: () => state.personal }));
import { isPersonalSharedSchema155, setPersonalSharedSchema155Owner } from '../personalSharedSchema';

describe('personal shared schema owner fence', () => {
  beforeEach(() => {
    Object.assign(state, { owner: 'a', generation: 1, pending: false, personal: true });
    setPersonalSharedSchema155Owner(null);
  });
  it('fails closed until the current personal owner is verified', () => {
    expect(isPersonalSharedSchema155()).toBe(false);
    setPersonalSharedSchema155Owner('b');
    expect(isPersonalSharedSchema155()).toBe(false);
    setPersonalSharedSchema155Owner('a');
    expect(isPersonalSharedSchema155()).toBe(true);
    state.personal = false;
    expect(isPersonalSharedSchema155()).toBe(false);
  });
  it('invalidates immediately on boundary, owner or generation changes', () => {
    setPersonalSharedSchema155Owner('a');
    state.pending = true;
    expect(isPersonalSharedSchema155()).toBe(false);
    state.pending = false;
    state.generation++;
    expect(isPersonalSharedSchema155()).toBe(false);
    state.owner = 'b';
    expect(isPersonalSharedSchema155()).toBe(false);
  });
});
