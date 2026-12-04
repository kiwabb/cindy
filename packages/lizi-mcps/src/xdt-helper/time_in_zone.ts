import { z } from 'zod';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { errorPayload, okPayload } from './_payload.js';

/** Requires an explicit offset: a local wall time alone is ambiguous around DST. */
function parseInstant(input: string): Date | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(input);
  if (!m) return undefined;
  const [, y, mo, d, h, mi, s, offset] = m;
  const year = Number(y), month = Number(mo), day = Number(d);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28,31,30,31,30,31,31,30,31,30,31];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > days[month - 1]! || Number(h) > 23 || Number(mi) > 59 || Number(s) > 59) return undefined;
  if (offset !== 'Z' && (Number(offset!.slice(1,3)) > 23 || Number(offset!.slice(4,6)) > 59)) return undefined;
  const time = Date.parse(input);
  return Number.isFinite(time) ? new Date(time) : undefined;
}

/** Numeric hour offsets mirror the original CLI; exact whole minutes only. */
function fixedOffsetMinutes(zone: string): number | undefined {
  if (!/^[+-]?\d{1,2}(?:\.\d{1,6})?$/.test(zone)) return undefined;
  const minutes = Number(zone) * 60;
  if (Math.abs(minutes) >= 24 * 60 || Math.abs(minutes - Math.round(minutes)) > 1e-8) throw new RangeError('Invalid UTC offset');
  return Math.round(minutes);
}

function offsetLabel(minutes: number, prefix: string): string {
  if (minutes === 0) return prefix;
  const sign = minutes < 0 ? '-' : '+';
  const absolute = Math.abs(minutes);
  return `${prefix}${sign}${String(Math.floor(absolute / 60)).padStart(2,'0')}:${String(absolute % 60).padStart(2,'0')}`;
}

/** Resolve local wall time only when a single matching instant exists. */
function resolveWallTime(input: string, zone: string): Date | undefined {
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?$/.test(input)) return undefined;
  const normalized = input.length === 16 ? `${input}:00` : input;
  const year = Number(normalized.slice(0, 4));
  if (year < 1970 || year > 2100) return undefined;
  const nominal = parseInstant(`${normalized.replace(' ', 'T')}Z`);
  if (!nominal) return undefined;
  const offset = fixedOffsetMinutes(zone);
  if (offset !== undefined) return new Date(nominal.getTime() - offset * 60_000);
  const fmt = new Intl.DateTimeFormat('en-GB', {timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
  const localAt = (ms: number) => {
    const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).map(part => [part.type, part.value]));
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
  };
  const offsets = new Set<number>();
  for (let hours = -48; hours <= 48; hours++) {
    const probe = nominal.getTime() + hours * 3_600_000;
    const rendered = parseInstant(`${localAt(probe).replace(' ', 'T')}Z`);
    if (rendered) offsets.add(rendered.getTime() - probe);
  }
  const matches = [...offsets].map(offset => nominal.getTime() - offset).filter(ms => localAt(ms) === normalized);
  return matches.length === 1 ? new Date(matches[0]!) : undefined;
}

/** Local clock and timezone conversion; no network, shell, persistence or model call. */
export function registerTimeInZoneTool(registry: XdtHelperToolRegistry): void {
  registry.register({
    name: 'list_time_zones', category: 'cindy',
    description: '查询本机 IANA 时区目录及其在当前或指定时刻的 UTC 偏移；支持按名称搜索和分页。',
    inputShape: {
      query: z.string().trim().max(100).optional(),
      offset: z.number().int().min(0).max(10000).optional(),
      limit: z.number().int().min(1).max(50).optional(),
      instant: z.string().max(40).optional(),
    },
    handler: async ({query, offset = 0, limit = 20, instant}) => {
      const date = instant === undefined ? new Date() : parseInstant(instant);
      if (!date) return errorPayload('INVALID_INSTANT', '时间须是有效的 RFC 3339 格式，并包含 Z 或明确的 UTC 偏移。');
      const supported = (Intl as typeof Intl & {supportedValuesOf?: (key: string) => string[]}).supportedValuesOf;
      if (typeof supported !== 'function') return errorPayload('TIME_ZONE_DIRECTORY_UNAVAILABLE', '本机运行时不支持时区目录查询。');
      const names = [...new Set([...supported('timeZone'), 'UTC'])].sort();
      const search = (query ?? '').toLowerCase();
      const matches = names.filter(name => name.toLowerCase().includes(search));
      const zones = matches.slice(offset, offset + limit);
      const entries = zones.map(timezone => {
        const parts = new Intl.DateTimeFormat('en-GB', {timeZone:timezone,timeZoneName:'longOffset'}).formatToParts(date);
        return {timezone, utc_offset:parts.find(part => part.type === 'timeZoneName')?.value};
      });
      return okPayload({zones,entries,instant_utc:date.toISOString(),total:matches.length,offset,next_offset:offset + limit < matches.length ? offset + limit : null});
    },
  });
  registry.register({
    name: 'time_in_zone', category: 'cindy',
    description: '读取当前时间或转换时区（IANA 名称或数字小时固定偏移）；可提供带 UTC 偏移的时刻，或提供 local_time 与 from_timezone 转换当地时间。',
    inputShape: {
      timezone: z.string().trim().min(1).max(128).optional(),
      instant: z.string().max(40).optional(),
      local_time: z.string().max(19).optional(),
      from_timezone: z.string().trim().min(1).max(128).optional(),
    },
    handler: async ({timezone, instant, local_time, from_timezone}) => {
      if ((local_time === undefined) !== (from_timezone === undefined) || (instant !== undefined && local_time !== undefined)) return errorPayload('INVALID_ARGS', '当地时间和来源时区需同时提供，且不能与 instant 同时使用。');
      let date: Date | undefined;
      try { date = local_time !== undefined ? resolveWallTime(local_time, from_timezone!) : instant === undefined ? new Date() : parseInstant(instant); }
      catch (error) { if (error instanceof RangeError) return errorPayload('INVALID_TIME_ZONE', '来源时区无效，请使用 IANA 时区名称。'); throw error; }
      if (!date) return errorPayload('INVALID_INSTANT', '时间无效、超出支持范围，或当地时间因夏令时不存在或不唯一。');
      const zone = timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
      try {
        const offset = fixedOffsetMinutes(zone);
        const formatter = new Intl.DateTimeFormat('en-GB', {timeZone:offset === undefined ? zone : 'UTC',year:'numeric',month:'2-digit',day:'2-digit',weekday:'long',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23',timeZoneName:'longOffset'});
        const displayDate = offset === undefined ? date : new Date(date.getTime() + offset * 60_000);
        const parts = Object.fromEntries(formatter.formatToParts(displayDate).map(p => [p.type,p.value]));
        return okPayload({kind:instant === undefined && local_time === undefined ? 'current' : 'provided',timezone:offset === undefined ? formatter.resolvedOptions().timeZone : offsetLabel(offset, 'UTC'),instant_utc:date.toISOString(),unix_seconds:Math.floor(date.getTime()/1000),date:`${parts.year}-${parts.month}-${parts.day}`,time:`${parts.hour}:${parts.minute}:${parts.second}`,weekday:parts.weekday,local:`${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`, utc_offset:offset === undefined ? parts.timeZoneName : offsetLabel(offset, 'GMT')});
      } catch (error) {
        if (error instanceof RangeError) return errorPayload('INVALID_TIME_ZONE', '时区无效，请使用 IANA 时区名称。');
        throw error;
      }
    },
  });
}
