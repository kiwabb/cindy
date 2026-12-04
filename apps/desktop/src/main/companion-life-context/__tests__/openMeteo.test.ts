import { expect, it, vi } from 'vitest';
import { fetchOpenMeteoForecast, OPEN_METEO_FORECAST_SOURCE } from '../openMeteo.js';
import { selectCompanionLifeContext } from '../sceneInput.js';

const start = Date.parse('2026-12-31T15:00:00Z');
const hour = 3_600_000;
const now = start + hour / 2;
const city = { id: 'cn-shanghai', timezone: 'Asia/Shanghai', latitude: 31.23, longitude: 121.47 };
const approvedSources = [OPEN_METEO_FORECAST_SOURCE];
const enabled = { enabled: true, use: 'personal-non-commercial-evaluation' } as const;
const payload = {
  latitude: 31.25, longitude: 121.5, timezone: city.timezone,
  hourly_units: { time: 'unixtime', temperature_2m: '°C', weather_code: 'wmo code' },
  hourly: { time: [start / 1000, (start + hour) / 1000], temperature_2m: [12.4, 11.2], weather_code: [2, 61] },
};
const result = (value: unknown = payload) => Response.json(value);
const request = (fetch: typeof globalThis.fetch, override?: Partial<Parameters<typeof fetchOpenMeteoForecast>[0]>) =>
  fetchOpenMeteoForecast({ config: enabled, city, approvedSources, fetch, now: () => now, ...override });

/**
 * 测试价值
 * - 生产入口与可观察结果：fetchOpenMeteoForecast emits approved scene records or omits weather.
 * - Bug／规则依据：H19 requires explicit source authorization and forecast/observation separation.
 * - 现有覆盖缺口：the scene selector never checks a provider wire response.
 * - 最小失败输入：public endpoint configured without explicit approval must not make a request.
 * - tier：unit with HTTP transport fixture, no service or model.
 * - 实测耗时：Node 24 单文件 Vitest 0.46 秒。
 */
it('requires an explicit evaluation route, source approval and valid role city before fetching', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(result());
  for (const override of [
    { config: undefined }, { config: { ...enabled, enabled: false } },
    { config: { enabled: true, use: 'commercial' } }, { approvedSources: [] },
    { city: { ...city, timezone: '+08:00' } }, { city: { ...city, userLocation: 'unexpected' } },
  ]) expect(await request(fetch, override)).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});

it('requests only role coordinates and produces hourly forecast with UTC timestamps and local dates', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(result());
  const records = await request(fetch);
  const [url, options] = fetch.mock.calls[0];
  expect(new URL(String(url)).origin).toBe('https://api.open-meteo.com');
  expect(Object.fromEntries(new URL(String(url)).searchParams)).toEqual({
    latitude: '31.23', longitude: '121.47', timezone: city.timezone,
    hourly: 'temperature_2m,weather_code', forecast_hours: '6', timeformat: 'unixtime', cell_selection: 'nearest',
  });
  expect(options).toMatchObject({ redirect: 'error', credentials: 'omit' });
  expect(records).toMatchObject([
    { kind: 'weather-forecast', localDate: '2026-12-31', startsAt: start,
      endsAt: start + hour, source: { id: 'open-meteo', sampledAt: now, validUntil: start + hour } },
    { kind: 'weather-forecast', localDate: '2027-01-01' },
  ]);
  expect(selectCompanionLifeContext({ city: { id: city.id, timezone: city.timezone }, capturedAt: now, approvedSources, records })?.weather)
    .toEqual(records?.[0]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  ['expired hour', { ...payload, hourly: { ...payload.hourly, time: [(start - 2 * hour) / 1000, (start - hour) / 1000] } }],
  ['unrelated city grid', { ...payload, latitude: 39.9 }],
  ['unexpected timezone', { ...payload, timezone: 'Asia/Tokyo' }],
  ['unsupported units', { ...payload, hourly_units: { ...payload.hourly_units, time: 'iso8601' } }],
  ['bad array alignment', { ...payload, hourly: { ...payload.hourly, weather_code: [2] } }],
])('omits weather for %s', async (_name, value) => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(result(value));
  expect(await request(fetch)).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('fails without retry or fallback for rejected, oversized, aborted and failed transport', async () => {
  for (const reply of [() => new Response(null, { status: 429 }), () => new Response(' '.repeat(16 * 1024 + 1)),
    () => { throw Error('fixture transport failure'); }]) {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => reply());
    expect(await request(fetch)).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  }
  const fetch = vi.fn<typeof globalThis.fetch>();
  expect(await request(fetch, { signal: AbortSignal.abort() })).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});
