import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { ownerScopedPath } from '../../dataOwnerPath.js';
import { ownerDatabasePath } from '../../localDb/modelDefaultsProfile.js';
import { build } from 'esbuild';
import { createMigrationRuntimeManifest, migrationRuntimeManifestPath, runMigrationReplay } from '../../localDb/migrationRunner.js';

const desktopRoot = fileURLToPath(new URL('../../../../',import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/protectedMemoryGateProcess.ts', import.meta.url));
const factFixture = fileURLToPath(new URL('./fixtures/personalFactSessionProcess.ts', import.meta.url));
const nodeCompatibility = fileURLToPath(new URL('./fixtures/electronFsNode.cjs', import.meta.url));
const fixtureAdapter = fileURLToPath(new URL('./fixtures/protectedMemoryGateWorkerAdapter.ts', import.meta.url));
let bundleRoot:string;
const bundles = new Map<string,Promise<string>>();
beforeAll(async () => { bundleRoot = await fs.mkdtemp(path.join(os.tmpdir(),'protected-process-build-')); });
afterAll(async () => { if (bundleRoot) await fs.rm(bundleRoot,{recursive:true,force:true}); });
function bundle(name:string,input:string):Promise<string> {
  let pending = bundles.get(name);
  if (!pending) { pending = buildProcess(path.join(bundleRoot,name),input); bundles.set(name,pending); }
  return pending;
}

/** A FIFO writer must never block a libuv thread if its utility exits before opening the reader. */
async function openFifoWriter(filename:string, child:ChildProcessWithoutNullStreams):Promise<Awaited<ReturnType<typeof fs.open>>> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('FIFO utility exited before opening its reader');
    try { return await fs.open(filename,constants.O_WRONLY | constants.O_NONBLOCK); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENXIO') throw error;
      if (Date.now() >= deadline) throw new Error('FIFO reader did not open within 10 seconds');
      await new Promise(resolve => setTimeout(resolve,25));
    }
  }
}
const legacyBridge = fileURLToPath(new URL('./fixtures/legacyUtilityNodeBridge.cjs', import.meta.url));
async function buildProcess(outDir:string,input:string):Promise<string> {
  await build({
    absWorkingDir:desktopRoot,entryPoints:[input],outfile:path.join(outDir,'dbWorker.js'),
    bundle:true,platform:'node',format:'cjs',target:'node22',logLevel:'silent',
    conditions:['node'],mainFields:['module','jsnext:main','jsnext','main'],
    loader:{'.md':'text'},
    external:['electron','electron/main','electron/renderer','original-fs','cpu-features',
      'better-sqlite3','sqlite-vec','drizzle-orm/better-sqlite3'],
    define:{'import.meta.url':'__worker_import_meta_url'},
    banner:{js:'const __worker_import_meta_url = require("node:url").pathToFileURL(__filename).href;'},
    plugins:[{name:'fixture-host-adapter',setup(plugin) {
      plugin.onResolve({filter:/^(?:\.\.\/maker-ipc\/protectedMemoryWorker\.desktop\.js|@cindy\/maker-core)$/},args => {
        if (!args.importer.endsWith('/companion-cloud/memoryCloudGate.ts')) return;
        if (args.path === '@cindy/maker-core') return {path:path.resolve(desktopRoot,'../../packages/maker-core/src/memory/storage.ts')};
        return {path:fixtureAdapter};
      });
    }}],
  });
  return path.join(outDir,'dbWorker.js');
}
const sqliteModule = createRequire(import.meta.url).resolve('better-sqlite3');
interface ChildRun {
  child: ChildProcessWithoutNullStreams;
  line(value:string): Promise<void>;
  closed: Promise<{code:number|null;output:string;error:string}>;
}
function processFor(root:string, owner:string, bot:string, operation:string, drizzleDir:string, workerScript:string, fixtureScript:string, legacyScript:string, factScript:string): ChildRun {
  const args = operation.startsWith('fact-')
    ? [factScript,root,owner,bot,operation === 'fact-revoke' ? 'revoke' : operation === 'fact-self' ? 'self' : operation === 'fact-protected' ? 'protected' : 'session',drizzleDir,legacyScript,legacyBridge,nodeCompatibility,sqliteModule]
    : [fixtureScript,root,owner,bot,operation,drizzleDir,workerScript,sqliteModule,legacyScript,legacyBridge,nodeCompatibility];
  const child = spawn(process.execPath,['--require',nodeCompatibility,...args],
    {stdio:['pipe','pipe','pipe'],env:{...process.env,NODE_PATH:[path.join(desktopRoot,'node_modules'),path.resolve(desktopRoot,'../../node_modules')].join(path.delimiter)}});
  let output = '', error = '';
  let finished = false;
  const waiters = new Map<string,Array<{resolve:()=>void;reject:(error:Error)=>void}>>();
  const done = Promise.withResolvers<{code:number|null;output:string;error:string}>();
  void done.promise.catch(() => {});
  // real-wait: kill the real child if it stops responding instead of hanging the suite.
  const watchdog = setTimeout(() => {
    const cause = new Error(`child ${operation} exceeded 30 seconds\nstdout: ${output}\nstderr: ${error}`);
    for (const pending of waiters.values()) for (const waiter of pending) waiter.reject(cause);
    done.reject(cause);
    child.kill('SIGKILL'); child.stdout.destroy(); child.stderr.destroy();
  },30_000);
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data',(data:string) => {
    output += data;
    for (const [line, pending] of waiters) if (output.includes(`${line}\n`)) {
      waiters.delete(line); for (const waiter of pending) waiter.resolve();
    }
  });
  child.stderr.on('data',(data:string) => { error += data; });
  child.on('error',cause => { for (const pending of waiters.values()) for (const waiter of pending) waiter.reject(cause); done.reject(cause); });
  child.on('close',code => {
    clearTimeout(watchdog);
    finished = true;
    for (const pending of waiters.values()) for (const waiter of pending) waiter.reject(new Error(error || output || 'child exited'));
    done.resolve({code,output,error});
  });
  return {child,closed:done.promise,line(value) {
    if (output.includes(`${value}\n`)) return Promise.resolve();
    if (finished) return Promise.reject(new Error(error || output || 'child exited'));
    const result = Promise.withResolvers<void>();
    const pending = waiters.get(value) ?? [];
    pending.push({resolve:result.resolve,reject:result.reject}); waiters.set(value,pending);
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([result.promise,new Promise<never>((_,reject) => {
      // real-wait: bound the wait for an event from the real child process.
      timer = setTimeout(() => reject(new Error(`child ${operation} did not emit ${value} within 10 seconds\nstdout: ${output}\nstderr: ${error}`)),10_000);
    })]).finally(() => clearTimeout(timer));
  }};
}

