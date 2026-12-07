// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { BotAutomationsSettings } from '../BotAutomationsSettings';

const { useSchedules, refresh, create, t } = vi.hoisted(() => ({
  useSchedules: vi.fn(),
  refresh: vi.fn(),
  create: vi.fn(),
  t: (key: string, vars?: { topic?: string }) => vars?.topic ? `${key} ${vars.topic}` : key,
}));
vi.mock('../../scheduler/hooks/useSchedules', () => ({ useSchedules }));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t, i18n: { language: 'zh-CN' } }) }));
vi.mock('../botPronounContext', () => ({ useBotTranslation: () => ({ t }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('creates exactly one Shanghai-time follow-up from the native settings, then refreshes the list', async () => {
  const bot = { id: 'bot-fixture', name: 'Companion', homeDir: '/data/owners/owner-fixture/bots/bot-fixture' };
  useSchedules.mockReturnValue({ schedules: [], loading: false, error: null, refresh });
  vi.stubGlobal('electronAPI', { maker: { schedule: { createCompanionFollowUp: create } } });
  create.mockResolvedValue(undefined);
  const view = render(<BotAutomationsSettings bot={bot} />);
  expect(create).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'bots.automations.followUp.title' }));
  fireEvent.change(screen.getByLabelText('bots.automations.followUp.topic'), { target: { value: 'Check in on the reading plan' } });
  fireEvent.change(screen.getByLabelText('bots.automations.followUp.time'), { target: { value: '2026-11-21T15:30' } });
  fireEvent.click(screen.getByRole('button', { name: 'bots.automations.followUp.save' }));
  const dueAt = Date.parse('2026-11-21T07:30:00Z');
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(create).toHaveBeenCalledExactlyOnceWith({ botId: bot.id, topic: 'Check in on the reading plan', dueAt });

  useSchedules.mockReturnValue({ loading: false, error: null, refresh, schedules: [{
    id: 'follow-up-fixture', name: 'Chat follow-up', prompt: 'Check in on the reading plan',
    workingDir: `${bot.homeDir}/workspace`, workspaceKind: 'project', status: 'active',
    companionFollowUpAt: dueAt, nextFireAt: dueAt, recurring: false,
  }] });
  view.rerender(<BotAutomationsSettings bot={bot} />);
  expect(screen.getByText('bots.automations.followUp.entry Check in on the reading plan')).toBeTruthy();
  expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
});

it('saves greeting and sharing independently from an initially disabled state', async () => {
  useSchedules.mockReturnValue({ schedules: [], loading: false, error: null, refresh });
  const settings = {
    greeting: false, sharing: false, contextual: false, paused: false, homeChanged: false, canEdit: true,
  };
  const companionAutonomous = vi.fn(async (input: { update?: Partial<typeof settings> }) =>
    ({ ...Object.assign(settings, input.update) }));
  vi.stubGlobal('electronAPI', { maker: { schedule: { companionAutonomous } } });
  render(<BotAutomationsSettings bot={{ id: 'bot-fixture', name: 'Companion' }} />);

  const greeting = await screen.findByRole('switch', { name: 'bots.automations.autonomous.greeting' });
  const sharing = screen.getByRole('switch', { name: 'bots.automations.autonomous.sharing' });
  expect(greeting.getAttribute('aria-checked')).toBe('false');
  expect(sharing.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(greeting);
  await waitFor(() => expect(greeting.getAttribute('aria-checked')).toBe('true'));
  expect(companionAutonomous).toHaveBeenLastCalledWith({ botId: 'bot-fixture', update: { greeting: true } });
  expect(sharing.getAttribute('aria-checked')).toBe('false');
});

// Unit: contextual consent must be independently reversible and expose pause when it is the only enabled mode.
it('enables, pauses and revokes contextual follow-ups without enabling other modes', async () => {
  useSchedules.mockReturnValue({ schedules: [], loading: false, error: null, refresh });
  const settings = { greeting: false, sharing: false, contextual: false, paused: false, homeChanged: false, canEdit: true };
  const companionAutonomous = vi.fn(async (input: { update?: { contextual?: boolean; paused?: boolean; resume?: boolean } }) => {
    if (input.update?.resume) settings.paused = false;
    if (input.update?.paused !== undefined) settings.paused = input.update.paused;
    if (input.update?.contextual !== undefined) settings.contextual = input.update.contextual;
    return { ...settings };
  });
  vi.stubGlobal('electronAPI', { maker: { schedule: { companionAutonomous } } });
  render(<BotAutomationsSettings bot={{ id: 'bot-fixture', name: 'Companion' }} />);

  const contextual = await screen.findByRole('switch', { name: 'bots.automations.autonomous.contextual' });
  expect(contextual.getAttribute('aria-checked')).toBe('false');
  expect(screen.getByText('bots.automations.autonomous.contextualDescription')).toBeTruthy();
  fireEvent.click(contextual);
  await waitFor(() => expect(contextual.getAttribute('aria-checked')).toBe('true'));
  expect(companionAutonomous).toHaveBeenLastCalledWith({ botId: 'bot-fixture', update: { contextual: true } });
  fireEvent.click(screen.getByRole('button', { name: 'bots.automations.autonomous.pause' }));
  await screen.findByRole('button', { name: 'bots.automations.autonomous.resume' });
  fireEvent.click(contextual);
  await waitFor(() => expect(contextual.getAttribute('aria-checked')).toBe('false'));
  expect(companionAutonomous).toHaveBeenLastCalledWith({ botId: 'bot-fixture', update: { contextual: false } });
  expect(screen.queryByRole('button', { name: 'bots.automations.autonomous.resume' })).toBeNull();
  expect(screen.getByRole('switch', { name: 'bots.automations.autonomous.greeting' }).getAttribute('aria-checked')).toBe('false');
  expect(screen.getByRole('switch', { name: 'bots.automations.autonomous.sharing' }).getAttribute('aria-checked')).toBe('false');
});

// Unit regression: an unconfirmed or remote home must explain why local controls cannot be changed.
it('shows the home warning and disables proactive chat controls when editing is unavailable', async () => {
  useSchedules.mockReturnValue({ schedules: [], loading: false, error: null, refresh });
  const companionAutonomous = vi.fn().mockResolvedValue({
    greeting: true, sharing: false, contextual: false, paused: false, homeChanged: true, canEdit: false,
  });
  vi.stubGlobal('electronAPI', { maker: { schedule: { companionAutonomous } } });
  render(<BotAutomationsSettings bot={{ id: 'bot-fixture', name: 'Companion' }} />);

  expect(await screen.findByText('bots.automations.autonomous.homeChanged')).toBeTruthy();
  expect(screen.getByRole('switch', { name: 'bots.automations.autonomous.greeting' }).hasAttribute('disabled')).toBe(true);
  expect(screen.getByRole('button', { name: 'bots.automations.autonomous.pause' }).hasAttribute('disabled')).toBe(true);
});
