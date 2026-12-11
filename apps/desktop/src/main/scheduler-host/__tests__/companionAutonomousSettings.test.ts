import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readAutonomousSettings, writeAutonomousSettings } from '../companionAutonomousSettings.js';

// Tier: unit. An old or malformed preference must not authorize private context or paid media.
it('keeps old consent disabled and persists explicit media opt-in and revocation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cindy-autonomous-settings-'));
  try {
    const dir = join(root, 'companion-autonomous');
    await mkdir(dir);
    const file = join(dir, 'companion.json');
    const legacy = { greeting: true, sharing: false, paused: false };
    await writeFile(file, JSON.stringify(legacy));
    expect(await readAutonomousSettings(root, 'companion')).toEqual({
      ...legacy, contextual: false, voice: false, photo: false, photoModel: null,
    });
    await writeFile(file, JSON.stringify({ ...legacy, contextual: 'true' }));
    expect((await readAutonomousSettings(root, 'companion'))?.contextual).toBe(false);
    await writeFile(file, JSON.stringify({ ...legacy, voice: 'true', photo: true,
      photoModel: { modelId: '../invalid', providerId: '' } }));
    expect(await readAutonomousSettings(root, 'companion')).toMatchObject({
      voice: false, photo: false, photoModel: null,
    });
    await writeAutonomousSettings(root, 'companion', { ...legacy, contextual: true });
    expect((await readAutonomousSettings(root, 'companion'))?.contextual).toBe(true);
    await writeAutonomousSettings(root, 'companion', { ...legacy, contextual: false });
    expect((await readAutonomousSettings(root, 'companion'))?.contextual).toBe(false);
    const photoModel = { providerId: 'chosen-provider', modelId: 'chosen-image-model', sourceAgent: 'pi' as const };
    await writeAutonomousSettings(root, 'companion', { ...legacy, contextual: false,
      voice: true, photo: true, photoModel });
    expect(await readAutonomousSettings(root, 'companion')).toMatchObject({ voice: true, photo: true, photoModel });
    await writeAutonomousSettings(root, 'companion', { ...legacy, contextual: false,
      voice: false, photo: false, photoModel });
    expect(await readAutonomousSettings(root, 'companion')).toMatchObject({ voice: false, photo: false });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
