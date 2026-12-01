import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { createXdtHelperMcpServer } from '../lizi_xdtHelperMcpServer.js';
import { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { registerTimeInZoneTool } from '../xdt-helper/time_in_zone.js';

const unpack = (value: any) => JSON.parse(value.content[0].text);
describe('companion time', () => {
  it('converts explicit instants across dates and daylight saving, and rejects ambiguous or invalid input', async () => {
    const registry = new XdtHelperToolRegistry(); registerTimeInZoneTool(registry);
    const call = async (timezone: string, instant: string) => unpack(await registry.call('time_in_zone', { timezone, instant }));
    expect(await call('Asia/Shanghai', '2026-01-01T23:30:00Z')).toMatchObject({ok:true, local:'2026-01-02 07:30:00', utc_offset:'GMT+08:00', unix_seconds:1767310200});
    expect(await call('America/New_York','2026-01-15T12:00:00Z')).toMatchObject({ok:true,utc_offset:'GMT-05:00'});
    expect(await call('America/New_York','2026-07-15T12:00:00Z')).toMatchObject({ok:true,utc_offset:'GMT-04:00'});
    for (const [zone, instant] of [['Not/AZone','2026-01-01T00:00:00Z'],['Asia/Shanghai','2026-02-30T00:00:00Z'],['Asia/Shanghai','2026-01-01T12:00:00']]) expect((await call(zone,instant)).ok).toBe(false);
    expect(unpack(await registry.call('time_in_zone',{extra:true})).ok).toBe(false);
    const before = Math.floor(Date.now()/1000); const now = unpack(await registry.call('time_in_zone',{}));
    expect(now).toMatchObject({ok:true,kind:'current'}); expect(now.unix_seconds).toBeGreaterThanOrEqual(before); expect(now.unix_seconds).toBeLessThanOrEqual(Math.floor(Date.now()/1000));
  });
  it.each(['pi','codex'] as const)('exposes discovery and call on %s, restricted surface rejects it', async (agentKind) => {
    let surface: 'bot-main'|'restricted' = 'bot-main';
    const server = createXdtHelperMcpServer({resolveSurface:async()=>surface},{agentKind,workingDir:'',sessionId:'fixture-session'});
    const client = new Client({name:'fixture',version:'1'}); const [ct,st]=InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st),client.connect(ct)]);
    try {
      expect(JSON.stringify(unpack(await client.callTool({name:'list_tools',arguments:{query:'时区'}})))).toContain('time_in_zone');
      const call=()=>client.callTool({name:'call_tool',arguments:{name:'time_in_zone',args:{timezone:'Asia/Shanghai',instant:'2026-01-01T23:30:00Z'}}});
      expect(unpack(await call())).toMatchObject({ok:true,local:'2026-01-02 07:30:00'});
      surface='restricted'; expect(unpack(await call()).ok).toBe(false);
    } finally { await client.close(); await server.close(); }
  });
});
