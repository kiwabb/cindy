import { z } from 'zod';
import type { ApprovedLifeSource, CompanionLifeContextSnapshot } from './sceneInput.js';

const HOUR_MS = 3_600_000;
const HOURS = 6;
const MAX_RESPONSE_BYTES = 16 * 1024;
const ENDPOINT = 'https://api.open-meteo.com/v1/forecast';
const USE = 'personal-non-commercial-evaluation';

export const OPEN_METEO_FORECAST_SOURCE = Object.freeze({
  id: 'open-meteo',
  version: 'forecast-hourly-v1',
  kinds: Object.freeze(['weather-forecast'] as const),
}) satisfies ApprovedLifeSource;

type ForecastRecord = NonNullable<CompanionLifeContextSnapshot['weather']> & { readonly kind: 'weather-forecast' };

const latitude = z.number().min(-90).max(90);
const longitude = z.number().min(-180).max(180);
const citySchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/),
  timezone: z.string().max(80).regex(/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/),
  latitude,
  longitude,
});
const responseSchema = z.object({
  latitude, longitude, timezone: z.string(),
  hourly_units: z.object({ time: z.literal('unixtime'), temperature_2m: z.literal('°C'), weather_code: z.literal('wmo code') }),
  hourly: z.object({
    time: z.array(z.number().int()).min(1).max(HOURS),
    temperature_2m: z.array(z.number().nullable()).max(HOURS),
    weather_code: z.array(z.number().int().nullable()).max(HOURS),
  }),
});

async function readSmallJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        return;
      }
      chunks.push(part.value);
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } finally {
    reader.releaseLock();
  }
}

function localDateAt(formatter: Intl.DateTimeFormat, at: number): string {
  const date = Object.fromEntries(formatter.formatToParts(at).map(({ type, value }) => [type, value]));
  return `${date.year}-${date.month}-${date.day}`;
}

/** One request to the free endpoint for explicitly approved personal evaluation.
 * Coordinates must be supplied by the host from a public role city, not location services.
 * Open-Meteo's current conditions are also model-derived. This port emits only forecasts. */
export async function fetchOpenMeteoForecast(input: {
  readonly config?: { readonly enabled: boolean; readonly use: string };
  readonly city: unknown;
  readonly approvedSources?: readonly ApprovedLifeSource[];
  readonly fetch: typeof globalThis.fetch;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
}): Promise<readonly ForecastRecord[] | undefined> {
  const approved = OPEN_METEO_FORECAST_SOURCE;
  if (input.config?.enabled !== true || input.config.use !== USE || input.signal?.aborted
    || !input.approvedSources?.some(source => source.id === approved.id && source.version === approved.version
      && source.kinds.includes('weather-forecast'))) return;
  const parsedCity = citySchema.safeParse(input.city);
  if (!parsedCity.success) return;
  const city = parsedCity.data;
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      calendar: 'iso8601', timeZone: city.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    });
    const url = new URL(ENDPOINT);
    url.search = new URLSearchParams({
      latitude: String(city.latitude), longitude: String(city.longitude), timezone: city.timezone,
      hourly: 'temperature_2m,weather_code', forecast_hours: String(HOURS),
      timeformat: 'unixtime', cell_selection: 'nearest',
    }).toString();
    const timeout = AbortSignal.timeout(5000);
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
    const response = await input.fetch(url, {
      signal, redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      await response.body?.cancel();
      return;
    }
    const parsed = responseSchema.safeParse(await readSmallJson(response));
    if (signal.aborted || !parsed.success) return;
    const weather = parsed.data;
    // Forecast coordinates are the grid center. Accept nearby grid displacement,
    // including wraparound at the date line, and reject an unrelated location.
    const longitudeDelta = Math.abs(weather.longitude - city.longitude);
    if (weather.timezone !== city.timezone || Math.abs(weather.latitude - city.latitude) > 0.5
      || Math.min(longitudeDelta, 360 - longitudeDelta) > 0.5) return;

    const { time, temperature_2m: temperatures, weather_code: codes } = weather.hourly;
    if (temperatures.length !== time.length || codes.length !== time.length
      || time.some((value, index) => index > 0 && value - time[index - 1] !== HOUR_MS / 1000)) return;
    const sampledAt = (input.now ?? Date.now)();
    if (!Number.isSafeInteger(sampledAt)) return;
    const records: ForecastRecord[] = [];
    for (const [index, seconds] of time.entries()) {
      const startsAt = seconds * 1000;
      const endsAt = startsAt + HOUR_MS;
      const temperature = temperatures[index];
      const code = codes[index];
      if (!Number.isSafeInteger(startsAt) || endsAt <= sampledAt || startsAt >= sampledAt + HOURS * HOUR_MS
        || temperature == null || code == null || temperature < -100 || temperature > 70 || code < 0 || code > 99) continue;
      records.push(Object.freeze({
        kind: 'weather-forecast', id: `open-meteo-${seconds}`, cityId: city.id,
        timezone: city.timezone, localDate: localDateAt(formatter, startsAt), startsAt, endsAt,
        summary: `Open-Meteo 小时预报（模型）：${temperature} °C，WMO 天气代码 ${code}`,
        source: Object.freeze({ id: approved.id, version: approved.version, sampledAt,
          validUntil: Math.min(endsAt, sampledAt + HOURS * HOUR_MS) }),
      }));
    }
    return records.length ? Object.freeze(records) : undefined;
  } catch {
    return;
  }
}
