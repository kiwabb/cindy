// @vitest-environment jsdom
// Unit: protected memory settings must not migrate, restore or send model consent without the owner's action.
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ProtectedMemoryBridge, NightlyMemoryBridge, ProtectedMemoryReview, ProtectedMemoryMigrationStatus } from '../../../../shared/protectedMemory';
import type { SelectProps } from '@/components/ui/select';
const confirm = vi.hoisted(() => vi.fn());
vi.mock('../botPronounContext', () => ({ useBotTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock('@/components/ui/select', () => ({ Select: ({ label, value, options, onValueChange, disabled }: SelectProps) =>
  <select aria-label={label} value={value} disabled={disabled} onChange={event => onValueChange(event.target.value)}><option value="" />{options?.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}</select> }));
import { ProtectedMemoryControl } from '../ProtectedMemoryControl';
afterEach(() => { cleanup(); confirm.mockReset(); });
const pending: ProtectedMemoryReview = { state: 'pending', revision: 2, manifest: 'a'.repeat(64), ledgers: [], conflicts: [] };
function fixture(review: ProtectedMemoryMigrationStatus) {
  const migration = { status: vi.fn(async () => review), stage: vi.fn(async () => pending), confirm: vi.fn(async () => pending), resolve: vi.fn(async () => pending),
    archived: vi.fn(async () => ({ revision: 1, entries: [] })), restoreArchive: vi.fn(async () => {}), reviewLedger: vi.fn(async () => pending), openLegacyFolders: vi.fn(async () => {}),
    stagingArchives: vi.fn(async () => []), discardStagingArchive: vi.fn(async () => {}), restartReview: vi.fn(async () => pending) };
  const nightly = { get: vi.fn(async () => ({ enabled: false, revision: 'v1', configuration: null, available: true, models: [{ id: 'chosen', label: 'Chosen model' }] })),
    set: vi.fn(async () => ({ enabled: true, revision: 'v2', configuration: null, available: true, models: [] })) };
  render(<ProtectedMemoryControl botId="bot" assertCurrent={() => {}} migration={migration as ProtectedMemoryBridge} nightly={nightly as NightlyMemoryBridge} />);
  return { migration, nightly };
}

it('does not stage merely by opening the page or cancelling confirmation', async () => {
  const f = fixture({ state: 'not-staged' }); confirm.mockResolvedValue(false);
  fireEvent.click(await screen.findByRole('button', { name: 'bots.memory.protected.stage' }));
  await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  expect(f.migration.stage).not.toHaveBeenCalled();
  expect(f.nightly.set).not.toHaveBeenCalled();
});

it('does not import an external change over a deleted memory', async () => {
  const f = fixture({ ...pending, conflicts: [{ id: 3, filename: 'user_tea.md', kind: 'modified', before: 'old', after: 'new', current: null, tombstone: true, truncated: false, canImport: true }] });
  const button = await screen.findByRole('button', { name: 'bots.memory.protected.import' });
  expect(button.hasAttribute('disabled')).toBe(true);
  expect(f.migration.resolve).not.toHaveBeenCalled();
});

it('requires a chosen model and explicit consent before enabling nightly work', async () => {
  const f = fixture({ ...pending, state: 'ready' }); confirm.mockResolvedValue(true);
  const button = await screen.findByRole('button', { name: 'bots.memory.protected.enable' });
  expect(button.hasAttribute('disabled')).toBe(true);
  fireEvent.change(screen.getByLabelText('bots.memory.protected.model'), { target: { value: 'chosen' } });
  fireEvent.click(button);
  await waitFor(() => expect(f.nightly.set).toHaveBeenCalledOnce());
  expect(f.nightly.set).toHaveBeenCalledWith(expect.objectContaining({ botId: 'bot', expectedRevision: 'v1',
    configuration: expect.objectContaining({ model: 'chosen', dailyCalls: 1, ageArchiveEnabled: false }) }));
});

it('explains the cloud provenance block without offering migration or nightly enable', async () => {
  const f = fixture({ state: 'blocked', reason: 'cloud-provenance' });
  expect(await screen.findByText('bots.memory.protected.blockedCloud')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'bots.memory.protected.stage' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'bots.memory.protected.enable' })).toBeNull();
  expect(f.migration.stage).not.toHaveBeenCalled();
  expect(f.nightly.set).not.toHaveBeenCalled();
});
