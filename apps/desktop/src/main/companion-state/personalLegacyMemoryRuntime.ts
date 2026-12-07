import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { lstatSync, realpathSync, promises as fs } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { MakerMemoryManager, buildBotMemoryScopeKey, createConsoleLogger, memoryScopeDirName, parseBotMemoryScopeKey,
  resolveMemoryScopeKey, type MakerMemoryStore } from '@cindy/maker-core';
import { ownerScopedPath } from '../dataOwnerPath.js';
import { ownerDatabasePath } from '../localDb/modelDefaultsProfile.js';
import { capturePersonalSchemaSnapshot, assertPersonalSchemaSnapshot, type PersonalSchemaSnapshot } from '../localDb/worker/opHandlers/personalSchemaVerifier.js';
import { createPersonalMarkerStore } from '../localDb/worker/opHandlers/personalMarkerStore.js';
import { assertProtectedSelectionAuthority, runProtectedMemoryRpc } from '../localDb/worker/opHandlers/protectedMemoryRpc.js';
import { botProfileDir, botProfileMemoryDir } from '../maker-ipc/botProfileFolder.js';
import { legacyTeammateProjectMemoryDir, readTeammateMemories, readTeammateMemory, teammateProjectMemoryStorageDir,
  teammateWorkspaceDir, unlinkedTeammateProjectMemoryDir } from '../maker-ipc/botProjectMemory.js';
import { removeRawBotMemory, restoreRawBotMemory } from '../maker-ipc/botMemoryService.js';
import { assertExclusiveBotWorkspace } from '../maker-ipc/botMemoryAccess.js';
import { readBotProjectMode } from '../../shared/botProjectMode.js';
import { createPersonalLegacyFactService, type PersonalLegacyFactService } from './personalLegacyFactService.js';
import { createPersonalLegacySelectionStore, type PersonalLegacySelectionStore } from './personalLegacySelection.js';
import type { PersonalLegacyMemoryCommand, PersonalLegacyMemoryStart } from './personalLegacyMemoryProtocol.js';

type Execute = Extract<PersonalLegacyMemoryCommand, { type: 'execute' }>;
type DatabaseConstructor = new (filename: string, options?: Database.Options) => Database.Database;
export interface PersonalLegacyMemoryRuntime {
  execute(command: Execute): Promise<unknown>;
  close(): void;
}

/** Never accept a link or changed inode as a trusted owner database. */
function regularFile(filename: string) {
  const stat = lstatSync(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || realpathSync(filename) !== filename)
    throw Error('COMPANION_PRIVATE_STORE_REQUIRED');
  return stat;
}

