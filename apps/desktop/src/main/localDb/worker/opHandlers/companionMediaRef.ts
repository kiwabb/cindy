import type Database from 'better-sqlite3';
import type { CompanionPhotoPublication } from '../../client/tx/types.js';

interface PhotoMessage {
  id: string;
  sessionId: string;
  clientId: string;
  role: string;
  content: string;
  agentMeta: string | null;
  createdAt: number;
}

/** Executed inside the native message transaction, including the inline worker fallback. */
export function applyCompanionPhotoRef(
  db: Database.Database, action: 'publish' | 'rollback', message: PhotoMessage, media: CompanionPhotoPublication,
): void {
  const { hash, botId, profileVersion, clearBoundary } = media;
  const { id, sessionId, clientId, role, content, agentMeta, createdAt } = message;
  const refId = 'companion-photo:' + id;
  if (action === 'rollback') {
    db.prepare(`DELETE FROM media_refs WHERE id = ? AND hash = ? AND ref_kind = 'message'
      AND ref_id = ? AND origin_session_id = ? AND origin_id = ?`).run(refId, hash, id, sessionId, clientId);
    return;
  }
  const receipt = agentMeta && JSON.parse(agentMeta)?.companionMedia;
  // The native assistant writer stores plain string content verbatim.
  const linkedHash = /cindy-media:\/\/blobs\/([0-9a-f]{64})\.(?:png|jpg|webp)\)$/.exec(content)?.[1];
  if (linkedHash !== hash || !/^[0-9a-f]{64}$/.test(hash) || role !== 'assistant' || !clientId.startsWith('host-companion-media-') ||
      receipt?.version !== 1 || receipt.storage !== 'message' || receipt.assetId !== hash || (receipt.kind !== 'selfie' && receipt.kind !== 'candid')) {
    throw new Error('COMPANION_MEDIA_INVALID_RECEIPT');
  }

  const target = db.prepare(`SELECT 1 FROM bot_profiles p JOIN bot_session_links l ON l.bot_id = p.id
    JOIN sessions s ON s.id = l.session_id WHERE p.id = ? AND p.status = 'active'
    AND p.canonical_session_id = s.id AND s.id = ? AND s.status = 'active' AND s.source = 'bot'
    AND s.cleared_at IS ? AND l.role = 'canonical' AND l.archived_at IS NULL AND l.profile_version = ?`)
    .get(botId, sessionId, clearBoundary, profileVersion);
  if (!target) throw new Error('COMPANION_MEDIA_STALE');
  const added = db.prepare(`INSERT INTO media_refs (id, hash, ref_kind, ref_id, origin_session_id, origin_kind, origin_id, created_at)
    SELECT ?, hash, 'message', ?, ?, 'tool', ?, ? FROM media_blobs WHERE hash = ? AND is_cache = 0`)
    .run(refId, id, sessionId, clientId, createdAt, hash);
  if (added.changes !== 1) throw new Error('COMPANION_MEDIA_BLOB_UNAVAILABLE');
}
