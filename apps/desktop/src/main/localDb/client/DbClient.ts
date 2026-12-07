import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';

import { createLogger } from '../../logger.js';
import { ensureReady, getDrizzle, getRawDb } from '../index.js';
import { getDbPathForUser } from '../index.js';
import { personalVerifiedSchemaVersion } from '../../cindy-make/personalSharedSchema.js';
import { isCindyPersonalRuntime } from '../../cindy-make/versionRuntimeIdentity.js';
import { getActiveDataOwnerPushStamp } from '../../appSessionState.js';
import type * as schema from '../schema.js';
import { DbErrorBoundary } from './DbErrorBoundary.js';
import type { DbTransport } from './DbTransport.js';
import { UtilityProcessTransport } from './UtilityProcessTransport.js';
import { WorkerThreadTransport } from './WorkerThreadTransport.js';
import { createDrizzleProxy } from './drizzleProxy.js';
import type { DbTxArgsByName, DbTxName, DbTxResultByName } from './tx/types.js';
import type { LocalWorktreeReference } from '../worker/worktreeReferences.js';
import { createDbClientForHandle } from './createDbClientForHandle.js';

export interface DbClient {
  /** Optional only for legacy transports; callers must preserve on absence. */
  readLocalWorktreeReferences?(): Promise<LocalWorktreeReference[]>;
  query<T = unknown>(sql: string, params?: unknown[]): Promise<T[]>;
  queryOne<T = unknown>(sql: string, params?: unknown[]): Promise<T | undefined>;
  exec(
    sql: string,
    params?: unknown[],
  ): Promise<{ changes: number; lastInsertRowid: number | bigint }>;
  tx<N extends DbTxName>(
    name: N,
    args: DbTxArgsByName[N],
    transferList?: unknown[],
  ): Promise<DbTxResultByName[N]>;
  tx<R = unknown>(name: string, args: unknown, transferList?: unknown[]): Promise<R>;
  drizzle: BetterSQLite3Database<typeof schema>;
  readonly vecAvailable: boolean;
  /** Present after this instance has observed reliable SQLite corruption. */
  readonly corruptionError?: Error | null;
  /** Present only when closing all worker connections provides a protected-memory fence. */
  disposeProtectedFence?(): Promise<void>;
  dispose(): Promise<void>;
}

export type DbTransportKind = 'worker-thread' | 'utility-process';

export interface CreateDbClientOptions {
  transport?: DbTransportKind;
  userId?: string;
  dbPath?: string;
  drizzleDir?: string;
  sqliteVecExtPath?: string;
  nativeBinding?: string;
  betterSqliteModulePath?: string;
  workerScriptPath?: string;
  useInlineWorker?: boolean;
  onCorruption?: (error: Error) => void;
}

export async function createDbClient(opts: CreateDbClientOptions = {}): Promise<DbClient> {
  const personalSchemaVersion = personalVerifiedSchemaVersion();
  const personalSharedSchema155 = personalSchemaVersion === 155;
  if (isCindyPersonalRuntime() && (!personalSchemaVersion || !opts.userId ||
      getActiveDataOwnerPushStamp().dataOwnerId !== opts.userId || opts.dbPath !== getDbPathForUser(opts.userId))) {
    throw new Error('Personal shared database has not been verified for the current owner');
  }
  if (process.env.XDT_DB_INPROC === 'true') {
    return createInprocDbClient(opts);
  }

  const kind = resolveTransportKind(opts.transport);
  const boundary = new DbErrorBoundary({ onCorruption: opts.onCorruption });
  const transportOptions = { ...opts, personalSharedSchema155, personalSchemaVersion, onCorruption: (error: Error) => boundary.observeError(error) };
  let transport = createTransport(kind, transportOptions);
  let disposed = false;
  let disposalPromise: Promise<void> | null = null;
  const retiredTransports: Promise<void>[] = [];
  let unavailableError: Error | null = null;
  const bindTransportEvents = (): void => {
    if (kind === 'utility-process') return;
    transport.on('log', (event) => {
      const logger = createLogger(event.scope || 'DbClient');
      logger[event.level]('[DbClient] worker event', event.payload);
    });
  };
  bindTransportEvents();

  const rebindTerminationHandler = (): void => {
    if (kind === 'utility-process') return;
    const observedTransport = transport;
    transport.onTerminated((info) => {
      if (disposed || transport !== observedTransport) return;
      const retirement = observedTransport.close();
      retiredTransports.push(retirement);
      void retirement.catch(() => {});
      const { shouldRestart } = boundary.onWorkerTerminated(info);
      if (shouldRestart && kind === 'worker-thread') {
        transport = createTransport(kind, transportOptions);
        bindTransportEvents();
        rebindTerminationHandler();
      } else {
        unavailableError = new Error('db worker terminated and auto-restart is exhausted');
      }
    });
  };
  rebindTerminationHandler();

  const client: DbClient = {
    readLocalWorktreeReferences: () =>
      withTransport('worktreeReferences', () => transport.send('worktreeReferences')),
    query: (sql, params) =>
      withTransport('query', () => transport.send('query', { sql, params: params ?? [] })),
    queryOne: (sql, params) =>
      withTransport('queryOne', () => transport.send('queryOne', { sql, params: params ?? [] })),
    exec: (sql, params) =>
      withTransport('exec', () => transport.send('exec', { sql, params: params ?? [] })),
    tx: (name: string, args: unknown, transferList?: unknown[]) =>
      withTransport('tx', () => transport.send('tx', { name, args }, transferList)),
    drizzle: createDrizzleProxy(() => transport) as BetterSQLite3Database<typeof schema>,
    get corruptionError() { return boundary.failure; },
    get vecAvailable() {
      return (transport as DbTransport & { isVecAvailable?: boolean }).isVecAvailable ?? false;
    },
    dispose: disposeClient,
    ...(kind === 'worker-thread' ? { disposeProtectedFence: disposeClient } : {}),
  };

  function disposeClient(): Promise<void> {
    if (disposalPromise) return disposalPromise;
    disposed = true;
    disposalPromise = boundary.wrap('dispose', async () => {
      await Promise.all([...retiredTransports,transport.close()]);
    });
    return disposalPromise;
  }

  async function withTransport<T>(opName: string, fn: () => Promise<T>): Promise<T> {
    if (disposed) throw new Error('DbClient is disposed');
    boundary.assertAvailable();
    if (unavailableError) throw unavailableError;
    return boundary.wrap(opName, fn);
  }

  return client;
}

