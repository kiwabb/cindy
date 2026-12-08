import { mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { discardPiFork, publishPiFork, publishPiForkInDirectory, type PiForkOwnership } from '../proactive-fork.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function publishFixture(kind: 'fork' | 'new' = 'fork') {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pi-fork-ownership-'));
  roots.push(root);
  const source = path.join(root, 'source.jsonl');
  const privateDir = path.join(root, 'private');
  mkdirSync(privateDir);
  const fork = path.join(privateDir, 'fork.jsonl');
  writeFileSync(source, 'owner history\n');
  writeFileSync(fork, 'candidate history\n');
  let ownership: PiForkOwnership | undefined;
  const destination = kind === 'fork'
    ? await publishPiFork(fork, source, value => { ownership = value; })
    : await publishPiForkInDirectory(fork, root, value => { ownership = value; });
  if (!ownership) throw new Error('Missing fork ownership');
  return { source, destination, ownership };
}

describe('Pi proactive fork ownership', () => {
  it.each(['fork', 'new'] as const)('uses a private candidate filename and safely discards a %s session', async kind => {
    const { source, destination, ownership } = await publishFixture(kind);
    expect(path.basename(destination)).toMatch(/^cindy-companion-[0-9a-f]{32}\.jsonl$/);
    await discardPiFork(ownership);
    expect(existsSync(destination)).toBe(false);
    expect(readFileSync(source, 'utf8')).toBe('owner history\n');
  });

  it('does not remove a fork edited after publication', async () => {
    const { source, destination, ownership } = await publishFixture();
    writeFileSync(destination, 'modified history!\n');
    await expect(discardPiFork(ownership)).rejects.toThrow();
    expect(readFileSync(destination, 'utf8')).toBe('modified history!\n');
    expect(readFileSync(source, 'utf8')).toBe('owner history\n');
  });

  it('does not remove a replacement file even when its content matches', async () => {
    const { source, destination, ownership } = await publishFixture();
    unlinkSync(destination);
    writeFileSync(destination, 'candidate history\n');
    await expect(discardPiFork(ownership)).rejects.toThrow();
    expect(readFileSync(destination, 'utf8')).toBe('candidate history\n');
    expect(readFileSync(source, 'utf8')).toBe('owner history\n');
  });
});
