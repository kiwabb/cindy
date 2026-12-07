// Unit: only explicit local settings cross IPC; revocation does not require a model.
import { expect, it, vi } from 'vitest';
import { registerNightlyMemoryIpc } from '../nightlyMemoryIpc.js';
import { createNightlyMemorySettings } from '../nightlyMemorySettings.js';

it('rejects caller-supplied routing and allows a model-independent revoke', async () => {
  const handlers = new Map<string, (event: never, raw: unknown) => Promise<unknown>>();
  const status = { enabled: false, revision: 'next', configuration: null, models: [], available: false };
  const service = { get: vi.fn(async () => status), set: vi.fn(async () => status) };
  const dispose = registerNightlyMemoryIpc({
    ipc: { handle: (channel, handler) => { handlers.set(channel, handler as never); }, removeHandler: channel => { handlers.delete(channel); } },
    assertTrusted() {}, captureOwner: () => ({ assertCurrent() {} }), getService: () => service,
  });
  const call = (name: string, body: unknown) => handlers.get(`local-db:bots:nightly-memory:${name}`)!(null as never, body);
  const config = { model: 'selected', timezone: 'UTC', hour: 3, minute: 0, dailyCalls: 1, ageArchiveEnabled: false };
  await expect(call('set', { botId: 'bot', expectedRevision: 'old', configuration: { ...config, providerId: 'other' } })).rejects.toThrow();
  await expect(call('set', { botId: 'bot', expectedRevision: 'old', configuration: { ...config, timezone: 'not/a/timezone' } })).rejects.toThrow();
  expect(service.set).not.toHaveBeenCalled();
  expect(await call('set', { botId: 'bot', expectedRevision: 'old', configuration: null })).toEqual(status);
  expect(service.set).toHaveBeenCalledWith('bot', 'old', null);
  dispose();
});

it('enables nightly memory without activating the independent personal preview selection', async () => {
  const config = { model: 'selected', timezone: 'UTC', hour: 3, minute: 0, dailyCalls: 1, ageArchiveEnabled: false };
  const worker = {
    bind: vi.fn(),
    setSelection: vi.fn(),
    nightlySet: vi.fn(async () => ({ enabled: true, revision: 'new', configuration: config })),
  };
  const settings = createNightlyMemorySettings(worker as never, async () => [{ id: 'selected', label: 'Selected' }], () => true);
  expect(await settings.set('bot', 'previous', config)).toMatchObject({ enabled: true, revision: 'new', configuration: config });
  expect(worker.bind).not.toHaveBeenCalled();
  expect(worker.setSelection).not.toHaveBeenCalled();
  expect(worker.nightlySet).toHaveBeenCalledWith('bot', 'previous', 'previous', config, undefined, true);
});
