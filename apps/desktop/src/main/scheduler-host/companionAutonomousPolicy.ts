
export const AUTONOMOUS_TICK_MS = 60_000;
export const AUTONOMOUS_ATTEMPT_MS = 5 * 60_000;
export const AUTONOMOUS_IDLE_MS = 40 * 60_000;

export interface AutonomousSettings {
  greeting: boolean;
  sharing: boolean;
  contextual: boolean;
  paused: boolean;
}

export function autonomousTickStart(now: number) {
  return Math.floor(now / AUTONOMOUS_TICK_MS) * AUTONOMOUS_TICK_MS;
}

