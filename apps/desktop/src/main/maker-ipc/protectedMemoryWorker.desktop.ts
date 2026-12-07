import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { and, eq, isNull } from 'drizzle-orm';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { botProfiles, botSessionLinks, sessions } from '../localDb/schema.js';
import type { ProtectedMemoryWorkerRequest } from '../localDb/worker/opHandlers/protectedMemoryRpc.js';
import { assertExclusiveBotWorkspace } from './botMemoryAccess.js';
import { readTeammateProjectMode } from './botWorkspaceRuntime.js';
import { companionHomes } from '../companion-cloud/homes.js';
import { withMemoryCloudGate } from '../companion-cloud/memoryCloudGate.js';
import { assertProtectedOwnerFence } from '../companion-state/protectedOwnerFence.js';
import { isPassiveSharedUserDataInstance } from '../authManager.js';
import { isHostClientMode } from '../host-client-mode.js';
import { createProtectedMemoryWorkerService } from './protectedMemoryWorkerService.js';
import { isPersonalSharedSchema155 } from '../cindy-make/personalSharedSchema.js';
import { capturePersonalLegacyMemoryScope, executePersonalLegacyMemory } from '../companion-state/personalLegacyMemoryClient.desktop.js';

async function resolveOwner(botId: string) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(botId)) throw Error('COMPANION_PRIVATE_STORE_REQUIRED');
  const owner = getActiveAppSession().dataOwnerId;
  const ownerEpoch = activeOwnerScopeKey();
  const root = ownerScopedUserDataPath();
  const snapshot = getCurrentDbClientSnapshot();
  if (!owner || !snapshot || snapshot.userId !== owner) throw Error('COMPANION_OWNER_UNAVAILABLE');
  const assertCurrent = () => {
    const live = getCurrentDbClientSnapshot();
    if (isAppSessionBoundaryPending() || getActiveAppSession().dataOwnerId !== owner || activeOwnerScopeKey() !== ownerEpoch
      || ownerScopedUserDataPath() !== root || !live || live.client !== snapshot.client
      || live.clientEpoch !== snapshot.clientEpoch || live.userId !== owner) throw Error('COMPANION_OWNER_CHANGED');
  };
  assertCurrent();
  return { ownerId: owner, ownerEpoch, root, snapshot, clientEpoch: snapshot.clientEpoch, assertCurrent,
    tx: (name: 'protectedMemory.execute', request: ProtectedMemoryWorkerRequest) =>
      withMemoryCloudGate(botId, async () => {
        assertCurrent();
        const result = isPersonalSharedSchema155()
          ? await executePersonalLegacyMemory(capturePersonalLegacyMemoryScope(), botId,
              'canonicalSessionId' in request ? request.canonicalSessionId : null, { op: 'protectedExecute', request })
          : await snapshot.client.tx(name, request);
        assertCurrent();
        return result;
      }) };
}

/** Resolve the owner and canonical task without opening the legacy memory manager. */
export const protectedMemoryWorker = createProtectedMemoryWorkerService(async botId => {
  const context = await resolveOwner(botId);
  const assertCurrent = () => {
    context.assertCurrent();
    if (isPassiveSharedUserDataInstance() || isHostClientMode()) throw Error('COMPANION_LOCAL_HOME_REQUIRED');
    if (!isPersonalSharedSchema155()) assertProtectedOwnerFence();
    if (companionHomes.isShadowed(botId) || !companionHomes.isHomeHere(botId)) throw Error('COMPANION_LOCAL_HOME_REQUIRED');
  };
  const { root, snapshot } = context;
  assertCurrent();
  const rows = await snapshot.client.drizzle.select({ sessionId: sessions.id, mirror: botProfiles.canonicalSessionId })
    .from(botSessionLinks).innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(eq(botSessionLinks.botId, botId), eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt),
      eq(botProfiles.status, 'active'), eq(sessions.status, 'active'), eq(sessions.source, 'bot'))).limit(2);
  assertCurrent();
  if (rows.length !== 1 || rows[0].sessionId !== rows[0].mirror || !await readTeammateProjectMode(botId))
    throw Error('COMPANION_CANONICAL_REQUIRED');
  assertCurrent();
  const workspace = path.join(root, 'bots', botId, 'workspace');
  if (await realpath(root) !== root || await realpath(workspace) !== workspace) throw Error('COMPANION_PRIVATE_WORKSPACE_REQUIRED');
  const users = await snapshot.client.drizzle.select({ id: sessions.id, botId: botSessionLinks.botId,
    workingDir: sessions.workingDir, projectDir: sessions.projectDir }).from(sessions)
    .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id));
  assertCurrent();
  assertExclusiveBotWorkspace(workspace, botId, users);
  return { ...context, assertCurrent, canonicalSessionId: rows[0].sessionId };
}, resolveOwner);
