/**
 * 测试价值
 * - 生产入口与结果：伙伴调度存储在重启后恢复各账号、各伙伴的下次检查时间，错误不触发发送。
 * - 规则依据：凭证与本地存储安全「路径与生命周期」；首次与重新安排均须持久化随机时间。
 * - 覆盖缺口：现有 scheduler 测试没有伙伴自主检查的独立持久状态。
 * - 最小失败输入：两个伙伴、并发首次读取，或损坏的已有状态。
 * - tier：unit，使用 mkdtemp 隔离的真实文件系统以验证落盘和错误语义。
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  createAutonomousScheduleStore,
  readOrCreateAutonomousSchedule,
  rescheduleAutonomous,
  takeAutonomousDue,
} from '../companionAutonomousSchedule.js';

const HOUR = 60 * 60 * 1000;
const NOW = 1_800_000_000_000;
let root: string;

function schedulePath(owner: string, botId: string): string {
  const hash = createHash('sha256').update(botId).digest('hex');
  return path.join(owner, 'companion-autonomous-schedules', `${hash}.json`);
}

beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'companion-schedule-')); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

describe('companion autonomous schedule storage', () => {
  it('persists separate companion and owner schedules across store recreation', async () => {
    const first = createAutonomousScheduleStore(() => 0);
    const second = createAutonomousScheduleStore(() => 0.5);
    const otherOwner = path.join(root, 'other-owner');
    const mia = await first.readOrCreateAutonomousSchedule(root, 'mia', NOW);
    const leo = await second.readOrCreateAutonomousSchedule(root, 'leo', NOW);
    const otherMia = await second.readOrCreateAutonomousSchedule(otherOwner, 'mia', NOW);
    expect(mia).toBe(NOW + HOUR);
    expect(leo).toBe(NOW + 2 * HOUR);
    expect(otherMia).toBe(leo);

    const restarted = createAutonomousScheduleStore(() => 0.9);
    expect(await restarted.readOrCreateAutonomousSchedule(root, 'mia', NOW + HOUR)).toBe(mia);
    expect(await restarted.readOrCreateAutonomousSchedule(root, 'leo', NOW + HOUR)).toBe(leo);
    expect(await restarted.readOrCreateAutonomousSchedule(otherOwner, 'mia', NOW + HOUR)).toBe(otherMia);
    expect(await restarted.rescheduleAutonomous(root, 'mia', NOW + HOUR)).toBe(NOW + HOUR + HOUR + Math.floor(0.9 * (2 * HOUR + 1)));
    expect(await first.readOrCreateAutonomousSchedule(root, 'leo', NOW)).toBe(leo);
    expect(await first.readOrCreateAutonomousSchedule(otherOwner, 'mia', NOW)).toBe(otherMia);
  });

  it('chooses times throughout the one-to-three-hour interval, including production randomness', async () => {
    const low = createAutonomousScheduleStore(() => 0);
    const high = createAutonomousScheduleStore(() => 1 - Number.EPSILON);
    expect(await low.readOrCreateAutonomousSchedule(root, 'bot', NOW)).toBe(NOW + HOUR);
    expect(await high.rescheduleAutonomous(root, 'bot', NOW)).toBe(NOW + 3 * HOUR);
    const actual = await rescheduleAutonomous(root, 'bot', NOW);
    expect(actual).toBeGreaterThanOrEqual(NOW + HOUR);
    expect(actual).toBeLessThanOrEqual(NOW + 3 * HOUR);
    expect(await readOrCreateAutonomousSchedule(root, 'bot', NOW)).toBe(actual);
  });

  it('serializes concurrent first reads so all callers observe the persisted time', async () => {
    let sample = 0;
    const store = createAutonomousScheduleStore(() => (sample++ === 0 ? 0 : 0.5));
    const results = await Promise.all(Array.from({ length: 4 }, () => store.readOrCreateAutonomousSchedule(root, 'bot', NOW)));
    expect(results).toEqual([NOW + HOUR, NOW + HOUR, NOW + HOUR, NOW + HOUR]);
    expect(await readOrCreateAutonomousSchedule(root, 'bot', NOW + HOUR)).toBe(NOW + HOUR);
  });

  it('claims an elapsed schedule once, advancing it before concurrent callers return', async () => {
    const store = createAutonomousScheduleStore(() => 0);
    expect(await store.takeAutonomousDue(root, 'bot', NOW)).toBe(false);
    expect(await store.takeAutonomousDue(root, 'bot', NOW + HOUR - 1)).toBe(false);
    const results = await Promise.all(Array.from({ length: 4 }, () => store.takeAutonomousDue(root, 'bot', NOW + HOUR)));
    expect(results.filter(Boolean)).toEqual([true]);
    expect(await readOrCreateAutonomousSchedule(root, 'bot', NOW + HOUR)).toBe(NOW + 2 * HOUR);
    expect(await takeAutonomousDue(root, 'bot', NOW + HOUR)).toBe(false);
    expect(await store.takeAutonomousDue(root, 'bot', NOW + 2 * HOUR)).toBe(true);
  });

  it.each(['{', '{"version":1,"nextAt":0}', '{"version":2,"nextAt":1800000000000}', '{"version":1,"nextAt":"1800000000000"}'])
  ('preserves corrupt state and rejects reads and reschedules: %s', async (contents) => {
    const file = schedulePath(root, 'bot');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, contents);
    await expect(readOrCreateAutonomousSchedule(root, 'bot', NOW)).rejects.toThrow();
    await expect(rescheduleAutonomous(root, 'bot', NOW)).rejects.toThrow();
    await expect(takeAutonomousDue(root, 'bot', NOW)).rejects.toThrow();
    expect(await fs.readFile(file, 'utf8')).toBe(contents);
  });

  it('rejects storage errors and invalid IDs without replacing user data', async () => {
    const file = schedulePath(root, 'bot');
    await fs.mkdir(file, { recursive: true });
    await expect(readOrCreateAutonomousSchedule(root, 'bot', NOW)).rejects.toThrow();
    expect((await fs.stat(file)).isDirectory()).toBe(true);
    await expect(readOrCreateAutonomousSchedule(root, '../outside', NOW)).rejects.toThrow();
    const notDirectory = path.join(root, 'file');
    await fs.writeFile(notDirectory, 'keep');
    await expect(readOrCreateAutonomousSchedule(notDirectory, 'bot', NOW)).rejects.toThrow();
    expect(await fs.readFile(notDirectory, 'utf8')).toBe('keep');
  });

  it('creates private state and directory permissions on POSIX filesystems', async () => {
    const file = schedulePath(root, 'bot');
    await readOrCreateAutonomousSchedule(root, 'bot', NOW);
    if (process.platform !== 'win32') {
      expect((await fs.stat(path.dirname(file))).mode & 0o777).toBe(0o700);
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    }
  });
});
