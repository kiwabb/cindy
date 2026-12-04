// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MutableRefObject } from 'react';

import { createIpcError } from '../../../../shared/ipc-errors';
import { BOT_MEMORY_CHANGED, type BotMemoryDetail, type BotMemorySummary } from '../../../../shared/botMemory';

const translate = (key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key;
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div data-testid="markdown">{content}</div>,
}));
const mocks = vi.hoisted(() => ({
  confirm: vi.fn(async () => true),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm }),
}));
vi.mock('@/components/ui/toast', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}));

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { BotSettingsTargetContext } from '../botSettingsTarget';
import { localBotSettingsTarget } from '../localBotSettingsTarget';
import { BotMemorySettings } from '../BotMemorySettings';

const summaries: BotMemorySummary[] = [
  { filename: 'user_quiet.md', type: 'user', title: '检查没事不说话', preview: '无变化时不播报。', updatedAt: '2026-09-23T09:35:33.152Z' },
  { filename: 'feedback_verify.md', type: 'feedback', title: '说结论前核实', preview: '回复前主动核实事实。', updatedAt: '2026-09-17T05:01:04.387Z' },
];
const detail: BotMemoryDetail = {
  filename: 'feedback_verify.md',
  type: 'feedback',
  title: '说结论前核实',
  body: '回复前主动核实事实。\n\n- 没核实的标待验证',
  updatedAt: '2026-09-17T05:01:04.387Z',
};

const api = {
  list: vi.fn(async (_botId: string, _query?: string) => summaries),
  read: vi.fn(async () => detail),
  update: vi.fn(async (input: { title: string; body: string }) => ({
    ...detail,
    ...input,
    updatedAt: '2026-09-23T10:00:00.000Z',
  })),
  delete: vi.fn(async () => undefined),
};

function renderMemory(memoryEnabled = true) {
  const backRef: MutableRefObject<(() => Promise<boolean>) | null> = { current: null };
  const leaveRef: MutableRefObject<(() => Promise<boolean>) | null> = { current: null };
  const onMemoryEnabledChange = vi.fn();
  const rendered = render(
    <BotMemorySettings
      botId="bot-1"
      botName="Cindy"
      memoryEnabled={memoryEnabled}
      onMemoryEnabledChange={onMemoryEnabledChange}
      aboutMe={{ value: '', onChange: vi.fn(), onBlur: vi.fn() }}
      backRef={backRef}
      leaveRef={leaveRef}
    />,
  );
  return { backRef, leaveRef, onMemoryEnabledChange, rendered };
}

async function openDetail() {
  fireEvent.click(await screen.findByRole('button', { name: /说结论前核实/ }));
  await screen.findByTestId('markdown');
}

