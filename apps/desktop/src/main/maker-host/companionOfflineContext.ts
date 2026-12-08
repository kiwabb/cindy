import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { and, eq, isNull } from 'drizzle-orm';
import { buildBotMemoryScopeKey, formatMemoryIndex, MemoryStorage, memoryScopeDirName,
  MEMORY_STORAGE_MIGRATION_RECEIPT } from '@cindy/maker-core';
import type { MakerSessionCreateOpts } from '../maker-ipc/sessionRequest.js';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { getAuthState } from '../authManager.js';
import { getDbClient } from '../localDb/client/current.js';
import { botProfiles, botProfileVersions, botSessionLinks, sessions } from '../localDb/schema.js';
import { listBotTeammates } from '../localDb/botHistoryScope.js';
import { botProfileDir, botProfileMemoryDir, readBotProfileFolder } from '../maker-ipc/botProfileFolder.js';
import { readBotLinkedProjects } from '../maker-ipc/botLinkedProjectStore.js';
import { hydrateBotProfileRuntime } from '../maker-ipc/botProfileRuntime.js';
import { createCompanionLifeContextReader } from '../maker-ipc/companionLifeSchedule.js';
import { directoryGrantsForRuntime } from '../maker-ipc/extraDirsValidator.js';
import { withLegacyMemoryAccess } from '../companion-cloud/memoryCloudGate.js';
import { readBotProjectMode } from '../../shared/botProjectMode.js';
import { accountProviderReadinessBarrier } from './account-provider-readiness-barrier.js';
import { getActiveCatalog, getActiveCatalogRevision } from './active-catalog.js';
import { applySessionContextWindowBudgetToCreateOpts, resolveDesktopModelContextProviderId } from './model-context-settings.js';
import { getThinkingEnabledFromMemory } from './newMakerDefaultsCache.js';
import { captureSessionProviderStamp } from './session-provider-store.js';

function readDirectoryList(raw: string): string[] | null {
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) && value.every(item => typeof item === 'string') ? value : null;
  } catch {
    return null;
  }
}

/** Project the same shards the ordinary one-time migration would open, without writing them. */
async function readLegacyMemoryRecords(root: string, botId: string, assertCurrent: () => void,
  assertBinding?: () => Promise<void>) {
  const scope = buildBotMemoryScopeKey(botId);
  return withLegacyMemoryAccess(scope, async () => {
    await assertBinding?.();
    assertCurrent();
    const home = botProfileMemoryDir(root, botId);
    const legacy = path.join(root, 'maker-memory', memoryScopeDirName(scope));
    const entries = await readdir(home).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    });
    assertCurrent();
    const homeRecords = await new MemoryStorage(home).list();
    assertCurrent();
    const migrated = await stat(path.join(home, MEMORY_STORAGE_MIGRATION_RECEIPT)).then(() => true, error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    });
    assertCurrent();
    if (migrated) return homeRecords;
    const legacyEntries = await readdir(legacy, { withFileTypes: true }).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    });
    assertCurrent();
    const copyable = new Set(legacyEntries.filter(entry => entry.isFile()).map(entry => entry.name));
    const occupied = new Set(entries);
    const oldRecords = await new MemoryStorage(legacy).list();
    assertCurrent();
    const records = [...homeRecords, ...oldRecords.filter(record => copyable.has(record.filename) && !occupied.has(record.filename))];
    records.sort((a, b) => a.frontmatter.type.localeCompare(b.frontmatter.type) || a.slug.localeCompare(b.slug));
    return records;
  });
}

/**
 * Read only this canonical companion's legacy Bot Home memory. Project-scoped
 * memories and protected stores require their own runtime authorization.
 */
