import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { createXdtHelperMcpServer } from '../lizi_xdtHelperMcpServer.js';
import { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { registerMoodNoteTool } from '../xdt-helper/mood_note.js';

const unpack = (r: any) => JSON.parse(r.content[0].text);
describe('mood note', () => {
  it('returns a short original creative suggestion and skips light moods', async () => {
    const registry = new XdtHelperToolRegistry(); registerMoodNoteTool(registry);
    const call = async (args: object) => unpack(await registry.call('mood_note', args));
    const a = await call({mood:'missing',language:'zh',date:'2026-12-01'});
    expect(a).toMatchObject({ok:true,kind:'creative_suggestion',mood:'missing',language:'zh',date:'2026-12-01'});
    expect(a.text.length).toBeGreaterThan(0); expect(a.text.length).toBeLessThan(120);
    expect(await call({mood:'missing',language:'zh',date:'2026-12-01'})).toEqual(a);
    expect(await call({mood:'light'})).toMatchObject({ok:true,kind:'skip'});
    expect(await call({mood:'sad',language:'en',date:'2026-12-01'})).toMatchObject({ok:true,language:'en'});
    for (const args of [{mood:'unknown'},{mood:'sad',date:'2026-02-30'},{mood:'sad',extra:'x'}]) expect((await call(args)).ok).toBe(false);
  });
  it.each(['pi','codex'] as const)('exposes the explicit helper to %s, with restricted surface denied', async agentKind => {
    let surface: 'bot-main'|'restricted' = 'bot-main';
    const server = createXdtHelperMcpServer({resolveSurface:async()=>surface},{agentKind,workingDir:'',sessionId:'fixture-session'});
    const client = new Client({name:'fixture',version:'1'}); const [ct,st]=InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st),client.connect(ct)]);
    try {
      expect(JSON.stringify(unpack(await client.callTool({name:'list_tools',arguments:{query:'心情短句'}})))).toContain('mood_note');
      const call = () => client.callTool({name:'call_tool',arguments:{name:'mood_note',args:{mood:'reflective',date:'2026-12-01'}}});
      expect(unpack(await call())).toMatchObject({ok:true,kind:'creative_suggestion'});
      surface='restricted'; expect(unpack(await call()).ok).toBe(false);
    } finally {await client.close(); await server.close();}
  });
});