beforeEach(() => {
  setDataOwnerGeneration('fixture-owner', 1);
  for (const fn of Object.values(api)) fn.mockClear();
  api.list.mockImplementation(async () => summaries);
  api.read.mockImplementation(async () => detail);
  mocks.confirm.mockReset().mockResolvedValue(true);
  mocks.toastSuccess.mockReset();
  mocks.toastError.mockReset();
  (window as unknown as { electronAPI: unknown }).electronAPI = { localDb: { bots: { memory: api } } };
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe('BotMemorySettings', () => {
  it('groups memories by type and shows the content preview', async () => {
    renderMemory();
    const about = await screen.findByRole('region', { name: 'bots.memory.types.user' });
    expect(about.textContent).toContain('检查没事不说话');
    expect(about.textContent).toContain('无变化时不播报。');
    expect(screen.getByRole('region', { name: 'bots.memory.types.feedback' }).textContent).toContain('回复前主动核实事实。');
    expect(screen.queryByRole('region', { name: 'bots.memory.types.project' })).toBeNull();
  });

  it('shows the empty state without a search box', async () => {
    api.list.mockResolvedValueOnce([]);
    renderMemory();
    expect(await screen.findByText('bots.memory.empty')).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'bots.memory.search' })).toBeNull();
  });

  it('searches through the host and reports no matches', async () => {
    renderMemory();
    await screen.findByRole('region', { name: 'bots.memory.types.user' });
    api.list.mockResolvedValueOnce([]);
    fireEvent.change(screen.getByRole('textbox', { name: 'bots.memory.search' }), { target: { value: '报错' } });
    expect(await screen.findByText('bots.memory.noResults')).toBeTruthy();
    expect(api.list).toHaveBeenLastCalledWith('bot-1', '报错');
  });

  it('keeps the list visible and forwards the switch when memory is off', async () => {
    const { onMemoryEnabledChange } = renderMemory(false);
    expect(screen.getByText('bots.memory.disabledHint')).toBeTruthy();
    await screen.findByRole('region', { name: 'bots.memory.types.user' });
    fireEvent.click(screen.getByRole('switch', { name: 'bots.memory.enabled' }));
    expect(onMemoryEnabledChange).toHaveBeenCalledWith(true);
  });

  it('opens the full memory once and steps back to the list', async () => {
    // Each host reply is a new object; loading it must not retrigger another read.
    api.read.mockImplementation(async () => ({ ...detail }));
    const { backRef } = renderMemory();
    await openDetail();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(api.read).toHaveBeenCalledTimes(1);
    expect(api.read).toHaveBeenCalledWith('bot-1', 'feedback_verify.md');
    expect(screen.getByTestId('markdown').textContent).toContain('没核实的标待验证');
    await act(async () => {
      expect(await backRef.current?.()).toBe(true);
    });
    expect(await screen.findByRole('region', { name: 'bots.memory.types.user' })).toBeTruthy();
    expect(await backRef.current?.()).toBe(false);
  });

  it('autosaves edits with the version that was opened', async () => {
    const { leaveRef } = renderMemory();
    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }), {
      target: { value: '先核实，再说结论。' },
    });
    await act(async () => {
      expect(await leaveRef.current?.()).toBe(true);
    });
    expect(api.update).toHaveBeenCalledWith({
      botId: 'bot-1',
      filename: 'feedback_verify.md',
      title: '说结论前核实',
      body: '先核实，再说结论。',
      expectedUpdatedAt: detail.updatedAt,
    });
    expect(screen.getByText('bots.autosave.saved')).toBeTruthy();
  });

  it('flushes edits typed during an in-flight save before allowing the page to close', async () => {
    const { leaveRef } = renderMemory();
    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.edit' }));
    let finish!: (value: BotMemoryDetail) => void;
    api.update.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    fireEvent.change(screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }), { target: { value: 'First edit' } });
    let leaving!: Promise<boolean>;
    await act(async () => { leaving = leaveRef.current!(); });
    fireEvent.change(screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }), { target: { value: 'Second edit' } });
    await act(async () => {
      finish({ ...detail, body: 'First edit', updatedAt: '2026-09-23T12:00:00.000Z' });
      expect(await leaving).toBe(true);
    });
    expect(api.update).toHaveBeenCalledTimes(2);
    expect(api.update).toHaveBeenLastCalledWith(expect.objectContaining({
      body: 'Second edit', expectedUpdatedAt: '2026-09-23T12:00:00.000Z',
    }));
  });

  it('does not save an over-limit body', async () => {
    const { leaveRef } = renderMemory();
    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }), {
      target: { value: '字'.repeat(3000) },
    });
    expect(screen.getByText('bots.memory.tooLong')).toBeTruthy();
    mocks.confirm.mockResolvedValueOnce(false);
    await act(async () => {
      expect(await leaveRef.current?.()).toBe(false);
    });
    expect(mocks.confirm).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'bots.memory.unsavedTitle' }),
    );
    // Choosing to discard lets the user leave without writing anything.
    await act(async () => {
      expect(await leaveRef.current?.()).toBe(true);
    });
    expect(api.update).not.toHaveBeenCalled();
  });

  it('stops on a teammate change and lets the user keep their edit', async () => {
    const latest = { ...detail, body: '伙伴刚写的', updatedAt: '2026-09-23T11:00:00.000Z' };
    api.update.mockRejectedValueOnce(createIpcError('PRECONDITION_FAILED', BOT_MEMORY_CHANGED));
    renderMemory();
    await openDetail();
    api.read.mockResolvedValue(latest);
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }), {
      target: { value: '我的版本' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.done' }));
    expect(await screen.findByText('伙伴刚写的')).toBeTruthy();
    expect(screen.getByText('bots.memory.changedTitle:{"name":"Cindy"}')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.keepMine' }));
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(2));
    expect(api.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ body: '我的版本', expectedUpdatedAt: latest.updatedAt }),
    );
  });

  it('explains an empty field and moves focus to it instead of silently ignoring Done', async () => {
    renderMemory();
    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.edit' }));
    const title = screen.getByRole('textbox', { name: 'bots.memory.titleLabel' });
    fireEvent.change(title, { target: { value: '  ' } });
    expect(screen.getByRole('alert').textContent).toBe('bots.memory.titleRequired');
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.done' }));
    await waitFor(() => expect(document.activeElement).toBe(title));
    expect(api.update).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }), {
      target: { value: '' },
    });
    expect(screen.getAllByRole('alert').map((node) => node.textContent)).toEqual([
      'bots.memory.titleRequired',
      'bots.memory.bodyRequired',
    ]);
  });

  it('waits for IME text to be committed before autosaving a memory', async () => {
    vi.useFakeTimers();
    renderMemory();
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    fireEvent.click(screen.getByRole('button', { name: /说结论前核实/ }));
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.edit' }));
    const body = screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' });
    fireEvent.compositionStart(body);
    fireEvent.change(body, { target: { value: '先核实hexin' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(api.update).not.toHaveBeenCalled();
    fireEvent.change(body, { target: { value: '先核实核心' } });
    fireEvent.compositionEnd(body);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(api.update).toHaveBeenCalledTimes(1);
    expect(api.update).toHaveBeenCalledWith(expect.objectContaining({ body: '先核实核心' }));
  });

  it('does not let a save finishing mid-composition or leaving send the IME text', async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    api.update.mockImplementationOnce(
      (input: { title: string; body: string }) =>
        new Promise((resolve) => {
          finish = () => resolve({ ...detail, ...input, updatedAt: '2026-09-23T10:00:00.000Z' });
        }),
    );
    const { leaveRef } = renderMemory();
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    fireEvent.click(screen.getByRole('button', { name: /说结论前核实/ }));
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.edit' }));
    const body = screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' });
    fireEvent.change(body, { target: { value: '先核实' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(api.update).toHaveBeenCalledTimes(1);
    fireEvent.compositionStart(body);
    fireEvent.change(body, { target: { value: '先核实hexin' } });
    await act(async () => finish());
    let left: unknown;
    await act(async () => {
      left = await leaveRef.current?.();
    });
    expect(left).toBe(true);
    expect(api.update).toHaveBeenCalledTimes(1);
    expect(api.update).toHaveBeenLastCalledWith(expect.objectContaining({ body: '先核实' }));
  });

  it('deletes after confirmation with the opened version', async () => {
    renderMemory();
    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.delete' }));
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith({
      botId: 'bot-1',
      filename: 'feedback_verify.md',
      expectedUpdatedAt: detail.updatedAt,
    }));
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ confirmVariant: 'destructive' }));
    expect(mocks.toastSuccess).toHaveBeenCalledWith('bots.memory.deleted');
    expect(await screen.findByRole('region', { name: 'bots.memory.types.user' })).toBeTruthy();
  });

  it('keeps the memory when deletion is cancelled', async () => {
    mocks.confirm.mockResolvedValueOnce(false);
    renderMemory();
    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.delete' }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalled());
    expect(api.delete).not.toHaveBeenCalled();
  });
});

