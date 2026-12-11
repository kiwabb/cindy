import { expect, it } from 'vitest';
import { companionRemoteMediaUrl, parseCompanionRemoteMediaUrl } from '../companionRemoteMedia.js';

const revision = 'a'.repeat(64);

// Tier: behavior. A live remote reader must bind the visible row and revision,
// not accidentally treat a local signed playback URL or a modified locator as a grant.
it('round-trips the canonical same-message locator and rejects modified hosts or revisions', () => {
  const locator = { sessionId: 'bot/session', clientId: 'follow-up:reply', kind: 'photo' as const, revision };
  const url = companionRemoteMediaUrl(locator);
  expect(url).toBe(`cindy-media://companion-remote/v1/bot%2Fsession/follow-up%3Areply/photo/${revision}`);
  expect(parseCompanionRemoteMediaUrl(url)).toEqual(locator);
  expect(parseCompanionRemoteMediaUrl(`${url}?path=/tmp/private`)).toBeNull();
  expect(parseCompanionRemoteMediaUrl(url!.replace('/photo/', '/voice/'))).toEqual({ ...locator, kind: 'voice' });
  expect(parseCompanionRemoteMediaUrl(url!.replace('companion-remote', 'companion-photo'))).toBeNull();
  expect(companionRemoteMediaUrl({ ...locator, revision: 'not-a-receipt' })).toBeNull();
  expect(companionRemoteMediaUrl({ ...locator, clientId: '..' })).toBeNull();
});