/**
 * Wrap the already-open Desktop connection. A Node host uses its own
 * connection with `createDbClientForHandle` and never reaches into this
 * module's singleton.
 */
export function createInprocDbClientAfterReady(
  opts: Pick<CreateDbClientOptions, 'nativeBinding' | 'onCorruption'> = {},
): DbClient {
  return createInprocClient(opts);
}

export async function createInprocDbClient(opts: CreateDbClientOptions = {}): Promise<DbClient> {
  if (opts.userId) {
    const ready = await ensureReady(opts.userId);
    if (!ready.ready) {
      throw new Error(`inproc localDb ensureReady failed: ${ready.error.code}: ${ready.error.message}`);
    }
  }

  return createInprocClient(opts);
}

function createInprocClient(
  opts: Pick<CreateDbClientOptions, 'nativeBinding' | 'onCorruption'>,
): DbClient {
  if (isCindyPersonalRuntime() && personalVerifiedSchemaVersion() !== 157) {
    throw Object.assign(new Error('Personal shared database requires a verified worker transport'), {
      code: 'PERSONAL_SHARED_REQUIRES_WORKER',
    });
  }
  // Lazy getters keep the legacy handle resolution (and its readiness error)
  // identical to the previous inline implementation.
  return createDbClientForHandle({
    get db() {
      return getRawDb();
    },
    get drizzle() {
      return getDrizzle();
    },
    nativeBinding: opts.nativeBinding,
    onCorruption: opts.onCorruption,
  });
}

function resolveTransportKind(explicit?: DbTransportKind): DbTransportKind {
  if (explicit === 'utility-process' || (!explicit && process.env.XDT_DB_TRANSPORT === 'utility-process')) {
    const log = createLogger('DbClient');
    log.warn('utility-process transport not implemented; falling back to worker-thread');
    return 'worker-thread';
  }
  if (explicit) return explicit;
  return 'worker-thread';
}

function createTransport(kind: DbTransportKind, opts: CreateDbClientOptions & { personalSharedSchema155: boolean; personalSchemaVersion: 155 | 157 | null }): DbTransport {
  if (kind === 'utility-process') {
    return new UtilityProcessTransport({ userId: opts.userId });
  }
  return new WorkerThreadTransport({
    userId: opts.userId,
    dbPath: opts.dbPath,
    drizzleDir: opts.drizzleDir,
    sqliteVecExtPath: opts.sqliteVecExtPath,
    nativeBinding: opts.nativeBinding,
    betterSqliteModulePath: opts.betterSqliteModulePath,
    workerScriptPath: opts.workerScriptPath,
    useInlineWorker: opts.useInlineWorker,
    personalSharedSchema155: opts.personalSharedSchema155,
    personalMigrationHash: opts.personalSchemaVersion === 157 ? process.env.XDT_PERSONAL_MIGRATION_HASH : undefined,
    personalSchemaVersion: opts.personalSchemaVersion ?? undefined,
    onCorruption: opts.onCorruption,
  });
}
