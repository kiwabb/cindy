import { randomUUID, createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { withSecurityBoundaryLock } from '../device-link/crossProcessLock.js';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';

const HOUR_MS = 60 * 60 * 1000;
const MAX_STATE_BYTES = 1024;

function statePath(root: string, botId: string): string {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(botId)) throw new Error('Invalid companion ID');
  // Hashing preserves distinct IDs even on case-insensitive filesystems.
  const name = createHash('sha256').update(botId).digest('hex');
  return path.join(root, 'companion-autonomous-schedules', `${name}.json`);
}

async function readSchedule(file: string): Promise<number | null> {
  let bytes: Buffer | null;
  try {
    bytes = await readBoundedFileNoFollow(file, MAX_STATE_BYTES, { nonBlocking: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // A dangling symlink is not a missing schedule and must not be replaced.
    try {
      await fs.lstat(file);
    } catch (statError) {
      if ((statError as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw statError;
    }
    throw new Error('Invalid companion autonomous schedule');
  }
  if (!bytes) throw new Error('Invalid companion autonomous schedule');
  let state: unknown;
  try {
    state = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('Invalid companion autonomous schedule');
  }
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error('Invalid companion autonomous schedule');
  }
  const { version, nextAt } = state as { version?: unknown; nextAt?: unknown };
  if (version !== 1 || !Number.isSafeInteger(nextAt) || (nextAt as number) <= 0) {
    throw new Error('Invalid companion autonomous schedule');
  }
  return nextAt as number;
}

/** Read only the saved schedule; observing it must never initialize or advance it. */
export async function readAutonomousSchedule(root: string, botId: string): Promise<number | null> {
  return readSchedule(statePath(root, botId));
}

async function writeSchedule(file: string, nextAt: number): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify({ version: 1, nextAt }), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, file);
  } finally {
    await fs.unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

/** `root` is the current owner's data root. The random source follows Math.random's [0, 1) contract. */
export function createAutonomousScheduleStore(random: () => number = Math.random) {
  async function update(
    root: string, botId: string, now: number, operation: 'read' | 'reschedule' | 'take',
  ): Promise<{ nextAt: number; due: boolean }> {
    if (!Number.isSafeInteger(now) || now < 0 || now > Number.MAX_SAFE_INTEGER - 3 * HOUR_MS) {
      throw new Error('Invalid autonomous schedule time');
    }
    const file = statePath(root, botId);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    return withSecurityBoundaryLock(`${file}.lock`, { label: 'companion-autonomous-schedule' }, async (status) => {
      if (!status.held) throw new Error('Companion autonomous schedule lock unavailable');
      const existing = await readSchedule(file);
      if (existing !== null && (operation === 'read' || (operation === 'take' && existing > now))) {
        return { nextAt: existing, due: false };
      }
      const value = random();
      if (!(value >= 0 && value < 1)) throw new Error('Invalid autonomous schedule random value');
      const nextAt = now + HOUR_MS + Math.floor(value * (2 * HOUR_MS + 1));
      await writeSchedule(file, nextAt);
      return { nextAt, due: operation === 'take' && existing !== null };
    });
  }

  return {
    readOrCreateAutonomousSchedule: async (root: string, botId: string, now: number) => (await update(root, botId, now, 'read')).nextAt,
    rescheduleAutonomous: async (root: string, botId: string, now: number) => (await update(root, botId, now, 'reschedule')).nextAt,
    takeAutonomousDue: async (root: string, botId: string, now: number) => (await update(root, botId, now, 'take')).due,
  };
}

const defaultStore = createAutonomousScheduleStore();
export const { readOrCreateAutonomousSchedule, rescheduleAutonomous, takeAutonomousDue } = defaultStore;
