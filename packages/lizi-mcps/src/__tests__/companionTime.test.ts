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
  it('reports local date, time and weekday across a timezone date boundary', async () => {
    const registry = new XdtHelperToolRegistry(); registerTimeInZoneTool(registry);
    const call = async (timezone: string) => unpack(await registry.call('time_in_zone', {timezone,instant:'2026-01-01T00:30:00Z'}));
    expect(await call('Asia/Shanghai')).toMatchObject({ok:true,date:'2026-01-01',time:'08:30:00',weekday:'Thursday'});
    expect(await call('America/New_York')).toMatchObject({ok:true,date:'2025-12-31',time:'19:30:00',weekday:'Wednesday'});
    expect(await call('-3.5')).toMatchObject({ok:true,date:'2025-12-31',time:'21:00:00',weekday:'Wednesday'});
  });
  it('supports original numeric UTC offsets without treating them as named zones', async () => {
    const registry = new XdtHelperToolRegistry(); registerTimeInZoneTool(registry);
    const call = async (args: object) => unpack(await registry.call('time_in_zone', args));
    expect(await call({timezone:'5.5',instant:'2026-01-01T00:00:00Z'})).toMatchObject({ok:true,timezone:'UTC+05:30',local:'2026-01-01 05:30:00',utc_offset:'GMT+05:30'});
    expect(await call({timezone:'-3.5',local_time:'2026-01-01 12:00',from_timezone:'5.5'})).toMatchObject({ok:true,timezone:'UTC-03:30',local:'2026-01-01 03:00:00',instant_utc:'2026-01-01T06:30:00.000Z'});
    for (const zone of ['24','-24','5.123']) expect((await call({timezone:zone})).ok).toBe(false);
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
      const numeric = await client.callTool({name:'call_tool',arguments:{name:'time_in_zone',args:{timezone:'5.5',instant:'2026-01-01T00:00:00Z'}}});
      expect(unpack(numeric)).toMatchObject({ok:true,timezone:'UTC+05:30',local:'2026-01-01 05:30:00'});
      const wall = await client.callTool({name:'call_tool',arguments:{name:'time_in_zone',args:{local_time:'2026-03-01 14:30',from_timezone:'Asia/Shanghai',timezone:'America/New_York'}}});
      expect(unpack(wall)).toMatchObject({ok:true,local:'2026-03-01 01:30:00'});
      const directory = await client.callTool({name:'call_tool',arguments:{name:'list_time_zones',args:{query:'Shanghai'}}});
      expect(unpack(directory)).toMatchObject({ok:true,zones:['Asia/Shanghai'],entries:[{timezone:'Asia/Shanghai',utc_offset:'GMT+08:00'}]});
      surface='restricted'; expect(unpack(await call()).ok).toBe(false);
      expect(unpack(await client.callTool({name:'call_tool',arguments:{name:'list_time_zones',args:{}}})).ok).toBe(false);
    } finally { await client.close(); await server.close(); }
  });
});

describe('local wall time conversion', () => {
  it('converts a local time, rejecting nonexistent and ambiguous DST times', async () => {
    const registry = new XdtHelperToolRegistry(); registerTimeInZoneTool(registry);
    const call = async (args: object) => unpack(await registry.call('time_in_zone', args));
    expect(await call({local_time:'2026-03-01 14:30',from_timezone:'Asia/Shanghai',timezone:'America/New_York'})).toMatchObject({ok:true,local:'2026-03-01 01:30:00',instant_utc:'2026-03-01T06:30:00.000Z'});
    for (const local_time of ['2026-03-08 02:30','2026-11-01 01:30']) expect((await call({local_time,from_timezone:'America/New_York',timezone:'Asia/Shanghai'})).ok).toBe(false);
    for (const args of [{local_time:'2026-02-30 10:00',from_timezone:'Asia/Shanghai'},{local_time:'2026-01-01 10:00'},{from_timezone:'Asia/Shanghai'},{local_time:'2026-01-01 10:00',from_timezone:'Bad/Zone'},{local_time:'2026-01-01 10:00',from_timezone:'Asia/Shanghai',instant:'2026-01-01T00:00:00Z'}]) expect((await call(args)).ok).toBe(false);
  });
});

describe('timezone directory', () => {
  it('searches IANA names with bounded pagination and rejects invalid input', async () => {
    const registry = new XdtHelperToolRegistry(); registerTimeInZoneTool(registry);
    const call = async (args: object) => unpack(await registry.call('list_time_zones', args));
    const match = await call({query:'shanghai'});
    expect(match).toMatchObject({ok:true,zones:['Asia/Shanghai'],total:1,next_offset:null});
    expect(await call({query:'UTC'})).toMatchObject({ok:true,zones:['UTC']});
    const first = await call({limit:2}); const second = await call({limit:2,offset:2});
    expect(first.zones).toHaveLength(2); expect(second.zones).toHaveLength(2); expect(first.next_offset).toBe(2);
    expect(first.zones.some((zone:string) => second.zones.includes(zone))).toBe(false);
    expect((await call({limit:51})).ok).toBe(false);
    expect((await call({offset:-1})).ok).toBe(false);
  });
});

describe('timezone directory offsets', () => {
  it('shows offsets at a specified instant with DST and rejects invalid instants', async () => {
    const registry = new XdtHelperToolRegistry(); registerTimeInZoneTool(registry);
    const call = async (args: object) => unpack(await registry.call('list_time_zones', args));
    expect(await call({query:'New_York',instant:'2026-01-15T12:00:00Z'})).toMatchObject({ok:true,instant_utc:'2026-01-15T12:00:00.000Z',entries:[{timezone:'America/New_York',utc_offset:'GMT-05:00'}]});
    expect(await call({query:'New_York',instant:'2026-07-15T12:00:00Z'})).toMatchObject({ok:true,entries:[{timezone:'America/New_York',utc_offset:'GMT-04:00'}]});
    expect((await call({instant:'2026-02-30T00:00:00Z'})).ok).toBe(false);
  });
});
