import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const fixture = fileURLToPath(new URL('./fixtures/personalMemoryLockProcess.ts', import.meta.url));
interface ChildRun {
  child: ChildProcessWithoutNullStreams;
  holding: Promise<void>;
  closed: Promise<{ code: number | null; output: string; error: string }>;
}

function processFor(root: string, bot: string, operation: 'hold' | 'stage'): ChildRun {
  const child = spawn(process.execPath, ['--import', 'tsx', fixture, root, bot, operation], { stdio: ['pipe', 'pipe', 'pipe'] });
  const holding = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<{ code: number | null; output: string; error: string }>();
  let output = '', error = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (data: string) => { output += data; if (output.includes('HOLDING\n')) holding.resolve(); });
  child.stderr.on('data', (data: string) => { error += data; });
  child.on('error', cause => { holding.reject(cause); closed.reject(cause); });
  child.on('close', code => { if (!output.includes('HOLDING\n')) holding.reject(new Error(error || output || 'child exited')); closed.resolve({ code, output, error }); });
  // A non-holder never awaits this promise.
  void holding.promise.catch(() => {});
  return { child, holding: holding.promise, closed: closed.promise };
}

it('isolates owner and bot locks across processes and handles a crashed holder fail-closed', async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'personal-memory-process-'));
  const root = path.join(temporary, 'owner-a'), otherRoot = path.join(temporary, 'owner-b');
  await fs.mkdir(root); await fs.mkdir(otherRoot);
  const ownerA = await fs.realpath(root), ownerB = await fs.realpath(otherRoot);
  const children: ChildRun[] = [];
  const start = (owner: string, bot: string, operation: 'hold' | 'stage') => {
    const next = processFor(owner, bot, operation); children.push(next); return next;
  };
  try {
    const legacy = start(ownerA, 'bot-a', 'hold');
    await legacy.holding;
    const same = await start(ownerA, 'bot-a', 'stage').closed;
    expect(same.code, same.error).toBe(0);
    expect(same.output).toContain('BLOCKED');
    expect(same.output).not.toContain('ENTERED');
    for (const [owner, bot] of [[ownerA, 'bot-b'], [ownerB, 'bot-a']] as const) {
      const independent = await start(owner, bot, 'stage').closed;
      expect(independent.code, independent.error).toBe(0);
      expect(independent.output).toContain('ENTERED');
    }
    legacy.child.stdin.end('release\n');
    expect((await legacy.closed).code).toBe(0);
    const afterRelease = await start(ownerA, 'bot-a', 'stage').closed;
    expect(afterRelease.code, afterRelease.error).toBe(0);
    expect(afterRelease.output).toContain('ENTERED');

    const crashed = start(ownerA, 'bot-a', 'hold');
    await crashed.holding;
    crashed.child.kill('SIGKILL');
    await crashed.closed;
    const afterCrash = await start(ownerA, 'bot-a', 'stage').closed;
    expect(afterCrash.code, afterCrash.error).toBe(0);
    // A fresh dead-holder record is not old enough for strict reclaim.
    expect(afterCrash.output).toContain('BLOCKED');
    expect(afterCrash.output).not.toContain('ENTERED');
  } finally {
    for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.all(children.map(item => item.closed.catch(() => undefined)));
    await fs.rm(temporary, { recursive: true, force: true });
  }
}, 20_000);
