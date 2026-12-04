import path from 'node:path';
import { isUtf8 } from 'node:buffer';
import { parseFilename, type ProtectedMigrationStatus } from '@cindy/maker-core';

import type { ProtectedMemoryReview } from '../../shared/protectedMemory.js';
const MAX_CONTENT_BYTES = 8192;

export function projectProtectedMemoryReview(status: ProtectedMigrationStatus): ProtectedMemoryReview {
  return {
    state: status.state, revision: status.revision, manifest: status.manifest,
    ledgers: status.ledgers.map(({ id, rootLabel, fingerprint, state, sourceCount, jobCount, derivationCount, suppressionCount }) =>
      ({ id, rootLabel, fingerprint, state, sourceCount, jobCount, derivationCount, suppressionCount })),
    conflicts: status.conflicts.map(conflict => {
      const nameIsSafe = conflict.filename.length > 0 && conflict.filename.length <= 160
        && path.basename(conflict.filename) === conflict.filename && !/[\\/\u0000-\u001f]/.test(conflict.filename);
      const oversized = [conflict.before, conflict.after].some(value => value !== null && value.length > MAX_CONTENT_BYTES)
        || (!!conflict.current && (Buffer.byteLength(conflict.current.body) > MAX_CONTENT_BYTES
          || Buffer.byteLength(conflict.current.frontmatter.title) > MAX_CONTENT_BYTES));
      const invalid = [conflict.before, conflict.after].some(value => value !== null && !isUtf8(value));
      const unreadable = conflict.controlDatabase || !nameIsSafe || oversized || invalid;
      return {
        id: conflict.id, filename: nameIsSafe && !conflict.controlDatabase ? conflict.filename : null,
        kind: unreadable ? 'unreadable' : conflict.before === null ? 'added' : conflict.after === null ? 'deleted' : 'modified',
        before: unreadable ? null : conflict.before?.toString('utf8') ?? null,
        after: unreadable ? null : conflict.after?.toString('utf8') ?? null,
        current: unreadable || !conflict.current ? null : { title: conflict.current.frontmatter.title, body: conflict.current.body },
        tombstone: conflict.tombstone, truncated: oversized, canImport: !conflict.tombstone && !unreadable && !!parseFilename(conflict.filename),
      };
    }),
  };
}
