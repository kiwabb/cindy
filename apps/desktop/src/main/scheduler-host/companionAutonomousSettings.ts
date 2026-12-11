import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AutonomousSettings, CompanionPhotoModelSelection } from './companionAutonomousPolicy.js';

const validId = (id: string) => /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(id);
export function validCompanionPhotoModel(value: unknown): value is CompanionPhotoModelSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const model = value as Record<string, unknown>;
  return typeof model.providerId === 'string' && model.providerId.length > 0 && model.providerId.length <= 128 &&
    typeof model.modelId === 'string' && model.modelId.length > 0 && model.modelId.length <= 256 &&
    (model.sourceAgent === undefined || model.sourceAgent === 'pi' || model.sourceAgent === 'codex' ||
      model.sourceAgent === 'cc');
}

const directory = (root: string) => join(root, 'companion-autonomous');

function location(root: string, id: string) {
  if (!validId(id)) throw new Error('Invalid companion ID');
  return join(directory(root), id + '.json');
}

export async function listAutonomousSettings(root: string) {
  const entries = await readdir(directory(root)).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return entries.filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)).filter(validId);
}

export async function readAutonomousSettings(root: string, id: string): Promise<AutonomousSettings | null> {
  const file = location(root, id);
  try {
    const value = JSON.parse(await readFile(file, 'utf8')) as Partial<AutonomousSettings> | null;
    if (value && typeof value.greeting === 'boolean' && typeof value.sharing === 'boolean' &&
        typeof value.paused === 'boolean') {
      const photoModel = validCompanionPhotoModel(value.photoModel) ? value.photoModel : null;
      return {
        greeting: value.greeting, sharing: value.sharing, contextual: value.contextual === true, paused: value.paused,
        voice: value.voice === true, photo: value.photo === true && photoModel !== null,
        photoModel,
      };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return null;
}

export async function writeAutonomousSettings(root: string, id: string, value: AutonomousSettings) {
  const file = location(root, id);
  const temporary = file + '.' + randomUUID();
  await mkdir(directory(root), { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}
