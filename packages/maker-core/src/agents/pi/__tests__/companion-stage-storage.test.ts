import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPiCompanionStageDirectory, sweepPiCompanionStageDirectories } from '../companion-stage-storage.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pi-companion-storage-')));
  roots.push(base);
  const root = path.join(base, 'private');
  mkdirSync(root, { mode: 0o700 });
  return { root, sessions: path.join(base, 'native-sessions') };
}

function markHostGone(directory: string): void {
  const file = path.join(directory, '.cindy-companion-owner.json');
  const marker = JSON.parse(readFileSync(file, 'utf8'));
  marker.hostPid = 600001;
  writeFileSync(file, JSON.stringify(marker));
}

function mockPids(producerAlive = false): void {
  vi.spyOn(process, 'kill').mockImplementation((pid) => {
    if (pid === 600001 || (pid === 600002 && !producerAlive)) {
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    }
    return true;
  });
}

describe('Pi companion private stage storage', () => {
  it('retains an unknown starting writer even when the host is gone', async () => {
    const { root, sessions } = fixture();
    const lease = await createPiCompanionStageDirectory(root, sessions);
    writeFileSync(path.join(lease.directory, 'source.jsonl'), 'private history');
    markHostGone(lease.directory);
    mockPids();
    await sweepPiCompanionStageDirectories(root, sessions);
    expect(readFileSync(path.join(lease.directory, 'source.jsonl'), 'utf8')).toBe('private history');
  });

  it('deletes only owned active stage data after both host and producer are gone', async () => {
    const { root, sessions } = fixture();
    const lease = await createPiCompanionStageDirectory(root, sessions);
    await lease.bindProducer(600002);
    writeFileSync(path.join(lease.directory, 'source.jsonl'), 'private history');
    markHostGone(lease.directory);
    const snapshot = path.join(root, 'pi-companion-snapshot-fixture');
    mkdirSync(snapshot);
    writeFileSync(path.join(snapshot, 'source.jsonl'), 'keep snapshot');
    mockPids();
    await sweepPiCompanionStageDirectories(root, sessions);
    expect(existsSync(lease.directory)).toBe(false);
    expect(readFileSync(path.join(snapshot, 'source.jsonl'), 'utf8')).toBe('keep snapshot');
  });

  it('retains a stage while its producer is alive', async () => {
    const { root, sessions } = fixture();
    const lease = await createPiCompanionStageDirectory(root, sessions);
    await lease.bindProducer(600002);
    markHostGone(lease.directory);
    mockPids(true);
    await sweepPiCompanionStageDirectories(root, sessions);
    expect(existsSync(lease.directory)).toBe(true);
  });

  it('does not remove a replacement directory whose inode does not match its marker', async () => {
    const { root, sessions } = fixture();
    const lease = await createPiCompanionStageDirectory(root, sessions);
    await lease.bindProducer(600002);
    markHostGone(lease.directory);
    const marker = readFileSync(path.join(lease.directory, '.cindy-companion-owner.json'));
    renameSync(lease.directory, `${lease.directory}.moved`);
    mkdirSync(lease.directory);
    writeFileSync(path.join(lease.directory, '.cindy-companion-owner.json'), marker);
    writeFileSync(path.join(lease.directory, 'keep'), 'not owned');
    mockPids();
    await sweepPiCompanionStageDirectories(root, sessions);
    expect(readFileSync(path.join(lease.directory, 'keep'), 'utf8')).toBe('not owned');
  });

  it('stops without deleting when owner validity changes during scanning', async () => {
    const { root, sessions } = fixture();
    const lease = await createPiCompanionStageDirectory(root, sessions);
    await lease.bindProducer(600002);
    markHostGone(lease.directory);
    mockPids();
    let checks = 0;
    await expect(sweepPiCompanionStageDirectories(root, sessions, {
      signal: new AbortController().signal,
      assertCurrent() { if (++checks >= 8) throw new Error('owner changed'); },
    })).rejects.toThrow('owner changed');
    expect(existsSync(lease.directory)).toBe(true);
  });

  it('rejects a private root that overlaps native sessions', async () => {
    const { root } = fixture();
    await expect(createPiCompanionStageDirectory(root, path.join(root, 'sessions'))).rejects.toThrow();
  });
});
