'use strict';
// Isolated Node host and synthetic owner; no application IPC or production authorization.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),cp=require('node:child_process'),readline=require('node:readline');
const bridge=require('./build/Release/pinned_bridge.node');
(async()=>{const base=fs.mkdtempSync(path.join(os.tmpdir(),'cindy-handoff-')),root=path.join(base,'root'),moved=path.join(base,'moved'),other=path.join(base,'other'); let child,handle,tracked;
try {fs.mkdirSync(root);fs.mkdirSync(other);handle=bridge.pin(root);fs.renameSync(root,moved);fs.symlinkSync(other,root,'junction');
 child=cp.spawn(process.argv[2],['worker'],{stdio:['pipe','pipe','inherit']});tracked=bridge.track(child.pid);assert.throws(()=>bridge.duplicate({},tracked));assert.throws(()=>bridge.duplicate(tracked,handle));const it=readline.createInterface({input:child.stdout})[Symbol.asyncIterator]();const send=x=>child.stdin.write(x+'\n');const read=async()=>{const x=await it.next();if(x.done)throw Error('CHILD_CLOSED');return x.value.replace(/^\ufeff/,'')};
 send(String(bridge.duplicate(handle,tracked)));send('BIND fixture-owner 1');assert.equal(await read(),'READY');
 send('WRITE other-owner 1');assert.equal(await read(),'DENIED');send('WRITE fixture-owner 2');assert.equal(await read(),'DENIED');
 send('WRITE fixture-owner 1');assert.equal(await read(),'SAVED');send('REVOKE fixture-owner 1');assert.equal(await read(),'REVOKED');send('WRITE fixture-owner 1');assert.equal(await read(),'DENIED');
 assert.equal(fs.existsSync(path.join(moved,'bound.txt')),true);assert.equal(fs.existsSync(path.join(other,'bound.txt')),false);send('CLOSE');const code=await new Promise(r=>child.on('exit',r));assert.equal(code,0);assert.throws(()=>bridge.duplicate(handle,tracked));bridge.close(tracked);tracked=null;bridge.close(handle);handle=null;console.log('node_owned_handle=true child_duplicate=true wrong_owner_epoch_denied=true revoked_write_denied=true path_swap_pinned=true');
}finally{if(child&&!child.killed&&child.exitCode===null)child.kill();if(tracked)bridge.close(tracked);if(handle)bridge.close(handle);fs.rmSync(base,{recursive:true,force:true});}})().catch(e=>{console.error(e);process.exitCode=1});
