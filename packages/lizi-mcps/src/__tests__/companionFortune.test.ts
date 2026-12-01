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
      const args={culture,date:'2026-12-01',sign:'test-sign'};
      const result=await call(args);
      expect(result).toMatchObject({ok:true,kind:'entertainment',culture,date:'2026-12-01',sign:'test-sign'});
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