export async function readPiCompanionOutreachMemory(
  sessionId: string,
  assertOwner: () => void,
): Promise<string | undefined> {
  assertOwner();
  const owner = activeOwnerScopeKey();
  const ownerId = getActiveAppSession().dataOwnerId;
  if (!ownerId) return undefined;
  const db = getDbClient().drizzle;
  const root = ownerScopedUserDataPath();
  const routeCurrent = captureSessionProviderStamp(sessionId);
  const assertCurrent = () => {
    assertOwner();
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner ||
        getActiveAppSession().dataOwnerId !== ownerId || getDbClient().drizzle !== db || !routeCurrent()) {
      throw new Error('COMPANION_SCOPE_CHANGED');
    }
  };
  const readBinding = async () => {
    assertCurrent();
    const [row] = await db.select({ session: sessions, link: botSessionLinks, profile: botProfiles, version: botProfileVersions })
      .from(sessions)
      .innerJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
      .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
      .innerJoin(botProfileVersions, and(eq(botProfileVersions.botId, botProfiles.id), eq(botProfileVersions.version, botSessionLinks.profileVersion)))
      .where(and(eq(sessions.id, sessionId), eq(sessions.source, 'bot'), eq(sessions.status, 'active'),
        eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt), eq(botProfiles.status, 'active'),
        eq(botProfiles.canonicalSessionId, sessions.id)))
      .limit(1);
    assertCurrent();
    return row;
  };
  const binding = await readBinding();
  if (!binding || binding.session.id !== sessionId || binding.session.source !== 'bot' ||
      binding.session.status !== 'active' || binding.session.agentKind !== 'pi' || binding.session.remoteHostId ||
      binding.session.agentDeviceId || binding.link.role !== 'canonical' || binding.link.archivedAt != null ||
      !binding.profile.id.trim() || binding.link.botId !== binding.profile.id ||
      binding.profile.status !== 'active' || binding.profile.canonicalSessionId !== sessionId ||
      binding.profile.currentVersion !== binding.link.profileVersion ||
      binding.version.version !== binding.link.profileVersion) return undefined;
  let config: unknown;
  try { config = JSON.parse(binding.version.capabilitiesJson); } catch { return undefined; }
  if (!config || typeof config !== 'object' || Array.isArray(config)) return undefined;
  const capabilities = config as Record<string, unknown>;
  if (capabilities.memory === false || readBotProjectMode(capabilities)) return undefined;
  const fingerprint = JSON.stringify(binding);
  const assertBinding = async () => {
    const current = await readBinding();
    if (!current || JSON.stringify(current) !== fingerprint) throw new Error('COMPANION_SCOPE_CHANGED');
  };
  const records = await readLegacyMemoryRecords(root, binding.profile.id, assertCurrent, assertBinding);
  await assertBinding();

  // Match ordinary HostTurnContext recall: at most five actual body excerpts,
  // not an index of filenames that the tool-free isolated turn cannot open.
  const memories: Array<{ file: string; title: string; excerpt: string }> = [];
  for (const record of records) {
    if (record.frontmatter.type === 'digest' || !record.body.trim()) continue;
    const item = { file: record.filename.slice(0, 240), title: record.frontmatter.title.slice(0, 160),
      excerpt: record.body.slice(0, 500) };
    memories.push(item);
    if (JSON.stringify({ memories }).length > 7500) memories.pop();
    if (memories.length === 5) break;
  }
  assertCurrent();
  return memories.length ? JSON.stringify({ memories }) : undefined;
}

/**
 * Resolve the existing canonical Pi source without starting or publishing a Session.
 * The caller's assertion also fences pending route changes, clear and cancellation.
 * This is only for the isolated, tool-free Pi source, never an ordinary start.
 */
