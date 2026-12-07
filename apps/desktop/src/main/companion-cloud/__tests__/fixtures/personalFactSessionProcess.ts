import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { Session } from '../../../../../../../packages/maker-core/src/session.js';
import type { AgentSessionHandle } from '../../../../../../../packages/maker-core/src/agents/base-agent.js';
import { ownerScopedPath } from '../../../dataOwnerPath.js';
import type { DbClient } from '../../../localDb/client/DbClient.js';
import type { ProtectedMemoryWorkerRequest } from '../../../localDb/worker/opHandlers/protectedMemoryRpc.js';
import type { ProtectedMemoryReview } from '../../../../shared/protectedMemory.js';
import type { PersonalLegacyMemoryMessage, PersonalLegacyMemoryOperation } from '../../../companion-state/personalLegacyMemoryProtocol.js';

async function main() {
  const [root,ownerId,botId,mode,drizzleDir,legacyScript,legacyBridge,nodeCompatibility,sqliteModule] = process.argv.slice(2);
  const { configureUserDataDir } = await import('../../../userDataPath.js');
  configureUserDataDir(root);
  const { commitVolatileAppSession,activeOwnerScopeKey,beginAppSessionBoundary,getActiveAppSession } = await import('../../../appSessionState.js');
  commitVolatileAppSession('cloud',ownerId);
  const { setCindyPersonalRuntime } = await import('../../../cindy-make/versionRuntimeIdentity.js'); setCindyPersonalRuntime(true);
  const { setPersonalSharedSchema155Owner } = await import('../../../cindy-make/personalSharedSchema.js'); setPersonalSharedSchema155Owner(ownerId);
  const { setPersonalDrizzleDir } = await import('../../../localDb/migrate.js'); setPersonalDrizzleDir(drizzleDir);
  const { ownerDatabasePath } = await import('../../../localDb/modelDefaultsProfile.js');
  const { setCurrentDbClient,clearCurrentDbClient } = await import('../../../localDb/client/current.js');
  // Only the owner identity is used by the gate; fact requests use the real utility IPC below.
  const client = {} as DbClient; setCurrentDbClient(client,ownerId);
  const { withMemoryCloudGate,drainMemoryCloudGate,registerMemoryGateProcess } = await import('../../memoryCloudGate.js');
  const { registerPersonalMemorySession,capturePersonalMemorySession,enterPersonalMemorySession } = await import('../../../companion-state/personalMemorySessionFence.js');
  const sessionId = `session-${botId}`, previewRevision = 'revision-1';
  let generation = '';
  const sessionFence = registerPersonalMemorySession(sessionId);
  const route = {providerId:'fixture',model:'fixture',protocol:'openai-responses' as const,baseUrl:'http://127.0.0.1:1'};
  let child:ChildProcess | undefined;
  let serial = 0;
  async function next():Promise<PersonalLegacyMemoryMessage> {
    if (!child) throw new Error('utility unavailable');
    const selected = child;
    return new Promise((resolve,reject) => {
      const onExit = () => { selected.off('message',onMessage); reject(new Error('utility exited')); };
      const onMessage = (message:unknown) => { selected.off('exit',onExit); resolve(message as PersonalLegacyMemoryMessage); };
      selected.once('message',onMessage); selected.once('exit',onExit);
    });
  }
  async function open() {
    child = fork(legacyBridge,[legacyScript],{stdio:['ignore','inherit','inherit','ipc'],execArgv:['--require',nodeCompatibility]});
    if ((await next()).type !== 'ready') throw new Error('utility not ready');
    const response = next();
    child.send({type:'start',input:{userDataDir:root,ownerId,ownerEpoch:activeOwnerScopeKey(),clientEpoch:1,
      dbPath:ownerDatabasePath(root,ownerId),drizzleDir,betterSqliteModulePath:sqliteModule}});
    const started = await response;
    if (started.type !== 'started') throw new Error(`utility start: ${started.type}`);
  }
  async function close() {
    if (!child) return;
    const current = child, exited = once(current,'exit'), response = next();
    current.send!({type:'close'});
    if ((await response).type !== 'closed') throw new Error('utility close failed');
    await exited; child = undefined;
  }
  const unregisterProcess = registerMemoryGateProcess({alive:() => !!child && child.exitCode === null && child.signalCode === null,close});
  async function send(operation:PersonalLegacyMemoryOperation,expectError = false,onReply?:() => Promise<void>):Promise<unknown> {
    const admission = capturePersonalMemorySession(sessionId);
    return withMemoryCloudGate(botId,async () => {
      if (!child?.send) throw new Error('utility unavailable');
      const release = enterPersonalMemorySession(admission);
      let result:PersonalLegacyMemoryMessage;
      try {
        const response = next();
        child.send({type:'execute',id:++serial,botId,canonicalSessionId:sessionId,...operation});
        result = await response;
      } finally {
        if (operation.op === 'factComplete') process.stdout.write('FACT_REPLIED\n');
        release();
      }
      if (result.type === 'error') { if (expectError) return result; throw new Error(`utility ${result.code}`); }
      if (result.type !== 'result' || expectError) throw new Error('unexpected utility result');
      if (onReply) await onReply();
      return result.result;
    });
  }
  const bind = async () => {
    const result = await send({op:'factBind',previewRevision,route}) as {selectionGeneration:string};
    if (!result.selectionGeneration) throw new Error('missing child selection generation');
    generation = result.selectionGeneration;
  };
  const enqueue = async (turn:string) => {
    const token = await send({op:'factPrepare',selectionGeneration:generation,route,
      source:{origin:'user',sessionId,logicalTurnId:turn,userMessageId:`message-${turn}`,generation:1,userText:'fixture fact'}}) as {token:string;generation:number};
    await send({op:'factFinish',selectionGeneration:generation,...token,outcome:'completed'});
  };
  const claim = async () => {
    const result = await send({op:'factClaim',selectionGeneration:generation,route}) as {jobId:string;revision:number}|null;
    if (!result) throw new Error('pending job not recovered');
    return result;
  };
  const protectedCall = (request:Record<string,unknown>,expectError = false) => send({op:'protectedExecute',request:{
    ownerId,botId,ownerEpoch:activeOwnerScopeKey(),clientEpoch:1,canonicalSessionId:sessionId,...request,
  } as ProtectedMemoryWorkerRequest},expectError);
  const killUtility = async () => {
    if (!child) throw new Error('utility unavailable');
    const exited = once(child,'exit'); child.kill('SIGKILL'); await exited; child = undefined;
  };
  const previewFile = ownerScopedPath(root,ownerId,'bots',botId,'companion-memory-preview.json');
  const writePreview = (revision:string,enabled:boolean) => writeFileSync(previewFile,JSON.stringify({
    schema:1,revision,enabled,selection:{ownerId,botId,sessionId,companionState:true,route},
  }));
  async function protectedScenario() {
    await open();
    let review = await protectedCall({op:'stage'}) as ProtectedMemoryReview;
    for (const conflict of review.conflicts) review = await protectedCall({op:'resolve',id:conflict.id,expectedManifest:review.manifest,
      expectedRevision:review.revision,decision:'import'}) as ProtectedMemoryReview;
    for (const ledger of review.ledgers) review = await protectedCall({op:'reviewLedger',ledgerId:ledger.id,fingerprint:ledger.fingerprint,
      expectedManifest:review.manifest,expectedRevision:review.revision,decision:'include'}) as ProtectedMemoryReview;
    await protectedCall({op:'confirm',manifest:review.manifest});
    writePreview(previewRevision,true);
    const privateBinding = await send({op:'protectedSelectionBind',previewRevision,route}) as {selectionGeneration:string};
    const current = await protectedCall({op:'selectionStatus'}) as {generation:string};
    const selected = await protectedCall({op:'setSelection',expectedGeneration:current.generation,active:true,
      privateSelectionGeneration:privateBinding.selectionGeneration}) as {generation:string};
    const status = await protectedCall({op:'nightlyStatus'}) as {revision:string};
    const nightly = await protectedCall({op:'nightlySet',nightlyIndependent:true,selectionGeneration:'',expectedRevision:status.revision,
      configuration:{model:'fixture',timezone:'UTC',hour:0,minute:0,dailyCalls:2,ageArchiveEnabled:false}}) as {revision:string};
    await close(); await open();
    await send({op:'protectedSelectionRevoke',previewRevision,route,reason:'selection'});
    await killUtility(); await open();
    const stale = await protectedCall({op:'snapshot',selectionGeneration:selected.generation,
      privateSelectionGeneration:privateBinding.selectionGeneration},true) as {code:string};
    if (stale.code !== 'COMPANION_SELECTION_CHANGED') throw new Error(`old protected selection accepted: ${stale.code}`);
    const denied = await send({op:'protectedSelectionBind',previewRevision,route},true) as {code:string};
    if (denied.code !== 'COMPANION_SELECTION_REVOKED') throw new Error(`protected tombstone lost: ${denied.code}`);
    const page = await protectedCall({op:'scanPage',nightlyIndependent:true,nightlyGeneration:nightly.revision,
      selectionGeneration:nightly.revision,maxBytes:32768}) as {records:unknown[]};
    if (!page.records.length) throw new Error('nightly cannot read after preview revoke');
    const jobId = `${new Date().toISOString().slice(0,10)}:fixture`;
    const ticket = await protectedCall({op:'nightlyReserve',nightlyIndependent:true,nightlyGeneration:nightly.revision,
      selectionGeneration:nightly.revision,jobId}) as {generation:string};
    await protectedCall({op:'nightlyClaim',nightlyIndependent:true,nightlyGeneration:nightly.revision,
      selectionGeneration:nightly.revision,ticket});
    await protectedCall({op:'revokeSelection',expectedGeneration:selected.generation});
    await killUtility(); await open();
    const inactive = await protectedCall({op:'selectionStatus'}) as {active:boolean;generation:string};
    if (inactive.active) throw new Error('protected authority revoke did not persist');
    const deniedAgain = await send({op:'protectedSelectionBind',previewRevision,route},true) as {code:string};
    if (deniedAgain.code !== 'COMPANION_SELECTION_REVOKED') throw new Error('old preview rebound after authority revoke');
    writePreview(previewRevision,false);
    await killUtility(); await open();
    await protectedCall({op:'nightlySet',expectedRevision:nightly.revision,configuration:null});
    await killUtility(); await open();
    const oldTicket = await protectedCall({op:'nightlyVerify',nightlyIndependent:true,nightlyGeneration:nightly.revision,
      selectionGeneration:nightly.revision,ticket},true) as {code:string};
    if (oldTicket.code !== 'PERSONAL_MEMORY_FAILED') throw new Error(`unexpected old nightly ticket result: ${oldTicket.code}`);
    const nightlyAfter = await protectedCall({op:'nightlyStatus'}) as {enabled:boolean;revision:string};
    if (nightlyAfter.enabled || nightlyAfter.revision === nightly.revision) throw new Error('nightly revoke did not persist');
    const nextRevision = 'revision-2'; writePreview(nextRevision,true);
    const renewed = await send({op:'protectedSelectionBind',previewRevision:nextRevision,route}) as {selectionGeneration:string};
    if (renewed.selectionGeneration === privateBinding.selectionGeneration) throw new Error('private selection generation reused');
    const latest = await protectedCall({op:'selectionStatus'}) as {generation:string};
    const rebound = await protectedCall({op:'setSelection',expectedGeneration:latest.generation,active:true,
      privateSelectionGeneration:renewed.selectionGeneration}) as {generation:string};
    await protectedCall({op:'snapshot',selectionGeneration:rebound.generation,privateSelectionGeneration:renewed.selectionGeneration});
    await close(); await open();
    await send({op:'protectedSelectionRevoke',previewRevision:nextRevision,route,reason:'route'});
    await killUtility(); await open();
    const oldRoute = await protectedCall({op:'snapshot',selectionGeneration:rebound.generation,
      privateSelectionGeneration:renewed.selectionGeneration},true) as {code:string};
    if (oldRoute.code !== 'COMPANION_SELECTION_CHANGED') throw new Error('old route selection accepted');
    const rerouted = await send({op:'protectedSelectionBind',previewRevision:nextRevision,route}) as {selectionGeneration:string};
    if (rerouted.selectionGeneration === renewed.selectionGeneration) throw new Error('route generation reused');
    const latestAgain = await protectedCall({op:'selectionStatus'}) as {generation:string};
    const rotated = await protectedCall({op:'setSelection',expectedGeneration:latestAgain.generation,active:true,
      privateSelectionGeneration:rerouted.selectionGeneration}) as {generation:string};
    await protectedCall({op:'snapshot',selectionGeneration:rotated.generation,privateSelectionGeneration:rerouted.selectionGeneration});
    process.stdout.write('PROTECTED_TOMBSTONE_AND_NIGHTLY_RECOVERED\n');
    await close();
  }
  try {
    if (mode === 'protected') { await protectedScenario(); return; }
    await open(); await bind(); const initialGeneration = generation; await enqueue('one'); await close();
    await open(); await bind();
    if (generation !== initialGeneration) throw new Error('pending selection did not survive restart');
    const job = await claim();
    process.stdout.write('PENDING_RECOVERED\n');
    if (mode === 'revoke') {
      await send({op:'factComplete',selectionGeneration:generation,...job,route,changes:[{action:'NOOP'}]});
      await enqueue('two'); const revokedJob = await claim();
      const revokedGeneration = generation;
      await close(); await open();
      await send({op:'factRevoke',previewRevision,route,reason:'route'});
      await bind();
      if (generation === revokedGeneration) throw new Error('revoked generation reused');
      const stale = await send({op:'factComplete',selectionGeneration:revokedGeneration,...revokedJob,route,changes:[{action:'NOOP'}]},true) as {code:string};
      if (stale.code !== 'not-ready') throw new Error(`unexpected stale completion error: ${stale.code}`);
      const renewedGeneration = generation;
      await close(); await open(); await bind();
      if (generation !== renewedGeneration) throw new Error('renewed generation did not survive restart');
      const staleAfterRestart = await send({op:'factComplete',selectionGeneration:revokedGeneration,...revokedJob,route,changes:[{action:'NOOP'}]},true) as {code:string};
      if (staleAfterRestart.code !== 'not-ready') throw new Error(`unexpected cold stale completion error: ${staleAfterRestart.code}`);
      await close(); await open();
      await send({op:'factRevoke',previewRevision,route,reason:'selection'});
      if (!child) throw new Error('utility unavailable');
      const exited = once(child,'exit');
      child.kill('SIGKILL'); await exited; child = undefined;
      await open();
      const tombstoned = await send({op:'factBind',previewRevision,route},true) as {code:string};
      if (tombstoned.code !== 'COMPANION_SELECTION_REVOKED') throw new Error(`unexpected tombstone error: ${tombstoned.code}`);
      process.stdout.write('SELECTION_TOMBSTONE_SURVIVED\n');
      process.stdout.write('REVOKED_STALE_REJECTED\n');
      await close(); return;
    }
    const logger = {trace(){},debug(){},info(){},warn(){},error(){},fatal(){},child(){return this;}};
    const handle = {id:'fixture',agentKind:'pi',model:'fixture',abort:async()=>{},close:async()=>{},
      send:async()=>{},events:async function*(){},isTurnRunning:()=>false,setInteractionResolver(){}} as unknown as AgentSessionHandle;
    const session = new Session({id:sessionId,agentKind:'pi',workDir:root,handle,capabilities:{} as never,logger,turnStallMs:0});
    session.registerStatusQuiesce(() => { process.stdout.write('ADMISSION_CLOSED\n'); return sessionFence.quiesce(); });
    session.onStatusChange(status => process.stdout.write(`SESSION_STATUS:${status}\n`));
    const lines = process.stdin;
    lines.setEncoding('utf8');
    let buffer = '';
    lines.on('data',(chunk:string) => {
      buffer += chunk;
      for (;;) {
        const at = buffer.indexOf('\n'); if (at < 0) break;
        const command = buffer.slice(0,at); buffer = buffer.slice(at+1);
        if (command === 'commit') {
          const onReply = mode === 'self' ? async () => {
            process.stdout.write('CLOSE_STARTED\n'); await session.close(); process.stdout.write('SELF_CLOSE_DONE\n');
          } : undefined;
          void send({op:'factComplete',selectionGeneration:generation,...job,route,changes:[{action:'NOOP'}]},false,onReply)
            .then(() => process.stdout.write('COMMIT_FINISHED\n'),() => process.stdout.write('COMMIT_FENCED\n'));
          process.stdout.write('COMMIT_REQUESTED\n');
        } else if (command === 'queue') {
          void send({op:'factInspect',selectionGeneration:generation}).then(
            () => { console.error('queued request was admitted'); process.exit(1); },
            error => {
              if (!(error instanceof Error) || error.message !== 'COMPANION_SESSION_QUIESCING') { console.error(error); process.exit(1); }
              process.stdout.write('QUEUED_REJECTED\n');
            });
          process.stdout.write('QUEUE_CAPTURED\n');
        } else if (command === 'quiesce') {
          const aborting = session.abort();
          const release = beginAppSessionBoundary();
          process.stdout.write('BOUNDARY_STARTED\n');
          void drainMemoryCloudGate().then(async () => {
            if (child) throw new Error('utility was not closed by owner drain');
            clearCurrentDbClient(client); commitVolatileAppSession('cloud','owner-b');
            process.stdout.write('OWNER_SWITCHED\n'); release(); await aborting;
            process.stdout.write('QUIESCE_DONE\n');
          }).catch(error => { console.error(error); process.exit(1); });
        } else if (command === 'inspect') {
          let admitted = true;
          try { capturePersonalMemorySession(sessionId); } catch { admitted = false; }
          process.stdout.write(`INSPECT:${JSON.stringify({admitted,status:session.getStatus(),owner:getActiveAppSession().dataOwnerId})}\n`);
        } else if (command === 'exit') void close().then(() => process.exit(0),error => { console.error(error); process.exit(1); });
      }
    });
    process.stdout.write('FACT_READY\n');
    await once(process.stdin,'end');
  } finally {
    if (child?.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    sessionFence.close();
    unregisterProcess();
    clearCurrentDbClient(client);
  }
}
void main().then(() => process.exit(0),error => { console.error(error); process.exit(1); });
