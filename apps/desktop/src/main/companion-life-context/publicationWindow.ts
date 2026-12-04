/** Host-only window captured with an approved scene. Endpoints are exclusive. */
export interface ScenePublicationWindow {
  readonly date: string;
  readonly timezone: string;
  readonly start: string;
  readonly end: string;
  readonly validUntil: number;
}

// Keep this self-contained for the SQLite worker's generated source.
export function isScenePublicationWindowCurrent(window: ScenePublicationWindow, now: number): boolean {
  if (!window || !Number.isSafeInteger(window.validUntil) || now >= window.validUntil) return false;
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
      timeZone: window.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(now).map(({ type, value }) => [type, value]));
    const date = `${parts.year}-${parts.month}-${parts.day}`;
    const time = `${parts.hour}:${parts.minute}`;
    return window.date === date && window.start <= time && time < window.end;
  } catch {
    return false;
  }
}