function existingDirectories(root: string, target: string): void {
  const relative = path.relative(root, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw Error('COMPANION_PRIVATE_STORE_REQUIRED');
  for (let current = root, parts = relative.split(path.sep).filter(Boolean), index = -1; index < parts.length; index++) {
    if (index >= 0) current = path.join(current, parts[index]);
    try {
      const stat = lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(current) !== current)
        throw Error('COMPANION_PRIVATE_STORE_REQUIRED');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
}

async function receiptExists(filename: string): Promise<boolean> {
  try { const stat = await fs.lstat(filename); if (!stat.isFile() || stat.isSymbolicLink()) throw Error('COMPANION_PRIVATE_STORE_REQUIRED'); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

/** Runs inside the utility process; the only owner DB connection and all legacy I/O share its OS process. */
export function createPersonalLegacyMemoryRuntime(input: PersonalLegacyMemoryStart): PersonalLegacyMemoryRuntime {
  if (!input.ownerId || !input.ownerEpoch || !Number.isSafeInteger(input.clientEpoch) || !path.isAbsolute(input.userDataDir) ||
      !path.isAbsolute(input.drizzleDir) || !path.isAbsolute(input.betterSqliteModulePath) ||
      ownerDatabasePath(input.userDataDir, input.ownerId) !== input.dbPath) throw Error('COMPANION_OWNER_MISMATCH');
  const requireModule = createRequire(typeof __filename === 'string' ? __filename : import.meta.url);
  const loaded = requireModule(input.betterSqliteModulePath) as DatabaseConstructor | { default: DatabaseConstructor };
  const Constructor = typeof loaded === 'function' ? loaded : loaded.default;
  const openDatabase = (filename: string, options: Database.Options = {}) => new Constructor(filename,
    { ...options, ...(input.nativeBinding ? { nativeBinding: input.nativeBinding } : {}) });
  const identity = regularFile(input.dbPath);
  const ownerRoot = ownerScopedPath(input.userDataDir, input.ownerId);
  const rootStat = lstatSync(ownerRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || realpathSync(ownerRoot) !== ownerRoot)
    throw Error('COMPANION_PRIVATE_STORE_REQUIRED');
  const ownerDb = openDatabase(input.dbPath, { fileMustExist: true, timeout: 0 });
  let guard: (() => void) | undefined;
  let closed = false;
  const proofs = new Map<string, { botId: string; canonicalSessionId: string | null; proof: object }>();
  const facts = new Map<string, { canonicalSessionId: string; service: PersonalLegacyFactService }>();
  let selection: PersonalLegacySelectionStore | undefined;
  let protectedSelection: PersonalLegacySelectionStore | undefined;
  const assertOwnerFile = () => {
    if (!ownerDb.open || closed) throw Error('COMPANION_OWNER_CHANGED');
    const now = regularFile(input.dbPath);
    if (now.dev !== identity.dev || now.ino !== identity.ino) throw Error('COMPANION_OWNER_DATABASE_CHANGED');
  };
  let schema: PersonalSchemaSnapshot;
  try {
    ownerDb.exec('BEGIN IMMEDIATE');
    try { schema = capturePersonalSchemaSnapshot(ownerDb, input.dbPath, input.drizzleDir, 155); }
    finally { ownerDb.exec('ROLLBACK'); }
  } catch (error) { ownerDb.close(); throw error; }
  const manager = new MakerMemoryManager({
    basePath: ownerRoot, resolveBasePath: () => ownerRoot,
    ownerScopeKey: () => { guard?.(); return input.ownerEpoch; },
    resolveStorageDir: scope => {
      const botId = parseBotMemoryScopeKey(scope);
      return botId ? botProfileMemoryDir(ownerRoot, botId) : teammateProjectMemoryStorageDir(scope, ownerRoot);
    },
    isIndependentScope: scope => parseBotMemoryScopeKey(scope) !== null || teammateProjectMemoryStorageDir(scope, ownerRoot) !== null,
    sqliteFactory: filename => {
      const db = openDatabase(filename, { timeout: 0 });
      db.pragma('journal_mode = WAL');
      return db;
    },
    agents: {}, initialEnabled: true, logger: createConsoleLogger('personal-legacy-memory'),
  });

  const assertSchema = () => { assertOwnerFile(); assertPersonalSchemaSnapshot(ownerDb, schema); };
  async function execute(command: Execute): Promise<unknown> {
    if (closed || !/^[a-zA-Z0-9_-]{1,128}$/.test(command.botId) ||
        (command.canonicalSessionId !== null && typeof command.canonicalSessionId !== 'string')) throw Error('COMPANION_REQUEST_INVALID');
    const botId = command.botId;
    if (command.op === 'protectedExecute') {
      if (!command.request || typeof command.request !== 'object') throw Error('COMPANION_REQUEST_INVALID');
      const request: Record<string, unknown> = { ...command.request, botId, ownerId: input.ownerId,
        ownerEpoch: input.ownerEpoch, clientEpoch: input.clientEpoch };
      delete request.canonicalSessionId;
      if (command.canonicalSessionId !== null) request.canonicalSessionId = command.canonicalSessionId;
      assertOwnerFile();
      const result = await runProtectedMemoryRpc(ownerDb, request, true, input.drizzleDir, openDatabase);
      assertOwnerFile();
      return result;
    }
    ownerDb.exec('BEGIN IMMEDIATE');
    let markers: ReturnType<typeof createPersonalMarkerStore> | undefined;
    try {
      const activeMarkers = markers = createPersonalMarkerStore({ userDataDir: input.userDataDir,
        scope: { ownerId: input.ownerId, botId, assertCurrent: assertSchema }, openDatabase });
      if (command.op === 'protectedSelectionBind' || command.op === 'protectedSelectionRevoke') {
        if (!command.canonicalSessionId) throw Error('COMPANION_CANONICAL_REQUIRED');
        const validateProtected = () => {
          assertSchema();
          assertProtectedSelectionAuthority(ownerDb, { userDataDir: input.userDataDir, ownerId: input.ownerId, botId,
            canonicalSessionId: command.canonicalSessionId, drizzleDir: input.drizzleDir,
            ...(command.op === 'protectedSelectionRevoke' ? { allowRetired: true } : {}) }, openDatabase);
          if (command.op === 'protectedSelectionBind') {
            const profile = ownerDb.prepare('SELECT status,canonical_session_id FROM bot_profiles WHERE id=?').get(botId) as
              { status: string; canonical_session_id: string | null } | undefined;
            const links = ownerDb.prepare(`SELECT s.id FROM bot_session_links l JOIN sessions s ON s.id=l.session_id
              WHERE l.bot_id=? AND l.role='canonical' AND l.archived_at IS NULL AND s.source='bot' AND s.status='active'`).all(botId) as Array<{ id: string }>;
            if (!profile || profile.status === 'deleting' || profile.canonical_session_id !== command.canonicalSessionId ||
                links.length !== 1 || links[0].id !== command.canonicalSessionId) throw Error('COMPANION_CANONICAL_CHANGED');
          }
        };
        guard = assertSchema;
        validateProtected();
        protectedSelection ??= createPersonalLegacySelectionStore({ ownerRoot, ownerId: input.ownerId, openDatabase,
          allowCompanionState: true, assertCurrent: () => { if (!guard) throw Error('COMPANION_OWNER_CHANGED'); guard(); } });
        const result = command.op === 'protectedSelectionBind'
          ? { selectionGeneration: protectedSelection.bind(botId, command.canonicalSessionId, command.previewRevision, command.route) }
          : (protectedSelection.revoke(botId, command.canonicalSessionId, command.previewRevision, command.route, command.reason), null);
        validateProtected();
        ownerDb.exec('COMMIT');
        return result;
      }
      if (command.op === 'factRetireBot' || command.op === 'factRevoke') {
        const validateRetirement = () => {
          assertSchema();
          if (!ownerDb.prepare('SELECT 1 FROM bot_profiles WHERE id=?').get(botId)) throw Error('COMPANION_CANONICAL_CHANGED');
          if (ownerDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='protected_memory_markers'").get())
            throw Error('COMPANION_SHARED_SCHEMA_UNVERIFIED');
          activeMarkers.read();
        };
        guard = validateRetirement;
        validateRetirement();
        selection ??= createPersonalLegacySelectionStore({ ownerRoot, ownerId: input.ownerId, openDatabase,
          assertCurrent: () => { if (!guard) throw Error('COMPANION_OWNER_CHANGED'); guard(); } });
        if (command.op === 'factRetireBot') {
          selection.retireBot(botId);
          for (const [token, proof] of proofs) if (proof.botId === botId) proofs.delete(token);
        } else {
          if (!command.canonicalSessionId) throw Error('COMPANION_CANONICAL_REQUIRED');
          selection.revoke(botId, command.canonicalSessionId, command.previewRevision, command.route, command.reason);
        }
        facts.get(botId)?.service.dispose(); facts.delete(botId);
        validateRetirement();
        ownerDb.exec('COMMIT');
        return null;
      }
      const validate = () => {
        assertSchema();
        const row = ownerDb.prepare('SELECT status,canonical_session_id FROM bot_profiles WHERE id=?').get(botId) as
          { status: string; canonical_session_id: string | null } | undefined;
        if (!row || row.status === 'deleting' || row.canonical_session_id !== command.canonicalSessionId)
          throw Error('COMPANION_CANONICAL_CHANGED');
        if (ownerDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='protected_memory_markers'").get())
          throw Error('COMPANION_SHARED_SCHEMA_UNVERIFIED');
        if (activeMarkers.read().kind === 'marker') throw Error('COMPANION_PROTECTED_LEGACY_PATH_BLOCKED');
        const authority = path.join(ownerRoot, 'bots', botId, 'private-memory', 'authority.db');
        try { lstatSync(authority); throw Error('COMPANION_AUTHORITY_MARKER_MISSING'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        existingDirectories(ownerRoot, botProfileMemoryDir(ownerRoot, botId));
      };
      guard = validate;
      validate();
      const isFact = command.op.startsWith('fact');
      if (isFact) {
        if (!command.canonicalSessionId) throw Error('COMPANION_CANONICAL_REQUIRED');
        const rows = ownerDb.prepare(`SELECT s.id FROM bot_session_links l JOIN sessions s ON s.id=l.session_id
          WHERE l.bot_id=? AND l.role='canonical' AND l.archived_at IS NULL AND s.source='bot' AND s.status='active'`).all(botId) as Array<{id:string}>;
        if (rows.length !== 1 || rows[0].id !== command.canonicalSessionId) throw Error('COMPANION_CANONICAL_CHANGED');
      }
      let store: MakerMemoryStore | undefined;
      const getStore = async () => {
        if (!store) {
          const dir = botProfileMemoryDir(ownerRoot, botId);
          existingDirectories(ownerRoot, dir);
          try { regularFile(path.join(dir, 'fts.db')); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
          store = await manager.getStore(buildBotMemoryScopeKey(botId), { skipDisabledCheck: true });
          existingDirectories(ownerRoot, dir);
          regularFile(path.join(dir, 'fts.db'));
          const identity = store.getStorageIdentity();
          if (identity.scopeKey !== buildBotMemoryScopeKey(botId) || identity.storageDir !== dir ||
              identity.databasePath !== path.join(dir, 'fts.db')) throw Error('COMPANION_PRIVATE_STORE_REQUIRED');
        }
        return store;
      };
      const mode = () => {
        const row = ownerDb.prepare(`SELECT v.capabilities_json AS config FROM bot_profiles b JOIN bot_profile_versions v
          ON v.bot_id=b.id AND v.version=b.current_version WHERE b.id=?`).get(botId) as { config: string } | undefined;
        if (!row || typeof row.config !== 'string') throw Error('COMPANION_PRIVATE_STORE_REQUIRED');
        let config: unknown;
        try { config = JSON.parse(row.config); } catch { throw Error('COMPANION_PRIVATE_STORE_REQUIRED'); }
        if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error('COMPANION_PRIVATE_STORE_REQUIRED');
        return readBotProjectMode(config as Record<string, unknown>);
      };
      const cloudStore = async () => {
        if (!mode()) return getStore();
        const workspace = teammateWorkspaceDir(ownerRoot, botId);
        existingDirectories(ownerRoot, workspace);
        if (realpathSync(workspace) !== workspace) throw Error('COMPANION_PRIVATE_WORKSPACE_REQUIRED');
        const sessions = ownerDb.prepare(`SELECT s.id,l.bot_id AS botId,s.working_dir AS workingDir,s.project_dir AS projectDir
          FROM sessions s LEFT JOIN bot_session_links l ON l.session_id=s.id`).all() as
          Array<{id:string;botId:string|null;workingDir:string|null;projectDir:string|null}>;
        assertExclusiveBotWorkspace(workspace, botId, sessions);
        const scope = await resolveMemoryScopeKey(workspace);
        validate();
        const dir = teammateProjectMemoryStorageDir(scope, ownerRoot) ?? path.join(ownerRoot, 'maker-memory', memoryScopeDirName(scope));
        existingDirectories(ownerRoot, dir);
        try { regularFile(path.join(dir, 'fts.db')); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        const projectStore = await manager.getStore(scope, { skipDisabledCheck: true });
        existingDirectories(ownerRoot, dir);
        regularFile(path.join(dir, 'fts.db'));
        const identity = projectStore.getStorageIdentity();
        if (identity.scopeKey !== scope || identity.storageDir !== dir || identity.databasePath !== path.join(dir, 'fts.db'))
          throw Error('COMPANION_PRIVATE_STORE_REQUIRED');
        return projectStore;
      };
      const memoryDirs = async (includeOld: boolean) => {
        if (!mode()) return [botProfileMemoryDir(ownerRoot, botId)];
        const workspace = teammateWorkspaceDir(ownerRoot, botId);
        const dirs = [unlinkedTeammateProjectMemoryDir(workspace)];
        if (!await receiptExists(path.join(botProfileDir(ownerRoot, botId), 'project-memory-move.json')))
          dirs.push(await legacyTeammateProjectMemoryDir(ownerRoot, workspace));
        if (includeOld && !await receiptExists(path.join(botProfileDir(ownerRoot, botId), 'v2-migration.json')))
          dirs.push(botProfileMemoryDir(ownerRoot, botId));
        return dirs;
      };
      let result: unknown;
      switch (command.op) {
        case 'init': case 'list': case 'read': case 'getIndex': case 'getIndexSize': case 'write': case 'update':
        case 'delete': case 'resetType': case 'search': case 'consolidate': case 'resetAll': {
          if (!Array.isArray(command.args)) throw Error('COMPANION_REQUEST_INVALID');
          const target = await getStore();
          result = await Reflect.apply(target[command.op], target, command.args);
          break;
        }
        case 'captureDerivation': {
          const proof = await (await getStore()).captureDerivation(command.filenames);
          const token = randomUUID(); proofs.set(token, { botId, canonicalSessionId: command.canonicalSessionId, proof }); result = token; break;
        }
        case 'writeDerivedMemory': {
          const entry = proofs.get(command.proof); proofs.delete(command.proof);
          if (!entry || entry.botId !== botId || entry.canonicalSessionId !== command.canonicalSessionId) throw Error('COMPANION_DERIVATION_INVALID');
          result = await (await getStore()).writeDerivedMemory(entry.proof, command.options); break;
        }
        case 'cloudRead': {
          if (path.basename(command.filename) !== command.filename || command.filename === '.' || command.filename === '..')
            throw Error('COMPANION_REQUEST_INVALID');
          result = await readTeammateMemory(await memoryDirs(false), command.filename); break;
        }
        case 'cloudSnapshot': result = await readTeammateMemories(await memoryDirs(true)); break;
        case 'cloudRestore': result = await restoreRawBotMemory(await cloudStore(), command.filename, command.raw, validate); break;
        case 'cloudRemove': result = await removeRawBotMemory(await cloudStore(), command.filename, validate); break;
        case 'cloudBackup': {
          if (!/^[a-zA-Z0-9_-]{1,128}$/.test(command.backupId)) throw Error('COMPANION_REQUEST_INVALID');
          const home = botProfileDir(ownerRoot, botId), base = path.join(ownerRoot, 'companion-cloud-backups');
          existingDirectories(ownerRoot, home);
          try { if (!(await fs.lstat(home)).isDirectory()) throw Error('COMPANION_PRIVATE_STORE_REQUIRED'); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { result = null; break; } throw error; }
          existingDirectories(ownerRoot, base);
          await fs.mkdir(base, { recursive: true, mode: 0o700 }); existingDirectories(ownerRoot, base);
          const target = path.join(base, `memory-${botId}-${command.backupId}`);
          try { await fs.mkdir(target, { mode: 0o700 }); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
          existingDirectories(ownerRoot, target);
          const copies: Array<[string, string]> = [[botProfileMemoryDir(ownerRoot, botId), 'memories']];
          if (mode()) {
            const dirs = await memoryDirs(false);
            copies.push([dirs[0], 'project-memories']);
            if (dirs[1]) copies.push([dirs[1], 'project-memories-legacy']);
          }
          for (const [source, name] of copies) {
            existingDirectories(ownerRoot, source);
            try { await fs.lstat(source); }
            catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
            const destination = path.join(target, name);
            try { await fs.lstat(destination); throw Error('COMPANION_BACKUP_EXISTS'); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
            await fs.cp(source, destination, { recursive: true, force: false, errorOnExist: true });
          }
          result = command.backupId; break;
        }
        case 'factBind': case 'factPrepare': case 'factFinish': case 'factClaim':
        case 'factComplete': case 'factFail': case 'factInspect': case 'factInvalidate': {
          if (!isFact || !command.canonicalSessionId) throw Error('COMPANION_REQUEST_INVALID');
          const sessionId = command.canonicalSessionId;
          const assertCurrent = () => { if (!guard) throw Error('COMPANION_OWNER_CHANGED'); guard(); };
          const selectionStore = () => selection ??= createPersonalLegacySelectionStore({
            ownerRoot, ownerId: input.ownerId, openDatabase, assertCurrent,
          });
          let binding = facts.get(botId);
          if (binding && binding.canonicalSessionId !== sessionId) {
            binding.service.dispose(); facts.delete(botId); binding = undefined;
          }
          if (!binding) {
            const service = createPersonalLegacyFactService({ ownerId: input.ownerId, botId, canonicalSessionId: sessionId,
              store: await getStore(), assertCurrent,
              bindSelection: (generation, route) => selectionStore().bind(botId, sessionId, generation, route),
              assertSelection: (generation, route) => selectionStore().assert(botId, sessionId, generation, route),
            });
            binding = { canonicalSessionId: command.canonicalSessionId, service }; facts.set(botId, binding);
          }
          result = await binding.service.execute(command); break;
        }
        default: throw Error('COMPANION_REQUEST_INVALID');
      }
      validate();
      ownerDb.exec('COMMIT');
      return result ?? null;
    } catch (error) {
      if (ownerDb.inTransaction) ownerDb.exec('ROLLBACK');
      throw error;
    } finally { guard = undefined; markers?.close(); }
  }
  function close() {
    if (closed) return;
    for (const { service } of facts.values()) service.dispose();
    facts.clear(); proofs.clear();
    selection?.close(); protectedSelection?.close(); manager.dispose(); ownerDb.close(); closed = true;
  }
  return { execute, close };
}