function installPrivateFixture() {
 let value:BotMemoryDetail|null={...detail,title:'Private fixture',body:'Private fixture body'};
 const wrap=(item:BotMemoryDetail)=>({source:'bot-private' as const,botId:'bot-1',item});
 const privateApi={
  list:vi.fn(async(_input?:unknown)=>({source:'bot-private' as const,botId:'bot-1',items:value?[{...value,preview:value.body}]:[]})),
  read:vi.fn(async(_input?:unknown)=>wrap(value!)),
  update:vi.fn(async(input:any)=>{value={...value!,title:input.title,body:input.body,updatedAt:'private-v2'};return wrap(value)}),
  delete:vi.fn(async(_input?:unknown)=>{value=null;return {source:'bot-private' as const,botId:'bot-1',deleted:true as const}}),
 };
 Object.assign(window.electronAPI.localDb.bots,{privateFacts:privateApi,companionDocuments:{list:vi.fn(async()=>[])},memoryPreview:{get:vi.fn(async()=>({botId:'bot-1',enabled:false,revision:'none',model:'fixture',available:true,reason:null})),set:vi.fn()}});return privateApi;
}
async function showPrivate(){fireEvent.click(screen.getByRole('button',{name:'bots.memory.sourcePrivate'}));await screen.findByRole('button',{name:/Private fixture/});}
describe('explicit private memory source UI fixtures',()=>{
 it('uses real preload API member shape for private list/search/edit/delete and returns to existing memory',async()=>{
  const privateApi=installPrivateFixture();const {onMemoryEnabledChange}=renderMemory();
  await screen.findByRole('button',{name:/说结论前核实/});expect(privateApi.list).not.toHaveBeenCalled();
  await showPrivate();expect(screen.getByRole('switch',{name:'bots.memory.previewLabel'}).getAttribute('aria-checked')).toBe('false');expect(window.electronAPI.localDb.bots.memoryPreview.set).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole('textbox',{name:'bots.memory.search'}),{target:{value:'fixture'}});
  await waitFor(()=>expect(privateApi.list).toHaveBeenLastCalledWith({botId:'bot-1',query:'fixture'}));
  fireEvent.click(screen.getByRole('button',{name:/Private fixture/}));await screen.findByTestId('markdown');
  fireEvent.click(screen.getByRole('button',{name:'bots.memory.edit'}));
  fireEvent.change(screen.getByRole('textbox',{name:'bots.memory.bodyLabel'}),{target:{value:'Corrected private fixture'}});
  fireEvent.click(screen.getByRole('button',{name:'bots.memory.done'}));await waitFor(()=>expect(screen.getByTestId('markdown').textContent).toBe('Corrected private fixture'));
  expect(privateApi.update).toHaveBeenCalledWith(expect.objectContaining({botId:'bot-1',filename:detail.filename,expectedUpdatedAt:detail.updatedAt}));expect(api.update).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'bots.memory.delete'}));await screen.findByText('bots.memory.empty');
  expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({description:expect.stringContaining('bots.memory.privateDeleteBoundary')}));expect(privateApi.delete).toHaveBeenCalledWith({botId:'bot-1',filename:detail.filename,expectedUpdatedAt:'private-v2'});
  fireEvent.click(screen.getByRole('button',{name:'bots.memory.sourceDefault'}));await screen.findByRole('button',{name:/说结论前核实/});expect(screen.getByRole('switch')).toBeTruthy();expect(onMemoryEnabledChange).not.toHaveBeenCalled();
  await openDetail();expect(screen.getByTestId('markdown').textContent).toBe(detail.body);expect(api.read).toHaveBeenCalledWith('bot-1',detail.filename);
 });
 it('protects an invalid unsaved private draft when switching sources',async()=>{
  const privateApi=installPrivateFixture();renderMemory();await showPrivate();fireEvent.click(screen.getByRole('button',{name:/Private fixture/}));await screen.findByTestId('markdown');fireEvent.click(screen.getByRole('button',{name:'bots.memory.edit'}));
  fireEvent.change(screen.getByRole('textbox',{name:'bots.memory.bodyLabel'}),{target:{value:''}});mocks.confirm.mockResolvedValueOnce(false);
  fireEvent.click(screen.getByRole('button',{name:'bots.memory.sourceDefault'}));await waitFor(()=>expect(mocks.confirm).toHaveBeenCalled());expect(screen.getByRole('textbox',{name:'bots.memory.bodyLabel'})).toBeTruthy();
  await waitFor(()=>expect(screen.getByRole('button',{name:'bots.memory.sourceDefault'}).hasAttribute('disabled')).toBe(false));
  fireEvent.click(screen.getByRole('button',{name:'bots.memory.sourceDefault'}));await screen.findByRole('button',{name:/说结论前核实/});expect(privateApi.update).not.toHaveBeenCalled();
 });
 it('drops late private data after owner epoch changes and resets the source',async()=>{
  const privateApi=installPrivateFixture();let resolve!:(value:any)=>void;privateApi.list.mockImplementation(()=>new Promise(r=>resolve=r));renderMemory();await screen.findByRole('button',{name:/说结论前核实/});
  fireEvent.click(screen.getByRole('button',{name:'bots.memory.sourcePrivate'}));await waitFor(()=>expect(privateApi.list).toHaveBeenCalled());
  act(()=>setDataOwnerGeneration('fixture-owner-two',2));await screen.findByRole('button',{name:/说结论前核实/});
  await act(async()=>resolve({source:'bot-private',botId:'bot-1',items:[{...detail,title:'Late private secret',preview:'late'}]}));
  expect(screen.queryByText('Late private secret')).toBeNull();expect(screen.getByRole('button',{name:'bots.memory.sourceDefault'}).getAttribute('aria-pressed')).toBe('true');
 });
 it('keeps a conflicting private edit without writing an unconfirmed replacement',async()=>{
  const privateApi=installPrivateFixture();privateApi.update.mockRejectedValueOnce(createIpcError('PRECONDITION_FAILED',BOT_MEMORY_CHANGED));renderMemory();await showPrivate();
  fireEvent.click(screen.getByRole('button',{name:/Private fixture/}));await screen.findByTestId('markdown');fireEvent.click(screen.getByRole('button',{name:'bots.memory.edit'}));
  fireEvent.change(screen.getByRole('textbox',{name:'bots.memory.bodyLabel'}),{target:{value:'Unconfirmed edit'}});fireEvent.click(screen.getByRole('button',{name:'bots.memory.done'}));
  await screen.findByText('bots.memory.changedTitle:{"name":"Cindy"}');expect(privateApi.update).toHaveBeenCalledTimes(1);expect(api.update).not.toHaveBeenCalled();
  mocks.confirm.mockResolvedValueOnce(false);fireEvent.click(screen.getByRole('button',{name:'bots.memory.sourceDefault'}));await waitFor(()=>expect(mocks.confirm).toHaveBeenCalled());
  expect(screen.getByRole('textbox',{name:'bots.memory.bodyLabel'}).getAttribute('value')??(screen.getByRole('textbox',{name:'bots.memory.bodyLabel'}) as HTMLTextAreaElement).value).toBe('Unconfirmed edit');expect(privateApi.update).toHaveBeenCalledTimes(1);
 });
 it('explains retained staging when a private edit cannot be saved',async()=>{
  const privateApi=installPrivateFixture();privateApi.update.mockRejectedValueOnce(createIpcError('PRECONDITION_FAILED','COMPANION_STAGING_REVIEW_REQUIRED'));
  renderMemory();await showPrivate();fireEvent.click(screen.getByRole('button',{name:/Private fixture/}));await screen.findByTestId('markdown');
  fireEvent.click(screen.getByRole('button',{name:'bots.memory.edit'}));fireEvent.change(screen.getByRole('textbox',{name:'bots.memory.bodyLabel'}),{target:{value:'Unsaved change'}});
  fireEvent.click(screen.getByRole('button',{name:'bots.memory.done'}));
  expect((await screen.findByRole('alert')).textContent).toContain('bots.memory.protected.stagingReviewRequired');
  expect(screen.queryByText('COMPANION_STAGING_REVIEW_REQUIRED')).toBeNull();
 });
 it('explains retained staging instead of reporting a private deletion',async()=>{
  const privateApi=installPrivateFixture();privateApi.delete.mockRejectedValueOnce(createIpcError('PRECONDITION_FAILED','COMPANION_STAGING_REVIEW_REQUIRED'));
  renderMemory();await showPrivate();fireEvent.click(screen.getByRole('button',{name:/Private fixture/}));await screen.findByTestId('markdown');
  fireEvent.click(screen.getByRole('button',{name:'bots.memory.delete'}));
  await waitFor(()=>expect(mocks.toastError).toHaveBeenCalledWith('bots.memory.protected.stagingReviewRequired'));
  expect(mocks.toastSuccess).not.toHaveBeenCalled();expect(screen.getByTestId('markdown')).toBeTruthy();
 });
 it('never exposes local private source on a remote target',async()=>{
  const privateApi=installPrivateFixture();const ref={current:null};
  render(<BotSettingsTargetContext.Provider value={{...localBotSettingsTarget,kind:'remote',deviceId:'mac-fixture',openPrivateMemory:undefined}}><BotMemorySettings botId="bot-1" botName="Cindy" memoryEnabled onMemoryEnabledChange={()=>{}} aboutMe={{value:'',onChange(){},onBlur(){}}} backRef={ref} leaveRef={{current:null}} /></BotSettingsTargetContext.Provider>);
  await screen.findByRole('button',{name:/说结论前核实/});expect(screen.queryByRole('button',{name:'bots.memory.sourcePrivate'})).toBeNull();expect(privateApi.list).not.toHaveBeenCalled();
 });
});

