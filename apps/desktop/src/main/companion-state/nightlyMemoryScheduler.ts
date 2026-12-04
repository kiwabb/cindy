export interface NightlySchedule {
  botId: string;
  revision: string;
  ownerEpoch: string;
  timezone: string;
  hour: number;
  minute: number;
  assertCurrent(): void;
}

/** Resolve a local scheduled night, including midnight and daylight-saving transitions. */
export function dueNight(now: number, schedule: Pick<NightlySchedule, 'timezone' | 'hour' | 'minute'>): string | null {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: schedule.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const part = (name: string) => parts.find(item => item.type === name)?.value;
  const year = Number(part('year')), month = Number(part('month')), day = Number(part('day'));
  const current = Number(part('hour')) * 60 + Number(part('minute'));
  const scheduled = schedule.hour * 60 + schedule.minute;
  if (!Number.isFinite(current) || !Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)
    || !Number.isInteger(schedule.hour) || schedule.hour < 0 || schedule.hour > 23
    || !Number.isInteger(schedule.minute) || schedule.minute < 0 || schedule.minute > 59) throw Error('NIGHTLY_SCHEDULE_INVALID');
  const elapsed = (current - scheduled + 1440) % 1440;
  // Never catch a missed night up in the middle of the next day.
  if (elapsed >= 360) return null;
  const date = new Date(Date.UTC(year, month - 1, day - (current < scheduled ? 1 : 0)));
  return date.toISOString().slice(0, 10);
}

/** The caller starts this only after protected CRUD, restore, cloud isolation and worker transport are ready. */
export function createNightlyMemoryScheduler(input: {
  list(): Promise<NightlySchedule[]>;
  run(schedule: NightlySchedule, signal: AbortSignal): Promise<void>;
  reportFailure(): void;
  now?: () => number;
}) {
  const seen = new Map<string, string>();
  let controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let stopped = false;
  async function tick() {
    if (stopped || running) return;
    running = true;
    try {
      for (const schedule of await input.list()) {
        if (stopped) break;
        try {
          schedule.assertCurrent();
          const night = dueNight((input.now ?? Date.now)(), schedule);
          const key = JSON.stringify([schedule.ownerEpoch, schedule.botId]);
          if (!night || seen.get(key) === night) continue;
          seen.set(key, night);
          await input.run(schedule, controller.signal);
        } catch { if (!stopped) input.reportFailure(); }
      }
    } catch { if (!stopped) input.reportFailure(); }
    finally {
      running = false;
      if (!stopped) timer = setTimeout(() => void tick(), 60_000);
    }
  }
  return {
    start() { if (stopped) throw Error('NIGHTLY_SCHEDULER_STOPPED'); if (!running && !timer) void tick(); },
    invalidate() { controller.abort(); controller = new AbortController(); seen.clear(); },
    stop() { stopped = true; controller.abort(); clearTimeout(timer); timer = undefined; },
  };
}
