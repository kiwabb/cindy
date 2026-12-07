import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { capturePersonalSqlGuard } from '../personalSqlGuard';

describe('personal SQLite statement guard', () => {
  it('uses SQLite readonly metadata, rejects connection control and fences registration', () => {
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE tasks (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO tasks VALUES (1, \'one\')');
      const guard = capturePersonalSqlGuard(db);
      expect(guard.classify(db, 'SELECT count(*) FROM tasks', [])).toBe('read');
      expect(guard.classify(db, 'SELECT name FROM tasks WHERE id = ?', [1])).toBe('read');
      expect(guard.classify(db, 'SELECT value FROM json_each(?)', ['[1]'])).toBe('read');
      expect(guard.classify(db, 'SELECT count(*) FROM tasks', [])).toBe('read');
      expect(guard.classify(db, 'WITH chosen AS (SELECT id FROM tasks) UPDATE tasks SET name = ? WHERE id IN chosen RETURNING id', ['two'])).toBe('write');
      for (const sql of ['/* ignored */ ATTACH DATABASE ":memory:" AS extra', '-- ignored\n PRAGMA foreign_keys = OFF',
        '-- ignored\r ATTACH DATABASE ":memory:" AS extra',
        'SELECT load_extension(\'x\')', 'SELECT fts3_tokenizer(\'x\')',
        '/* migrate */ CREATE TABLE hostile (id INTEGER)', '-- delete\n DROP TABLE tasks',
        'ALTER TABLE tasks ADD COLUMN hostile INTEGER', 'REINDEX', 'ANALYZE', 'SELECT 1; DROP TABLE tasks']) {
        expect(() => guard.classify(db, sql, [])).toThrow();
      }
      expect(() => db.function('lower', () => 'hijacked')).toThrow('PERSONAL_SQL_REGISTRATION_FORBIDDEN');
      expect(() => db.function('unexpected_effect', () => 1)).toThrow('PERSONAL_SQL_REGISTRATION_FORBIDDEN');
      expect(() => db.loadExtension('untrusted')).toThrow('PERSONAL_SQL_REGISTRATION_FORBIDDEN');
      guard.runTrustedRegistration(['tool_result_diagnostics'], () => db.function('tool_result_diagnostics', (_value) => 'trusted'));
      guard.runTrustedRegistration(['cindy_authority_projection_valid_v1', 'cindy_authority_projection_v1'], () => {
        db.function('cindy_authority_projection_valid_v1', (_value) => 1);
        db.function('cindy_authority_projection_v1', (_raw, _target, _previous, _event) => '{}');
      });
      expect(guard.classify(db, 'SELECT tool_result_diagnostics(?)', ['x'])).toBe('read');
      expect(guard.classify(db, 'SELECT cindy_authority_projection_valid_v1(?)', ['x'])).toBe('read');
      expect(() => guard.runTrustedRegistration(['lower'], () => db.function('lower', () => 'hijacked'))).toThrow();
    } finally { db.close(); }
  });
  it('accepts later SQL after a shipped-style trigger first reads SQLite function metadata', () => {
    const db = new Database(':memory:');
    try {
      db.exec(`CREATE TABLE messages (content TEXT);
        CREATE TEMP TRIGGER message_functions AFTER INSERT ON messages
        WHEN EXISTS (SELECT 1 FROM pragma_function_list WHERE name = 'length')
        BEGIN SELECT length(NEW.content); END`);
      const guard = capturePersonalSqlGuard(db);
      db.prepare('INSERT INTO messages (content) VALUES (?)').run('hello');
      expect(guard.classify(db, 'SELECT content FROM messages', [])).toBe('read');
      expect(() => guard.classify(db, 'SELECT * FROM pragma_function_list', [])).toThrow('PERSONAL_SQL_CONNECTION_STATE');
    } finally { db.close(); }
  });


  it('rejects late unknown functions and virtual tables before executing them', () => {
    const untrusted = new Database(':memory:');
    try {
      let startupEffects = 0;
      untrusted.function('unexpected_startup_function', () => { startupEffects++; return 1; });
      expect(() => capturePersonalSqlGuard(untrusted)).toThrow('PERSONAL_SQL_UNTRUSTED_EXTENSION');
      expect(startupEffects).toBe(0);
    } finally { untrusted.close(); }
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE tasks (id INTEGER PRIMARY KEY); INSERT INTO tasks VALUES (1)');
      const guard = capturePersonalSqlGuard(db);
      expect(guard.classify(db, 'SELECT count(*) FROM tasks', [])).toBe('read');
      let effects = 0;
      // Simulate an illicit registration through the native prototype, bypassing the instance fence.
      Object.getPrototypeOf(db).function.call(db, 'unexpected_effect', () => { effects++; return 1; });
      expect(() => guard.classify(db, 'SELECT unexpected_effect()', [])).toThrow('PERSONAL_SQL_UNTRUSTED_EXTENSION');
      expect(() => guard.classify(db, 'SELECT count(*) FROM tasks', [])).toThrow('PERSONAL_SQL_UNTRUSTED_EXTENSION');
      expect(effects).toBe(0);
    } finally { db.close(); }

    const other = new Database(':memory:');
    try {
      other.exec('CREATE TABLE tasks (id INTEGER PRIMARY KEY)');
      const guard = capturePersonalSqlGuard(other);
      other.exec('CREATE /* unusual layout */ VIRTUAL\n TABLE unknown_index USING rtree(id, min_x, max_x)');
      expect(() => guard.classify(other, 'SELECT count(*) FROM unknown_index', [])).toThrow('PERSONAL_SQL_UNTRUSTED_VIRTUAL_TABLE');
      other.exec('DROP TABLE unknown_index; CREATE VIRTUAL TABLE messages_fts USING rtree(id, min_x, max_x)');
      expect(() => guard.classify(other, 'SELECT count(*) FROM messages_fts', [])).toThrow('PERSONAL_SQL_UNTRUSTED_VIRTUAL_TABLE');
    } finally { other.close(); }
  });
});