it.each([
 ['COMPANION_SHARED_WORKSPACE','privateWorkspaceConflict'],
 ['COMPANION_PRIVATE_STORE_REQUIRED','privateIsolationFailed'],
 ['COMPANION_PRIVATE_WORKSPACE_REQUIRED','privateIsolationFailed'],
 ['UNKNOWN_FAILURE','loadFailed'],
])('private list explains %s and retry recovers without enabling preview',async(code,key)=>{
 const privateApi=installPrivateFixture();
 privateApi.list.mockRejectedValueOnce(new Error(`Error invoking remote method 'local-db:bots:private-facts:list': Error: ${code}`));
 renderMemory(false);
 fireEvent.click(screen.getByRole('button',{name:'bots.memory.sourcePrivate'}));
 expect((await screen.findByRole('alert')).textContent).toContain(`bots.memory.${key}`);
 expect(screen.queryByText(code)).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'commonUi.retry'}));
 await screen.findByRole('button',{name:/Private fixture/});
 expect(window.electronAPI.localDb.bots.memoryPreview.set).not.toHaveBeenCalled();
});
it('private detail reports isolation failure without exposing raw server text',async()=>{
 const privateApi=installPrivateFixture(); renderMemory(); await showPrivate();
 privateApi.read.mockRejectedValueOnce(new Error('COMPANION_PRIVATE_STORE_REQUIRED'));
 fireEvent.click(screen.getByRole('button',{name:/Private fixture/}));
 expect((await screen.findByRole('alert')).textContent).toContain('bots.memory.privateIsolationFailed');
});

