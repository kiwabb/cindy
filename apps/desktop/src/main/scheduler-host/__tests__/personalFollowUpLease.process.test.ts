import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { expect, it } from 'vitest';

it('excludes a second process and transfers the lease after the holder crashes', async () => {
  const cache = path.join(process.cwd(), 'node_modules', '.cache');
  mkdirSync(cache, { recursive: true });
  const root = realpathSync(mkdtempSync(path.join(cache, 'personal-lease-process-')));
  const ownerRoot = path.join(root, 'owner');
  mkdirSync(ownerRoot);
  const children: ChildProcess[] = [];
  try {
    await build({
      resolve: { conditions: ['node'], mainFields: ['module', 'jsnext:main', 'jsnext'] },
      configFile: false, logLevel: 'silent', root: process.cwd(),
      define: { 'import.meta.url': JSON.stringify(pathToFileURL(path.join(process.cwd(), 'package.json')).href) },
      build: { outDir: root, emptyOutDir: false, copyPublicDir: false, minify: false, rollupOptions: {
        preserveEntrySignatures: 'strict', input: { lease: 'src/main/scheduler-host/personalFollowUpLease.ts' },
        external: [...builtinModules, ...builtinModules.map(name => `node:${name}`), 'better-sqlite3', 'electron'],
        output: { format: 'cjs', entryFileNames: '[name].js', chunkFileNames: '[name].js' },
      } },
    });
    const script = `
      const { createPersonalFollowUpLease } = require(process.argv[1]);
      const lease = createPersonalFollowUpLease(process.argv[2]);
      process.on('message', async (method) => {
        try { process.send({ ok: true, value: method === 'acquire' ? await lease.tryAcquire() : await lease.close() }); }
        catch (error) { process.send({ ok: false, message: String(error) }); }
      });
      process.send({ ready: true });
    `;
    const start = async () => {
      const child = spawn(process.execPath, ['-e', script, path.join(root, 'lease.js'), ownerRoot],
        { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
      children.push(child);
      expect((await once(child, 'message'))[0]).toEqual({ ready: true });
      return child;
    };
    const call = async (child: ChildProcess, method: 'acquire' | 'close') => {
      const reply = once(child, 'message');
      child.send!(method);
      return (await reply)[0];
    };
    const holder = await start();
    const contender = await start();
    expect(await call(holder, 'acquire')).toEqual({ ok: true, value: true });
    expect(await call(contender, 'acquire')).toEqual({ ok: true, value: false });
    const lockPath = path.join(ownerRoot, 'personal-follow-ups', 'owner-lease.lock');
    const stale = new Date(Date.now() - 11_000);
    utimesSync(lockPath, stale, stale);
    expect(await call(contender, 'acquire')).toEqual({ ok: true, value: false });
    const fresh = new Date();
    utimesSync(lockPath, fresh, fresh);
    const exited = once(holder, 'exit');
    expect(holder.kill('SIGKILL')).toBe(true);
    expect((await exited)[1]).toBe('SIGKILL');
    expect(await call(contender, 'acquire')).toEqual({ ok: true, value: false });
    // Simulate elapsed stale time via metadata, while retaining the real dead process identity.
    utimesSync(lockPath, stale, stale);
    expect(await call(contender, 'acquire')).toEqual({ ok: true, value: true });
    expect(await call(contender, 'close')).toEqual({ ok: true });
  } finally {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }));
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
