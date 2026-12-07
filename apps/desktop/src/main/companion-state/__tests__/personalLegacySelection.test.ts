import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { createPersonalLegacySelectionStore } from '../personalLegacySelection.js';

// DB tier: real private SQLite and preview config; a restarted process must not revive a revoked selection.
it('recovers an unchanged selection after restart but never revives a revoked generation', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'personal-selection-')));
  const botId = 'bot', sessionId = 'session', ownerId = 'owner';
  const route = { providerId: 'fixture', model: 'fixture', protocol: 'openai-responses' as const, baseUrl: 'http://127.0.0.1:1' };
  const dir = path.join(root, 'bots', botId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'companion-memory-preview.json');
  const save = (revision: string, enabled = true) => fs.writeFileSync(file, JSON.stringify({ schema: 1, revision, enabled,
    selection: { ownerId, botId, sessionId, route } }));
  const open = () => createPersonalLegacySelectionStore({ ownerRoot: root, ownerId,
    openDatabase: (filename, options) => new Database(filename, options), assertCurrent() {} });
  let selection = open();
  try {
    save('revision-1');
    const first = selection.bind(botId, sessionId, 'revision-1', route);
    selection.close(); selection = open();
    expect(selection.bind(botId, sessionId, 'revision-1', route)).toBe(first);
    selection.assert(botId, sessionId, first, route);
    selection.revoke(botId, sessionId, 'revision-1', route, 'route');
    selection.close(); selection = open();
    const second = selection.bind(botId, sessionId, 'revision-1', route);
    expect(second).not.toBe(first);
    expect(() => selection.assert(botId, sessionId, first, route)).toThrow('COMPANION_SELECTION_CHANGED');
    selection.assert(botId, sessionId, second, route);
    selection.revoke(botId, sessionId, 'revision-1', route, 'selection');
    selection.close(); selection = open();
    expect(() => selection.bind(botId, sessionId, 'revision-1', route)).toThrow('COMPANION_SELECTION_REVOKED');
    save('revision-2');
    const third = selection.bind(botId, sessionId, 'revision-2', route);
    expect(selection.assertActive(botId, sessionId)).toBe(third);
    expect(() => selection.assert(botId, sessionId, second, route)).toThrow('COMPANION_SELECTION_CHANGED');
    save('revision-2', false);
    expect(() => selection.assert(botId, sessionId, third, route)).toThrow('COMPANION_SELECTION_CHANGED');
    fs.writeFileSync(file, '{broken');
    expect(() => selection.assert(botId, sessionId, third, route)).toThrow();
    selection.retireBot(botId);
    fs.unlinkSync(file);
    selection.close(); selection = open();
    save('revision-3');
    expect(() => selection.bind(botId, sessionId, 'revision-3', route)).toThrow('COMPANION_SELECTION_RETIRED');
  } finally {
    selection.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
