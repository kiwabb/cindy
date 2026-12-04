import { and, asc, eq, gt, or } from 'drizzle-orm';
import { getDbClient } from '../localDb/client/current.js';
import { messages } from '../localDb/schema.js';
import type { CompanionMirrorCursor, CompanionMirrorRow } from './mirror.js';
import { mirrorColumns, visibleRows } from './turnImages.js';

export async function readMirrorRowsAfter(sessionId: string, cursor: CompanionMirrorCursor, limit: number): Promise<CompanionMirrorRow[]> {
  return getDbClient().drizzle.select(mirrorColumns).from(messages)
    .where(and(visibleRows(sessionId), or(gt(messages.createdAt, cursor.createdAt),
      and(eq(messages.createdAt, cursor.createdAt), gt(messages.id, cursor.id)))))
    .orderBy(asc(messages.createdAt), asc(messages.id)).limit(limit);
}
