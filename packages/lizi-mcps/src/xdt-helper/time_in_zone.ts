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

/** Local clock and timezone conversion; no network, shell, persistence or model call. */
export function registerTimeInZoneTool(registry: XdtHelperToolRegistry): void {
  registry.register({
    name: 'time_in_zone', category: 'cindy',
    description: '读取当前时间，或将带明确 UTC 偏移的时间转换到指定 IANA 时区。未指定时区使用本机时区。',
    inputShape: {
      timezone: z.string().trim().min(1).max(128).optional(),
      instant: z.string().max(40).optional(),
    },
    handler: async ({timezone, instant}) => {
      const date = instant === undefined ? new Date() : parseInstant(instant);
      if (!date) return errorPayload('INVALID_INSTANT', '时间须是有效的 RFC 3339 格式，并包含 Z 或明确的 UTC 偏移。');
      const zone = timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
      try {
        const formatter = new Intl.DateTimeFormat('en-GB', {timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23',timeZoneName:'longOffset'});
        const parts = Object.fromEntries(formatter.formatToParts(date).map(p => [p.type,p.value]));
        return okPayload({kind:instant === undefined ? 'current' : 'provided',timezone:formatter.resolvedOptions().timeZone,instant_utc:date.toISOString(),unix_seconds:Math.floor(date.getTime()/1000),local:`${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`,utc_offset:parts.timeZoneName});
      } catch (error) {
        if (error instanceof RangeError) return errorPayload('INVALID_TIME_ZONE', '时区无效，请使用 IANA 时区名称。');
        throw error;
      }
    },
  });
}
