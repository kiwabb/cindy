import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { createXdtHelperMcpServer } from '../lizi_xdtHelperMcpServer.js';
import { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { registerRandomChoiceTool } from '../xdt-helper/random_choice.js';

const unpack = (value: any) => JSON.parse(value.content[0].text);
describe('random choice', () => {
  it('returns a bounded integer and selects without replacement', async () => {
    const registry = new XdtHelperToolRegistry(); registerRandomChoiceTool(registry);
    const int = unpack(await registry.call('random_choice', { kind: 'integer', min: -2, max: 2 }));
    expect(int.ok).toBe(true); expect(int.value).toBeGreaterThanOrEqual(-2); expect(int.value).toBeLessThanOrEqual(2);
    expect(unpack(await registry.call('random_choice', { kind:'items', items:['甲'] }))).toMatchObject({ok:true,items:['甲']});
    expect(unpack(await registry.call('random_choice', { kind:'items', items:['甲'], count:5 }))).toMatchObject({ok:true,items:['甲']});
    expect(unpack(await registry.call('random_choice', { kind:'items', items:['甲'], count:0 }))).toMatchObject({ok:true,items:[]});
    const selected = unpack(await registry.call('random_choice', { kind: 'items', items: ['甲','乙','丙'], count: 3 }));
    expect(selected.ok).toBe(true); expect(new Set(selected.items)).toEqual(new Set(['甲','乙','丙']));
    const fractional = unpack(await registry.call('random_choice', { kind:'float', min:-1.25, max:2.75 }));
    expect(fractional.ok).toBe(true); expect(fractional.value).toBeGreaterThanOrEqual(-1.25); expect(fractional.value).toBeLessThanOrEqual(2.75);
    const uuid = unpack(await registry.call('random_choice', { kind:'uuid' }));
    expect(uuid.ok).toBe(true); expect(uuid.value).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(unpack(await registry.call('random_choice', { kind:'float',min:3,max:3 }))).toMatchObject({ok:true,value:3});
    const reversed=unpack(await registry.call('random_choice', { kind:'float',min:3,max:-2 }));
    expect(reversed.ok).toBe(true); expect(reversed.value).toBeGreaterThanOrEqual(-2); expect(reversed.value).toBeLessThanOrEqual(3);
    expect(unpack(await registry.call('random_choice', { kind:'uuid',min:1 })).ok).toBe(false);
    expect(unpack(await registry.call('random_choice', { kind:'integer',min:0.5,max:1 })).ok).toBe(false);
    for (const args of [{kind:'integer',min:3,max:2},{kind:'integer',min:0,max:9999999999999},{kind:'items',items:[],count:1},{kind:'integer',min:1,max:2,extra:true}])
      expect(unpack(await registry.call('random_choice', args)).ok).toBe(false);
  });
  it.each(['pi','codex'] as const)('exposes the same registry call for %s and blocks restricted surface', async (agentKind) => {
    let surface: 'bot-main'|'restricted' = 'bot-main';
    const server = createXdtHelperMcpServer({ resolveSurface: async () => surface }, { agentKind, workingDir: '', sessionId:'fixture-session' });
    const client = new Client({ name:'fixture', version:'1' }); const [ct,st]=InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st),client.connect(ct)]);
    try {
      const discovery = unpack(await client.callTool({ name:'list_tools', arguments:{query:'随机'} }));
      expect(JSON.stringify(discovery)).toContain('random_choice');
      const call = () => client.callTool({ name:'call_tool', arguments:{ name:'random_choice', args:{kind:'integer',min:1,max:1} } });
      expect(unpack(await call())).toMatchObject({ok:true,value:1});
      surface='restricted';expect(unpack(await call()).ok).toBe(false);
    } finally { await client.close(); await server.close(); }
  });
});
