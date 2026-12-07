import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { expect, it } from 'vitest';
import { createBetterSqliteDatabase } from '../../localDb/betterSqliteFactory';
import { createMigrationRuntimeManifest, listMigrations, migrationRuntimeManifestPath, runMigrationReplay } from '../../localDb/migrationRunner';
import { WorkerThreadTransport } from '../../localDb/client/WorkerThreadTransport';
import { createDrizzleProxy } from '../../localDb/client/drizzleProxy';
import type { DbClient } from '../../localDb/client/DbClient';
import type { UserActivitySnapshot } from '../../localDb/client/tx/types';
import { writeMessageRow } from '../../localDb/messageWrite';

it('serializes a personal follow-up against committed user messages from another personal instance', async () => {
  const cache = path.join(process.cwd(), 'node_modules', '.cache');
  mkdirSync(cache, { recursive: true });
  const root = realpathSync(mkdtempSync(path.join(cache, 'personal-activity-')));
  const staged = mkdtempSync(path.join(tmpdir(), 'personal-activity-migrations-'));
  mkdirSync(path.join(staged, 'scripts'), { recursive: true });
  const dbPath = path.join(root, 'shared.sqlite');
  const source = path.join(process.cwd(), 'drizzle');
  const extension = path.join(process.cwd(), 'native', 'sqlite-vec', `${process.platform}-${process.arch}`,
    process.platform === 'win32' ? 'vec0.dll' : 'vec0.dylib');
  const transports: WorkerThreadTransport[] = [];
  try {
    for (const migration of listMigrations(source).filter(item => item.seq <= 155)) {
      copyFileSync(migration.sqlPath, path.join(staged, migration.fileName));
      if (migration.tsScriptPath) copyFileSync(migration.tsScriptPath, path.join(staged, 'scripts', path.basename(migration.tsScriptPath)));
    }
    const sqlite = createBetterSqliteDatabase(dbPath);
    try {
      sqlite.loadExtension(extension);
      sqlite.transaction(() => runMigrationReplay(sqlite, { drizzleDir: staged }))();
      sqlite.prepare('INSERT INTO sessions (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run('chat', 'chat', 1, 1);
    } finally { sqlite.close(); }
    writeFileSync(migrationRuntimeManifestPath(dbPath), JSON.stringify(createMigrationRuntimeManifest(staged)));
    await build({
      resolve: { conditions: ['node'], mainFields: ['module', 'jsnext:main', 'jsnext'] },
      configFile: false, logLevel: 'silent', root: process.cwd(),
      define: { 'import.meta.url': JSON.stringify(pathToFileURL(path.join(process.cwd(), 'package.json')).href) },
      build: { outDir: root, emptyOutDir: false, copyPublicDir: false, minify: false, rollupOptions: {
        preserveEntrySignatures: 'strict',
        input: { dbWorker: 'src/main/localDb/worker/dbWorker.ts',
          WorkerThreadTransport: 'src/main/localDb/client/WorkerThreadTransport.ts',
          protectedMemoryRpc: 'src/main/localDb/worker/opHandlers/protectedMemoryRpc.ts' },
        external: [...builtinModules, ...builtinModules.map(name => `node:${name}`), 'better-sqlite3', 'sqlite-vec', 'electron'],
        output: { format: 'cjs', entryFileNames: '[name].js', chunkFileNames: '[name].js' },
      } },
    });
    const { WorkerThreadTransport: BundledTransport } = createRequire(import.meta.url)(path.join(root, 'WorkerThreadTransport.js')) as { WorkerThreadTransport: typeof WorkerThreadTransport };
    const options = { dbPath, drizzleDir: realpathSync(staged), personalSharedSchema155: true,
      personalSchemaVersion: 155 as const, sqliteVecExtPath: extension,
      betterSqliteModulePath: createRequire(import.meta.url).resolve('better-sqlite3'), rpcTimeoutMs: 3_000 };
    transports.push(new WorkerThreadTransport({ ...options, workerScriptPath: path.join(root, 'dbWorker.js') }));
    transports.push(new BundledTransport({ ...options, useInlineWorker: true }));
    const clients = transports.map(transport => ({
      drizzle: createDrizzleProxy(transport),
      tx: (name: string, args: unknown) => transport.send('tx', { name, args }),
      query: (sql: string, params: unknown[]) => transport.send('query', { sql, params })
        .catch(error => { throw new Error(`query ${sql}: ${String(error)}`); }),
      queryOne: (sql: string, params: unknown[]) => transport.send('queryOne', { sql, params })
        .catch(error => { throw new Error(`queryOne ${sql}: ${String(error)}`); }),
    } as unknown as DbClient));
    for (const transport of transports) {
      expect(await transport.send('tx', { name: 'personalSchedule.verify', args: {} })).toBe(true);
    }
    for (const [index, publisher] of clients.entries()) {
      const other = clients[1 - index];
      const snapshot = await publisher.tx('message.userActivitySnapshot', { sessionId: 'chat' });
      expect(snapshot).not.toBeNull();
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let checks = 0;
      const publication = writeMessageRow(publisher, 'chat', {
        clientId: `companion-outreach:raced-${index}`, role: 'assistant', content: 'follow-up',
      }, { finalAdmission: true, userActivitySnapshot: snapshot!, publicationDeadline: Date.now() + 60_000,
        beforePublish: async () => { if (++checks === 2) { reached.resolve(); await release.promise; } } });
      const rejected = expect(publication).rejects.toThrow('COMPANION_USER_ACTIVITY_CHANGED');
      await Promise.race([reached.promise, publication.then(
        () => { throw new Error('Publication completed before the admission gate'); },
        error => { throw error; },
      )]);
      const userCreatedAt = Date.now();
      await writeMessageRow(other, 'chat', { clientId: `user-${index}`, role: 'user', content: 'new user message', createdAt: userCreatedAt });
      release.resolve();
      await rejected;
      const visible = await publisher.queryOne('SELECT id FROM messages WHERE session_id = ? AND client_id = ?',
        ['chat', `companion-outreach:raced-${index}`]);
      expect(visible).toBeUndefined();

      const next = await publisher.tx('message.userActivitySnapshot', { sessionId: 'chat' }) as UserActivitySnapshot;
      expect(next.latestUserCreatedAt).toBeGreaterThanOrEqual(userCreatedAt);
      await writeMessageRow(other, 'chat', { clientId: `scheduler-${index}`, role: 'user', content: 'automatic',
        createdAt: userCreatedAt + 600_000,
        agentMeta: { origin: { kind: 'scheduler', scheduleId: 'schedule', scheduleName: 'automatic', runId: 'run' } } });
      expect(await publisher.tx('message.userActivitySnapshot', { sessionId: 'chat' })).toEqual(next);
      const saved = await writeMessageRow(publisher, 'chat', {
        clientId: `companion-outreach:committed-${index}`, role: 'assistant', content: 'follow-up',
      }, { finalAdmission: true, userActivitySnapshot: next, publicationDeadline: Date.now() + 60_000, beforePublish: async () => {} });
      expect(saved.created).toBe(true);
      await writeMessageRow(other, 'chat', { clientId: `later-user-${index}`, role: 'user', content: 'later message' });
      const rows = await publisher.query<{ client_id: string }>(
        'SELECT client_id FROM messages WHERE session_id = ? AND client_id IN (?, ?) ORDER BY rowid',
        ['chat', `companion-outreach:committed-${index}`, `later-user-${index}`]);
      expect(rows.map(row => row.client_id)).toEqual([`companion-outreach:committed-${index}`, `later-user-${index}`]);

      const concurrentSnapshot = await publisher.tx('message.userActivitySnapshot', { sessionId: 'chat' });
      const base = { id: `race-publish-${index}`, clientId: `companion-outreach:concurrent-${index}`,
        sessionId: 'chat', role: 'assistant', content: 'follow-up', toolUseId: null, agentMeta: null,
        agentKind: null, createdAt: Date.now(), guarded: false, finalAdmission: true,
        publicationDeadline: Date.now() + 60_000, userActivitySnapshot: concurrentSnapshot! };
      await publisher.tx('message.insert', { ...base, publication: 'stage' });
      await publisher.tx('message.insert', { ...base, publication: 'seal' });
      const [published, user] = await Promise.allSettled([
        publisher.tx('message.insert', { ...base, publication: 'publish' }),
        other.tx('message.insert', { ...base, id: `race-user-${index}`, clientId: `concurrent-user-${index}`,
          role: 'user', content: 'user', finalAdmission: false, userActivitySnapshot: undefined,
          publicationDeadline: undefined }),
      ]);
      expect(user.status).toBe('fulfilled');
      const concurrentRows = await publisher.query<{ client_id: string }>(
        'SELECT client_id FROM messages WHERE session_id = ? AND client_id IN (?, ?) ORDER BY rowid',
        ['chat', base.clientId, `concurrent-user-${index}`]);
      if (published.status === 'fulfilled') {
        expect(published.value).toEqual({ changes: 1 });
        expect(concurrentRows.map(row => row.client_id)).toEqual([base.clientId, `concurrent-user-${index}`]);
      } else {
        expect(String(published.reason)).toContain('COMPANION_USER_ACTIVITY_CHANGED');
        expect(concurrentRows.map(row => row.client_id)).toEqual([`concurrent-user-${index}`]);
      }

      const timestampSnapshot = await publisher.tx('message.userActivitySnapshot', { sessionId: 'chat' });
      const timestampPending = { ...base, id: `timestamp-${index}`, clientId: `companion-outreach:timestamp-${index}`,
        userActivitySnapshot: timestampSnapshot! };
      await publisher.tx('message.insert', { ...timestampPending, publication: 'stage' });
      await publisher.tx('message.insert', { ...timestampPending, publication: 'seal' });
      await transports[1 - index].send('run', {
        sql: 'UPDATE messages SET created_at = ? WHERE session_id = ? AND client_id = ?',
        params: [Date.now() + 60_000, 'chat', `concurrent-user-${index}`],
      });
      await expect(publisher.tx('message.insert', { ...timestampPending, publication: 'publish' }))
        .rejects.toThrow('COMPANION_USER_ACTIVITY_CHANGED');

      for (const [column, value] of [['user_send_at', 500 + index], ['cleared_at', 700 + index]] as const) {
        const boundary = await publisher.tx('message.userActivitySnapshot', { sessionId: 'chat' });
        const pending = { ...base, id: `${column}-${index}`, clientId: `companion-outreach:${column}-${index}`,
          userActivitySnapshot: boundary! };
        await publisher.tx('message.insert', { ...pending, publication: 'stage' });
        await publisher.tx('message.insert', { ...pending, publication: 'seal' });
        await transports[1 - index].send('run', {
          sql: `UPDATE sessions SET ${column} = ? WHERE id = ?`, params: [value, 'chat'],
        });
        await expect(publisher.tx('message.insert', { ...pending, publication: 'publish' }))
          .rejects.toThrow('COMPANION_USER_ACTIVITY_CHANGED');
      }
    }
  } finally {
    await Promise.all(transports.map(transport => transport.close()));
    rmSync(staged, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
