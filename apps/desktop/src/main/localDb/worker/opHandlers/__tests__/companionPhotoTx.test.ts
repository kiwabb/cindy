import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runCompanionPhotoTransaction, type CompanionPhotoArgs } from '../companionPhotoTx.js';
import { reconcileCompanionVoiceMutation } from '../companionVoiceTx.js';

let db: Database.Database;
const hash = 'a'.repeat(64);
const body = 'The original, canonical reply.';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const args: CompanionPhotoArgs = {
  phase: 'reserve', botId: 'bot', sessionId: 'home', messageId: 'reply', clientId: 'reply-client',
  profileVersion: 3, bodyDigest: digest(body), clearBoundary: null, jobId: 'prepared-invocation', now: 100,
};
const commit = (changes: Partial<CompanionPhotoArgs> = {}) => runCompanionPhotoTransaction(db,
  { ...args, ...changes }, digest);

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, source TEXT, cleared_at INTEGER);
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT, hidden_at INTEGER,
      canonical_session_id TEXT, current_version INTEGER);
    CREATE TABLE bot_session_links (bot_id TEXT, session_id TEXT, role TEXT,
      archived_at INTEGER, profile_version INTEGER);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, client_id TEXT, role TEXT,
      content TEXT, agent_meta TEXT, rewind_at INTEGER, created_at INTEGER);
    CREATE TABLE media_blobs (hash TEXT PRIMARY KEY, is_cache INTEGER, mime_type TEXT);
    CREATE TABLE media_refs (id TEXT PRIMARY KEY, hash TEXT, ref_kind TEXT, ref_id TEXT,
      origin_session_id TEXT, origin_kind TEXT, origin_id TEXT, label TEXT, created_at INTEGER);
    INSERT INTO sessions VALUES ('home', 'active', 'bot', NULL), ('elsewhere', 'active', 'bot', NULL);
    INSERT INTO bot_profiles VALUES ('bot', 'active', NULL, 'home', 3);
    INSERT INTO bot_session_links VALUES ('bot', 'home', 'canonical', NULL, 3);
    INSERT INTO messages VALUES ('reply', 'home', 'reply-client', 'assistant', '${body}', '{"source":"pi"}', NULL, 20);
    INSERT INTO messages VALUES ('other', 'elsewhere', 'other-client', 'assistant', 'other', NULL, NULL, 20);
    INSERT INTO media_blobs VALUES ('${hash}', 0, 'image/png');
  `);
});
afterEach(() => db.close());

it('reserves one paid invocation and attaches a non-cache image to the same assistant row exactly once', () => {
  expect(commit()).toBe('reserved');
  expect(commit({ jobId: 'another-invocation' })).toBe('unknown');
  expect(commit({ phase: 'attach', assetId: hash })).toBe('committed');
  expect(commit({ phase: 'attach', assetId: hash })).toBe('existing');
  expect(commit({ jobId: 'another-invocation' })).toBe('existing');
  const row = db.prepare('SELECT content, agent_meta FROM messages WHERE id = ?')
    .get('reply') as { content: string; agent_meta: string };
  expect(row.content).toBe(body);
  expect(JSON.parse(row.agent_meta)).toEqual({ source: 'pi', companionPhoto: {
    version: 1, assetId: hash, jobId: 'prepared-invocation',
  } });
  expect(db.prepare('SELECT hash, ref_id, origin_id, label FROM media_refs').all()).toEqual([{
    hash, ref_id: 'reply', origin_id: 'prepared-invocation', label: digest(body),
  }]);
  expect(db.prepare('SELECT count(*) AS count FROM messages').get()).toEqual({ count: 2 });
});
// Tier: behavior. A later import/edit of the reply must not leave stale or forged image
// receipts available in the canonical message, including when the text still matches.
it('preserves the exact photo receipt on a matching import and removes its ref after an edit', () => {
  expect(commit()).toBe('reserved');
  expect(commit({ phase: 'attach', assetId: hash })).toBe('committed');
  const forged = JSON.stringify({ source: 'pi', companionPhoto: { version: 1, assetId: 'b'.repeat(64), jobId: 'forged' },
    companionPhotoAttempt: { jobId: 'second-paid-request' } });
  const retained = JSON.parse(reconcileCompanionVoiceMutation(db, 'home', 'reply-client', body, 'assistant', forged)!);
  expect(retained.companionPhoto).toEqual({ version: 1, assetId: hash, jobId: args.jobId });
  expect(retained.companionPhotoAttempt).toBeUndefined();
  const afterEdit = JSON.parse(reconcileCompanionVoiceMutation(db, 'home', 'reply-client', 'different reply', 'assistant')!);
  expect(afterEdit.companionPhoto).toBeUndefined();
  expect(db.prepare('SELECT count(*) AS count FROM media_refs').get()).toEqual({ count: 0 });
});


it('rejects another session, wrong role, changed body, and a revoked profile before reservation', () => {
  expect(commit({ messageId: 'other', sessionId: 'elsewhere', clientId: 'other-client', bodyDigest: digest('other') })).toBe('stale');
  db.prepare("UPDATE messages SET role = 'user' WHERE id = 'reply'").run();
  expect(commit()).toBe('stale');
  db.prepare("UPDATE messages SET role = 'assistant', content = 'edited' WHERE id = 'reply'").run();
  expect(commit()).toBe('stale');
  db.prepare("UPDATE messages SET content = ? WHERE id = 'reply'").run(body);
  db.prepare("UPDATE bot_profiles SET current_version = 4 WHERE id = 'bot'").run();
  expect(commit()).toBe('stale');
});

it('fails closed after clear, rewind, and a changed profile between reservation and attachment', () => {
  expect(commit()).toBe('reserved');
  db.prepare("UPDATE sessions SET cleared_at = 21 WHERE id = 'home'").run();
  expect(commit({ phase: 'attach', assetId: hash })).toBe('stale');
  db.prepare("UPDATE sessions SET cleared_at = NULL WHERE id = 'home'").run();
  db.prepare("UPDATE messages SET rewind_at = 22 WHERE id = 'reply'").run();
  expect(commit({ phase: 'attach', assetId: hash })).toBe('stale');
  db.prepare("UPDATE messages SET rewind_at = NULL WHERE id = 'reply'").run();
  db.prepare("UPDATE bot_profiles SET canonical_session_id = 'elsewhere' WHERE id = 'bot'").run();
  expect(commit({ phase: 'attach', assetId: hash })).toBe('stale');
  expect(db.prepare('SELECT count(*) AS count FROM media_refs').get()).toEqual({ count: 0 });
});

it('does not publish a missing, cache or non-image blob and never retries uncertain reservations', () => {
  expect(commit()).toBe('reserved');
  expect(commit({ phase: 'inspect', assetId: hash })).toBe('unknown');
  expect(commit({ jobId: 'replacement' })).toBe('unknown');
  db.prepare("UPDATE media_blobs SET is_cache = 1 WHERE hash = ?").run(hash);
  expect(commit({ phase: 'attach', assetId: hash })).toBe('stale');
  db.prepare("UPDATE media_blobs SET is_cache = 0, mime_type = 'audio/wav' WHERE hash = ?").run(hash);
  expect(commit({ phase: 'attach', assetId: hash })).toBe('stale');
  expect(db.prepare('SELECT count(*) AS count FROM media_refs').get()).toEqual({ count: 0 });
});

it('does not pay again if an earlier image reference survives a damaged receipt', () => {
  db.prepare(`INSERT INTO media_refs VALUES (?, ?, 'message', 'reply', 'home', 'tool', ?, ?, 100)`)
    .run('companion-photo:reply', hash, 'earlier-job', digest(body));
  expect(commit()).toBe('unknown');
  expect(db.prepare(`SELECT agent_meta FROM messages WHERE id = 'reply'`).pluck().get()).toBe('{"source":"pi"}');
});
