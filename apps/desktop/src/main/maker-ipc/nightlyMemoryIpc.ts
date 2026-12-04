import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import type { NightlyMemoryConfiguration, NightlyMemoryStatus } from '../../shared/protectedMemory.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const config = z.strictObject({ model: z.string().trim().min(1).max(200), timezone: z.string().min(1).max(100),
  hour: z.number().int().min(0).max(23), minute: z.number().int().min(0).max(59),
  dailyCalls: z.number().int().min(1).max(8), ageArchiveEnabled: z.boolean() });
interface NightlySettingsService {
  get(botId: string): Promise<NightlyMemoryStatus>;
  set(botId: string, expectedRevision: string, selection: NightlyMemoryConfiguration | null): Promise<NightlyMemoryStatus>;
}

/** The renderer cannot choose an owner, path, provider, URL, device or credential. */
export function registerNightlyMemoryIpc(deps: {
  ipc: { handle(channel: string, listener: (event: IpcMainInvokeEvent, raw: unknown) => Promise<unknown>): unknown;
    removeHandler(channel: string): unknown };
  assertTrusted(event: IpcMainInvokeEvent): void;
  captureOwner(): { assertCurrent(): void };
  getService(): NightlySettingsService;
}) {
  let disposed = false;
  const channels: string[] = [];
  for (const operation of ['get', 'set'] as const) {
    const channel = `local-db:bots:nightly-memory:${operation}`;
    channels.push(channel);
    deps.ipc.handle(channel, async (event, raw) => {
      deps.assertTrusted(event);
      const owner = deps.captureOwner();
      const current = () => { owner.assertCurrent(); if (disposed) throwIpcError('PRECONDITION_FAILED', 'Nightly memory access is unavailable'); };
      current();
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throwIpcError('INVALID_PARAMS', 'Invalid nightly memory request');
      const body = raw as Record<string, unknown>;
      const allowed = operation === 'get' ? ['botId'] : ['botId', 'expectedRevision', 'configuration'];
      if (Object.keys(body).some(key => !allowed.includes(key)) || typeof body.botId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(body.botId))
        throwIpcError('INVALID_PARAMS', 'Invalid nightly memory request');
      let selection: NightlyMemoryConfiguration | null = null;
      if (operation === 'set') {
        if (typeof body.expectedRevision !== 'string' || !body.expectedRevision || body.expectedRevision.length > 128)
          throwIpcError('INVALID_PARAMS', 'Invalid nightly memory revision');
        if (body.configuration !== null) {
          const result = config.safeParse(body.configuration);
          if (!result.success) throwIpcError('INVALID_PARAMS', 'Invalid nightly memory configuration');
          selection = result.data;
          try { new Intl.DateTimeFormat('en-US', { timeZone: selection.timezone }); }
          catch { throwIpcError('INVALID_PARAMS', 'Invalid time zone'); }
        }
      }
      try {
        const service = deps.getService();
        const result = operation === 'get' ? await service.get(body.botId)
          : await service.set(body.botId, body.expectedRevision as string, selection);
        current();
        return result;
      } catch {
        current();
        throwIpcError('PRECONDITION_FAILED', 'Nightly memory settings could not be changed');
      }
    });
  }
  return () => { disposed = true; for (const channel of channels) deps.ipc.removeHandler(channel); };
}
