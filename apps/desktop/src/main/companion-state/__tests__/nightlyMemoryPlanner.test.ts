// Unit: model proposals cannot invent replacement content or reference records outside the scanned page.
import { expect, it } from 'vitest';
import type { MemoryRecord, ProtectedScanPage } from '@cindy/maker-core';
import { buildNightlyMemoryBatch } from '../nightlyMemoryPlanner.js';
import type { NightlyMemoryTicket } from '../nightlyMemoryAuthorization.js';

const ticket: NightlyMemoryTicket = { jobId: '2026-06-01:0', generation: 'generation', model: 'chosen',
  providerId: 'openai', protocol: 'cindy-subscription', agentDeviceId: null };
const record = (name: string, body: string, updatedAt: string): MemoryRecord => ({ filename: `user_${name}.md`, slug: name,
  frontmatter: { type: 'user', title: name, description: name, updatedAt }, body, sizeBytes: Buffer.byteLength(body) });
const page: ProtectedScanPage = { revision: 3, cursor: null, nextCursor: null, maxBytes: 4096, records: [
  record('tea', 'likes tea', '2025-01-01T00:00:00.000Z'), record('milk', 'no milk', '2026-05-01T00:00:00.000Z'),
] };
const make = (value: unknown, ageArchiveEnabled = false) => buildNightlyMemoryBatch({ page, ticket, text: JSON.stringify(value),
  ageArchiveEnabled, now: Date.parse('2026-06-01T00:00:00.000Z') });

it('keeps source content and provenance in a reversible merge', () => {
  const batch = make({ merges: [{ sources: ['user_tea.md', 'user_milk.md'] }], archives: [] });
  expect(batch.mutations).toHaveLength(1);
  const put = batch.mutations[0];
  expect(put.action).toBe('put');
  if (put.action !== 'put') throw Error('expected put');
  expect(put.record.body).toContain('likes tea');
  expect(put.record.body).toContain('no milk');
  expect(batch.derivations[0]).toMatchObject({ kind: 'merge', sources: [
    { filename: 'user_tea.md', updatedAt: page.records[0].frontmatter.updatedAt },
    { filename: 'user_milk.md', updatedAt: page.records[1].frontmatter.updatedAt },
  ] });
  expect(batch.archives).toEqual([]);
});

it('rejects fabricated records and nonduplicate duplicate claims', () => {
  expect(() => make({ merges: [{ sources: ['user_tea.md', 'user_fake.md'] }], archives: [] })).toThrow('NIGHTLY_PLAN_SOURCE_INVALID');
  expect(() => make({ merges: [], archives: [{ filename: 'user_tea.md', reason: 'duplicate', retained: 'user_milk.md' }] }))
    .toThrow('NIGHTLY_PLAN_DUPLICATE_INVALID');
});

it('only plans age archives after separate opt-in and leaves recent records active', () => {
  expect(make({ merges: [], archives: [] }).archives).toEqual([]);
  expect(make({ merges: [], archives: [] }, true).archives).toEqual([
    { filename: 'user_tea.md', updatedAt: '2025-01-01T00:00:00.000Z', reason: 'age' },
  ]);
});
