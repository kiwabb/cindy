import type Database from 'better-sqlite3';

export interface CompanionPhotoArgs {
  phase: 'reserve' | 'attach' | 'inspect';
  sessionId: string;
  messageId: string;
  clientId: string;
  botId: string;
  profileVersion: number;
  bodyDigest: string;
  clearBoundary: number | null;
  jobId: string;
  assetId?: string;
  now: number;
}

export type CompanionPhotoResult = 'reserved' | 'committed' | 'existing' | 'stale' | 'unknown';

/** Atomic reservation before the paid request; the same invocation id is the durable job receipt. */
export function runCompanionPhotoTransaction(
  db: Database.Database, args: CompanionPhotoArgs, digest: (value: string) => string,
): CompanionPhotoResult {
  const { phase, sessionId, messageId, clientId, botId, profileVersion, bodyDigest, clearBoundary, jobId, assetId, now } = args;
  if (!['reserve', 'attach', 'inspect'].includes(phase) ||
      ![sessionId, messageId, clientId, botId, jobId].every(value => typeof value === 'string' && value.length > 0 && value.length <= 256) ||
      typeof bodyDigest !== 'string' || !/^[0-9a-f]{64}$/.test(bodyDigest) ||
      !Number.isSafeInteger(profileVersion) || profileVersion < 1 || !Number.isSafeInteger(now) ||
      (clearBoundary !== null && !Number.isSafeInteger(clearBoundary)) ||
      (phase === 'attach' && (typeof assetId !== 'string' || !/^[0-9a-f]{64}$/.test(assetId)))) return 'stale';
  return db.transaction(() => {
    const row = db.prepare(`SELECT m.content, m.agent_meta FROM messages m JOIN sessions s ON s.id = m.session_id
      JOIN bot_profiles b ON b.id = ? AND b.status = 'active' AND b.hidden_at IS NULL
        AND b.canonical_session_id = s.id AND b.current_version = ?
      JOIN bot_session_links l ON l.bot_id = b.id AND l.session_id = s.id
        AND l.role = 'canonical' AND l.archived_at IS NULL AND l.profile_version = ?
      WHERE m.id = ? AND m.session_id = ? AND m.client_id = ? AND m.role = 'assistant'
        AND m.rewind_at IS NULL AND s.status = 'active' AND s.source = 'bot' AND s.cleared_at IS ?
        AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)`)
      .get(botId, profileVersion, profileVersion, messageId, sessionId, clientId, clearBoundary) as
      { content: string; agent_meta: string | null } | undefined;
    if (!row || digest(row.content) !== bodyDigest) return 'stale';
    let meta: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(row.agent_meta ?? '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'stale';
      meta = parsed as Record<string, unknown>;
    } catch { return 'stale'; }
    // Any prior attempt wins: never start a second paid request after a crash or timeout.
    if (meta.companionPhoto !== undefined) {
      if (phase === 'reserve') return 'existing';
      const photo = meta.companionPhoto as Record<string, unknown>;
      const ref = db.prepare(`SELECT hash, origin_id, label FROM media_refs WHERE id = ?
        AND ref_kind = 'message' AND ref_id = ? AND origin_session_id = ? AND origin_kind = 'tool'`)
        .get('companion-photo:' + messageId, messageId, sessionId) as
        { hash: string; origin_id: string; label: string } | undefined;
      return photo?.version === 1 && photo.assetId === ref?.hash && photo.jobId === ref?.origin_id &&
        ref?.label === bodyDigest && photo.jobId === jobId && (assetId === undefined || photo.assetId === assetId)
        ? 'existing' : 'unknown';
    }
    if (phase === 'reserve') {
      if (meta.companionPhotoAttempt !== undefined) return 'unknown';
      if (db.prepare('SELECT 1 FROM media_refs WHERE id = ?')
        .get('companion-photo:' + messageId)) return 'unknown';
      db.prepare(`UPDATE messages SET agent_meta = json_set(
        CASE WHEN json_type(CASE WHEN json_valid(agent_meta) THEN agent_meta END) = 'object' THEN agent_meta ELSE '{}' END,
        '$.companionPhotoAttempt', json(?)) WHERE id = ?`)
        .run(JSON.stringify({ version: 1, jobId, bodyDigest }), messageId);
      return 'reserved';
    }
    const attempt = meta.companionPhotoAttempt as Record<string, unknown> | undefined;
    if (attempt?.version !== 1 || attempt.jobId !== jobId || attempt.bodyDigest !== bodyDigest) return 'unknown';
    if (phase === 'inspect') return 'unknown';
    const refId = 'companion-photo:' + messageId;
    const added = db.prepare(`INSERT INTO media_refs
      (id, hash, ref_kind, ref_id, origin_session_id, origin_kind, origin_id, label, created_at)
      SELECT ?, hash, 'message', ?, ?, 'tool', ?, ?, ? FROM media_blobs
      WHERE hash = ? AND is_cache = 0 AND mime_type IN ('image/png', 'image/jpeg', 'image/webp')`)
      .run(refId, messageId, sessionId, jobId, bodyDigest, now, assetId);
    if (added.changes !== 1) return 'stale';
    db.prepare(`UPDATE messages SET agent_meta = json_remove(json_set(agent_meta, '$.companionPhoto', json(?)),
      '$.companionPhotoAttempt') WHERE id = ?`)
      .run(JSON.stringify({ version: 1, assetId, jobId }), messageId);
    return 'committed';
  }).immediate();
}
