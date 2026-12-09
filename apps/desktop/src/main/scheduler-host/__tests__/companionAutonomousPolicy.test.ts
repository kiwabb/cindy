import { expect, it } from 'vitest';
import { autonomousTickStart } from '../companionAutonomousPolicy.js';
import { decideCompanionOutreach } from '../companionOutreachPolicy.js';

const at = (time: string) => Date.parse('2026-11-23T' + time + ':00+08:00');

it('buckets time into one-minute checks', () => {
  const startsAt = at('08:05');
  expect(autonomousTickStart(startsAt + 59_999)).toBe(startsAt);
  expect(autonomousTickStart(startsAt + 60_000)).toBe(startsAt + 60_000);
});

it('keeps midnight to 08:00 quiet hours without limiting autonomous messages', () => {
  const decide = (now: number, publishedAt: number[] = [], autonomous = true) =>
    decideCompanionOutreach({
      enabled: true, isHome: true, busy: false, now, publishedAt, eventAlreadyClaimed: false,
      event: { key: 'tick', occurredAt: now, autonomous },
    });
  expect(decide(at('00:00'))).toBe('quiet-hours');
  expect(decide(at('07:59'))).toBe('quiet-hours');
  expect(decide(at('07:55'))).toBe('quiet-hours');
  expect(decide(at('08:00'))).toBe('allow');
  expect(decide(at('23:55'))).toBe('allow');
  expect(decide(at('23:55'), Array(5).fill(at('23:50')))).toBe('allow');
  expect(decide(at('23:55'), Array(6).fill(at('23:50')))).toBe('allow');
  expect(decide(at('23:55'), [], false)).toBe('quiet-hours');
  expect(decide(at('21:55'), [at('21:50')], false)).toBe('minimum-spacing');
});
