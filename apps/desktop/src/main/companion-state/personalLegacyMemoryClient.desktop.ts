import os from 'node:os';
import path from 'node:path';
import { MemoryError, type MemoryErrorCode } from '@cindy/maker-core';
import { app, utilityProcess } from 'electron';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { isPersonalSharedSchema155 } from '../cindy-make/personalSharedSchema.js';
import { registerMemoryGateProcess, withMemoryCloudGate } from '../companion-cloud/memoryCloudGate.js';
import { resolveBetterSqliteModuleEntry, resolveBetterSqliteNativeBinding } from '../localDb/betterSqliteFactory.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { getDrizzleDir } from '../localDb/migrate.js';
import { ownerDatabasePath } from '../localDb/modelDefaultsProfile.js';
import type { PersonalLegacyMemoryCommand, PersonalLegacyMemoryMessage, PersonalLegacyMemoryOperation, PersonalLegacyMemoryStart } from './personalLegacyMemoryProtocol.js';
import { capturePersonalMemorySession, enterPersonalMemorySession, type PersonalMemorySessionAdmission } from './personalMemorySessionFence.js';

export interface PersonalLegacyMemoryScope {
  ownerId: string;
  ownerEpoch: string;
  clientEpoch: number;
  root: string;
  assertCurrent(): void;
}

const memoryErrorCodes: Record<MemoryErrorCode, true> = {
  'invalid-type': true, 'invalid-slug': true, 'invalid-frontmatter': true, 'invalid-filename': true,
  'shard-too-large': true, 'description-too-long': true, 'title-too-long': true, 'description-has-newline': true,
  'version-conflict': true, 'already-exists': true, 'not-found': true, 'ambiguous-address': true,
  'path-traversal': true, 'io-error': true, 'not-ready': true,
};

/** All authority and paths originate in Main, never the invoking renderer. */
export function capturePersonalLegacyMemoryScope(): PersonalLegacyMemoryScope {
  const ownerId = getActiveAppSession().dataOwnerId;
  const ownerEpoch = activeOwnerScopeKey();
  const root = ownerScopedUserDataPath();
  const snapshot = getCurrentDbClientSnapshot();
  if (!isPersonalSharedSchema155() || !ownerId || !snapshot || snapshot.userId !== ownerId || isAppSessionBoundaryPending())
    throw new Error('COMPANION_OWNER_UNAVAILABLE');
  const assertCurrent = () => {
    const live = getCurrentDbClientSnapshot();
    if (!isPersonalSharedSchema155() || isAppSessionBoundaryPending() || getActiveAppSession().dataOwnerId !== ownerId ||
        activeOwnerScopeKey() !== ownerEpoch || ownerScopedUserDataPath() !== root || !live || live.userId !== ownerId ||
        live.client !== snapshot.client || live.clientEpoch !== snapshot.clientEpoch) throw new Error('COMPANION_OWNER_CHANGED');
  };
  return { ownerId, ownerEpoch, clientEpoch: snapshot.clientEpoch, root, assertCurrent };
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

class PersonalLegacyMemoryProcess {
  private readonly child: Electron.UtilityProcess;
  private readonly ready = Promise.withResolvers<void>();
  private readonly started = Promise.withResolvers<void>();
  private readonly exited = Promise.withResolvers<void>();
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;
  private dead = false;
  private closing = false;
  private startedOk = false;
  private failure: Error | null = null;
  private closePromise?: Promise<void>;

  constructor(readonly scope: PersonalLegacyMemoryScope) {
    const betterSqliteModulePath = resolveBetterSqliteModuleEntry();
    if (!betterSqliteModulePath) throw new Error('COMPANION_MEMORY_WORKER_UNAVAILABLE');
    const userDataDir = app.getPath('userData');
    const nativeBinding = resolveBetterSqliteNativeBinding();
    const input: PersonalLegacyMemoryStart = { userDataDir, ownerId: scope.ownerId, ownerEpoch: scope.ownerEpoch,
      clientEpoch: scope.clientEpoch, dbPath: ownerDatabasePath(userDataDir, scope.ownerId), drizzleDir: getDrizzleDir(),
      betterSqliteModulePath, ...(nativeBinding ? { nativeBinding } : {}) };
    const env: NodeJS.ProcessEnv = {};
    for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL'] as const)
      if (process.env[key] !== undefined) env[key] = process.env[key];
    this.child = utilityProcess.fork(path.join(__dirname, 'personalLegacyMemoryProcess.js'), [], {
      cwd: os.tmpdir(), env, serviceName: 'cindy-personal-memory', stdio: 'ignore',
    });
    this.child.on('message', (raw: unknown) => {
      if (!raw || typeof raw !== 'object' || !('type' in raw)) return;
      const message = raw as PersonalLegacyMemoryMessage;
      if (message.type === 'ready') { this.ready.resolve(); return; }
      if (message.type === 'started') { this.startedOk = true; this.started.resolve(); return; }
      if (message.type !== 'result' && message.type !== 'error') return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.type === 'result') pending.resolve(message.result);
      else if (Object.hasOwn(memoryErrorCodes, message.code))
        pending.reject(new MemoryError(message.code as MemoryErrorCode, message.message));
      else pending.reject(Object.assign(new Error(message.message), { code: message.code }));
    });
    this.child.on('error', () => {
      this.failure = new Error('COMPANION_MEMORY_WORKER_FAILED');
      this.child.kill();
    });
    this.child.on('exit', () => {
      this.dead = true;
      const error = this.failure ?? new Error('COMPANION_MEMORY_WORKER_EXITED');
      this.ready.reject(error);
      this.started.reject(error);
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
      this.exited.resolve();
    });
    // Exit may arrive before either startup promise has a consumer.
    void this.ready.promise.catch(() => {});
    void this.started.promise.catch(() => {});
    const startup = async () => {
      const timer = setTimeout(() => { this.failure = new Error('COMPANION_MEMORY_WORKER_START_TIMEOUT'); this.child.kill(); }, 15_000);
      timer.unref?.();
      try {
        await this.ready.promise;
        scope.assertCurrent();
        this.child.postMessage({ type: 'start', input } satisfies PersonalLegacyMemoryCommand);
        await this.started.promise;
        scope.assertCurrent();
      } finally { clearTimeout(timer); }
    };
    void startup().catch(error => {
      this.failure = error instanceof Error ? error : new Error('COMPANION_MEMORY_WORKER_FAILED');
      this.child.kill();
    });
  }

  alive(): boolean { return !this.dead; }

  async execute(botId: string, canonicalSessionId: string | null, operation: PersonalLegacyMemoryOperation,
    admission?: PersonalMemorySessionAdmission): Promise<unknown> {
    this.scope.assertCurrent();
    await this.started.promise;
    this.scope.assertCurrent();
    if (this.closing || this.dead) throw new Error('COMPANION_MEMORY_WORKER_CLOSED');
    const leave = admission ? enterPersonalMemorySession(admission) : undefined;
    try {
      const id = ++this.nextId;
      const reply = Promise.withResolvers<unknown>();
      this.pending.set(id, reply);
      try { this.child.postMessage({ type: 'execute', id, botId, canonicalSessionId, ...operation } satisfies PersonalLegacyMemoryCommand); }
      catch (error) { this.pending.delete(id); throw error; }
      const result = await reply.promise;
      this.scope.assertCurrent();
      return result;
    } finally { leave?.(); }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      if (!this.dead) {
        if (this.startedOk) this.child.postMessage({ type: 'close' } satisfies PersonalLegacyMemoryCommand);
        else this.child.kill();
        const timer = setTimeout(() => this.child.kill(), 5_000);
        timer.unref?.();
        try { await this.exited.promise; } finally { clearTimeout(timer); }
      }
    })();
    return this.closePromise;
  }
}

