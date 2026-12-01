import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { createXdtHelperMcpServer } from '../lizi_xdtHelperMcpServer.js';
import { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { registerSceneMusicTool } from '../xdt-helper/scene_music.js';
const unpack = (r:any) => JSON.parse(r.content[0].text);
describe('scene music',()=>{
  it('returns a deterministic scene suggestion without claiming actual playback',async()=>{
    const registry=new XdtHelperToolRegistry();registerSceneMusicTool(registry);
    const call=async (args:object)=>unpack(await registry.call('scene_music',args));
    for (const mood of ['calm','reflective','bright']) {
      const args={mood,date:'2026-12-01'};
      const result=await call(args);
      expect(result).toMatchObject({ok:true,kind:'scene_suggestion',mood,date:'2026-12-01',playback:'not_checked'});
      expect(result.title.length).toBeGreaterThan(0);expect(result.artist.length).toBeGreaterThan(0);
      expect(await call(args)).toEqual(result);
    }
    for(const args of [{mood:'invalid'},{date:'2026-02-30'},{extra:true}])expect((await call(args)).ok).toBe(false);
  });
  it.each(['pi','codex'] as const)('exposes helper on %s and blocks restricted surface',async agentKind=>{
    let surface:'bot-main'|'restricted'='bot-main';
    const server=createXdtHelperMcpServer({resolveSurface:async()=>surface},{agentKind,workingDir:'',sessionId:'fixture-session'});
    const client=new Client({name:'fixture',version:'1'});const [ct,st]=InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st),client.connect(ct)]);
    try {
      expect(JSON.stringify(unpack(await client.callTool({name:'list_tools',arguments:{query:'场景音乐'}})))).toContain('scene_music');
      const call=()=>client.callTool({name:'call_tool',arguments:{name:'scene_music',args:{mood:'calm',date:'2026-12-01'}}});
      expect(unpack(await call())).toMatchObject({ok:true,kind:'scene_suggestion',playback:'not_checked'});
      surface='restricted';expect(unpack(await call()).ok).toBe(false);
    } finally {await client.close();await server.close();}
  });
});
