import { randomUUID } from 'node:crypto';
import matter from 'gray-matter';
import type Database from 'better-sqlite3';
import { MakerMemoryStore, type MakerMemoryStoreDeps, type ConsolidateOptions, type ConsolidateResult } from './store.js';
import { ProtectedMemoryStore, type ProtectedBatch, type ProtectedBatchResult, type ProtectedUserBatch, type ProtectedMutation, type ProtectedSnapshot, type ProtectedScanPage, type ProtectedSelectionBinding, type ProtectedArchiveSnapshot } from './protected-store.js';
import { FactJournal } from './fact-journal.js';
import { FactMemoryQueue, validateFactSelection, validateFactRoute, changesOf, factSourceId, factSourceHash,
  type FactMemoryDeps, type FactMutation, type FactScope, type FactRoute, type FactSource } from './fact-memory.js';
import { MemoryFts } from './fts.js';
import { buildFilename, parseFilename, validateSlug } from './storage.js';
import { CURATED_MEMORY_TYPES, DEFAULT_MEMORY_CONFIG, MemoryError, type MemoryRecord, type MemoryType,
  type SearchHit, type SearchOptions, type WriteOptions, type WriteResult } from './types.js';

const protectedWorkerBootId = randomUUID();

class ProtectedFactJournal extends FactJournal {
  constructor(private readonly connection: Database.Database, private readonly guard: () => void) {
    super(connection);
  }
  private guarded<T>(run: () => T): T {
    return this.connection.transaction(() => { this.guard(); const value = run(); this.guard(); return value; }).immediate();
  }
  override sourceRevision(id:string, sourceHash:string): number {
    return this.guarded(() => super.sourceRevision(id,sourceHash));
  }
  override enqueue(id:string, sourceHash:string, payload:unknown): void {
    this.guarded(() => super.enqueue(id,sourceHash,payload));
  }
  override next(): {id:string;payload:string} | undefined { return this.guarded(() => super.next()); }
  override transition(id:string, expected:string, next:string): void {
    this.guarded(() => super.transition(id,expected,next));
  }
  override state(id:string, status:string, detail = ''): void {
    this.guarded(() => super.state(id,status,detail));
  }
  override bump(): void { this.guarded(() => super.bump()); }
  override cancelPending(): void { this.guarded(() => super.cancelPending()); }
}

