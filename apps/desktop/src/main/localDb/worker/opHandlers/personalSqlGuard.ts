import type Database from 'better-sqlite3';

/** Native registrations available to the packaged 155 SQLite/FTS/vec runtime. */
const allowedFunctions = new Set([
  'bm25', 'cjk_seg', 'fts3_tokenizer', 'fts5', 'fts5_get_locale', 'fts5_insttoken', 'fts5_locale', 'fts5_source_id',
  'geopoly_area', 'geopoly_bbox', 'geopoly_blob', 'geopoly_ccw', 'geopoly_contains_point', 'geopoly_debug',
  'geopoly_group_bbox', 'geopoly_json', 'geopoly_overlap', 'geopoly_regular', 'geopoly_svg', 'geopoly_within', 'geopoly_xform',
  'highlight', 'match', 'matchinfo', 'offsets', 'optimize', 'rtreecheck', 'rtreedepth', 'rtreenode', 'snippet',
  'vec_add', 'vec_bit', 'vec_debug', 'vec_distance_cosine', 'vec_distance_hamming', 'vec_distance_l1', 'vec_distance_l2',
  'vec_f32', 'vec_int8', 'vec_length', 'vec_normalize', 'vec_quantize_binary', 'vec_quantize_int8', 'vec_slice',
  'tool_result_diagnostics', 'cindy_authority_projection_valid_v1', 'cindy_authority_projection_v1',
  'vec_sub', 'vec_to_json', 'vec_type', 'vec_version',
]);
const allowedModules = new Set([
  'dbstat', 'fts3', 'fts3tokenize', 'fts4', 'fts4aux', 'fts5', 'fts5vocab', 'geopoly',
  'pragma_function_list', 'pragma_module_list', 'rtree', 'rtree_i32', 'vec0', 'vec_each',
  'json_each', 'json_tree', 'jsonb_each', 'jsonb_tree',
]);
const forbiddenFunctions = new Set(['load_extension', 'fts3_tokenizer', 'fts5', 'geopoly_debug', 'optimize']);
const virtualTables: Record<string, string> = {
  messages_fts: 'fts5', hook_group_messages_fts: 'fts5', chat_messages_vec_v1: 'vec0',
};
const trustedRegistrationNames = new Set([
  'tool_result_diagnostics', 'cindy_authority_projection_valid_v1', 'cindy_authority_projection_v1',
]);
const MAX_SQL_CACHE = 128;

type FunctionRow = { name: string; narg: number; flags: number; type: string; enc: string; builtin: number };
type ModuleRow = { name: string };
type VirtualRow = { schema: string; name: string; type: string };
type Opcode = { opcode: string; p4: string | null };

function registry(db: Database.Database): string {
  const functions = db.pragma('function_list') as FunctionRow[];
  const modules = db.pragma('module_list') as ModuleRow[];
  const custom = functions.filter(row => row.builtin === 0);
  if (custom.some(row => !allowedFunctions.has(row.name.toLowerCase())) ||
      modules.some(row => !allowedModules.has(row.name.toLowerCase()))) {
    throw new Error('PERSONAL_SQL_UNTRUSTED_EXTENSION');
  }
  return JSON.stringify({
    functions: custom.map(({ name, narg, flags, type, enc }) => [name.toLowerCase(), narg, flags, type, enc])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    modules: modules.map(row => row.name.toLowerCase()).sort(),
  });
}

