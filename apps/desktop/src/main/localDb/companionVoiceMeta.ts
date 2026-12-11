import { sql, type SQL } from 'drizzle-orm';
import { messages } from './schema.js';

/** Exchange ordinary metadata without minting or dropping host-owned media receipts. */
export function preserveCompanionMediaMeta(replacement: SQL): SQL {
  let result: SQL = sql`CASE WHEN json_type(CASE WHEN json_valid(${replacement}) THEN ${replacement} END) = 'object'
    THEN json_remove(${replacement}, '$.companionVoice', '$.companionPhoto',
      '$.companionPhotoAttempt', '$.companionMediaPending') ELSE ${replacement} END`;
  for (const key of ['companionVoice', 'companionPhoto', 'companionPhotoAttempt', 'companionMediaPending']) {
    const path = '$.' + key;
    result = sql`CASE WHEN json_type(CASE WHEN json_valid(${messages.agentMeta}) THEN ${messages.agentMeta} END, ${path}) IS NOT NULL
      THEN json_set(CASE WHEN json_type(CASE WHEN json_valid(${result}) THEN ${result} END) = 'object'
        THEN ${result} ELSE '{}' END, ${path}, json_extract(${messages.agentMeta}, ${path}))
      ELSE ${result} END`;
  }
  return result;
}
