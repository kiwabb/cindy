import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import type Database from 'better-sqlite3';
import { resolveBetterSqliteNativeBinding } from '../localDb/betterSqliteFactory.js';
import { assertPersonalSchemaSnapshot, capturePersonalSchemaSnapshot, type PersonalSchemaSnapshot } from '../localDb/worker/opHandlers/personalSchemaVerifier.js';
import { PersonalFollowUpLedger } from './personalFollowUpLedger.js';
import { PersonalFollowUpStore } from './personalFollowUpStore.js';

const methods: Record<string, true> = Object.fromEntries([
  'listSchedules', 'listSchedulesByIds', 'getSchedule', 'insertSchedule', 'updateSchedule', 'deleteSchedule', 'claimDueFire',
  'insertRun', 'getRun', 'updateRun', 'listRuns', 'listScheduleRuns', 'listAllRuns', 'listReconcileCandidates', 'listSidebarCandidates',
  'deleteRun', 'touchRunHeartbeats', 'markRunningAsInterrupted', 'hasRunningRuns', 'listUnfinishedRuns',
  'getUnreadRunCount', 'markRunRead', 'markAllUnreadRuns', 'markAllRunsRead', 'reconcilePublishedRun',
  'ledgerHasClaim', 'ledgerClaim', 'ledgerReadPublications', 'ledgerRecordPublication',
].map(method => [method, true]));

const port = parentPort;
if (!port) throw new Error('Private follow-up worker requires a worker thread');
const { ownerRoot, ownerId, sqliteModulePath, sharedDbPath, originalDrizzleDir } = workerData as {
  ownerRoot: string; ownerId: string; sqliteModulePath: string; sharedDbPath: string; originalDrizzleDir: string;
};
let db: Database.Database | undefined;
let shared: Database.Database | undefined;
try {
  if (!path.isAbsolute(ownerRoot) || realpathSync(ownerRoot) !== ownerRoot || !ownerId || !path.isAbsolute(sqliteModulePath) ||
      !path.isAbsolute(sharedDbPath) || !path.isAbsolute(originalDrizzleDir)) throw new Error('Invalid private follow-up owner');
  const moduleRequire = createRequire(sqliteModulePath);
  const imported = moduleRequire(sqliteModulePath) as typeof Database | { default: typeof Database };
  const DatabaseCtor = typeof imported === 'function' ? imported : imported.default;
  const binding = resolveBetterSqliteNativeBinding();
  shared = new DatabaseCtor(sharedDbPath, { fileMustExist: true, ...(binding ? { nativeBinding: binding } : {}) });
  shared.pragma('busy_timeout = 5000');
  let schemaSnapshot: PersonalSchemaSnapshot;
  const assertShared = () => assertPersonalSchemaSnapshot(shared!, schemaSnapshot);
  const directory = path.join(ownerRoot, 'personal-follow-ups');
  const filename = path.join(directory, 'schedules.sqlite');
  let original: Stats;
  let store: PersonalFollowUpStore;
  shared.exec('BEGIN IMMEDIATE');
  try {
    schemaSnapshot = capturePersonalSchemaSnapshot(shared, sharedDbPath, originalDrizzleDir, 155);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const dirStat = lstatSync(directory);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || realpathSync(directory) !== directory) {
      throw new Error('Invalid private follow-up directory');
    }
    chmodSync(directory, 0o700);
    try { closeSync(openSync(filename, 'wx', 0o600)); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    original = lstatSync(filename);
    if (!original.isFile() || original.isSymbolicLink() || original.nlink !== 1 || realpathSync(filename) !== filename) {
      throw new Error('Invalid private follow-up database');
    }
    chmodSync(filename, 0o600);
    db = new DatabaseCtor(filename, binding ? { nativeBinding: binding } : undefined);
    store = new PersonalFollowUpStore(db, ownerId);
    shared.exec('COMMIT');
  } catch (error) {
    shared.exec('ROLLBACK');
    throw error;
  }
  const connection = db!;
  const sharedConnection = shared;
  let queue = Promise.resolve();
  port.postMessage({ type: 'ready' });
  port.on('message', (request: { id: number; method: string; args: unknown[] }) => {
    queue = queue.then(async () => {
      try {
        if (request.method === 'close') {
          connection.close();
          sharedConnection.close();
          port.postMessage({ id: request.id, result: null });
          port.close();
          return;
        }
        if (!Object.hasOwn(methods, request.method) || !Array.isArray(request.args)) throw new Error('Invalid private follow-up operation');
        sharedConnection.exec('BEGIN IMMEDIATE');
        let privateOperationStarted = false;
        let result: unknown;
        try {
          assertShared();
          const current = lstatSync(filename);
          if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1 || current.dev !== original.dev ||
              current.ino !== original.ino || realpathSync(filename) !== filename || realpathSync(ownerRoot) !== ownerRoot) {
            throw new Error('Private follow-up database changed');
          }
          privateOperationStarted = true;
          if (request.method.startsWith('ledger')) {
            const [botId, value, at] = request.args;
            if (typeof botId !== 'string' || !botId) throw new Error('Invalid companion ID');
            const ledger = new PersonalFollowUpLedger(ownerRoot, botId);
            if (request.method === 'ledgerReadPublications') {
              if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new Error('Invalid publication time');
              result = ledger.readPublications(value);
            } else {
              if (typeof value !== 'string' || !value.trim()) throw new Error('Invalid companion event key');
              if (request.method === 'ledgerHasClaim') result = ledger.hasClaim(value);
              else if (request.method === 'ledgerClaim') result = ledger.claim(value);
              else {
                if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) throw new Error('Invalid publication time');
                result = ledger.recordPublication(value, at);
              }
            }
          } else {
            const fn = (store as unknown as Record<string, (...args: unknown[]) => unknown>)[request.method];
            result = fn.apply(store, request.args);
          }
          assertShared();
          sharedConnection.exec('COMMIT');
        } catch (error) {
          sharedConnection.exec('ROLLBACK');
          if (privateOperationStarted && ['insertSchedule', 'updateSchedule', 'deleteSchedule', 'claimDueFire',
            'insertRun', 'updateRun', 'deleteRun', 'touchRunHeartbeats', 'markRunningAsInterrupted',
            'markRunRead', 'markAllUnreadRuns', 'markAllRunsRead', 'reconcilePublishedRun',
            'ledgerClaim', 'ledgerRecordPublication'].includes(request.method)) {
            throw Object.assign(new Error('Private follow-up operation outcome is unknown', { cause: error }),
              { code: 'PERSONAL_FOLLOW_UP_OUTCOME_UNKNOWN' });
          }
          throw error;
        }
        port.postMessage({ id: request.id, result });
      } catch (error) {
        port.postMessage({ id: request.id, error: error instanceof Error ? error.message : String(error),
          ...(error && typeof error === 'object' && 'code' in error ? { code: error.code } : {}) });
      }
    });
  });
} catch (error) {
  db?.close();
  shared?.close();
  port.postMessage({ type: 'error', error: error instanceof Error ? error.message : String(error) });
  port.close();
}
