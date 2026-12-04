import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { MemoryError } from './types.js';

/** Called inside the same transaction that invalidates an explicitly changed fact. */
export function eraseMigrationCopies(db: Database.Database, filenames: Iterable<string>): void {
  const main = (db.pragma('database_list') as Array<{name:string;file:string}>).find(item => item.name === 'main')?.file;
  if (main && readdirSync(path.dirname(main)).some(name => name.startsWith(`${path.basename(main)}.`) && /\.capture(?:-wal|-shm|-journal)?$/.test(name)))
    throw new MemoryError('not-ready', 'A legacy database snapshot is still being inspected; retry after its temporary copy is removed');
  const mark = db.prepare('INSERT OR IGNORE INTO protected_migration_redacted_names VALUES(?)');
  const files = db.prepare('SELECT root,filename,bytes FROM protected_migration_files WHERE filename=?');
  const save = db.prepare('INSERT OR REPLACE INTO protected_migration_redacted_files VALUES(?,?,?)');
  const remove = db.prepare('DELETE FROM protected_migration_files WHERE filename=?');
  const clear = db.prepare('UPDATE protected_migration_conflicts SET before=NULL,after=NULL WHERE filename=?');
  const ledgers = db.prepare('SELECT id,data FROM protected_migration_ledgers').all() as Array<{id:string;data:string}>;
  const updateLedger = db.prepare('UPDATE protected_migration_ledgers SET data=? WHERE id=?');
  for (const ledger of ledgers) {
    const data = JSON.parse(ledger.data) as {jobs:Array<{detail:string}>};
    for (const job of data.jobs) job.detail = '';
    updateLedger.run(JSON.stringify(data),ledger.id);
  }
  for (const filename of filenames) {
    mark.run(filename);
    for (const file of files.all(filename) as Array<{root:string;filename:string;bytes:Buffer}>)
      save.run(file.root,file.filename,createHash('sha256').update(file.bytes).digest('hex'));
    remove.run(filename);
    clear.run(filename);
  }
}