let active: PersonalLegacyMemoryProcess | null = null;
let registered = false;
function ensureLifecycleRegistered(): void {
  if (registered) return;
  registerMemoryGateProcess({
    alive: () => !!active?.alive(),
    close: async () => {
      const process = active;
      if (!process) return;
      await process.close();
      if (active === process) active = null;
    },
  });
  registered = true;
}

/** All work runs behind the same owner/bot gate as protected-memory staging. */
export async function executePersonalLegacyMemory(scope: PersonalLegacyMemoryScope, botId: string, canonicalSessionId: string | null,
  operation: PersonalLegacyMemoryOperation): Promise<unknown> {
  const factOp = operation.op === 'protectedExecute' ? operation.request.op : operation.op;
  const sessionCommit = (factOp.startsWith('fact') && factOp !== 'factRevoke' && factOp !== 'factRetireBot')
    || operation.op === 'protectedSelectionBind'
    || (operation.op === 'protectedExecute' && operation.request.op === 'setSelection'
      && !!operation.request.privateSelectionGeneration);
  const admission = canonicalSessionId !== null && sessionCommit ? capturePersonalMemorySession(canonicalSessionId) : undefined;
  return withMemoryCloudGate(botId, async () => {
    ensureLifecycleRegistered();
    scope.assertCurrent();
    if (active && (!active.alive() || active.scope.ownerId !== scope.ownerId ||
        active.scope.ownerEpoch !== scope.ownerEpoch || active.scope.clientEpoch !== scope.clientEpoch)) {
      if (active.alive()) throw new Error('COMPANION_MEMORY_OWNER_CLOSE_PENDING');
      active = null;
    }
    active ??= new PersonalLegacyMemoryProcess(scope);
    return active.execute(botId, canonicalSessionId, operation, admission);
  });
}
