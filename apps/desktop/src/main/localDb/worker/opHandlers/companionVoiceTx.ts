import type Database from 'better-sqlite3';

export interface CompanionVoiceArgs {
  sessionId: string;
  messageId: string;
  clientId: string;
  botId: string;
  profileVersion: number;
  bodyDigest: string;
  clearBoundary: number | null;
  assetId: string;
  jobId: string;
  now: number;
  readOnly?: boolean;
}

export type CompanionVoiceResult = 'committed' | 'existing' | 'stale' | 'unknown';

/** Self-contained for the inline SQLite worker. The caller captures the active owner DB. */
export function runCompanionVoiceTransaction(
  db: Database.Database, args: CompanionVoiceArgs, digest: (value: string) => string,
): CompanionVoiceResult {
  const { sessionId, messageId, clientId, botId, profileVersion, bodyDigest, clearBoundary, assetId, jobId, now, readOnly } = args;
  if (![sessionId, messageId, clientId, botId, jobId].every(value => typeof value === 'string' && value.length > 0 && value.length <= 256) ||
      typeof assetId !== 'string' || typeof bodyDigest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(assetId) || !/^[0-9a-f]{64}$/.test(bodyDigest) ||
      !Number.isSafeInteger(profileVersion) || profileVersion < 1 ||
      !Number.isSafeInteger(now) || (clearBoundary !== null && !Number.isSafeInteger(clearBoundary))) return 'stale';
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
    const refId = 'companion-voice:' + messageId;
    const ref = db.prepare(`SELECT hash, origin_id, label FROM media_refs
      WHERE id = ? AND ref_kind = 'message' AND ref_id = ? AND origin_session_id = ?`)
      .get(refId, messageId, sessionId) as { hash: string; origin_id: string; label: string } | undefined;
    if (ref) {
      if (ref.hash !== assetId || ref.origin_id !== jobId || ref.label !== bodyDigest) return 'stale';
      try {
        const voice = JSON.parse(row.agent_meta ?? '{}')?.companionVoice;
        return voice?.version === 1 && voice.assetId === assetId && voice.jobId === jobId ? 'existing' : 'unknown';
      } catch { return 'unknown'; }
    }
    if (readOnly) return 'unknown';
    const added = db.prepare(`INSERT INTO media_refs (id, hash, ref_kind, ref_id, origin_session_id, origin_kind, origin_id, label, created_at)
      SELECT ?, hash, 'message', ?, ?, 'tool', ?, ?, ? FROM media_blobs
      WHERE hash = ? AND is_cache = 0 AND mime_type IN ('audio/mpeg', 'audio/ogg', 'audio/mp4', 'audio/wav')`)
      .run(refId, messageId, sessionId, jobId, bodyDigest, now, assetId);
    if (!added.changes) return 'stale';
    const updated = db.prepare(`UPDATE messages SET agent_meta = json_set(
      CASE WHEN json_type(CASE WHEN json_valid(agent_meta) THEN agent_meta END) = 'object' THEN agent_meta ELSE '{}' END,
      '$.companionVoice', json(?)) WHERE id = ?`)
      .run(JSON.stringify({ version: 1, assetId, jobId }), messageId);
    if (updated.changes !== 1) throw new Error('Companion voice message unavailable');
    return 'committed';
  }).immediate();
}

/** The caller uses this in the same transaction as an imported or edited message. */
export function reconcileCompanionVoiceMutation(
  db: Database.Database, sessionId: string, clientId: string, content: string,
  role?: string, incomingMeta?: string | null, skipRewound = false,
): string | null {
  const parse = (text: string | null | undefined): Record<string, unknown> | undefined => {
    if (!text) return;
    try {
      const value = JSON.parse(text);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch { /* Legacy unstructured metadata. */ }
  };
  const row = db.prepare(`SELECT id, content IS ? AS same_body, role, agent_meta FROM messages
    WHERE session_id = ? AND client_id = ? AND (? = 0 OR rewind_at IS NULL)`)
    .get(content, sessionId, clientId, skipRewound ? 1 : 0) as { id: string; same_body: number; role: string; agent_meta: string | null } | undefined;
  const oldMeta = parse(row?.agent_meta);
  const next = incomingMeta === undefined ? (oldMeta && { ...oldMeta }) : parse(incomingMeta);
  const ownedKeys = ['companionVoice', 'companionPhoto', 'companionPhotoAttempt', 'companionMediaPending'] as const;
  if (!ownedKeys.some(key => oldMeta?.[key] !== undefined || next?.[key] !== undefined)) {
    return incomingMeta === undefined ? row?.agent_meta ?? null : incomingMeta;
  }
  if (next) for (const key of ownedKeys) delete next[key];
  if (row) {
    if (row.same_body === 1 && (role === undefined || role === row.role)) {
      for (const key of ownedKeys) if (oldMeta?.[key] !== undefined && next) next[key] = oldMeta[key];
    } else {
      for (const kind of ['voice', 'photo']) {
        db.prepare(`DELETE FROM media_refs WHERE id = ? AND ref_kind = 'message' AND ref_id = ? AND origin_session_id = ?`)
          .run('companion-' + kind + ':' + row.id, row.id, sessionId);
      }
    }
  }
  return next ? JSON.stringify(next) : incomingMeta ?? row?.agent_meta ?? null;
}

/** Compare in SQLite so edits do not read large bodies back to Main. */
export function invalidateCompanionVoiceOnEdit(db: Database.Database, sessionId: string, clientId: string, content: string): void {
  const row = db.prepare(`SELECT id FROM messages WHERE session_id = ? AND client_id = ? AND content IS NOT ?
    AND (json_type(CASE WHEN json_valid(agent_meta) THEN agent_meta END, '$.companionVoice') IS NOT NULL
      OR json_type(CASE WHEN json_valid(agent_meta) THEN agent_meta END, '$.companionPhoto') IS NOT NULL
      OR json_type(CASE WHEN json_valid(agent_meta) THEN agent_meta END, '$.companionPhotoAttempt') IS NOT NULL
      OR json_type(CASE WHEN json_valid(agent_meta) THEN agent_meta END, '$.companionMediaPending') IS NOT NULL)`)
    .get(sessionId, clientId, content) as { id: string } | undefined;
  if (!row) return;
  for (const kind of ['voice', 'photo']) {
    db.prepare(`DELETE FROM media_refs WHERE id = ? AND ref_kind = 'message' AND ref_id = ? AND origin_session_id = ?`)
      .run('companion-' + kind + ':' + row.id, row.id, sessionId);
  }
  db.prepare(`UPDATE messages SET agent_meta = json_remove(agent_meta, '$.companionVoice',
    '$.companionPhoto', '$.companionPhotoAttempt', '$.companionMediaPending') WHERE id = ?`).run(row.id);
}
