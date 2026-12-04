import { sql, type SQL } from 'drizzle-orm';
import { messages } from './schema.js';

/** Exchange ordinary metadata without minting or dropping the owner's voice receipt. */
export function preserveCompanionVoiceMeta(replacement: SQL): SQL {
  const stripped = sql`CASE WHEN json_type(CASE WHEN json_valid(${replacement}) THEN ${replacement} END) = 'object'
    THEN json_remove(${replacement}, '$.companionVoice') ELSE ${replacement} END`;
  return sql`CASE WHEN json_valid(${messages.agentMeta}) THEN
    CASE WHEN json_type(${messages.agentMeta}, '$.companionVoice') = 'object'
      THEN json_set(CASE WHEN json_type(CASE WHEN json_valid(${stripped}) THEN ${stripped} END) = 'object'
        THEN ${stripped} ELSE '{}' END, '$.companionVoice', json_extract(${messages.agentMeta}, '$.companionVoice'))
      ELSE ${stripped} END
    ELSE ${stripped} END`;
}