export async function prepareColdPiCompanionOptions(
  sessionId: string,
  assertOwner: () => void,
): Promise<MakerSessionCreateOpts | null> {
  const owner = activeOwnerScopeKey();
  const ownerId = getActiveAppSession().dataOwnerId;
  const db = getDbClient().drizzle;
  const root = ownerScopedUserDataPath();
  const routeCurrent = captureSessionProviderStamp(sessionId);
  const catalogRevision = getActiveCatalogRevision();
  const assertCurrent = () => {
    assertOwner();
    if (!ownerId || isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner ||
        getDbClient().drizzle !== db || !routeCurrent() || getActiveCatalogRevision() !== catalogRevision ||
        !accountProviderReadinessBarrier.hasScope(owner) || !accountProviderReadinessBarrier.isCurrentAdoptable()) {
      throw new Error('COMPANION_SCOPE_CHANGED');
    }
  };
  const readBinding = async () => {
    assertCurrent();
    const [row] = await db.select({ session: sessions, link: botSessionLinks, profile: botProfiles, version: botProfileVersions })
      .from(sessions)
      .innerJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
      .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
      .innerJoin(botProfileVersions, and(eq(botProfileVersions.botId, botProfiles.id), eq(botProfileVersions.version, botSessionLinks.profileVersion)))
      .where(and(eq(sessions.id, sessionId), eq(sessions.source, 'bot'), eq(sessions.status, 'active'),
        eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt), eq(botProfiles.status, 'active')))
      .limit(1);
    assertCurrent();
    return row;
  };
  try {
    assertCurrent();
    if (!await accountProviderReadinessBarrier.waitForScope(owner)) return null;
    assertCurrent();
    const binding = await readBinding();
    if (!binding || binding.profile.currentVersion !== binding.link.profileVersion) return null;
    const { session, profile, version } = binding;
    if (session.agentKind !== 'pi' || session.remoteHostId || session.agentDeviceId || !session.workingDir ||
        !session.model) return null;
    const catalog = getActiveCatalog();
    const providerId = resolveDesktopModelContextProviderId(catalog, 'pi', session.providerId, session.model);
    if (!providerId || !catalog.providers.some(provider => provider.id === providerId &&
      provider.models.pi?.some(model => model.id === session.model))) return null;
    const homeDir = botProfileDir(root, profile.id);
    let config: Record<string, unknown>;
    try { config = JSON.parse(version.capabilitiesJson); } catch { return null; }
    if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
    const projectMode = readBotProjectMode(config);
    if (!(await stat(session.workingDir)).isDirectory()) return null;
    assertCurrent();
    const extraDirs = readDirectoryList(session.extraDirs);
    const writableDirs = readDirectoryList(session.writableDirs);
    if (!extraDirs || !writableDirs) return null;
    const fingerprint = JSON.stringify(binding);
    const assertBinding = async () => {
      const current = await readBinding();
      if (!current || JSON.stringify(current) !== fingerprint) throw new Error('COMPANION_SCOPE_CHANGED');
    };
    const opts: MakerSessionCreateOpts = {
      id: session.id, agentKind: 'pi', workingDir: session.workingDir,
      workspaceKind: session.workspaceKind, model: session.model, providerId: session.providerId ?? undefined,
      effort: session.effort, fastMode: session.fastMode, permissionMode: session.permissionMode,
      title: session.title, resumeSessionId: session.sdkSessionId ?? undefined,
      ...directoryGrantsForRuntime(extraDirs), writableDirs,
    };
    await applySessionContextWindowBudgetToCreateOpts(sessionId, opts, catalog);
    assertCurrent();
    const thinking = getThinkingEnabledFromMemory('pi', opts.providerId, opts.model);
    if (thinking !== undefined) opts.thinkingEnabled = thinking;
    let folderRead = false;
    let linkedRead = true;
    let teammatesRead = false;
    let memoryRead = projectMode || config.memory === false;
    const snapshot = await hydrateBotProfileRuntime(opts, {
      getUserName: () => getAuthState().user?.name,
      readMemoryIndex: async () => {
        const result = formatMemoryIndex(await readLegacyMemoryRecords(root, profile.id, assertCurrent));
        assertCurrent();
        memoryRead = true;
        return result;
      },
      readProfileFolder: async () => {
        const folder = await readBotProfileFolder(root, profile.id, { strict: true });
        assertCurrent();
        folderRead = true;
        return { homeDir, systemPromptOverride: folder.systemPromptOverride,
          readLifeSchedule: createCompanionLifeContextReader({ ownerRoot: root, botHome: homeDir,
            isCurrent: () => { try { assertCurrent(); return true; } catch { return false; } } }) };
      },
      listLinkedProjectDirs: async () => {
        linkedRead = false;
        const projects = await readBotLinkedProjects(root, profile.id);
        assertCurrent();
        const dirs: string[] = [];
        for (const project of projects) {
          if (project.deviceId) continue;
          if (await stat(project.path).then(value => value.isDirectory(), () => false)) dirs.push(project.path);
          assertCurrent();
        }
        linkedRead = true;
        return dirs;
      },
      listTeammates: async input => {
        const result = await listBotTeammates(input);
        assertCurrent();
        teammatesRead = true;
        return result;
      },
    }, { isolatedSource: true, assertCurrent });
    if (!snapshot || !folderRead || !linkedRead || !teammatesRead || !memoryRead ||
        snapshot.botId !== profile.id || snapshot.profileVersion !== version.version) return null;
    await assertBinding();
    const readMilestone = opts.readPiCompanionMilestone;
    if (readMilestone) opts.readPiCompanionMilestone = today => {
      assertCurrent();
      return readMilestone(today);
    };
    const readLifeSlot = opts.readPiCompanionLifeSlot;
    if (readLifeSlot) opts.readPiCompanionLifeSlot = async () => {
      await assertBinding();
      const result = await readLifeSlot();
      await assertBinding();
      return result;
    };
    const readTone = opts.readPiCompanionRelationshipTone;
    if (readTone) opts.readPiCompanionRelationshipTone = async now => {
      await assertBinding();
      const result = await readTone(now);
      await assertBinding();
      return result;
    };
    return opts;
  } catch {
    // Invalidated or unreadable sources must never be handed to the isolated Pi.
    return null;
  }
}
