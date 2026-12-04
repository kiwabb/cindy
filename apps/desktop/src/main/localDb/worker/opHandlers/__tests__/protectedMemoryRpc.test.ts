import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { ownerScopedPath } from '../../../../dataOwnerPath.js';
import { ownerDatabasePath } from '../../../modelDefaultsProfile.js';
import type { ProtectedMemoryReview } from '../../../../../shared/protectedMemory.js';
import { runProtectedMemoryRpc } from '../protectedMemoryRpc.js';

// DB tier: the real worker handler must preserve legacy files while making a confirmed
// deletion durable, and reject a canonical-session change. Lower-level migration tests
// do not exercise the owner marker, canonical join, and user-facing RPC together.
it('migrates a legacy memory, forgets it without deleting the original, and fences a changed session', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'protected-rpc-')));
  const ownerId = 'owner';
  const botId = 'bot';
  const home = ownerScopedPath(root, ownerId, 'bots', botId, 'memories');
  fs.mkdirSync(home, { recursive: true });
  const original = path.join(home, 'user_preference.md');
  fs.writeFileSync(original, "---\ntitle: Preference\ndescription: A preference\ntype: user\nupdatedAt: '2026-01-01T00:00:00.000Z'\n---\nearlier\n");
  let db = new Database(ownerDatabasePath(root, ownerId));
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT);
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT, canonical_session_id TEXT);
    CREATE TABLE bot_session_links (bot_id TEXT, session_id TEXT, role TEXT, archived_at INTEGER);
    CREATE TABLE protected_memory_markers (bot_id TEXT PRIMARY KEY, state TEXT, authority_id TEXT, revision INTEGER, created_at INTEGER, updated_at INTEGER);
    INSERT INTO sessions VALUES ('session', 'bot', 'active');
    INSERT INTO bot_profiles VALUES ('bot', 'active', 'session');
    INSERT INTO bot_session_links VALUES ('bot', 'session', 'canonical', NULL);`);
  const request = { ownerId, botId, ownerEpoch: 'epoch', clientEpoch: 1, canonicalSessionId: 'session' };
  try {
    expect(await runProtectedMemoryRpc(db, { ...request, op: 'status' })).toEqual({ state: 'not-staged' });
    let review = await runProtectedMemoryRpc(db, { ...request, op: 'stage' }) as ProtectedMemoryReview;
    for (const conflict of review.conflicts) {
      review = await runProtectedMemoryRpc(db, { ...request, op: 'resolve', id: conflict.id,
        expectedManifest: review.manifest, expectedRevision: review.revision, decision: 'import' }) as ProtectedMemoryReview;
    }
    for (const ledger of review.ledgers) {
      review = await runProtectedMemoryRpc(db, { ...request, op: 'reviewLedger', ledgerId: ledger.id,
        fingerprint: ledger.fingerprint, expectedManifest: review.manifest, expectedRevision: review.revision,
        decision: 'include' }) as ProtectedMemoryReview;
    }
    await runProtectedMemoryRpc(db, { ...request, op: 'confirm', manifest: review.manifest });
    const memory = await runProtectedMemoryRpc(db, { ...request, op: 'userRead', filename: 'user_preference.md' }) as
      { body: string; frontmatter: { updatedAt: string } };
    expect(memory.body).toContain('earlier');
    await runProtectedMemoryRpc(db, { ...request, op: 'userDelete', filename: 'user_preference.md',
      expectedUpdatedAt: memory.frontmatter.updatedAt });
    await expect(runProtectedMemoryRpc(db, { ...request, op: 'userRead', filename: 'user_preference.md' }))
      .rejects.toThrow('memory:not-found');
    expect(fs.readFileSync(original, 'utf8')).toContain('earlier');
    db.close();
    db = new Database(ownerDatabasePath(root, ownerId));
    await expect(runProtectedMemoryRpc(db, { ...request, op: 'userRead', filename: 'user_preference.md' }))
      .rejects.toThrow('memory:not-found');
    const marker = db.prepare('SELECT * FROM protected_memory_markers WHERE bot_id = ?').get(botId) as {
      bot_id: string; state: string; authority_id: string; revision: number; created_at: number; updated_at: number;
    };
    db.prepare('DELETE FROM protected_memory_markers WHERE bot_id = ?').run(botId);
    await expect(runProtectedMemoryRpc(db, { ...request, op: 'markerStatus' })).rejects.toThrow('COMPANION_AUTHORITY_MARKER_MISSING');
    await expect(runProtectedMemoryRpc(db, { ...request, op: 'stage' })).rejects.toThrow('COMPANION_AUTHORITY_MARKER_MISSING');
    db.prepare('INSERT INTO protected_memory_markers VALUES (@bot_id, @state, @authority_id, @revision, @created_at, @updated_at)').run(marker);
    db.prepare("UPDATE bot_profiles SET canonical_session_id = 'other' WHERE id = ?").run(botId);
    await expect(runProtectedMemoryRpc(db, { ...request, op: 'userRead', filename: 'user_preference.md' }))
      .rejects.toThrow('COMPANION_CANONICAL_CHANGED');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('refuses legacy fallback and restaging when an authority has lost its marker', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'protected-orphan-')));
  const ownerId = 'owner', botId = 'bot';
  const directory = ownerScopedPath(root, ownerId, 'bots', botId, 'private-memory');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'authority.db'), 'retained authority');
  const db = new Database(ownerDatabasePath(root, ownerId));
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT);
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT, canonical_session_id TEXT);
    CREATE TABLE bot_session_links (bot_id TEXT, session_id TEXT, role TEXT, archived_at INTEGER);
    CREATE TABLE protected_memory_markers (bot_id TEXT PRIMARY KEY, state TEXT, authority_id TEXT, revision INTEGER, created_at INTEGER, updated_at INTEGER);
    INSERT INTO sessions VALUES ('session', 'bot', 'active');
    INSERT INTO bot_profiles VALUES ('bot', 'active', 'session');
    INSERT INTO bot_session_links VALUES ('bot', 'session', 'canonical', NULL);`);
  const request = { ownerId, botId, ownerEpoch: 'epoch', clientEpoch: 1, canonicalSessionId: 'session' };
  try {
    await expect(runProtectedMemoryRpc(db, { ...request, op: 'markerStatus' })).rejects.toThrow('COMPANION_AUTHORITY_MARKER_MISSING');
    await expect(runProtectedMemoryRpc(db, { ...request, op: 'stage' })).rejects.toThrow('COMPANION_AUTHORITY_MARKER_MISSING');
    expect(db.prepare('SELECT * FROM protected_memory_markers').all()).toEqual([]);
    expect(fs.readFileSync(path.join(directory, 'authority.db'), 'utf8')).toBe('retained authority');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
