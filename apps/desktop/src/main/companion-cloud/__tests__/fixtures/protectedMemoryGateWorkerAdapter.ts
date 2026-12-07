import { activeOwnerScopeKey, getActiveAppSession } from '../../../appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../localDb/client/current.js';
import { withMemoryCloudGate } from '../../memoryCloudGate.js';

// Replace only the Electron-specific host resolver; marker results come from the real worker.
export const protectedMemoryWorker = {
  markerStatus(botId:string):Promise<{marked:boolean}> {
    const ownerId = getActiveAppSession().dataOwnerId;
    const snapshot = getCurrentDbClientSnapshot();
    if (!ownerId || !snapshot || snapshot.userId !== ownerId) throw new Error('COMPANION_OWNER_UNAVAILABLE');
    return withMemoryCloudGate(botId,() => snapshot.client.tx('protectedMemory.execute',{
      botId,ownerId,ownerEpoch:activeOwnerScopeKey(),clientEpoch:snapshot.clientEpoch,op:'markerStatus',
    }) as Promise<{marked:boolean}>);
  },
};