it('shows documents only in the local private memory view and clears them while the preference changes', async () => {
  installPrivateFixture();
  const list = vi.mocked(window.electronAPI.localDb.bots.companionDocuments.list);
  list.mockResolvedValueOnce([{ documentId: 'managed', filename: 'private-note.md', version: 1 }]);
  list.mockRejectedValueOnce(createIpcError('PERMISSION_DENIED', 'no active connection'));
  const preview = window.electronAPI.localDb.bots.memoryPreview;
  vi.mocked(preview.get).mockResolvedValueOnce({
    botId: 'bot-1', enabled: true, revision: 'v1', model: 'fixture', available: true, reason: null,
  });
  let settle!: (result: Awaited<ReturnType<typeof preview.set>>) => void;
  vi.mocked(preview.set).mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));

  renderMemory();
  await screen.findByRole('button', { name: /说结论前核实/ });
  expect(list).not.toHaveBeenCalled();
  await showPrivate();
  await screen.findByText('private-note.md');
  expect(preview.set).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('switch', { name: 'bots.memory.previewLabel' }));
  await waitFor(() => expect(preview.set).toHaveBeenCalledOnce());
  expect(screen.queryByText('private-note.md')).toBeNull();
  await act(async () => settle({
    botId: 'bot-1', enabled: false, revision: 'v2', model: 'fixture', available: true, reason: null,
  }));
  await screen.findByText('bots.documents.unavailable');
  expect(screen.queryByText('bots.documents.empty')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'bots.memory.sourceDefault' }));
  await screen.findByRole('button', { name: /说结论前核实/ });
  expect(screen.queryByRole('region', { name: 'bots.documents.title' })).toBeNull();
});
