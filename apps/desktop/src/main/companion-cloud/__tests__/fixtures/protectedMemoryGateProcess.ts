import { fork } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { DbClient } from '../../../localDb/client/DbClient.js';
import type { PersonalLegacyMemoryMessage } from '../../../companion-state/personalLegacyMemoryProtocol.js';

async function main() {
  const [userData, ownerId, botId, operation, drizzleDir, workerScriptPath, sqliteModule, legacyScript, legacyBridge, nodeCompatibility] = process.argv.slice(2);
  // Real Desktop modules must load after the per-process userData root is configured.
  const { configureUserDataDir } = await import('../../../userDataPath.js');
  configureUserDataDir(userData);
  const { commitVolatileAppSession, activeOwnerScopeKey } = await import('../../../appSessionState.js');
  commitVolatileAppSession('cloud', ownerId);
  const { setCindyPersonalRuntime } = await import('../../../cindy-make/versionRuntimeIdentity.js');
  setCindyPersonalRuntime(true);
  const { setPersonalSharedSchema155Owner } = await import('../../../cindy-make/personalSharedSchema.js');
  setPersonalSharedSchema155Owner(ownerId);
  const { setPersonalDrizzleDir } = await import('../../../localDb/migrate.js');
  setPersonalDrizzleDir(drizzleDir);
  const { ownerDatabasePath } = await import('../../../localDb/modelDefaultsProfile.js');
  const { setCurrentDbClient, clearCurrentDbClient } = await import('../../../localDb/client/current.js');
  const worker = new Worker(workerScriptPath,{workerData:{userId:ownerId,dbPath:ownerDatabasePath(userData,ownerId),drizzleDir,
    betterSqliteModulePath:sqliteModule,sqliteVecExtPath:path.join(userData,'absent-vector'),
    personalSharedSchema155:true,personalSchemaVersion:155}});
  const pending = new Map<number,{resolve:(value:unknown)=>void;reject:(error:unknown)=>void}>();
  let nextId = 0;
  worker.on('message',message => {
    if (typeof message.id !== 'number') return;
    const task = pending.get(message.id);
    if (!task) return;
    pending.delete(message.id);
    if (message.ok) task.resolve(message.result);
    else task.reject(new Error(message.error?.message ?? 'worker request failed'));
  });
  worker.on('error',error => { for (const task of pending.values()) task.reject(error); pending.clear(); });
  const client = {tx:(name:string,args:unknown) => {
    const id = ++nextId, result = Promise.withResolvers<unknown>();
    pending.set(id,result); worker.postMessage({id,op:'tx',args:{name,args}});
    return result.promise;
  },dispose:async () => { await worker.terminate(); }} as unknown as DbClient;
  setCurrentDbClient(client,ownerId);
  const { withMemoryCloudGate } = await import('../../memoryCloudGate.js');
  const request = {ownerId,botId,ownerEpoch:activeOwnerScopeKey(),clientEpoch:1,canonicalSessionId:`session-${botId}`};
  try {
    if (operation === 'legacy-hold' || operation === 'legacy-read' || operation === 'legacy-fifo') {
      if (operation === 'legacy-read') process.stdout.write('LEGACY_REQUESTED\n');
      await withMemoryCloudGate(botId,async () => {
        const child = fork(legacyBridge,[legacyScript],{stdio:['ignore','inherit','inherit','ipc'],
          execArgv:['--require',nodeCompatibility]});
        const next = async ():Promise<PersonalLegacyMemoryMessage> => {
          const result = await Promise.race([
            once(child,'message').then(([message]) => message as PersonalLegacyMemoryMessage),
            once(child,'exit').then(() => { throw new Error('legacy process exited'); }),
          ]);
          return result;
        };
        try {
          if ((await next()).type !== 'ready') throw new Error('legacy process not ready');
          let response = next();
          child.send({type:'start',input:{userDataDir:userData,ownerId,ownerEpoch:request.ownerEpoch,clientEpoch:1,
            dbPath:ownerDatabasePath(userData,ownerId),drizzleDir,betterSqliteModulePath:sqliteModule}});
          if ((await response).type !== 'started') throw new Error('legacy process failed to start');
          response = next();
          child.send(operation === 'legacy-hold'
            ? {type:'execute',id:1,botId,canonicalSessionId:request.canonicalSessionId,op:'write',
                args:[{type:'user',name:'preference',title:'Preference',description:'A preference',body:'legacy-write',mode:'append'}]}
            : {type:'execute',id:1,botId,canonicalSessionId:request.canonicalSessionId,op:'read',
                args:[operation === 'legacy-fifo' ? 'user_block.md' : 'user_preference.md']});
          if (operation === 'legacy-fifo') {
            process.stdin.once('data',() => child.kill('SIGKILL'));
            process.stdout.write('FIFO_READ_STARTED\n');
            try { await response; throw new Error('FIFO operation unexpectedly completed'); }
            catch (error) {
              if (!(error instanceof Error) || error.message !== 'legacy process exited') throw error;
              process.stdout.write('FIFO_CHILD_KILLED\n');
              return;
            }
          }
          const result = await response;
          if (operation === 'legacy-read' && result.type === 'error' && result.code === 'COMPANION_PROTECTED_LEGACY_PATH_BLOCKED')
            process.stdout.write('LEGACY_BLOCKED\n');
          else if (result.type === 'result') {
            process.stdout.write(operation === 'legacy-hold' ? 'HOLDING\n' : 'LEGACY_READ\n');
            if (operation === 'legacy-hold') {
              const wait = Promise.withResolvers<void>();
              process.stdin.once('data',wait.resolve);
              await wait.promise;
            }
          } else throw new Error(`legacy operation failed: ${result.type === 'error' ? result.code : result.type}`);
          const exited = once(child,'exit');
          response = next(); child.send({type:'close'});
          if ((await response).type !== 'closed') throw new Error('legacy process failed to close');
          await exited;
        } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
      });
      if (operation === 'legacy-hold') process.stdout.write('LEGACY_DONE\n');
    } else if (operation === 'gate-probe') {
      await withMemoryCloudGate(botId,async () => { process.stdout.write('GATE_ENTERED\n'); });
    } else if (['stage','stage-hold','stage-kill','marker-status','status'].includes(operation)) {
      process.stdout.write('STAGE_REQUESTED\n');
      try {
        await withMemoryCloudGate(botId,async () => {
          const child = fork(legacyBridge,[legacyScript],{stdio:['ignore','inherit','inherit','ipc'],
            execArgv:['--require',nodeCompatibility]});
          const next = async ():Promise<PersonalLegacyMemoryMessage> => Promise.race([
            once(child,'message').then(([message]) => message as PersonalLegacyMemoryMessage),
            once(child,'exit').then(() => { throw new Error('legacy process exited'); }),
          ]);
          try {
            if ((await next()).type !== 'ready') throw new Error('utility not ready');
            let response = next();
            child.send({type:'start',input:{userDataDir:userData,ownerId,ownerEpoch:request.ownerEpoch,clientEpoch:1,
              dbPath:ownerDatabasePath(userData,ownerId),drizzleDir,betterSqliteModulePath:sqliteModule}});
            const started = await response;
            if (started.type === 'error') { process.stdout.write('UTILITY_UNAVAILABLE\n'); return; }
            if (started.type !== 'started') throw new Error('utility start invalid');
            response = next();
            child.send({type:'execute',id:1,botId,canonicalSessionId:request.canonicalSessionId,op:'protectedExecute',
              request:{...request,op:operation === 'marker-status' ? 'markerStatus' : operation === 'status' ? 'status' : 'stage'}});
            const result = await response;
            if (result.type === 'error') { process.stdout.write(`UTILITY_ERROR:${result.code}\n`); return; }
            if (result.type !== 'result') throw new Error('utility result invalid');
            if (operation === 'marker-status') process.stdout.write(`MARKED:${JSON.stringify(result.result)}\n`);
            else if (operation === 'status') process.stdout.write(`STATUS:${JSON.stringify(result.result)}\n`);
            else process.stdout.write('STAGED\n');
            if (operation === 'stage-hold') {
              const wait = Promise.withResolvers<void>(); process.stdin.once('data',wait.resolve); await wait.promise;
            }
            if (operation === 'stage-kill') {
              const exited = once(child,'exit');
              const wait = Promise.withResolvers<void>(); process.stdin.once('data',wait.resolve); await wait.promise;
              child.kill('SIGKILL'); await exited;
              process.stdout.write('STAGE_UTILITY_KILLED\n');
              return;
            }
            const exited = once(child,'exit');
            response = next(); child.send({type:'close'});
            if ((await response).type !== 'closed') throw new Error('utility close invalid');
            await exited;
          } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
        });
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes('COMPANION_MEMORY_LOCK_UNAVAILABLE')) throw error;
        process.stdout.write('LOCK_BLOCKED\n');
      }
    }
  } finally {
    clearCurrentDbClient(client);
    await client.dispose();
  }
}
void main().then(() => process.exit(0),error => { console.error(error); process.exit(1); });
