// Unit: migration review must not disclose paths or binary control databases to the renderer.
import { expect, it } from 'vitest';
import type { ProtectedMigrationConflict, ProtectedMigrationStatus } from '@cindy/maker-core';
import { projectProtectedMemoryReview } from '../protectedMemoryProjection.js';

function conflict(patch: Partial<ProtectedMigrationConflict> = {}): ProtectedMigrationConflict {
  return { id: 1, root: '/private/owner', filename: 'user_tea.md', before: Buffer.from('before'),
    after: Buffer.from('after'), current: null, tombstone: false, controlDatabase: false, state: 'pending', ...patch };
}
function project(item: ProtectedMigrationConflict) {
  const status: ProtectedMigrationStatus = { state: 'pending', revision: 3, manifest: 'manifest',
    backupPath: '/private/owner/backup', ledgers: [], conflicts: [item] };
  return projectProtectedMemoryReview(status);
}

it('shows readable changes and tombstones without exposing internal paths', () => {
  const value = project(conflict({ tombstone: true }));
  expect(value.conflicts[0]).toMatchObject({ filename: 'user_tea.md', kind: 'modified', before: 'before', after: 'after', tombstone: true, canImport: false });
  expect(JSON.stringify(value)).not.toContain('/private/owner');
});

it.each([
  conflict({ controlDatabase: true, filename: '\u0000legacy-control.sqlite' }),
  conflict({ after: Buffer.from([0xff]) }),
  conflict({ after: Buffer.alloc(8193) }),
  conflict({ filename: '../user_tea.md' }),
])('blocks unreadable or unsafe source data from import and rendering', item => {
  expect(project(item).conflicts[0]).toMatchObject({ kind: 'unreadable', before: null, after: null, canImport: false });
});

it('does not offer import for legacy files which are not memory shards', () => {
  expect(project(conflict({ filename: 'README.md' })).conflicts[0].canImport).toBe(false);
});