it.skipIf(process.platform === 'win32')('fails promptly if a real FIFO reader exits before the handshake', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'protected-fifo-exit-'));
  const fifo = path.join(root,'fifo');
  const child = spawn(process.execPath,['-e','process.exit(0)'],{stdio:['pipe','pipe','pipe']});
  const closed = new Promise<void>((resolve,reject) => {
    child.once('error',reject); child.once('close',() => resolve());
  });
  try {
    expect(spawnSync('mkfifo',[fifo],{encoding:'utf8',timeout:5000}).status).toBe(0);
    await expect(openFifoWriter(fifo,child)).rejects.toThrow('FIFO utility exited before opening its reader');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
    await fs.rm(root,{recursive:true,force:true});
  }
});

for (const scenario of ['gate-locks','legacy-revoke','protected-recovery','legacy-fifo','session-quiesce','session-self'] as const) {
  const test = process.platform === 'win32' && ['legacy-fifo','session-quiesce','session-self'].includes(scenario) ? it.skip : it;
  test(`preserves real process boundaries: ${scenario}`, async () => {
  const scenarioDeadline = Date.now() + 35_000;
  const stageScenario = scenario === 'gate-locks' || scenario === 'legacy-fifo';
  const legacyScript = await bundle('legacy','src/main/companion-state/personalLegacyMemoryProcess.ts');
  const worker = stageScenario ? await bundle('worker','src/main/localDb/worker/dbWorker.ts') : '';
  const fixtureScript = stageScenario ? await bundle('gate-fixture',fixture) : '';
  const factScript = stageScenario ? '' : await bundle('fact-fixture',factFixture);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'protected-gate-process-')));
  const children:ChildRun[] = [];
  const writers:Array<Awaited<ReturnType<typeof fs.open>>> = [];
  let scenarioTimedOut = false;
  const scenarioWatchdog = setTimeout(() => {
    scenarioTimedOut = true;
    for (const {child} of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      child.stdout.destroy(); child.stderr.destroy();
    }
  },Math.max(0,scenarioDeadline - Date.now()));
  try {
    const drizzle = path.join(root,'migrations'); await fs.mkdir(drizzle);
    await fs.writeFile(path.join(drizzle,'0000_init.sql'), `CREATE TABLE migration_meta (key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE migration_history (seq INTEGER PRIMARY KEY,file_name TEXT,content_hash TEXT,applied_at INTEGER);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT);
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT, canonical_session_id TEXT);
    CREATE TABLE bot_session_links (bot_id TEXT, session_id TEXT, role TEXT, archived_at INTEGER);`);
    await fs.writeFile(path.join(drizzle,'0155_last.sql'),'SELECT 1;');
    const scopes:Record<string,Record<string,string[]>> = {
      'gate-locks': {'owner-a':['bot-a','bot-b','bot-c'],'owner-b':['bot-a']},
      'legacy-revoke': {'owner-a':['bot-g']},
      'protected-recovery': {'owner-a':['bot-i']},
      'legacy-fifo': {'owner-a':['bot-b','bot-d','bot-e'],'owner-b':['bot-b']},
      'session-quiesce': {'owner-a':['bot-f']},
      'session-self': {'owner-a':['bot-h']},
    };
    for (const [owner,bots] of Object.entries(scopes[scenario])) {
      const dbPath = ownerDatabasePath(root,owner), db = new Database(dbPath);
      try {
        runMigrationReplay(db,{drizzleDir:drizzle});
        for (const bot of bots) {
          db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(`session-${bot}`,'bot','active');
          db.prepare('INSERT INTO bot_profiles VALUES(?,?,?)').run(bot,'active',`session-${bot}`);
          db.prepare('INSERT INTO bot_session_links VALUES(?,?,?,NULL)').run(bot,`session-${bot}`,'canonical');
          const home = ownerScopedPath(root,owner,'bots',bot,'memories');
          await fs.mkdir(home,{recursive:true});
          await fs.writeFile(path.join(home,'user_preference.md'),"---\ntitle: Preference\ndescription: A preference\ntype: user\nupdatedAt: '2026-01-01T00:00:00.000Z'\n---\nearlier\n");
          if (['bot-f','bot-g','bot-h','bot-i'].includes(bot)) await fs.writeFile(path.join(path.dirname(home),'companion-memory-preview.json'),
            JSON.stringify({schema:1,revision:'revision-1',enabled:true,selection:{ownerId:owner,botId:bot,sessionId:`session-${bot}`,
              route:{providerId:'fixture',model:'fixture',protocol:'openai-responses',baseUrl:'http://127.0.0.1:1'}}}));
        }
      } finally { db.close(); }
      await fs.writeFile(migrationRuntimeManifestPath(dbPath),JSON.stringify(createMigrationRuntimeManifest(drizzle)));
    }
    const start = (owner:string,bot:string,operation:string) => {
      const result = processFor(root,owner,bot,operation,drizzle,worker,fixtureScript,legacyScript,factScript); children.push(result); return result;
    };
    if (scenario === 'gate-locks') {
    const legacy = start('owner-a','bot-a','legacy-hold');
    await legacy.line('HOLDING');
    const botGate = await start('owner-a','bot-b','gate-probe').closed;
    expect(botGate.code,botGate.error).toBe(0); expect(botGate.output).toContain('GATE_ENTERED\n');
    const otherOwner = await start('owner-b','bot-a','stage').closed;
    expect(otherOwner.code,otherOwner.error).toBe(0); expect(otherOwner.output).toContain('STAGED\n');
    // Exercise the real bounded lock wait: stage cannot acquire while legacy I/O holds it.
    const competing = await start('owner-a','bot-a','stage').closed;
    expect(competing.code,competing.error).toBe(0);
    expect(competing.output).toContain('LOCK_BLOCKED\n');
    expect(competing.output).not.toContain('STAGED\n');
    legacy.child.stdin.end('release\n');
    const legacyDone = await legacy.closed;
    expect(legacyDone.code,legacyDone.error).toBe(0);
    const stage = start('owner-a','bot-a','stage-hold');
    await stage.line('STAGED');
    const after = start('owner-a','bot-a','legacy-read');
    await after.line('LEGACY_REQUESTED');
    stage.child.stdin.end('release\n');
    const staged = await stage.closed, blocked = await after.closed;
    expect(staged.code,staged.error).toBe(0);
    expect(blocked.code,blocked.error).toBe(0);
    expect(blocked.output).toContain('LEGACY_BLOCKED\n');
    expect(blocked.output).not.toContain('LEGACY_READ\n');
    expect(await fs.readFile(ownerScopedPath(root,'owner-a','bots','bot-a','memories','user_preference.md'),'utf8')).toContain('legacy-write');

    const crashed = start('owner-a','bot-c','legacy-hold');
    await crashed.line('HOLDING'); crashed.child.kill('SIGKILL'); await crashed.closed;
    const lock = ownerScopedPath(root,'owner-a','personal-memory-locks',`${createHash('sha256').update('bot-c').digest('hex')}.lock`);
    const stale = new Date(Date.now() - 11_000); await fs.utimes(lock,stale,stale);
    const recovered = await start('owner-a','bot-c','stage').closed;
    expect(recovered.code,recovered.error).toBe(0);
    expect(recovered.output).toContain('STAGED\n');
    const check = await start('owner-a','bot-c','legacy-read').closed;
    expect(check.code,check.error).toBe(0); expect(check.output).toContain('LEGACY_BLOCKED\n');
    }
    if (scenario === 'legacy-revoke') {
    const revoked = await start('owner-a','bot-g','fact-revoke').closed;
    expect(revoked.code,revoked.error).toBe(0);
    expect(revoked.output).toContain('PENDING_RECOVERED\n');
    expect(revoked.output).toContain('REVOKED_STALE_REJECTED\n');
    expect(revoked.output).toContain('SELECTION_TOMBSTONE_SURVIVED\n');
    }
    if (scenario === 'protected-recovery') {
    const protectedSelection = await start('owner-a','bot-i','fact-protected').closed;
    expect(protectedSelection.code,protectedSelection.error).toBe(0);
    expect(protectedSelection.output).toContain('PROTECTED_TOMBSTONE_AND_NIGHTLY_RECOVERED\n');
    }
    if (scenario === 'legacy-fifo') {
      // A FIFO holds real legacy I/O open inside the utility process without mocking the filesystem.
      const fifo = ownerScopedPath(root,'owner-a','bots','bot-d','memories','user_block.md');
      const made = spawnSync('mkfifo',[fifo],{encoding:'utf8',timeout:5000});
      expect(made.status,made.stderr).toBe(0);
      const holding = start('owner-a','bot-d','legacy-fifo');
      await holding.line('FIFO_READ_STARTED');
      const writer = await openFifoWriter(fifo,holding.child); writers.push(writer);
      const probe = new Database(ownerDatabasePath(root,'owner-a'),{timeout:0});
      try { expect(() => probe.exec('BEGIN IMMEDIATE')).toThrow(); } finally { probe.close(); }
      const sameBot = await start('owner-a','bot-d','stage').closed;
      expect(sameBot.code,sameBot.error).toBe(0); expect(sameBot.output).toContain('LOCK_BLOCKED\n');
      const sameOwner = await start('owner-a','bot-b','stage').closed;
      expect(sameOwner.code,sameOwner.error).toBe(0);
      expect(sameOwner.output).toMatch(/UTILITY_UNAVAILABLE|UTILITY_ERROR:/);
      expect(sameOwner.output).not.toContain('STAGED\n');
      const differentOwner = await start('owner-b','bot-b','stage').closed;
      expect(differentOwner.code,differentOwner.error).toBe(0); expect(differentOwner.output).toContain('STAGED\n');
      holding.child.stdin.end('kill\n');
      await holding.line('FIFO_CHILD_KILLED');
      await writer.close();
      const stopped = await holding.closed;
      expect(stopped.code,stopped.error).toBe(0);
      const unlocked = new Database(ownerDatabasePath(root,'owner-a'),{timeout:0});
      try { unlocked.exec('BEGIN IMMEDIATE'); unlocked.exec('ROLLBACK'); } finally { unlocked.close(); }
      await fs.unlink(fifo);
      const recoveredChild = await start('owner-a','bot-d','stage').closed;
      expect(recoveredChild.code,recoveredChild.error).toBe(0);
      expect(recoveredChild.output).toContain('STAGED\n');
      // A completed stage remains recoverable if its real utility dies before orderly close.
      const staging = start('owner-a','bot-e','stage-kill');
      await staging.line('STAGED');
      staging.child.stdin.end('kill\n');
      await staging.line('STAGE_UTILITY_KILLED');
      const interruptedStage = await staging.closed;
      expect(interruptedStage.code,interruptedStage.error).toBe(0);
      const marked = await start('owner-a','bot-e','marker-status').closed;
      expect(marked.code,marked.error).toBe(0);
      expect(marked.output).toContain('\"marked\":true');
      const authorityPath = ownerScopedPath(root,'owner-a','bots','bot-e','private-memory','authority.db');
      const authority = new Database(authorityPath,{readonly:true});
      let before:unknown;
      try { before = authority.prepare('SELECT scope,authority_id,migrated FROM protected_memory_control WHERE id=1').get(); }
      finally { authority.close(); }
      const resumed = await start('owner-a','bot-e','status').closed;
      expect(resumed.code,resumed.error).toBe(0);
      expect(resumed.output).toContain('STATUS:');
      const reopened = new Database(authorityPath,{readonly:true});
      try { expect(reopened.prepare('SELECT scope,authority_id,migrated FROM protected_memory_control WHERE id=1').get()).toEqual(before); }
      finally { reopened.close(); }
    }
    if (scenario === 'session-quiesce') {
      const fact = start('owner-a','bot-f','fact-session');
      await fact.line('PENDING_RECOVERED'); await fact.line('FACT_READY');
      const factFifo = ownerScopedPath(root,'owner-a','bots','bot-f','memories','user_block.md');
      expect(spawnSync('mkfifo',[factFifo],{encoding:'utf8',timeout:5000}).status).toBe(0);
      fact.child.stdin.write('commit\n');
      await fact.line('COMMIT_REQUESTED');
      const factWriter = await openFifoWriter(factFifo,fact.child); writers.push(factWriter);
      const factProbe = new Database(ownerDatabasePath(root,'owner-a'),{timeout:0});
      try { expect(() => factProbe.exec('BEGIN IMMEDIATE')).toThrow(); } finally { factProbe.close(); }
      fact.child.stdin.write('quiesce\n');
      await fact.line('ADMISSION_CLOSED'); await fact.line('BOUNDARY_STARTED');
      fact.child.stdin.write('inspect\n');
      await fact.line('INSPECT:{"admitted":false,"status":"active","owner":"owner-a"}');
      await factWriter.writeFile("---\ntitle: Block\ndescription: A preference\ntype: user\nupdatedAt: '2026-01-01T00:00:00.000Z'\n---\nblock\n");
      await factWriter.close();
      await fact.line('OWNER_SWITCHED'); await fact.line('QUIESCE_DONE');
      fact.child.stdin.end('exit\n');
      const lifecycle = await fact.closed;
      expect(lifecycle.code,lifecycle.error).toBe(0);
      const settlement = Math.max(lifecycle.output.indexOf('COMMIT_FINISHED'),lifecycle.output.indexOf('COMMIT_FENCED'));
      expect(settlement).toBeGreaterThan(lifecycle.output.indexOf('BOUNDARY_STARTED'));
      expect(lifecycle.output.indexOf('SESSION_STATUS:aborting')).toBeGreaterThan(lifecycle.output.indexOf('FACT_REPLIED'));
      expect(lifecycle.output.indexOf('OWNER_SWITCHED')).toBeGreaterThan(settlement);
    }
    if (scenario === 'session-self') {

      const self = start('owner-a','bot-h','fact-self');
      await self.line('PENDING_RECOVERED'); await self.line('FACT_READY');
      const selfFifo = ownerScopedPath(root,'owner-a','bots','bot-h','memories','user_block.md');
      expect(spawnSync('mkfifo',[selfFifo],{encoding:'utf8',timeout:5000}).status).toBe(0);
      self.child.stdin.write('commit\n'); await self.line('COMMIT_REQUESTED');
      const selfWriter = await openFifoWriter(selfFifo,self.child); writers.push(selfWriter);
      self.child.stdin.write('queue\n'); await self.line('QUEUE_CAPTURED');
      await selfWriter.writeFile("---\ntitle: Block\ndescription: A preference\ntype: user\nupdatedAt: '2026-01-01T00:00:00.000Z'\n---\nblock\n");
      await selfWriter.close();
      await self.line('SELF_CLOSE_DONE'); await self.line('QUEUED_REJECTED');
      self.child.stdin.end('exit\n');
      const selfResult = await self.closed;
      expect(selfResult.code,selfResult.error).toBe(0);
      expect(selfResult.output.indexOf('CLOSE_STARTED')).toBeGreaterThan(selfResult.output.indexOf('FACT_REPLIED'));
      expect(selfResult.output.indexOf('QUEUED_REJECTED')).toBeGreaterThan(selfResult.output.indexOf('ADMISSION_CLOSED'));
    }
    if (scenarioTimedOut) throw new Error(`process scenario ${scenario} exceeded 35 seconds`);
  } finally {
    clearTimeout(scenarioWatchdog);
    for (const {child} of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.all(writers.map(writer => writer.close().catch(() => undefined)));
    await Promise.all(children.map(child => child.closed.catch(() => undefined)));
    await fs.rm(root,{recursive:true,force:true});
  }
  }, 45_000);
}
