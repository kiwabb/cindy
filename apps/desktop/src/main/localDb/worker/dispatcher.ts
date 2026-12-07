import type Database from 'better-sqlite3';

import { closeDb } from './opHandlers/closeDb.js';
import { exec } from './opHandlers/exec.js';
import { normalizeSqlArgs, query, queryOne } from './opHandlers/query.js';
import { rawAll } from './opHandlers/rawAll.js';
import { rawGet } from './opHandlers/rawGet.js';
import { run } from './opHandlers/run.js';
import { tx } from './opHandlers/tx.js';
import { runProtectedMemoryRpc } from './opHandlers/protectedMemoryRpc.js';
import { assertPersonalSchemaSnapshot, personalSchemaSnapshotFor } from './opHandlers/personalSchemaVerifier.js';
import type { PersonalSqlGuard } from './opHandlers/personalSqlGuard.js';

export async function dispatch(
  op: string,
  args: unknown,
  db: Database.Database,
  personalSharedSchema155 = false,
  drizzleDir?: string,
  dbPath?: string,
  personalSqlGuard?: PersonalSqlGuard,
): Promise<unknown> {
  const guarded = <T>(action: () => T): T => {
    if (!personalSharedSchema155) return action();
    if (!dbPath || !drizzleDir) throw new Error('Personal database verification unavailable');
    return db.transaction(() => {
      assertPersonalSchemaSnapshot(db, personalSchemaSnapshotFor(db, dbPath, drizzleDir, 155));
      return action();
    }).immediate();
  };
  const raw = <T>(action: () => T): T => {
    if (!personalSharedSchema155) return action();
    const guard = personalSqlGuard;
    const path = dbPath;
    const dir = drizzleDir;
    if (!path || !dir || !guard) throw new Error('Personal database verification unavailable');
    const { sql, params } = normalizeSqlArgs(args);
    const classification = guard.classify(db, sql, params);
    return db.transaction(() => {
      if (guard.classify(db, sql, params) !== classification) throw new Error('Personal SQL classification changed');
      if (classification === 'write') assertPersonalSchemaSnapshot(db, personalSchemaSnapshotFor(db, path, dir, 155));
      const result = action();
      if (classification === 'read') assertPersonalSchemaSnapshot(db, personalSchemaSnapshotFor(db, path, dir, 155));
      return result;
    })[classification === 'read' ? 'deferred' : 'immediate']();
  };
  switch (op) {
    case 'query':
      return raw(() => query(db, args));
    case 'queryOne':
      return raw(() => queryOne(db, args));
    case 'exec':
      return raw(() => exec(db, args));
    case 'rawAll':
      return raw(() => rawAll(db, args));
    case 'rawGet':
      return raw(() => rawGet(db, args));
    case 'run':
      return raw(() => run(db, args));
    case 'tx': {
      const request = args as {name?:unknown;args?:unknown} | null;
      if (request?.name === 'protectedMemory.execute') {
        if (personalSharedSchema155) {
          if (!personalSqlGuard) throw new Error('Personal SQL guard unavailable');
          personalSqlGuard.classify(db, 'SELECT 1', []);
        }
        return runProtectedMemoryRpc(db, request.args, personalSharedSchema155, drizzleDir);
      }
      return guarded(() => {
        if (personalSharedSchema155 && !personalSqlGuard) throw new Error('Personal SQL guard unavailable');
        personalSqlGuard?.classify(db, 'SELECT 1', []);
        const names = request?.name === 'authorization.readProjection'
          ? ['cindy_authority_projection_valid_v1', 'cindy_authority_projection_v1']
          : request?.name === 'toolResults.compactSession' ? ['tool_result_diagnostics'] : [];
        return names.length && personalSqlGuard
          ? personalSqlGuard.runTrustedRegistration(names, () => tx(db, args)) : tx(db, args);
      });
    }
    case 'closeDb':
      return closeDb(db);
    default:
      throw Object.assign(new Error(`unknown op: ${op}`), { code: 'UNKNOWN_OP' });
  }
}

export function serializeWorkerError(err: unknown): {
  code: string;
  message: string;
  stack?: string;
} {
  return {
    code:
      err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
        ? (err as { code: string }).code
        : 'WORKER_RPC_ERROR',
    message: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? err.stack : undefined,
  };
}
