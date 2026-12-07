import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { isCindyPersonalRuntime } from './versionRuntimeIdentity.js';

let verified: { dataOwnerId: string; ownerGeneration: number; version: 155 | 157 } | null = null;

/** Publish only after the current owner's database passed the full read-only compatibility check. */
export function setPersonalSharedSchema155Owner(ownerId: string | null, version: 155 | 157 = 155): void {
  if (!ownerId) {
    verified = null;
    return;
  }
  const stamp = getActiveDataOwnerPushStamp();
  verified = stamp.dataOwnerId === ownerId && isCindyPersonalRuntime() && !isAppSessionBoundaryPending()
    ? { dataOwnerId: ownerId, ownerGeneration: stamp.ownerGeneration, version }
    : null;
}

export function personalVerifiedSchemaVersion(): 155 | 157 | null {
  if (!verified || !isCindyPersonalRuntime() || isAppSessionBoundaryPending()) return null;
  const current = getActiveDataOwnerPushStamp();
  return current.dataOwnerId === verified.dataOwnerId && current.ownerGeneration === verified.ownerGeneration
    ? verified.version : null;
}

export function isPersonalSharedSchema155(): boolean {
  return personalVerifiedSchemaVersion() === 155;
}
