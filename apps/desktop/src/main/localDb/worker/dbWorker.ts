import { createRequire } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';
import type Database from 'better-sqlite3';

import { isSqliteCorruption, createCorruptDbUnavailableError } from '../client/sqliteCorruption.js';
import type { RpcRequest, RpcResponse, WorkerEvent } from '../client/DbTransport.js';
import { dispatch, serializeWorkerError } from './dispatcher.js';
import { readLocalWorktreeReferences } from './worktreeReferences.js';
import { assertPersonalSchemaSnapshot, personalSchemaSnapshotFor } from './opHandlers/personalSchemaVerifier.js';
import { tx } from './opHandlers/tx.js';
import { capturePersonalSqlGuard, type PersonalSqlGuard } from './opHandlers/personalSqlGuard.js';
import {
  createWorkerDatabase,
  type DatabaseConstructor,
  type DbWorkerRuntimeOptions,
} from './runtime.js';

interface DbWorkerStartupOptions extends DbWorkerRuntimeOptions {
  betterSqliteModulePath?: string;
}

const workerPort = parentPort;
if (!workerPort) throw new Error('db worker must be spawned via worker_threads');
const activeWorkerPort = workerPort;

const moduleRequire = createRequire(import.meta.url);
const startupOptions = (workerData ?? {}) as DbWorkerStartupOptions;
const DatabaseCtor = loadDatabaseConstructor(startupOptions.betterSqliteModulePath);

let db: Database.Database | null = null;
let personalSqlGuard: PersonalSqlGuard | undefined;
let corruptionError: unknown = null;
let initError: { code: string; message: string; stack?: string } | null = null;

setDatabase(startupOptions);

activeWorkerPort.on('message', async (req: RpcRequest) => {
  const startedAt = performance.timeOrigin + performance.now();
  const timing = () => ({ startedAt, finishedAt: performance.timeOrigin + performance.now() });
  try {
    const result = await dispatchRequest(req);
    activeWorkerPort.postMessage({ id: req.id, ok: true, result, timing: timing() } satisfies RpcResponse);
  } catch (err) {
    if (isSqliteCorruption(err)) corruptionError = err;
    activeWorkerPort.postMessage({
      id: req.id,
      ok: false,
      error: serializeWorkerError(err),
      timing: timing(),
    } satisfies RpcResponse);
  }
});

function loadDatabaseConstructor(modulePath: string | undefined): DatabaseConstructor {
  const mod = moduleRequire(modulePath || 'better-sqlite3') as
    | DatabaseConstructor
    | { default?: DatabaseConstructor };
  if (typeof mod === 'function') return mod;
  if (typeof mod.default === 'function') return mod.default;
  throw new Error('better-sqlite3 module did not export a Database constructor');
}

function setDatabase(opts: DbWorkerStartupOptions): void {
  try {
    db = createWorkerDatabase(DatabaseCtor, opts, {
      postLog: (payload) => postEvent('log', payload),
      postVecStatus: (payload) => postEvent('vec-status', payload),
    });
    personalSqlGuard = opts.personalSharedSchema155 ? capturePersonalSqlGuard(db) : undefined;
    initError = null;
  } catch (err) {
    try { db?.close(); } catch { /* Initialization is already failing. */ }
    personalSqlGuard = undefined;
    initError = serializeWorkerError(err);
    db = null;
    postEvent('log', {
      level: 'error',
      scope: 'db-worker',
      payload: {
        event: 'dbWorker.init.failed',
        userId: opts.userId,
        dbPath: opts.dbPath,
        error: initError.message,
        code: initError.code,
      },
    });
  }
}

async function dispatchRequest(req: RpcRequest): Promise<unknown> {
  if (corruptionError && req.op !== 'closeDb') throw createCorruptDbUnavailableError(corruptionError);
  const readyDb = requireReadyDb();
  if (req.op === 'worktreeReferences') {
    return readLocalWorktreeReferences(readyDb, DatabaseCtor, startupOptions.nativeBinding);
  }
  if (req.op === 'echoTransfer') {
    const { buffer } = (req.args ?? {}) as { buffer?: { byteLength?: number } };
    return { byteLength: typeof buffer?.byteLength === 'number' ? buffer.byteLength : 0 };
  }
  if (req.op === 'sleep') {
    const { ms } = (req.args ?? {}) as { ms?: unknown };
    const durationMs = Number(ms) || 0;
    await new Promise((resolve) => setTimeout(resolve, durationMs));
    return { slept: durationMs };
  }
  if (req.op === 'tx') {
    const request = req.args as { name?: unknown; args?: unknown } | null;
    const name = request?.name;
    const special = name === 'personalSchedule.findPublications' || name === 'personalSchedule.findSessions' ||
      name === 'personalSchedule.touchSession' || name === 'personalSchedule.verify';
    if (special || (startupOptions.personalSharedSchema155 && (name === 'message.insert' || name === 'message.userActivitySnapshot'))) {
      if (!startupOptions.personalSharedSchema155 || !startupOptions.dbPath || !startupOptions.drizzleDir || !personalSqlGuard) {
        throw new Error('Personal schedule database verification unavailable');
      }
      return readyDb.transaction(() => {
        personalSqlGuard!.classify(readyDb, 'SELECT 1', []);
        assertPersonalSchemaSnapshot(readyDb, personalSchemaSnapshotFor(readyDb, startupOptions.dbPath!, startupOptions.drizzleDir!, 155));
        if (name === 'message.insert' || name === 'message.userActivitySnapshot') return tx(readyDb, req.args);
        if (name === 'personalSchedule.verify') return true;
        const input = request?.args;
        if (!input || typeof input !== 'object') throw new Error('Invalid personal schedule transaction');
        if (name === 'personalSchedule.touchSession') {
          if (!('sessionId' in input) || typeof input.sessionId !== 'string' ||
              !('finishedAt' in input) || typeof input.finishedAt !== 'number' || !Number.isFinite(input.finishedAt)) {
            throw new Error('Invalid personal schedule session');
          }
          return readyDb.prepare('UPDATE sessions SET updated_at = MAX(updated_at, ?) WHERE id = ?')
            .run(input.finishedAt, input.sessionId).changes;
        }
        if (!('ids' in input) || !Array.isArray(input.ids) || input.ids.length > 500 ||
            input.ids.some(id => typeof id !== 'string')) throw new Error('Invalid personal schedule lookup');
        if (!input.ids.length) return [];
        const placeholders = input.ids.map(() => '?').join(',');
        const sql = name === 'personalSchedule.findSessions'
          ? 'SELECT id FROM sessions WHERE id IN (' + placeholders + ')'
          : 'SELECT session_id AS sessionId, client_id AS clientId, created_at AS createdAt, agent_meta AS agentMeta FROM messages WHERE client_id IN (' + placeholders + ')';
        return readyDb.prepare(sql).all(...input.ids);
      }).immediate();
    }
  }
  const result = await dispatch(req.op, req.args, readyDb, startupOptions.personalSharedSchema155 === true, startupOptions.drizzleDir, startupOptions.dbPath, personalSqlGuard);
  if (req.op === 'closeDb') {
    db = null;
  }
  return result;
}

function requireReadyDb(): Database.Database {
  if (db) return db;
  const err = new Error(initError ? initError.message : 'db worker is not initialized') as
    Error & { code?: string };
  err.code = initError ? initError.code : 'INIT_FAILED';
  throw err;
}

function postEvent<T extends WorkerEvent['event']>(
  event: T,
  payload: Extract<WorkerEvent, { event: T }>['payload'],
): void {
  activeWorkerPort.postMessage({ event, payload } as WorkerEvent);
}
