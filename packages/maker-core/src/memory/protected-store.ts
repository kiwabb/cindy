import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { MemoryError, type MemoryRecord } from './types.js';
import { parseFilename } from './storage.js';
import { FactJournal } from './fact-journal.js';
import { eraseMigrationCopies } from './protected-redaction.js';
import type { ProtectedMigrationScope } from './protected-migration.js';

export interface ProtectedSnapshot { revision: number; records: MemoryRecord[] }
export interface ProtectedScanPage extends ProtectedSnapshot { cursor:string|null; nextCursor:string|null; maxBytes:number }
export type ProtectedMutation = { action: 'put'; record: MemoryRecord; restoreDeleted?: boolean } | { action: 'delete'; filename: string };
export interface ProtectedDerivation { filename:string; contentHash:string; sources:Array<{filename:string;updatedAt:string}>; kind?:'view'|'merge' }
export interface ProtectedArchive { filename:string; updatedAt:string; reason:'duplicate'|'obsolete'|'age' }
export interface ProtectedBatch<TTicket> {
  expectedRevision:number; jobId:string; ticket:TTicket; mutations:ProtectedMutation[]; derivations:ProtectedDerivation[]; archives:ProtectedArchive[];
  scan:{cursor:string|null;nextCursor:string|null;maxBytes:number};
}
export interface ProtectedUserBatch {
  expectedRevision: number; jobId: string; mutations: ProtectedMutation[];
  derivation?: ProtectedDerivation;
}
export interface ProtectedBatchResult { revision: number; changed: string[] }
export interface ProtectedHistoryEntry { jobId:string; revision:number; record:MemoryRecord }
export interface ProtectedArchivedEntry { record:MemoryRecord; target:string|null; reason:string }
export interface ProtectedArchiveSnapshot { revision:number; entries:ProtectedArchivedEntry[] }
export interface ProtectedSelection { generation:string; active:boolean; binding:ProtectedSelectionBinding|null }
export interface ProtectedSelectionBinding { ownerEpoch:string; clientEpoch:number; canonicalSessionId:string }

export function getProtectedSelection(db:Database.Database, scope:ProtectedMigrationScope, guard:() => void):ProtectedSelection {
  return db.transaction(() => {
    guard();
    const control = db.prepare('SELECT scope,migrated FROM protected_memory_control WHERE id=1').get() as {scope:string;migrated:number} | undefined;
    if (!control || control.migrated !== 1 || control.scope !== JSON.stringify([scope.ownerId,scope.botId])) throw new MemoryError('not-ready','Private memory scope mismatch');
    const selection = db.prepare('SELECT generation,active,owner_epoch,client_epoch,canonical_session_id FROM protected_memory_selection WHERE id=1').get() as
      {generation:string;active:number;owner_epoch:string|null;client_epoch:number|null;canonical_session_id:string|null} | undefined;
    if (!selection || ![0,1].includes(selection.active) || (selection.active === 1 &&
        (!selection.owner_epoch || !Number.isSafeInteger(selection.client_epoch) || !selection.canonical_session_id)))
      throw new MemoryError('not-ready','Private memory selection unavailable');
    guard();
    return {generation:selection.generation,active:selection.active === 1,binding:selection.active === 1
      ? {ownerEpoch:selection.owner_epoch!,clientEpoch:selection.client_epoch!,canonicalSessionId:selection.canonical_session_id!} : null};
  }).immediate();
}

export function setProtectedSelection(db:Database.Database, scope:ProtectedMigrationScope, guard:() => void,
  expectedGeneration:string, active:boolean, binding:ProtectedSelectionBinding):ProtectedSelection {
  return db.transaction(() => {
    const current = getProtectedSelection(db,scope,guard);
    if (current.generation !== expectedGeneration) throw new MemoryError('version-conflict','Private memory selection changed');
    const generation = randomUUID();
    if (active && (!binding.ownerEpoch || !Number.isSafeInteger(binding.clientEpoch) || !binding.canonicalSessionId))
      throw new MemoryError('not-ready','Private memory selection binding required');
    db.prepare('UPDATE protected_memory_selection SET generation=?,active=?,owner_epoch=?,client_epoch=?,canonical_session_id=? WHERE id=1')
      .run(generation,active ? 1 : 0,active ? binding.ownerEpoch : null,active ? binding.clientEpoch : null,active ? binding.canonicalSessionId : null);
    db.prepare('DELETE FROM protected_fact_turns').run();
    db.prepare("UPDATE memory_fact_jobs SET status='conflict',payload=NULL,detail='selection-changed' WHERE status IN ('pending','preparing','analyzing','applying')").run();
    guard();
    return {generation,active,binding:active ? binding : null};
  }).immediate();
}

