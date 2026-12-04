// Unit: local scheduling handles midnight and missed nights without an afternoon catch-up.
import { expect, it } from 'vitest';
import { dueNight } from '../nightlyMemoryScheduler.js';

it('associates after-midnight work with the previous scheduled night', () => {
  const schedule = { timezone: 'UTC', hour: 23, minute: 30 };
  expect(dueNight(Date.parse('2026-01-02T01:00:00Z'), schedule)).toBe('2026-01-01');
  expect(dueNight(Date.parse('2026-01-02T12:00:00Z'), schedule)).toBeNull();
  expect(dueNight(Date.parse('2026-01-02T23:29:00Z'), schedule)).toBeNull();
});

it('uses the chosen time zone and runs after a skipped DST wall time', () => {
  const schedule = { timezone: 'America/New_York', hour: 2, minute: 30 };
  expect(dueNight(Date.parse('2026-03-08T07:00:00Z'), schedule)).toBe('2026-03-08');
  expect(dueNight(Date.parse('2026-03-08T15:00:00Z'), schedule)).toBeNull();
});
