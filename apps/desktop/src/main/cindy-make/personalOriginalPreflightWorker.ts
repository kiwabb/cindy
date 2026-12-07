import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';
import type Database from 'better-sqlite3';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { assertPersonalSchema } from '../localDb/worker/opHandlers/personalSchemaVerifier.js';

interface Startup {
  profile: string;
  originalDrizzle: string;
  betterSqliteModulePath: string;
  nativeBinding?: string;
}
type DatabaseConstructor = new (filename: string, options: Database.Options) => Database.Database;

const port = parentPort;
if (!port) throw new Error('Original preflight requires a worker thread');
const input = workerData as Startup;
try {
  if (!path.isAbsolute(input.profile) || !path.isAbsolute(input.originalDrizzle) || !path.isAbsolute(input.betterSqliteModulePath))
    throw new Error('Invalid original preflight options');
  const loaded = createRequire(input.betterSqliteModulePath)(input.betterSqliteModulePath) as DatabaseConstructor | { default?: DatabaseConstructor };
  const DatabaseCtor = typeof loaded === 'function' ? loaded : loaded.default;
  if (!DatabaseCtor) throw new Error('SQLite module unavailable');
  const prefix = `${BRAND_IDENTITY.dbFilePrefix}-`;
  for (const name of fs.readdirSync(input.profile)) {
    if (!name.startsWith(prefix) || !name.endsWith('.db')) continue;
    const filename = path.join(input.profile, name);
    const stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('Invalid owner database');
    const db = new DatabaseCtor(filename, {
      readonly: true,
      fileMustExist: true,
      ...(input.nativeBinding ? { nativeBinding: input.nativeBinding } : {}),
    });
    try {
      assertPersonalSchema(db, filename, input.originalDrizzle, 155);
    } finally {
      db.close();
    }
  }
  port.postMessage({ ok: true });
} catch {
  port.postMessage({ ok: false });
}
