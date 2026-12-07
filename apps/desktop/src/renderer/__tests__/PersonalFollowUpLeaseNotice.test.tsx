// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PersonalFollowUpLeaseNotice } from '@/components/PersonalFollowUpLeaseNotice';
import type { PersonalFollowUpLeaseNoticeState } from '../../shared/personalFollowUpLeaseNotice';

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ canEnterApp: true, dataOwnerId: 'owner', dataOwnerGeneration: 1 }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => ({
  'scheduler.personalFollowUpNotice.title': '个人跟进',
  'scheduler.personalFollowUpNotice.busy': '另一个个人版持有跟进或正在安全接管，普通任务仍可使用',
  'scheduler.personalFollowUpNotice.unavailable': '无法访问个人跟进，普通任务仍可使用',
} as Record<string, string>)[key] ?? key }) }));
afterEach(cleanup);

// Unit: an unavailable private store must not look empty or replace ordinary task content.
it('keeps the task visible while showing the real state until the lease is acquired', () => {
  let changed!: (state: PersonalFollowUpLeaseNoticeState) => void;
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    personalFollowUpLease: { observe: (callback: typeof changed) => { changed = callback; return () => {}; } },
  } });
  render(<><div>普通任务</div><PersonalFollowUpLeaseNotice /></>);
  act(() => changed('busy'));
  expect(screen.getByRole('status').textContent).toContain('另一个个人版持有跟进或正在安全接管');
  expect(screen.getByText('普通任务')).toBeTruthy();
  act(() => changed('unavailable'));
  expect(screen.getByRole('status').textContent).toContain('无法访问个人跟进');
  act(() => changed('owned'));
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByText('普通任务')).toBeTruthy();
});
