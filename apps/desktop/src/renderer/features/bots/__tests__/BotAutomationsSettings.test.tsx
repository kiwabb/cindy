// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
const owner = { dataOwnerId: 'owner-a', dataOwnerGeneration: 1 };
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => owner }));
const originalScrollIntoView = Element.prototype.scrollIntoView;

afterEach(() => {
  cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks();
  Element.prototype.scrollIntoView = originalScrollIntoView;
  owner.dataOwnerId = 'owner-a'; Reflect.deleteProperty(document, 'visibilityState');
});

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

// Tier: behavior. A legacy buddy must not generate paid media until the owner opts in,
// and two connections to one image model must retain the chosen source route.
it('loads image models only on request and saves voice and picture opt-ins separately', async () => {
  Element.prototype.scrollIntoView = vi.fn();
  useSchedules.mockReturnValue({ schedules: [], loading: false, error: null, refresh });
  const settings = { greeting: true, sharing: true, contextual: false, paused: false, homeChanged: false,
    canEdit: true, voice: false, photo: false, photoModel: null as null | { providerId: string; modelId: string; sourceAgent: string } };
  const companionAutonomous = vi.fn(async (input: {
    botId: string; listPhotoModels?: boolean; update?: Partial<typeof settings>;
  }) => {
    if (input.listPhotoModels) return { ...settings, photoModels: [
      { providerId: 'provider', modelId: 'art', name: 'Art', sourceAgent: 'pi' },
      { providerId: 'provider', modelId: 'art', name: 'Art', sourceAgent: 'codex' },
    ] };
    return { ...Object.assign(settings, input.update) };
  });
  vi.stubGlobal('electronAPI', { maker: { schedule: { companionAutonomous } } });
  render(<BotAutomationsSettings bot={{ id: 'bot-fixture', name: 'Companion' }} />);
  const voice = await screen.findByRole('switch', { name: 'bots.automations.autonomous.voice' });
  const photo = screen.getByRole('switch', { name: 'bots.automations.autonomous.photo' });
  expect(voice.getAttribute('aria-checked')).toBe('false');
  expect(photo.getAttribute('aria-checked')).toBe('false');
  expect(photo.hasAttribute('disabled')).toBe(true);
  expect(companionAutonomous).toHaveBeenCalledExactlyOnceWith({ botId: 'bot-fixture' });
  fireEvent.click(voice);
  await waitFor(() => expect(voice.getAttribute('aria-checked')).toBe('true'));
  expect(photo.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(screen.getByRole('combobox', { name: 'bots.automations.autonomous.photoModel' }));
  fireEvent.click(await screen.findByRole('option', { name: 'Art · provider (pi)' }));
  await waitFor(() => expect(photo.getAttribute('aria-checked')).toBe('true'));
  expect(companionAutonomous).toHaveBeenLastCalledWith({ botId: 'bot-fixture', update: {
    photo: true, photoModel: { providerId: 'provider', modelId: 'art', sourceAgent: 'pi' },
  } });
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

// Unit regression: this component must not show a previous owner's or buddy's result while
// a new request is pending; earlier tests cover settings only, not monitor identity boundaries.
it('shows loading and ignores an old buddy result after switching', async () => {
  useSchedules.mockReturnValue({ schedules: [], loading: false, error: null, refresh });
  const { promise: old, resolve: resolveOld } = Promise.withResolvers<unknown>();
  const settings = { greeting: false, sharing: false, contextual: false, paused: false, homeChanged: false, canEdit: true };
  const companionAutonomous = vi.fn(({ botId }: { botId: string }) => botId === 'old' ? old : Promise.resolve({
    ...settings, monitor: { active: true, nextAt: null, lastDecision: { at: 1, reason: 'waiting' } },
  }));
  vi.stubGlobal('electronAPI', { maker: { schedule: { companionAutonomous } } });
  const view = render(<BotAutomationsSettings bot={{ id: 'old', name: 'Old' }} />);
  expect(screen.getByText('bots.automations.autonomous.monitor.loading')).toBeTruthy();
  view.rerender(<BotAutomationsSettings bot={{ id: 'new', name: 'New' }} />);
  await screen.findByText(/bots\.automations\.autonomous\.monitor\.reason\.waiting/);
  await act(async () => { resolveOld({ ...settings, monitor: { active: false, nextAt: null, lastDecision: null } }); });
  expect(screen.getByText('bots.automations.autonomous.monitor.running')).toBeTruthy();
  expect(screen.queryByText('bots.automations.autonomous.monitor.stopped')).toBeNull();
});

it('clears the previous account result before the new account finishes loading', async () => {
  useSchedules.mockReturnValue({ schedules: [], loading: false, error: null, refresh });
  const { promise, resolve } = Promise.withResolvers<unknown>();
  const settings = { greeting: false, sharing: false, contextual: false, paused: false, homeChanged: false, canEdit: true };
  const companionAutonomous = vi.fn().mockResolvedValueOnce({
    ...settings, monitor: { active: true, nextAt: null, lastDecision: { at: 1, reason: 'delivered' } },
  }).mockReturnValueOnce(promise);
  vi.stubGlobal('electronAPI', { maker: { schedule: { companionAutonomous } } });
  const bot = { id: 'bot', name: 'Buddy' };
  const view = render(<BotAutomationsSettings bot={bot} />);
  await screen.findByText(/bots\.automations\.autonomous\.monitor\.reason\.delivered/);
  owner.dataOwnerId = 'owner-b';
  view.rerender(<BotAutomationsSettings bot={bot} />);
  expect(screen.getByText('bots.automations.autonomous.monitor.loading')).toBeTruthy();
  expect(screen.queryByText(/bots\.automations\.autonomous\.monitor\.reason\.delivered/)).toBeNull();
  await act(async () => { resolve({ ...settings, monitor: { active: true, nextAt: null, lastDecision: null } }); });
});

it('reports a failed status read instead of presenting a result', async () => {
  useSchedules.mockReturnValue({ schedules: [], loading: false, error: null, refresh });
  vi.stubGlobal('electronAPI', { maker: { schedule: { companionAutonomous: vi.fn().mockRejectedValue(new Error('failed')) } } });
  render(<BotAutomationsSettings bot={{ id: 'bot', name: 'Buddy' }} />);
  expect(await screen.findByText('bots.automations.autonomous.monitor.error')).toBeTruthy();
  expect(screen.queryByText('bots.automations.autonomous.monitor.running')).toBeNull();
});

// Unit regression: monitor read failures must not masquerade as empty schedules or prevent saving.
it('explains schedule read failure and still saves settings', async () => {
  useSchedules.mockReturnValue({ schedules: [], loading: false, error: null, refresh });
  const settings = { greeting: false, sharing: false, contextual: false, paused: false, homeChanged: false, canEdit: true };
  const companionAutonomous = vi.fn(async ({ update }: { update?: { greeting?: boolean } }) => ({
    ...settings, ...update, monitor: { active: true, nextAt: null, lastDecision: null, readError: true },
  }));
  vi.stubGlobal('electronAPI', { maker: { schedule: { companionAutonomous } } });
  expect(render(<BotAutomationsSettings bot={{ id: 'bot', name: 'Buddy' }} />)).toBeTruthy();
  expect(await screen.findByText(/bots\.automations\.autonomous\.monitor\.readError/)).toBeTruthy();
  fireEvent.click(screen.getByRole('switch', { name: 'bots.automations.autonomous.greeting' }));
  await waitFor(() => expect(screen.getByRole('switch', { name: 'bots.automations.autonomous.greeting' }).getAttribute('aria-checked')).toBe('true'));
});

// Unit regression: a slow refresh started before a save must not undo the saved switch.
it('keeps a saved setting when an older refresh returns late', async () => {
  vi.useFakeTimers();
  useSchedules.mockReturnValue({ schedules: [], loading: false, error: null, refresh });
  const { promise, resolve } = Promise.withResolvers<unknown>();
  const settings = { greeting: false, sharing: false, contextual: false, paused: false, homeChanged: false, canEdit: true };
  const monitor = { active: true, nextAt: null, lastDecision: null };
  const companionAutonomous = vi.fn().mockResolvedValueOnce({ ...settings, monitor })
    .mockReturnValueOnce(promise).mockResolvedValueOnce({ ...settings, greeting: true, monitor });
  vi.stubGlobal('electronAPI', { maker: { schedule: { companionAutonomous } } });
  render(<BotAutomationsSettings bot={{ id: 'bot', name: 'Buddy' }} />);
  await act(async () => {});
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  const greeting = screen.getByRole('switch', { name: 'bots.automations.autonomous.greeting' });
  await act(async () => { fireEvent.click(greeting); });
  expect(greeting.getAttribute('aria-checked')).toBe('true');
  await act(async () => { resolve({ ...settings, monitor }); });
  expect(greeting.getAttribute('aria-checked')).toBe('true');
});

// Unit regression: the visible page refreshes its result, but hidden or unmounted pages do not poll.
it('refreshes only while visible and stops after unmount', async () => {
  vi.useFakeTimers();
  useSchedules.mockReturnValue({ schedules: [], loading: false, error: null, refresh });
  const settings = { greeting: false, sharing: false, contextual: false, paused: false, homeChanged: false, canEdit: true };
  const companionAutonomous = vi.fn().mockResolvedValueOnce({
    ...settings, monitor: { active: true, nextAt: null, lastDecision: null },
  }).mockResolvedValue({
    ...settings, monitor: { active: true, nextAt: null, lastDecision: { at: 1, reason: 'delivered' } },
  });
  vi.stubGlobal('electronAPI', { maker: { schedule: { companionAutonomous } } });
  const view = render(<BotAutomationsSettings bot={{ id: 'bot', name: 'Buddy' }} />);
  await act(async () => {});
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(screen.getByText(/bots\.automations\.autonomous\.monitor\.reason\.delivered/)).toBeTruthy();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  act(() => document.dispatchEvent(new Event('visibilitychange')));
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(companionAutonomous).toHaveBeenCalledTimes(2);
  view.unmount();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  act(() => document.dispatchEvent(new Event('visibilitychange')));
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(companionAutonomous).toHaveBeenCalledTimes(2);
});
