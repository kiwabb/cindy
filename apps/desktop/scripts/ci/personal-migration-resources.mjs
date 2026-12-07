import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const prefix = 'apps/desktop/drizzle/';

export function migrationResourceIdentity(directory) {
  const digest = file => crypto.createHash('sha256').update(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')).digest('hex');
  const migrations = fs.readdirSync(directory).filter(name => /^\d{4}_.*\.sql$/.test(name)).sort().map(fileName => {
    const script = path.join(directory, 'scripts', fileName.replace(/\.sql$/, '.ts'));
    return { seq: Number(fileName.slice(0, 4)), fileName, sqlHash: digest(path.join(directory, fileName)), scriptHash: fs.existsSync(script) ? digest(script) : null };
  });
  if (!migrations.length) throw new Error('Personal migration history is empty');
  return crypto.createHash('sha256').update(JSON.stringify(migrations)).digest('hex');
}

/** Extract only regular files from a pinned commit; never touch the checkout. */
export function stagePersonalMigrationResources(repoRoot, baseRef) {
  if (!/^[a-f0-9]{40}$/.test(baseRef)) throw new Error('Migration base must be a full commit SHA');
  const entries = execFileSync('git', ['ls-tree', '-rz', '--full-tree', baseRef, '--', prefix], { cwd: repoRoot }).toString().split('\0').filter(Boolean);
  if (!entries.length) throw new Error('Migration base has no drizzle resources');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-personal-migrations-'));
  const drizzle = path.join(root, 'drizzle');
  try {
    for (const entry of entries) {
      const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/.exec(entry);
      if (!match || !match[3].startsWith(prefix)) throw new Error('Invalid migration base tree entry');
      const relative = match[3].slice(prefix.length);
      if (!relative || relative.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Invalid migration resource path');
      // Released bundles omit generator snapshots.
      if (/^meta\/\d{4}_snapshot\.json$/.test(relative)) continue;
      const dest = path.join(drizzle, ...relative.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, execFileSync('git', ['cat-file', 'blob', match[2]], { cwd: repoRoot }), { mode: match[1] === '100755' ? 0o755 : 0o644 });
    }
    if (!fs.existsSync(path.join(drizzle, '0155_main.sql')) && !fs.readdirSync(drizzle).some(f => /^0155_.*\.sql$/.test(f))) throw new Error('Migration base is not schema 0155');
    if (fs.readdirSync(drizzle).some(f => /^\d{4}_.*\.sql$/.test(f) && Number(f.slice(0, 4)) > 155)) throw new Error('Migration base is newer than schema 0155');
    fs.cpSync(path.join(repoRoot, 'apps/desktop/drizzle'), path.join(root, 'personal-drizzle'), { recursive: true, dereference: false });
    return { root, drizzle };
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

export function verifyPersonalMigrationResources(expected, actual) {
  const compare = (source, dest) => {
    const names = fs.readdirSync(source).sort();
    if (JSON.stringify(names) !== JSON.stringify(fs.readdirSync(dest).sort())) throw new Error('Packaged migration resource set differs from base');
    for (const name of names) {
      const a = path.join(source, name);
      const b = path.join(dest, name);
      if (fs.statSync(a).isDirectory()) compare(a, b);
      else if (!fs.readFileSync(a).equals(fs.readFileSync(b))) throw new Error(`Packaged migration resource differs from base: ${name}`);
    }
  };
  compare(expected, actual);
}