export function protectedMemoryContentHash(record: Pick<MemoryRecord,'body'|'frontmatter'>): string {
  return FactJournal.contentHash(record);
}

/** The caller owns the database connection and supplies the live owner and selection fence. */
export class ProtectedMemoryStore<TTicket> {
  constructor(private readonly db: Database.Database, private readonly scope: ProtectedMigrationScope,
    private readonly assertAuthorized: () => void,
    private readonly assertTicket: (db: Database.Database, scope: ProtectedMigrationScope, ticket: TTicket, jobId: string, intent:{usesAgeArchive:boolean}) => {localDay:string;generation:string},
    private readonly selectionGeneration: string | null, private readonly selectionBinding: ProtectedSelectionBinding) {
    this.check();
  }

  private check(): {revision:number;migrated:number} {
    this.assertAuthorized();
    const row = this.db.prepare('SELECT scope,revision,migrated FROM protected_memory_control WHERE id=1').get() as {scope:string;revision:number;migrated:number} | undefined;
    if (!row || row.scope !== JSON.stringify([this.scope.ownerId, this.scope.botId])) throw new MemoryError('not-ready', 'Private memory scope mismatch');
    if (this.selectionGeneration !== null) {
      const selection = this.db.prepare('SELECT generation,active,owner_epoch,client_epoch,canonical_session_id FROM protected_memory_selection WHERE id=1').get() as
        {generation:string;active:number;owner_epoch:string;client_epoch:number;canonical_session_id:string} | undefined;
      if (!selection || selection.active !== 1 || selection.generation !== this.selectionGeneration ||
          selection.owner_epoch !== this.selectionBinding.ownerEpoch || selection.client_epoch !== this.selectionBinding.clientEpoch ||
          selection.canonical_session_id !== this.selectionBinding.canonicalSessionId)
        throw new MemoryError('not-ready','Private memory selection changed');
    }
    return row;
  }
  private ready(): {revision:number;migrated:number} {
    const row = this.check();
    if (!row.migrated) throw new MemoryError('not-ready', 'Private memory migration not confirmed');
    return row;
  }
  snapshot(): ProtectedSnapshot {
    return this.db.transaction(() => {
      const control = this.ready();
      const rows = this.db.prepare('SELECT record FROM protected_memory_records WHERE deleted=0 ORDER BY filename').all() as Array<{record:string}>;
      const records = rows.map(row => JSON.parse(row.record) as MemoryRecord);
      this.check();
      return {revision:control.revision,records};
    }).immediate();
  }
  visibleSnapshot(): ProtectedSnapshot {
    return this.db.transaction(() => {
      const control = this.ready();
      const rows = this.db.prepare(`SELECT r.record FROM protected_memory_records r WHERE r.deleted=0
        AND NOT EXISTS (SELECT 1 FROM protected_memory_visibility v WHERE v.filename=r.filename) ORDER BY r.filename`).all() as Array<{record:string}>;
      this.check();
      return {revision:control.revision,records:rows.map(row => JSON.parse(row.record) as MemoryRecord)};
    }).immediate();
  }
  archived(): ProtectedArchiveSnapshot {
    return this.db.transaction(() => {
      const control = this.ready();
      const rows = this.db.prepare(`SELECT r.record,v.target,v.reason FROM protected_memory_visibility v
        JOIN protected_memory_records r ON r.filename=v.filename WHERE r.deleted=0 ORDER BY r.filename`).all() as Array<{record:string;target:string|null;reason:string}>;
      this.check();
      return {revision:control.revision,entries:rows.map(row => ({record:JSON.parse(row.record) as MemoryRecord,target:row.target,reason:row.reason}))};
    }).immediate();
  }
  restoreArchived(filename:string, expectedRevision:number, operationId:string): ProtectedBatchResult {
    return this.db.transaction(() => {
      const control = this.ready();
      const row = this.db.prepare(`SELECT r.record FROM protected_memory_visibility v JOIN protected_memory_records r ON r.filename=v.filename
        WHERE v.filename=? AND r.deleted=0`).get(filename) as {record:string} | undefined;
      if (!row) throw new MemoryError('not-found','Archived memory not found');
      const record = JSON.parse(row.record) as MemoryRecord;
      record.frontmatter.updatedAt = new Date(Math.max(Date.now(),(Date.parse(record.frontmatter.updatedAt) || 0)+1)).toISOString();
      const mutations:ProtectedMutation[] = [{action:'put',record}];
      const digest = createHash('sha256').update(JSON.stringify(['restore-archive',filename,expectedRevision,operationId])).digest('hex');
      return this.applyMutations(expectedRevision,operationId,digest,mutations,true,control.revision,[]);
    }).immediate();
  }
  scanPage(maxBytes:number): ProtectedScanPage {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 65536)
      throw new MemoryError('invalid-frontmatter','Invalid scan page limit');
    return this.db.transaction(() => {
      const control = this.ready();
      const row = this.db.prepare('SELECT cursor FROM protected_memory_scan WHERE id=1').get() as {cursor:string|null} | undefined;
      if (!row) throw new MemoryError('not-ready','Memory scan state unavailable');
      const links = new FactJournal(this.db).derivations();
      const records:MemoryRecord[] = [];
      let used = 0;
      let more = false;
      const rows = this.db.prepare(`SELECT r.record FROM protected_memory_records r WHERE r.deleted=0 AND r.filename>?
        AND NOT EXISTS (SELECT 1 FROM protected_memory_visibility v WHERE v.filename=r.filename) ORDER BY r.filename`).iterate(row.cursor ?? '');
      for (const value of rows) {
        const record = JSON.parse((value as {record:string}).record) as MemoryRecord;
        if (links.some(link => !link.invalidated && link.filename === record.filename && link.content_hash === FactJournal.contentHash(record))) continue;
        const size = Buffer.byteLength(JSON.stringify(record));
        if (records.length && used + size > maxBytes) { more = true; break; }
        records.push(record);
        used += size;
      }
      this.check();
      return {revision:control.revision,cursor:row.cursor,nextCursor:more ? records[records.length-1].filename : null,maxBytes,records};
    }).immediate();
  }
  history(filename:string): ProtectedHistoryEntry[] {
    return this.db.transaction(() => {
      this.ready();
      const tombstone = this.db.prepare('SELECT reason FROM protected_memory_tombstones WHERE filename=?').get(filename) as {reason:string} | undefined;
      if (tombstone?.reason === 'user') throw new MemoryError('not-found','Memory was forgotten');
      const rows = this.db.prepare('SELECT job_id,revision,record FROM protected_memory_history WHERE filename=? ORDER BY revision DESC').all(filename) as Array<{job_id:string;revision:number;record:string}>;
      const result = rows.map(row => ({jobId:row.job_id,revision:row.revision,record:JSON.parse(row.record) as MemoryRecord}));
      this.check();
      return result;
    }).immediate();
  }

  restoreHistory(input:{filename:string;sourceJobId:string;expectedRevision:number;operationId:string}): ProtectedBatchResult {
    if (!input.operationId) throw new MemoryError('invalid-frontmatter','Restore operation id required');
    return this.db.transaction(() => {
      const control = this.ready();
      const tombstone = this.db.prepare('SELECT reason FROM protected_memory_tombstones WHERE filename=?').get(input.filename) as {reason:string} | undefined;
      if (tombstone?.reason === 'user') throw new MemoryError('version-conflict','Forgotten memory cannot be restored');
      const entry = this.db.prepare('SELECT record,derivations FROM protected_memory_history WHERE filename=? AND job_id=?').get(input.filename,input.sourceJobId) as {record:string;derivations:string} | undefined;
      if (!entry) throw new MemoryError('not-found','Memory history not found');
      const record = JSON.parse(entry.record) as MemoryRecord;
      record.frontmatter.updatedAt = new Date(Math.max(Date.now(),(Date.parse(record.frontmatter.updatedAt) || 0)+1)).toISOString();
      const links = JSON.parse(entry.derivations) as Array<{filename:string;content_hash:string;sources:string;invalidated:number}>;
      const link = links.find(item => item.content_hash === FactJournal.contentHash(record) && !item.invalidated);
      const derivation = link ? {filename:record.filename,contentHash:link.content_hash,sources:JSON.parse(link.sources) as Array<{filename:string;updatedAt:string}>} : undefined;
      const mutations:ProtectedMutation[] = [{action:'put',record,restoreDeleted:true}];
      const digest = createHash('sha256').update(JSON.stringify(['restore',input])).digest('hex');
      return this.applyMutations(input.expectedRevision,input.operationId,digest,mutations,true,control.revision,derivation ? [derivation] : []);
    }).immediate();
  }
  commitBatch(batch: ProtectedBatch<TTicket>): ProtectedBatchResult {
    if (this.selectionGeneration === null) throw new MemoryError('not-ready','Automatic memory selection required');
    if (!batch.jobId || !Number.isSafeInteger(batch.expectedRevision) || batch.expectedRevision < 0) throw new MemoryError('invalid-frontmatter', 'Invalid memory batch');
    const digest = createHash('sha256').update(JSON.stringify(batch)).digest('hex');
    return this.db.transaction(() => {
      const control = this.ready();
      const receipt = this.assertTicket(this.db, this.scope, batch.ticket, batch.jobId,{usesAgeArchive:batch.archives.some(item => item.reason === 'age')});
      const prior = this.db.prepare('SELECT request_hash,result FROM protected_memory_jobs WHERE id=?').get(batch.jobId) as {request_hash:string;result:string} | undefined;
      if (prior) {
        if (prior.request_hash !== digest) throw new MemoryError('version-conflict','Memory job id reused');
        return JSON.parse(prior.result) as ProtectedBatchResult;
      }
      if (this.db.prepare('SELECT 1 FROM protected_memory_scan_completion WHERE local_day=? AND generation=?').get(receipt.localDay,receipt.generation))
        throw new MemoryError('version-conflict','Memory scan already completed for this day');
      const page = this.scanPage(batch.scan.maxBytes);
      if (page.revision !== batch.expectedRevision || page.cursor !== batch.scan.cursor || page.nextCursor !== batch.scan.nextCursor)
        throw new MemoryError('version-conflict','Memory scan changed');
      const allowed = new Set(page.records.map(record => record.filename));
      if (batch.derivations.some(link => link.sources.some(source => !allowed.has(source.filename))))
        throw new MemoryError('version-conflict','Derived source is outside the scanned page');
      const touched = new Set<string>();
      for (const item of batch.archives) {
        const source = page.records.find(record => record.filename === item.filename);
        if (!source || source.frontmatter.updatedAt !== item.updatedAt || !['duplicate','obsolete','age'].includes(item.reason) || touched.has(item.filename))
          throw new MemoryError('version-conflict','Archive source changed');
        if (item.reason === 'age' && (!Number.isFinite(Date.parse(item.updatedAt)) ||
            Date.parse(item.updatedAt) > Date.now() - 180 * 24 * 60 * 60 * 1000))
          throw new MemoryError('version-conflict','Memory does not meet the age archive threshold');
        touched.add(item.filename);
      }
      for (const link of batch.derivations) {
        if (link.kind !== 'merge' && link.kind !== 'view') throw new MemoryError('invalid-frontmatter','Derived output kind required');
        if (link.kind !== 'merge') continue;
        const output = batch.mutations.find(op => op.action === 'put' && op.record.filename === link.filename);
        if (!output || output.action !== 'put' || output.record.frontmatter.type !== 'user' || link.sources.length < 2)
          throw new MemoryError('invalid-frontmatter','Merge requires a user-memory output and multiple sources');
        for (const source of link.sources) {
          const record = page.records.find(item => item.filename === source.filename);
          if (!record || record.frontmatter.type !== 'user' || touched.has(source.filename))
            throw new MemoryError('version-conflict','Merge sources overlap or changed');
          touched.add(source.filename);
        }
      }
      const result = this.applyMutations(batch.expectedRevision, batch.jobId, digest, batch.mutations, false, control.revision, batch.derivations);
      const hide = this.db.prepare('INSERT INTO protected_memory_visibility(filename,target,reason) VALUES(?,?,?)');
      for (const item of batch.archives) hide.run(item.filename,null,item.reason);
      for (const link of batch.derivations) if (link.kind === 'merge')
        for (const source of link.sources) hide.run(source.filename,link.filename,'merged');
      if (touched.size && result.revision === control.revision) {
        result.revision++;
        this.db.prepare('UPDATE protected_memory_control SET revision=? WHERE id=1').run(result.revision);
      }
      for (const filename of touched) if (!result.changed.includes(filename)) result.changed.push(filename);
      this.db.prepare('UPDATE protected_memory_jobs SET result=? WHERE id=?').run(JSON.stringify(result),batch.jobId);
      this.db.prepare('UPDATE protected_memory_scan SET cursor=? WHERE id=1').run(page.nextCursor);
      if (page.nextCursor === null)
        this.db.prepare('INSERT OR IGNORE INTO protected_memory_scan_completion(local_day,generation) VALUES(?,?)').run(receipt.localDay,receipt.generation);
      this.check();
      return result;
    }).immediate();
  }

  commitUserBatch(batch: ProtectedUserBatch, guard?: () => void): ProtectedBatchResult {
    if (!batch.jobId || !Number.isSafeInteger(batch.expectedRevision) || batch.expectedRevision < 0) throw new MemoryError('invalid-frontmatter', 'Invalid memory batch');
    const digest = createHash('sha256').update(JSON.stringify(['user',batch])).digest('hex');
    return this.db.transaction(() => {
      const control = this.ready();
      guard?.();
      const result = this.applyMutations(batch.expectedRevision, batch.jobId, digest, batch.mutations, true, control.revision, batch.derivation ? [batch.derivation] : []);
      guard?.();
      return result;
    }).immediate();
  }

  private applyMutations(expectedRevision: number, jobId: string, digest: string, mutations: ProtectedMutation[],
    userInitiated: boolean, currentRevision: number, derivations: ProtectedDerivation[]): ProtectedBatchResult {
    const prior = this.db.prepare('SELECT request_hash,result FROM protected_memory_jobs WHERE id=?').get(jobId) as {request_hash:string;result:string} | undefined;
    if (prior) {
      if (prior.request_hash !== digest) throw new MemoryError('version-conflict', 'Memory job id reused');
      return JSON.parse(prior.result) as ProtectedBatchResult;
    }
    if (currentRevision !== expectedRevision) throw new MemoryError('version-conflict', 'Memory changed');
    const journal = new FactJournal(this.db);
    if (!userInitiated) {
      const targets = new Map(derivations.map(link => [link.filename,link]));
      if (targets.size !== derivations.length) throw new MemoryError('invalid-frontmatter','Duplicate derivation target');
      for (const op of mutations) {
        if (op.action !== 'put' || !derivations.some(link => link.filename === op.record.filename &&
            ((link.kind === 'view' && op.record.frontmatter.type === 'digest') || (link.kind === 'merge' && op.record.frontmatter.type === 'user'))))
          throw new MemoryError('version-conflict','Automatic consolidation requires an attributable output');
        const target = targets.get(op.record.filename);
        const old = this.db.prepare('SELECT 1 FROM protected_memory_records WHERE filename=?').get(op.record.filename);
        if (old || !target || target.contentHash !== FactJournal.contentHash(op.record) || !target.sources.length ||
            target.sources.some(source => source.filename === target.filename))
          throw new MemoryError('version-conflict','Automatic outputs require new names and attributable sources');
      }
      for (const link of derivations) {
        if (!mutations.some(op => op.action === 'put' && op.record.filename === link.filename))
          throw new MemoryError('invalid-frontmatter','Derivation has no output');
        for (const source of link.sources) {
          const row = this.db.prepare('SELECT record FROM protected_memory_records WHERE filename=? AND deleted=0').get(source.filename) as {record:string} | undefined;
          if (!row || (JSON.parse(row.record) as MemoryRecord).frontmatter.updatedAt !== source.updatedAt)
            throw new MemoryError('version-conflict','Derived source changed');
        }
      }
      // Atomic source facts remain authoritative; automatic batches never remove them.
    }
    let effectiveMutations = mutations;
    if (userInitiated) {
      const planned = new Set(mutations.map(op => op.action === 'put' ? op.record.filename : op.filename));
      for (const op of mutations) {
        const filename = op.action === 'put' ? op.record.filename : op.filename;
        const sources = this.db.prepare('SELECT filename FROM protected_memory_visibility WHERE target=?').all(filename) as Array<{filename:string}>;
        if (op.action === 'put' && sources.length) throw new MemoryError('version-conflict','Unmerge this memory before editing it');
        if (op.action === 'delete') for (const source of sources) {
          if (planned.has(source.filename)) continue;
          if (effectiveMutations === mutations) effectiveMutations = [...mutations];
          effectiveMutations.push({action:'delete',filename:source.filename});
          planned.add(source.filename);
        }
      }
    }
    const seen = new Set<string>();
    const changed: string[] = [];
    for (const op of effectiveMutations) {
      const filename = op.action === 'put' ? op.record.filename : op.filename;
      const parsed = parseFilename(filename);
      if (!parsed || filename.includes('/') || filename.includes('\\') || filename.includes('..') || seen.has(filename)) throw new MemoryError('invalid-filename', 'Invalid or duplicate memory filename');
      seen.add(filename);
      const old = this.db.prepare('SELECT record,deleted FROM protected_memory_records WHERE filename=?').get(filename) as {record:string|null;deleted:number} | undefined;
      if (userInitiated) this.db.prepare('DELETE FROM protected_memory_visibility WHERE filename=?').run(filename);
      if (userInitiated) {
        // A later explicit correction or deletion must not leave restorable stale versions.
        this.db.prepare('DELETE FROM protected_memory_history WHERE filename=?').run(filename);
      } else if (old?.record) {
        const links = journal.derivations().filter(link => link.filename === filename);
        this.db.prepare('INSERT INTO protected_memory_history(job_id,filename,revision,record,derivations) VALUES(?,?,?,?,?)')
          .run(jobId,filename,currentRevision,old.record,JSON.stringify(links));
      }
      if (op.action === 'put') {
        const r = op.record;
        if (r.slug !== parsed.slug || r.frontmatter.type !== parsed.type || !r.body || !r.frontmatter.title || !r.frontmatter.description || !r.frontmatter.updatedAt || !Number.isSafeInteger(r.sizeBytes) || r.sizeBytes < 0)
          throw new MemoryError('invalid-frontmatter', 'Invalid memory record');
        if (old?.deleted && (!userInitiated || !op.restoreDeleted))
          throw new MemoryError('version-conflict', 'Deleted memory cannot be recreated without explicit consent');
        this.db.prepare('INSERT INTO protected_memory_records VALUES(?,?,0) ON CONFLICT(filename) DO UPDATE SET record=excluded.record,deleted=0').run(filename,JSON.stringify(r));
        this.db.prepare('DELETE FROM protected_memory_tombstones WHERE filename=?').run(filename);
      } else {
        if (userInitiated && old?.record) journal.suppressIfDerived(JSON.parse(old.record) as MemoryRecord);
        this.db.prepare('INSERT INTO protected_memory_records VALUES(?,NULL,1) ON CONFLICT(filename) DO UPDATE SET record=NULL,deleted=1').run(filename);
        this.db.prepare('INSERT INTO protected_memory_tombstones VALUES(?,?) ON CONFLICT(filename) DO UPDATE SET reason=excluded.reason').run(filename,userInitiated ? 'user' : 'automated');
      }
      changed.push(filename);
    }
    if (changed.length) {
      journal.bump();
      journal.invalidateSources(changed);
      journal.cancelPending();
      if (userInitiated) {
        this.db.prepare('DELETE FROM protected_fact_turns').run();
        this.db.prepare("UPDATE memory_fact_jobs SET status=CASE WHEN status IN ('pending','preparing','analyzing','applying') THEN 'conflict' ELSE status END,payload=NULL,detail=CASE WHEN status IN ('pending','preparing','analyzing','applying') THEN 'user-mutation' ELSE '' END").run();
      }
      for (const link of journal.derivations()) {
        if (!link.invalidated) continue;
        if (userInitiated) this.db.prepare('DELETE FROM protected_memory_visibility WHERE target=?').run(link.filename);
        const old = this.db.prepare('SELECT record FROM protected_memory_records WHERE filename=? AND deleted=0').get(link.filename) as {record:string} | undefined;
        if (!old || FactJournal.contentHash(JSON.parse(old.record) as MemoryRecord) !== link.content_hash) continue;
        if (!userInitiated) {
          const links = journal.derivations().filter(item => item.filename === link.filename);
          this.db.prepare('INSERT OR IGNORE INTO protected_memory_history(job_id,filename,revision,record,derivations) VALUES(?,?,?,?,?)')
            .run(jobId,link.filename,currentRevision,old.record,JSON.stringify(links));
        }
        this.db.prepare('UPDATE protected_memory_records SET record=NULL,deleted=1 WHERE filename=?').run(link.filename);
        this.db.prepare('INSERT INTO protected_memory_tombstones VALUES(?,?) ON CONFLICT(filename) DO UPDATE SET reason=excluded.reason')
          .run(link.filename,userInitiated ? 'user' : 'automated');
        if (!seen.has(link.filename)) { seen.add(link.filename); changed.push(link.filename); }
      }
    }
    if (userInitiated && changed.length) {
      const affected = new Set(changed);
      const links = journal.derivations();
      const history = this.db.prepare('SELECT filename,derivations FROM protected_memory_history').all() as Array<{filename:string;derivations:string}>;
      const historical = history.flatMap(item => {
        const rows = JSON.parse(item.derivations) as Array<{sources:string}>;
        return rows.map(row => ({filename:item.filename,sources:row.sources}));
      });
      let expanded = true;
      while (expanded) {
        expanded = false;
        for (const link of [...links,...historical]) {
          const sources = JSON.parse(link.sources) as Array<{filename:string}>;
          if (!affected.has(link.filename) && sources.some(source => affected.has(source.filename))) {
            affected.add(link.filename);
            expanded = true;
          }
        }
      }
      const eraseHistory = this.db.prepare('DELETE FROM protected_memory_history WHERE filename=?');
      for (const filename of affected) eraseHistory.run(filename);
      eraseMigrationCopies(this.db,affected);
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_fts'").get()) {
        const eraseIndex = this.db.prepare('DELETE FROM memory_fts WHERE filename=?');
        for (const filename of affected) eraseIndex.run(filename);
      }
    }
    for (const derivation of derivations) {
      if (journal.isDerivationSuppressed(derivation.filename) || !derivation.sources.length)
        throw new MemoryError('version-conflict', 'Derived memory is suppressed');
      const target = this.db.prepare('SELECT record FROM protected_memory_records WHERE filename=? AND deleted=0').get(derivation.filename) as {record:string} | undefined;
      if (!target || FactJournal.contentHash(JSON.parse(target.record) as MemoryRecord) !== derivation.contentHash)
        throw new MemoryError('version-conflict', 'Derived memory changed');
      if (userInitiated) for (const source of derivation.sources) {
        const row = this.db.prepare('SELECT record FROM protected_memory_records WHERE filename=? AND deleted=0').get(source.filename) as {record:string} | undefined;
        if (!row || (JSON.parse(row.record) as MemoryRecord).frontmatter.updatedAt !== source.updatedAt || source.filename === derivation.filename)
          throw new MemoryError('version-conflict', 'Derived source changed');
      }
      journal.rememberDerived(derivation.filename, derivation.contentHash, derivation.sources);
    }
    const revision = currentRevision + (changed.length ? 1 : 0);
    if (!Number.isSafeInteger(revision)) throw new MemoryError('io-error', 'Memory revision exhausted');
    this.db.prepare('UPDATE protected_memory_control SET revision=? WHERE id=1').run(revision);
    const result = {revision,changed};
    this.db.prepare('INSERT INTO protected_memory_jobs VALUES(?,?,?)').run(jobId,digest,JSON.stringify(result));
    this.check();
    return result;
  }
}
