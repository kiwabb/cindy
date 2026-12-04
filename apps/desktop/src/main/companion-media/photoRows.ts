import { and, desc, eq, gte, gt, isNull, like, lt, or, sql } from 'drizzle-orm';
import { COMPANION_MEDIA_CLIENT_PREFIX } from '../../shared/companionMediaReceipt.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { messageToCamel } from '../localDb/mapper.js';
import { messages } from '../localDb/schema.js';
import type { NativeAlbumPage, NativeMediaRow } from './nativeHost.js';

const HASH = /^[0-9a-f]{64}$/;
type MessageRow = typeof messages.$inferSelect;

function mediaRow(row: MessageRow | undefined): NativeMediaRow | undefined {
  if (row?.role !== 'assistant' || row.rewindAt !== null) return;
  const message = messageToCamel(row);
  const receipt = message.agentMeta?.companionMedia;
  if (typeof message.content !== 'string' || receipt?.version !== 1 || !HASH.test(receipt.assetId)) return;
  return {
    id: row.id, clientId: row.clientId, role: 'assistant', content: message.content,
    createdAt: row.createdAt, agentMeta: { companionMedia: receipt },
  };
}

/** Only public history rows. The worker's TEMP publication table is never consulted. */
export function createCompanionPhotoRows(db: DbClient['drizzle'], sessionId: string) {
  const visible = and(
    eq(messages.sessionId, sessionId), isNull(messages.rewindAt), eq(messages.role, 'assistant'),
    gt(messages.createdAt, sql<number>`coalesce((select cleared_at from sessions where id = ${sessionId}), -1)`),
  );

  return {
    async readRow(clientId: string) {
      const [row] = await db.select().from(messages)
        .where(and(visible, eq(messages.clientId, clientId))).limit(1);
      return mediaRow(row);
    },
    async listRows(page: NativeAlbumPage) {
      const before = page.before;
      const rows = await db.select().from(messages)
        .where(and(visible, like(messages.clientId, COMPANION_MEDIA_CLIENT_PREFIX + '%'),
          sql`case when json_valid(${messages.agentMeta}) then
            json_extract(${messages.agentMeta}, '$.companionMedia.kind') in ('selfie', 'candid')
            else 0 end`,
          page.messageId === undefined ? undefined : eq(messages.id, page.messageId),
          page.visibleSince === undefined ? undefined : gte(messages.createdAt, page.visibleSince),
          before ? or(lt(messages.createdAt, before.createdAt),
            and(eq(messages.createdAt, before.createdAt), lt(messages.id, before.messageId))) : undefined))
        .orderBy(desc(messages.createdAt), desc(messages.id)).limit(page.limit);
      const last = rows.at(-1);
      return {
        rows: rows.flatMap(row => {
          const media = mediaRow(row);
          return media ? [media] : [];
        }),
        before: rows.length === page.limit && last
          ? { createdAt: last.createdAt, messageId: last.id } : undefined,
      };
    },
  };
}
