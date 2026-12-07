import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readAutonomousSettings, writeAutonomousSettings } from '../companionAutonomousSettings.js';

// Unit: old or invalid consent must not authorize personal context; existing UI tests do not read persisted files.
it('defaults legacy and malformed consent to off and persists explicit grant and revocation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cindy-autonomous-settings-'));
  try {
    const dir = join(root, 'companion-autonomous');
    await mkdir(dir);
    const file = join(dir, 'companion.json');
    const legacy = { greeting: true, sharing: false, paused: false };
    await writeFile(file, JSON.stringify(legacy));
    expect(await readAutonomousSettings(root, 'companion')).toEqual({ ...legacy, contextual: false });
    await writeFile(file, JSON.stringify({ ...legacy, contextual: 'true' }));
    expect((await readAutonomousSettings(root, 'companion'))?.contextual).toBe(false);
    await writeAutonomousSettings(root, 'companion', { ...legacy, contextual: true });
    expect((await readAutonomousSettings(root, 'companion'))?.contextual).toBe(true);
    await writeAutonomousSettings(root, 'companion', { ...legacy, contextual: false });
    expect((await readAutonomousSettings(root, 'companion'))?.contextual).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