/** Facade used only after explicit private migration; ordinary project stores stay unchanged. */
export class ProtectedMemoryFacade<TTicket> extends MakerMemoryStore {
  private readonly authority: ProtectedMemoryStore<TTicket>;
  private readonly privateFts: MemoryFts;
  private readonly checkCurrent: () => void;
  private readonly journal: FactJournal;
  private queue?: FactMemoryQueue;
  private readonly factScope: FactScope;
  private readonly factSelectionGeneration: string;
  private readonly canonicalSessionId: string;
  private readonly proofs = new WeakMap<object,{revision:number;sources:Array<{filename:string;updatedAt:string}>}>();
  constructor(private readonly privateDeps: MakerMemoryStoreDeps,
    scope: {ownerId:string;botId:string}, assertAuthorized: () => void,
    assertTicket: ConstructorParameters<typeof ProtectedMemoryStore<TTicket>>[3], selectionGeneration:string | null, binding:ProtectedSelectionBinding) {
    super(privateDeps);
    this.factScope = {...scope};
    this.factSelectionGeneration = selectionGeneration ?? '';
    this.canonicalSessionId = binding.canonicalSessionId;
    this.checkCurrent = () => {
      assertAuthorized();
      if (selectionGeneration === null) return;
      const selection = privateDeps.db.prepare('SELECT generation,active,owner_epoch,client_epoch,canonical_session_id FROM protected_memory_selection WHERE id=1').get() as
        {generation:string;active:number;owner_epoch:string;client_epoch:number;canonical_session_id:string} | undefined;
      if (!selection || selection.active !== 1 || selection.generation !== selectionGeneration ||
          selection.owner_epoch !== binding.ownerEpoch || selection.client_epoch !== binding.clientEpoch || selection.canonical_session_id !== binding.canonicalSessionId)
        throw new MemoryError('not-ready','Private memory selection changed');
    };
    this.authority = new ProtectedMemoryStore(privateDeps.db, scope, assertAuthorized, assertTicket, selectionGeneration,binding);
    this.authority.snapshot();
    this.privateFts = new MemoryFts(privateDeps.db);
    this.journal = privateDeps.db.transaction(() => {
      this.checkCurrent();
      const boot = privateDeps.db.prepare('SELECT boot_id FROM protected_worker_boot WHERE id=1').get() as {boot_id:string} | undefined;
      if (!boot || boot.boot_id !== protectedWorkerBootId) {
        FactJournal.open(privateDeps.db, JSON.stringify([scope.ownerId,scope.botId]));
        privateDeps.db.prepare('DELETE FROM protected_fact_turns').run();
        privateDeps.db.prepare('INSERT INTO protected_worker_boot VALUES(1,?) ON CONFLICT(id) DO UPDATE SET boot_id=excluded.boot_id').run(protectedWorkerBootId);
      }
      const journal = new ProtectedFactJournal(privateDeps.db, this.checkCurrent);
      if (journal.scope() !== JSON.stringify([scope.ownerId,scope.botId])) throw new MemoryError('not-ready','Fact journal scope mismatch');
      this.checkCurrent();
      return journal;
    }).immediate();
  }
  override async init(): Promise<void> { this.checkCurrent(); this.authority.snapshot(); }
  override getStorageIdentity(): Readonly<{scopeKey:string;storageDir:string;databasePath:string}> {
    this.checkCurrent();
    const dbs = this.privateDeps.db.pragma('database_list') as Array<{name:string;file:string}>;
    return Object.freeze({scopeKey:this.privateDeps.absWorkdir,storageDir:this.privateDeps.storageDir,
      databasePath:dbs.find(db => db.name === 'main')?.file ?? ''});
  }
  protectedSnapshot(): ProtectedSnapshot { this.checkCurrent(); return this.authority.snapshot(); }
  protectedVisibleSnapshot(): ProtectedSnapshot { this.checkCurrent(); return this.authority.visibleSnapshot(); }
  protectedScanPage(maxBytes:number): ProtectedScanPage { this.checkCurrent(); return this.authority.scanPage(maxBytes); }
  protectedArchived(): ProtectedArchiveSnapshot { this.checkCurrent(); return this.authority.archived(); }
  restoreProtectedArchive(filename:string, expectedRevision:number, operationId:string): ProtectedBatchResult {
    this.checkCurrent();
    return this.authority.restoreArchived(filename,expectedRevision,operationId);
  }
  commitProtectedBatch(batch: ProtectedBatch<TTicket>): ProtectedBatchResult {
    this.checkCurrent();
    return this.authority.commitBatch(batch);
  }
  commitProtectedUserBatch(batch: ProtectedUserBatch): ProtectedBatchResult {
    this.checkCurrent();
    return this.authority.commitUserBatch(batch);
  }
  prepareFact(source:FactSource, route:FactRoute): {token:string;generation:number} {
    validateFactRoute(route);
    if (source.origin !== 'user' || source.sessionId !== this.canonicalSessionId || !source.logicalTurnId || !source.userMessageId ||
        !Number.isSafeInteger(source.generation) || source.generation < 1 || !source.userText.trim() || Buffer.byteLength(source.userText) > 32768)
      throw new MemoryError('invalid-frontmatter','Invalid fact source');
    return this.privateDeps.db.transaction(() => {
      this.checkCurrent();
      const token = randomUUID();
      const revision = this.journal.sourceRevision(factSourceId(this.factScope,source),factSourceHash(source));
      this.privateDeps.db.prepare('INSERT INTO protected_fact_turns VALUES(?,?,?,?,?,?)')
        .run(token,JSON.stringify(source),JSON.stringify(route),revision,source.generation,this.factSelectionGeneration);
      this.checkCurrent();
      return {token,generation:source.generation};
    }).immediate();
  }
  finishFact(input:{token:string;generation:number;outcome:'completed'|'failed'|'cancelled';assistantReply?:string}): void {
    this.privateDeps.db.transaction(() => {
      this.checkCurrent();
      const row = this.privateDeps.db.prepare('SELECT source,route,revision,generation,selection_generation FROM protected_fact_turns WHERE token=?').get(input.token) as
        {source:string;route:string;revision:number;generation:number;selection_generation:string} | undefined;
      if (!row || row.generation !== input.generation || row.selection_generation !== this.factSelectionGeneration)
        throw new MemoryError('version-conflict','Unknown or stale fact turn');
      this.privateDeps.db.prepare('DELETE FROM protected_fact_turns WHERE token=?').run(input.token);
      if (input.outcome === 'completed' && row.revision === this.journal.revision()) {
        const source = JSON.parse(row.source) as FactSource;
        this.journal.enqueue(factSourceId(this.factScope,source),factSourceHash(source),
          {source,revision:row.revision,route:JSON.parse(row.route) as FactRoute,assistantReply:input.assistantReply?.slice(0,4096)});
      }
      this.checkCurrent();
    }).immediate();
  }
  claimFact(route:FactRoute): {jobId:string;revision:number;route:FactRoute;userText:string;assistantReply?:string;facts:MemoryRecord[]} | null {
    validateFactRoute(route);
    return this.privateDeps.db.transaction(() => {
      this.checkCurrent();
      const job = this.journal.next();
      if (!job) return null;
      const payload = JSON.parse(job.payload) as {source:FactSource;revision:number;route:FactRoute;assistantReply?:string};
      try { validateFactSelection(payload.route,route); }
      catch { this.journal.state(job.id,'conflict','route-changed'); return null; }
      if (payload.revision !== this.journal.revision()) { this.journal.state(job.id,'conflict','memory-changed'); return null; }
      const snapshot = this.protectedSnapshot();
      const links = this.journal.derivations();
      const facts = snapshot.records.filter(record => record.frontmatter.type === 'user' && !links.some(link =>
        !link.invalidated && link.filename === record.filename && link.content_hash === FactJournal.contentHash(record)));
      this.journal.transition(job.id,'preparing','analyzing');
      this.checkCurrent();
      return {jobId:job.id,revision:payload.revision,route:payload.route,userText:payload.source.userText,assistantReply:payload.assistantReply,facts};
    }).immediate();
  }
  completeFact(input:{jobId:string;revision:number;route:FactRoute;changes:unknown}): void {
    this.privateDeps.db.transaction(() => {
      this.checkCurrent();
      const row = this.privateDeps.db.prepare("SELECT payload FROM memory_fact_jobs WHERE id=? AND status='analyzing'").get(input.jobId) as {payload:string} | undefined;
      if (!row) throw new MemoryError('version-conflict','Fact job is not analyzing');
      const payload = JSON.parse(row.payload) as {source:FactSource;revision:number;route:FactRoute};
      validateFactSelection(payload.route,input.route);
      if (payload.revision !== input.revision || payload.revision !== this.journal.revision()) throw new MemoryError('version-conflict','Fact source changed');
      const snapshot = this.protectedSnapshot();
      const links = this.journal.derivations();
      const atomic = snapshot.records.filter(record => !links.some(link =>
        !link.invalidated && link.filename === record.filename && link.content_hash === FactJournal.contentHash(record)));
      const changes = changesOf(input.changes,payload.source,atomic);
      const mutations:ProtectedMutation[] = [];
      for (const change of changes) {
        if (change.action === 'NOOP') continue;
        if (change.action === 'DELETE') { mutations.push({action:'delete',filename:change.filename}); continue; }
        const name = change.action === 'ADD' ? `fact_${input.jobId.slice(0,24)}_${change.name}` : change.filename.slice(5,-3);
        const provenance = JSON.stringify({sessionId:payload.source.sessionId,turnId:payload.source.logicalTurnId,messageId:payload.source.userMessageId,quote:change.quote});
        const record = this.planWrite(snapshot,{type:'user',name,title:change.title,description:change.description,
          body:`${change.body}\n\nSource: ${provenance}`,mode:change.action === 'ADD' ? 'create' : 'update'}).record;
        mutations.push({action:'put',record});
      }
      this.journal.transition(input.jobId,'analyzing','applying');
      if (mutations.length) this.authority.commitUserBatch({expectedRevision:snapshot.revision,jobId:`fact:${input.jobId}`,mutations});
      this.journal.state(input.jobId,'done');
      this.checkCurrent();
    }).immediate();
  }
  failFact(jobId:string, reason:'conflict'|'review'): void {
    this.privateDeps.db.transaction(() => {
      this.checkCurrent();
      const result = this.privateDeps.db.prepare("UPDATE memory_fact_jobs SET status=?,payload=NULL,detail='not-applied' WHERE id=? AND status='analyzing'")
        .run(reason,jobId);
      if (result.changes !== 1) throw new MemoryError('version-conflict','Fact job is not analyzing');
      this.checkCurrent();
    }).immediate();
  }
  private apply(snapshot: ProtectedSnapshot, mutations: ProtectedMutation[], guard?: () => void): void {
    this.checkCurrent();
    this.authority.commitUserBatch({expectedRevision:snapshot.revision,jobId:randomUUID(),mutations}, guard);
    this.checkCurrent();
  }
  override async list(): Promise<MemoryRecord[]> { return this.authority.visibleSnapshot().records; }
  override async read(filename:string): Promise<MemoryRecord> {
    const record = this.authority.visibleSnapshot().records.find(item => item.filename === filename);
    if (!record) throw new MemoryError('not-found', `memory not found: ${filename}`);
    return record;
  }
  private name(type:MemoryType, raw:string, records:MemoryRecord[]): string {
    const supplied = raw.trim().replace(/\.md$/i,'.md');
    const explicit = supplied.endsWith('.md') ? parseFilename(supplied) : null;
    if (explicit) {
      if (explicit.type !== type) throw new MemoryError('invalid-type', 'Memory type does not match filename');
      return supplied;
    }
    const key = supplied.replace(new RegExp(`^(?:${type}[_-])+`),'');
    validateSlug(key, (this.privateDeps.config?.maxSlugLen ?? DEFAULT_MEMORY_CONFIG.maxSlugLen));
    const matches = records.filter(record => record.frontmatter.type === type && record.slug.replace(new RegExp(`^(?:${type}[_-])+`),'') === key);
    if (matches.length > 1) throw new MemoryError('ambiguous-address','Multiple memories match this name');
    return matches[0]?.filename ?? buildFilename(type,supplied);
  }
  private planWrite(snapshot:ProtectedSnapshot, opts:WriteOptions): {record:MemoryRecord;result:WriteResult} {
    const config = {...DEFAULT_MEMORY_CONFIG,...this.privateDeps.config};
    const filename = this.name(opts.type,opts.name,snapshot.records);
    const parsed = parseFilename(filename);
    if (!parsed || !opts.title || !opts.description || !opts.body) throw new MemoryError('invalid-frontmatter','Invalid memory');
    if (opts.title.length > config.maxTitleLen) throw new MemoryError('title-too-long','Memory title too long');
    if (opts.description.length > config.maxDescriptionLen) throw new MemoryError('description-too-long','Memory description too long');
    if (/[\r\n]/.test(opts.description)) throw new MemoryError('description-has-newline','Memory description must be one line');
    const current = snapshot.records.find(record => record.filename === filename);
    const mode = opts.mode ?? 'create';
    if (mode === 'create' && current) throw new MemoryError('already-exists','Memory already exists');
    if (mode !== 'create' && !current) throw new MemoryError('not-found','Memory not found');
    const body = mode === 'append' ? `${current!.body.trimEnd()}\n\n${opts.body}` : opts.body;
    const bytes = Buffer.byteLength(body);
    if (bytes > config.hardShardBytes) throw new MemoryError('shard-too-large','Memory too large');
    const updatedAt = new Date(Math.max(Date.now(),(Date.parse(current?.frontmatter.updatedAt ?? '') || 0)+1)).toISOString();
    const preserveBody = opts.preserveBody || current?.frontmatter.bodyLength !== undefined;
    const frontmatter = {title:opts.title,description:opts.description,type:opts.type,updatedAt,...(preserveBody ? {bodyLength:body.length} : {})};
    const record = {filename,slug:parsed.slug,frontmatter,body,sizeBytes:Buffer.byteLength(matter.stringify({content:body},frontmatter))};
    const result:WriteResult = {ok:true,filename};
    if (bytes > config.maxShardBytes) {
      result.warning = 'shard-size-exceeded';
      result.warningDetail = {kind:'shard-size-exceeded',sizeBytes:bytes,softLimitBytes:config.maxShardBytes,hardLimitBytes:config.hardShardBytes};
    }
    return {record,result};
  }
  override async write(opts:WriteOptions): Promise<WriteResult> {
    const snapshot = this.protectedSnapshot();
    const {record,result} = this.planWrite(snapshot,opts);
    this.apply(snapshot,[{action:'put',record}]);
    return result;
  }
  override async update(filename:string, expectedUpdatedAt:string, changes:Pick<WriteOptions,'title'|'description'|'body'>): Promise<MemoryRecord> {
    const snapshot = this.protectedSnapshot();
    const current = snapshot.records.find(record => record.filename === filename);
    if (!current) throw new MemoryError('not-found','Memory not found');
    if (current.frontmatter.updatedAt !== expectedUpdatedAt) throw new MemoryError('version-conflict','Memory changed');
    const {record} = this.planWrite(snapshot,{...changes,type:current.frontmatter.type,name:filename,mode:'update'});
    this.apply(snapshot,[{action:'put',record}]);
    return record;
  }
  override async delete(filename:string, expectedUpdatedAt?:string): Promise<void> {
    const snapshot = this.protectedSnapshot();
    const current = snapshot.records.find(record => record.filename === filename);
    if (!current) throw new MemoryError('not-found','Memory not found');
    if (expectedUpdatedAt !== undefined && current.frontmatter.updatedAt !== expectedUpdatedAt) throw new MemoryError('version-conflict','Memory changed');
    this.apply(snapshot,[{action:'delete',filename}]);
  }
  override async getIndex(): Promise<string> {
    const records = this.authority.visibleSnapshot().records;
    const lines = ['# Memory Index',''];
    for (const type of CURATED_MEMORY_TYPES) {
      const entries = records.filter(record => record.frontmatter.type === type).sort((a,b) => a.slug.localeCompare(b.slug));
      if (!entries.length) continue;
      lines.push(`## ${type}`,...entries.map(record => `- [${record.filename}] ${record.frontmatter.title} — ${record.frontmatter.description}`),'');
    }
    if (!records.length) lines.push('_(empty — no memories saved yet for this workdir)_','');
    return lines.join('\n');
  }
  override async getIndexSize(): Promise<number> { return Buffer.byteLength(await this.getIndex()); }
  override async search(query:string, opts?:SearchOptions): Promise<SearchHit[]> {
    const snapshot = this.authority.visibleSnapshot();
    return this.privateDeps.db.transaction(() => {
      this.checkCurrent();
      const all = this.authority.snapshot();
      if (all.revision !== snapshot.revision) throw new MemoryError('version-conflict','Memory changed during search');
      this.privateFts.init();
      this.privateFts.rebuild(snapshot.records);
      const hits = this.privateFts.search(query,{...opts,limit:50});
      const records = new Map(all.records.map(record => [record.filename,record]));
      const links = this.journal.derivations();
      const derivations = new Map(links.filter(link => {
        const record = records.get(link.filename);
        return !link.invalidated && record && FactJournal.contentHash(record) === link.content_hash;
      }).map(link => [link.filename,JSON.parse(link.sources) as Array<{filename:string;updatedAt:string}>]));
      const leaves = (filename:string, seen:Set<string>): Set<string> | null => {
        if (seen.has(filename)) return null;
        const record = records.get(filename);
        if (!record) return null;
        const sources = derivations.get(filename);
        if (!sources) return new Set([filename]);
        const result = new Set<string>();
        const next = new Set(seen); next.add(filename);
        for (const source of sources) {
          if (records.get(source.filename)?.frontmatter.updatedAt !== source.updatedAt) return null;
          const nested = leaves(source.filename,next);
          if (!nested) return null;
          for (const item of nested) result.add(item);
        }
        return result;
      };
      const atomic = new Set(hits.filter(hit => !derivations.has(hit.filename)).map(hit => hit.filename));
      const covered = new Set<string>();
      const unique = hits.filter(hit => {
        if (!derivations.has(hit.filename)) return true;
        const sourceNames = leaves(hit.filename,new Set());
        if (!sourceNames || [...sourceNames].some(name => atomic.has(name) || covered.has(name))) return false;
        for (const name of sourceNames) covered.add(name);
        return true;
      });
      this.checkCurrent();
      return unique.slice(0,Math.max(1,Math.min(opts?.limit ?? 10,50)));
    }).immediate();
  }
  override async consolidate(opts:ConsolidateOptions): Promise<ConsolidateResult> {
    const snapshot = this.protectedSnapshot();
    const filename = this.name(opts.target.type,opts.target.name,snapshot.records);
    const {record,result} = this.planWrite(snapshot,{...opts.target,mode:snapshot.records.some(item => item.filename === filename) ? 'update' : 'create'});
    const sources = [...new Set(opts.sources)].filter(name => name !== record.filename && snapshot.records.some(item => item.filename === name));
    this.apply(snapshot,[{action:'put',record},...sources.map(name => ({action:'delete' as const,filename:name}))]);
    return {...result,deletedSources:sources};
  }
  override async resetType(type:MemoryType): Promise<{removedCount:number}> {
    const snapshot = this.protectedSnapshot();
    const records = snapshot.records.filter(record => record.frontmatter.type === type);
    if (records.length) this.apply(snapshot,records.map(record => ({action:'delete',filename:record.filename})));
    return {removedCount:records.length};
  }
  override async resetAll(): Promise<{removedCount:number}> {
    const snapshot = this.protectedSnapshot();
    if (snapshot.records.length) this.apply(snapshot,snapshot.records.map(record => ({action:'delete',filename:record.filename})));
    return {removedCount:snapshot.records.length};
  }
  override async captureDerivation(filenames:string[]): Promise<object> {
    const snapshot = this.protectedSnapshot();
    if (!filenames.length) throw new MemoryError('not-ready','Derived memory requires sources');
    const sources = [...new Set(filenames)].map(filename => {
      const record = snapshot.records.find(item => item.filename === filename);
      if (!record) throw new MemoryError('not-found','Derived source not found');
      return {filename,updatedAt:record.frontmatter.updatedAt};
    });
    const proof = Object.freeze({});
    this.proofs.set(proof,{revision:snapshot.revision,sources});
    return proof;
  }
  override async writeDerivedMemory(proof:object, opts:WriteOptions): Promise<void> {
    const captured = this.proofs.get(proof);
    this.proofs.delete(proof);
    if (!captured || opts.type !== 'digest' || (opts.mode && opts.mode !== 'create')) throw new MemoryError('not-ready','Invalid derivation proof');
    const snapshot = this.protectedSnapshot();
    if (snapshot.revision !== captured.revision) throw new MemoryError('version-conflict','Derived source changed');
    const {record} = this.planWrite(snapshot,{...opts,mode:'create'});
    this.authority.commitUserBatch({expectedRevision:snapshot.revision,jobId:randomUUID(),mutations:[{action:'put',record}],
      derivation:{filename:record.filename,contentHash:FactJournal.contentHash(record),sources:captured.sources}});
    this.checkCurrent();
  }
  override async createFactMemory(options:Pick<FactMemoryDeps,'scope'|'selectedRoute'|'port'|'assertCurrentScope'|'onCommitted'>):Promise<FactMemoryQueue> {
    this.checkCurrent();
    validateFactSelection(options.selectedRoute,options.port.route);
    options.assertCurrentScope(options.scope);
    if (this.journal.scope() !== JSON.stringify([options.scope.ownerId,options.scope.botId])) throw new MemoryError('not-ready','Private memory scope mismatch');
    if (this.queue && !this.queue.isDisposed) throw new MemoryError('not-ready','Fact memory already bound');
    this.queue = new FactMemoryQueue({...options,journal:this.journal,list:async () => this.privateDeps.db.transaction(() => {
      const snapshot = this.protectedSnapshot();
      const links = this.journal.derivations();
      const records = snapshot.records.filter(record => !links.some(link =>
        !link.invalidated && link.filename === record.filename && link.content_hash === FactJournal.contentHash(record)));
      this.checkCurrent();
      return records;
    }).immediate(),apply:async (revision:number,mutations:FactMutation[]) => {
      options.assertCurrentScope(options.scope);
      const snapshot = this.protectedSnapshot();
      if (this.journal.revision() !== revision) throw new MemoryError('version-conflict','Fact source is stale');
      const changes:ProtectedMutation[] = [];
      for (const mutation of mutations) {
        if ('delete' in mutation) changes.push({action:'delete',filename:mutation.delete});
        else changes.push({action:'put',record:this.planWrite(snapshot,mutation.write).record});
      }
      options.assertCurrentScope(options.scope);
      if (changes.length) {
        this.apply(snapshot,changes,() => options.assertCurrentScope(options.scope));
        const facts = (await this.list()).filter(record => /^user_fact_[a-f0-9]{24}_/.test(record.filename));
        const included:MemoryRecord[] = [];
        let body = '';
        for (const fact of facts) {
          const next = `- ${fact.body.split('\n\nSource:')[0]}\n`;
          if (Buffer.byteLength(body + next) > 6000) break;
          body += next;
          included.push(fact);
        }
        if (included.length && !this.journal.isDerivationSuppressed('digest_fact_summary.md') &&
            !(await this.list()).some(record => record.filename === 'digest_fact_summary.md')) {
          const proof = await this.captureDerivation(included.map(record => record.filename));
          options.assertCurrentScope(options.scope);
          await this.writeDerivedMemory(proof,{type:'digest',name:'fact_summary',title:'User facts',description:'Derived user fact synopsis',body});
        }
      }
    }});
    return this.queue;
  }
}
