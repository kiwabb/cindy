import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { builtinModules } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { build, mergeConfig, type UserConfig } from 'vite';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import workerConfig from '../../../../vite.db-worker.config';
import { createMigrationRuntimeManifest, migrationRuntimeManifestPath } from '../../localDb/migrationRunner';
import { assertOriginalCanReadOwnerDatabases } from '../personalOriginalPreflight';

let bundleDir: string;
let workerPath: string;
beforeAll(async () => {
  bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-preflight-worker-'));
  workerPath = path.join(bundleDir, 'personalOriginalPreflightWorker.js');
  const external = (workerConfig as UserConfig).build?.rollupOptions?.external;
  await build(mergeConfig(workerConfig as UserConfig, {
    root: process.cwd(), configFile: false, logLevel: 'silent',
    build: {
      copyPublicDir: false, emptyOutDir: true, minify: false, outDir: bundleDir,
      rollupOptions: {
        external: [...builtinModules, ...builtinModules.map(name => `node:${name}`), 'electron', ...(Array.isArray(external) ? external : [])],
        input: 'src/main/cindy-make/personalOriginalPreflightWorker.ts',
        output: {
          entryFileNames: 'personalOriginalPreflightWorker.js', format: 'cjs', inlineDynamicImports: true,
        },
      },
    },
  }));
});
afterAll(() => fs.rmSync(bundleDir, { recursive: true, force: true }));

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-original-preflight-')));
  const drizzle = path.join(root, 'drizzle');
  fs.mkdirSync(drizzle);
  fs.writeFileSync(path.join(drizzle, '0155_original.sql'), '-- original migration\n');
  const manifest = createMigrationRuntimeManifest(drizzle);
  const createOwner = (owner: string, version = 155) => {
    const filename = path.join(root, `${BRAND_IDENTITY.dbFilePrefix}-${owner}.db`);
    const db = new Database(filename);
    db.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE migration_history (seq INTEGER PRIMARY KEY, file_name TEXT NOT NULL, content_hash TEXT NOT NULL);');
    db.prepare('INSERT INTO migration_meta VALUES (?, ?)').run('schema_version', String(version));
    for (const migration of manifest.migrations)
      db.prepare('INSERT INTO migration_history VALUES (?, ?, ?)').run(migration.seq, migration.fileName, migration.sqlHash);
    db.close();
    fs.writeFileSync(migrationRuntimeManifestPath(filename), JSON.stringify(manifest));
    return filename;
  };
  return { root, drizzle, createOwner, run: () => assertOriginalCanReadOwnerDatabases(root, drizzle, workerPath) };
}

test('checks every owner against the real original history without changing databases', async (t) => {
  const f = fixture();
  t.onTestFinished(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const first = f.createOwner('first');
  const before = fs.readFileSync(first);
  await expect(f.run()).resolves.toBeUndefined();
  expect(fs.readFileSync(first)).toEqual(before);
  f.createOwner('second', 157);
  await expect(f.run()).rejects.toThrow('incompatible');
  expect(fs.readFileSync(first)).toEqual(before);
});

test('fails closed on a missing manifest and a corrupt database', async (t) => {
  const f = fixture();
  t.onTestFinished(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const filename = f.createOwner('first');
  fs.rmSync(migrationRuntimeManifestPath(filename));
  await expect(f.run()).rejects.toThrow('incompatible');
  fs.writeFileSync(filename, 'not a sqlite database');
  await expect(f.run()).rejects.toThrow('incompatible');
});

test('a locked owner does not block the main event loop', async (t) => {
  const f = fixture();
  t.onTestFinished(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const filename = f.createOwner('first');
  const lock = new Database(filename);
  lock.exec('BEGIN EXCLUSIVE');
  const pending = f.run();
  const settled = pending.then(() => true, () => true);
  try {
    expect(await Promise.race([settled, delay(50, false)])).toBe(false);
  } finally {
    lock.exec('ROLLBACK');
    lock.close();
  }
  await expect(pending).resolves.toBeUndefined();
});
