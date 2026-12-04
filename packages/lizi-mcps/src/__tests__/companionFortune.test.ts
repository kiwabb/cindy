import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { createXdtHelperMcpServer } from '../lizi_xdtHelperMcpServer.js';
import { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { registerDailyFortuneTool } from '../xdt-helper/daily_fortune.js';
const unpack = (r:any) => JSON.parse(r.content[0].text);
describe('daily fortune', () => {
  it('returns stable labelled entertainment for explicit cultural style and rejects invalid input', async () => {
    const registry = new XdtHelperToolRegistry(); registerDailyFortuneTool(registry);
    const call = async (args:object) => unpack(await registry.call('daily_fortune',args));
    for (const culture of ['cn','en','jp','in']) {
      const sign=({cn:'兔',en:'aries',jp:'牡羊座',in:'mesha'} as Record<string,string>)[culture];
      const args={culture,date:'2026-12-01',sign};
      const result=await call(args);
      expect(result).toMatchObject({ok:true,kind:'entertainment',culture,date:'2026-12-01',sign});
      expect(result.text.length).toBeGreaterThan(0);
      expect(await call(args)).toEqual(result);
    }
    expect(await call({date:'2026-12-01'})).toMatchObject({ok:true,culture:'cn',sign:null});
    for (const args of [{culture:'xx'},{date:'2026-02-30'},{extra:true}]) expect((await call(args)).ok).toBe(false);
  });
  it.each(['pi','codex'] as const)('routes on-demand requests for %s and denies restricted surface', async agentKind => {
    let surface:'bot-main'|'restricted'='bot-main';
    const server=createXdtHelperMcpServer({resolveSurface:async()=>surface},{agentKind,workingDir:'',sessionId:'fixture-session'});
    const client=new Client({name:'fixture',version:'1'});const [ct,st]=InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st),client.connect(ct)]);
    try {
      expect(JSON.stringify(unpack(await client.callTool({name:'list_tools',arguments:{query:'运势'}})))).toContain('daily_fortune');
      const call=()=>client.callTool({name:'call_tool',arguments:{name:'daily_fortune',args:{culture:'cn',date:'2026-12-01'}}});
      expect(unpack(await call())).toMatchObject({ok:true,kind:'entertainment'});
      surface='restricted';expect(unpack(await call()).ok).toBe(false);
    } finally {await client.close();await server.close();}
  });
});

describe('culture-specific fortune details', () => {
  it('validates explicit signs and returns bounded playful culture-specific details', async () => {
    const registry=new XdtHelperToolRegistry();registerDailyFortuneTool(registry);
    const call=async (args:object)=>unpack(await registry.call('daily_fortune',args));
    expect(await call({culture:'cn',sign:'兔',date:'2026-12-01'})).toMatchObject({ok:true,kind:'entertainment',sign:'兔',suggested_activity:expect.any(String),suggested_pause:expect.any(String)});
    const jp=await call({culture:'jp',sign:'牡羊座',date:'2026-12-01'});
    expect(jp).toMatchObject({ok:true,sign:'牡羊座',lucky_item:expect.any(String)});
    expect(jp.rank).toBeGreaterThanOrEqual(1);expect(jp.rank).toBeLessThanOrEqual(12);
    expect(await call({culture:'en',sign:'ARIES',date:'2026-12-01'})).toMatchObject({ok:true,sign:'aries'});
    expect(await call({culture:'in',sign:'mesha',date:'2026-12-01'})).toMatchObject({ok:true,sign:'mesha'});
    expect((await call({culture:'cn',sign:'aries'})).ok).toBe(false);
    expect((await call({culture:'jp',sign:'test-sign'})).ok).toBe(false);
    expect(await call({culture:'jp',date:'2026-12-01'})).toMatchObject({ok:true,sign:null,rank:null});
  });
});