function validateSchema(db: Database.Database): string {
  const databases = db.pragma('database_list') as Array<{ name: string }>;
  if (databases.some(row => row.name !== 'main' && row.name !== 'temp')) throw new Error('PERSONAL_SQL_CONNECTION_STATE');
  const tables = db.pragma('table_list') as VirtualRow[];
  for (const table of tables) {
    if (table.type !== 'virtual') continue;
    const expected = Object.hasOwn(virtualTables, table.name) ? virtualTables[table.name] : undefined;
    if (table.schema !== 'main' || !expected) throw new Error('PERSONAL_SQL_UNTRUSTED_VIRTUAL_TABLE');
    const row = db.prepare('SELECT sql FROM main.sqlite_master WHERE type = ? AND name = ?').get('table', table.name) as
      { sql: string | null } | undefined;
    const sql = row?.sql;
    // Comments make a textual USING check ambiguous; valid shipped definitions contain none.
    const module = sql && !/\/\*|--/.test(sql) ? /\bUSING\s+([a-z_][a-z_0-9]*)\s*\(/i.exec(sql)?.[1]?.toLowerCase() : undefined;
    if (module !== expected) throw new Error('PERSONAL_SQL_UNTRUSTED_VIRTUAL_TABLE');
  }
  const main = db.pragma('main.schema_version', { simple: true });
  const temp = db.pragma('temp.schema_version', { simple: true });
  return `${main}:${temp}`;
}

function validateSqlHead(sql: string): void {
  const head = sql.replace(/^(?:\s+|--[^\r\n]*(?:\r\n|\r|\n|$)|\/\*[\s\S]*?\*\/)+/, '');
  if (!head || /^(?:BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE|ATTACH|DETACH|PRAGMA|VACUUM|EXPLAIN|CREATE|DROP|ALTER|REINDEX|ANALYZE)\b/i.test(head) ||
      /\bpragma_[a-z_0-9]+\b/i.test(head)) throw new Error('PERSONAL_SQL_CONNECTION_STATE');
}

export interface PersonalSqlGuard {
  /** Throws before executing untrusted SQL; caller still runs the result under the schema fence. */
  classify(db: Database.Database, sql: string, params: readonly unknown[]): 'read' | 'write';
  /** Only named, synchronous host transactions may grant this registration scope. */
  runTrustedRegistration<T>(allowedNames: readonly string[], action: () => T): T;
}

/** Capture registrations after trusted SQLite extensions are loaded, before accepting RPC. */
export function capturePersonalSqlGuard(db: Database.Database): PersonalSqlGuard {
  // SQLite lazily registers its built-in JSON table-valued modules on first
  // prepare. Materialize the available ones before freezing the registry.
  for (const module of ['json_each', 'json_tree', 'jsonb_each', 'jsonb_tree']) {
    try {
      db.prepare(`SELECT 1 FROM ${module}('[]') LIMIT 0`).all();
    } catch (error) {
      if (!(error instanceof Error) || error.message !== `no such table: ${module}`) throw error;
    }
  }
  // The shipped FTS triggers consult pragma_function_list on first message
  // write. Register SQLite's built-in pragma modules before freezing the
  // connection registry; raw RPCs still cannot query pragma_* tables.
  for (const module of ['pragma_function_list', 'pragma_module_list']) {
    db.prepare(`SELECT 1 FROM ${module} LIMIT 0`).all();
  }
  let initialRegistry = registry(db);
  validateSchema(db);
  const cache = new Map<string, { schemaVersion: string; classification: 'read' | 'write' }>();
  const originalFunction = db.function.bind(db);
  let registrationScope: ReadonlySet<string> | undefined;
  Object.defineProperty(db, 'function', { configurable: false, writable: false, value: (name: unknown, ...args: unknown[]) => {
    if (typeof name !== 'string' || !registrationScope?.has(name.toLowerCase())) throw new Error('PERSONAL_SQL_REGISTRATION_FORBIDDEN');
    return Reflect.apply(originalFunction, db, [name, ...args]);
  } });
  for (const method of ['aggregate', 'table', 'loadExtension'] as const) {
    Object.defineProperty(db, method, { configurable: false, writable: false, value: () => {
      throw new Error('PERSONAL_SQL_REGISTRATION_FORBIDDEN');
    } });
  }
  return {
    runTrustedRegistration(allowedNames, action) {
      if (registrationScope || allowedNames.length === 0 ||
          allowedNames.some(name => !trustedRegistrationNames.has(name))) throw new Error('PERSONAL_SQL_REGISTRATION_FORBIDDEN');
      registrationScope = new Set(allowedNames);
      try {
        const result = action();
        if (result && typeof result === 'object' && 'then' in result) throw new Error('PERSONAL_SQL_ASYNC_REGISTRATION_FORBIDDEN');
        return result;
      } finally {
        registrationScope = undefined;
        initialRegistry = registry(db);
        cache.clear();
      }
    },
    classify(connection, sql, params) {
      if (connection !== db) throw new Error('PERSONAL_SQL_CONNECTION_CHANGED');
      if (typeof sql !== 'string' || !Array.isArray(params)) throw new Error('PERSONAL_SQL_INVALID');
      validateSqlHead(sql);
      if (registry(connection) !== initialRegistry) throw new Error('PERSONAL_SQL_UNTRUSTED_EXTENSION');
      const schemaVersion = validateSchema(connection);
      const cached = params.length === 0 ? cache.get(sql) : undefined;
      if (cached?.schemaVersion === schemaVersion) return cached.classification;
      const statement = connection.prepare(sql);
      const rows = connection.prepare(`EXPLAIN ${sql}`).all(...params) as Opcode[];
      for (const row of rows) {
        if (row.opcode === 'VCreate' || row.opcode === 'VRename' || row.opcode === 'VDestroy') {
          throw new Error('PERSONAL_SQL_UNTRUSTED_VIRTUAL_TABLE');
        }
        if (!/^(?:Function|PureFunc|AggStep|AggStep1|AggFinal|AggValue|AggInverse)$/.test(row.opcode)) continue;
        const name = /^([^\s(]+)\(/.exec(row.p4 ?? '')?.[1]?.toLowerCase();
        if (!name || forbiddenFunctions.has(name)) throw new Error('PERSONAL_SQL_UNTRUSTED_FUNCTION');
      }
      const classification = statement.readonly ? 'read' : 'write';
      if (params.length === 0) {
        if (cache.size >= MAX_SQL_CACHE) cache.delete(cache.keys().next().value!);
        cache.set(sql, { schemaVersion, classification });
      }
      return classification;
    },
  };
}
