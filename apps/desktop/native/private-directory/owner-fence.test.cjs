'use strict';
const test=require('node:test'); const assert=require('node:assert/strict');
const {makeFence}=require('./owner-fence.cjs');
function deferred(){let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};}
test('fail closed without trusted native binding',()=>{assert.throws(()=>makeFence({current:()=>({owner:'a',epoch:'1'}),openPinned:null}),/UNAVAILABLE/)});
test('a late completion is unknown and revoke prevents later sends',async()=>{
 let current={owner:'a',epoch:'1'},writes=0; const entered=deferred(),finish=deferred();
 const fence=makeFence({current:()=>current,openPinned:()=>({write:async()=>{writes++;entered.resolve();await finish.promise;return 'saved'},close:async()=>{}})});
 const pending=fence.write('x'); await entered.promise; const revoke=fence.revoke(); await assert.rejects(fence.write('y'),/REVOKED/);finish.resolve();await assert.rejects(pending,/OUTCOME_UNKNOWN/);await revoke;assert.equal(writes,1);
});
test('owner or epoch changes reject dispatch',async()=>{let current={owner:'a',epoch:'1'},writes=0;const fence=makeFence({current:()=>current,openPinned:()=>({write:async()=>{writes++},close:async()=>{}})});current={owner:'a',epoch:'2'};await assert.rejects(fence.write('x'),/REVOKED/);assert.equal(writes,0);await fence.revoke()});
