// @vitest-environment jsdom
/** Component flow through a controlled preload substitute; no dialog, files or desktop app. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createIpcError } from '../../../../shared/ipc-errors';
import type { CompanionDocumentBridge, CompanionDocumentSearch } from '../../../../shared/companionDocuments';
import { BotDocumentSettings } from '../BotDocumentSettings';

const { confirm } = vi.hoisted(() => ({ confirm: vi.fn() }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock('@/components/ui/select', () => ({ Select: ({ label, value, options, onValueChange, disabled }: { label: string; value: string; options: { value: string; label: string }[]; onValueChange(value: string): void; disabled?: boolean }) => (
  <select aria-label={label} value={value} disabled={disabled} onChange={event => onValueChange(event.target.value)}>
    {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select>
) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../botPronounContext', () => ({
  useBotTranslation: () => ({
    t: (key: string, values?: Record<string, string | number>) => values ? `${key} ${Object.values(values).join(' ')}` : key,
  }),
}));

const document = { documentId: 'managed-document', filename: 'note.md', version: 1 };
const citation = { documentId: document.documentId, version: 1, publicationId: 'publication', kind: 'companion-document' as const, chunkIndex: 1 };
const location = { startOffset: 6, endOffset: 13, startLine: 2, endLine: 2 };
const hit = { filename: document.filename, text: 'keyword', location, citation, score: 1 };
const found: CompanionDocumentSearch = { mode: 'lexical-bm25', hits: [hit] };
const noHits: CompanionDocumentSearch = { mode: 'lexical-bm25', hits: [] };
const current = () => {};
const label = (key: string) => `bots.documents.${key}`;
const button = (key: string) => screen.getByRole('button', { name: label(key) });

function api() {
  const ports = {
    list: vi.fn<CompanionDocumentBridge['list']>().mockResolvedValue([]),
    import: vi.fn<CompanionDocumentBridge['import']>(),
    finishImport: vi.fn<CompanionDocumentBridge['finishImport']>(),
    search: vi.fn<CompanionDocumentBridge['search']>().mockResolvedValue(found),
    open: vi.fn<CompanionDocumentBridge['open']>().mockResolvedValue({ ...hit, text: 'title\nkeyword\nend' }),
    delete: vi.fn<CompanionDocumentBridge['delete']>().mockResolvedValue(true),
    rebuild: vi.fn<CompanionDocumentBridge['rebuild']>().mockResolvedValue({ mode: 'lexical-bm25', documentCount: 0 }),
  };
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { localDb: { bots: { companionDocuments: ports } } } });
  confirm.mockReset().mockResolvedValue(true);
  return ports;
}

function query(value = 'keyword') {
  fireEvent.change(screen.getByRole('textbox', { name: label('query') }), { target: { value } });
  fireEvent.click(button('search'));
}

afterEach(cleanup);

it('uses the selected result limit again when search results refresh', async () => {
  const ports = api();
  ports.list.mockResolvedValue([document]);
  render(<BotDocumentSettings botId="one" assertCurrent={current} />);
  await screen.findByText('note.md');
  fireEvent.change(screen.getByRole('combobox', { name: label('resultLimit') }), { target: { value: '10' } });
  query();
  await waitFor(() => expect(ports.search).toHaveBeenCalledWith({ botId: 'one', query: 'keyword', limit: 10 }));
  await screen.findByRole('button', { name: /note.md.*line/ });
  fireEvent.focus(window);
  await waitFor(() => expect(ports.search).toHaveBeenCalledTimes(2));
  expect(ports.search).toHaveBeenLastCalledWith({ botId: 'one', query: 'keyword', limit: 10 });
});

it('lets the user clear a search with the button or Escape', async () => {
  const ports = api();
  ports.list.mockResolvedValue([document]);
  render(<BotDocumentSettings botId="one" assertCurrent={current} />);
  await screen.findByText('note.md');
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: label('query') });
  fireEvent.change(input, { target: { value: 'keyword' } });
  fireEvent.click(button('search'));
  await screen.findByRole('button', { name: /note.md.*line/ });
  fireEvent.click(screen.getByRole('button', { name: 'settings.search.clear' }));
  expect(input.value).toBe('');
  expect(screen.queryByRole('button', { name: /note.md.*line/ })).toBeNull();
  fireEvent.change(input, { target: { value: 'again' } });
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(input.value).toBe('');
});

it('clears an earlier search and source when the keyword is emptied', async () => {
  const ports = api();
  ports.list.mockResolvedValue([document]);
  render(<BotDocumentSettings botId="one" assertCurrent={current} />);
  await screen.findByText('note.md');
  const input = screen.getByRole('textbox', { name: label('query') });
  fireEvent.change(input, { target: { value: 'keyword' } });
  fireEvent.click(button('search'));
  fireEvent.click(await screen.findByRole('button', { name: /note.md.*line/ }));
  await screen.findByRole('region', { name: label('source') });
  fireEvent.change(input, { target: { value: '' } });
  expect(screen.queryByRole('region', { name: label('source') })).toBeNull();
  expect(screen.queryByRole('button', { name: /note.md.*line/ })).toBeNull();
  fireEvent.focus(window);
  await waitFor(() => expect(ports.list).toHaveBeenCalledTimes(2));
  expect(ports.search).toHaveBeenCalledTimes(1);
});

it('drives import, same-document replacement, search, approved source, delete confirmation, and rebuild', async () => {
  const ports = api();
  ports.import.mockResolvedValue({ status: 'review', reviewId: 'preview-id', filename: document.filename, text: 'previewed bytes' });
  ports.finishImport.mockResolvedValueOnce({ status: 'imported', document })
    .mockResolvedValueOnce({ status: 'imported', document: { ...document, version: 2 } });
  ports.list.mockResolvedValueOnce([]).mockResolvedValueOnce([document])
    .mockResolvedValueOnce([{ ...document, version: 2 }]).mockResolvedValue([]);
  const revised = { ...citation, version: 2 };
  ports.search.mockResolvedValueOnce({ ...found, hits: [{ ...hit, citation: revised }] }).mockResolvedValue(noHits);
  ports.open.mockResolvedValueOnce({ ...hit, citation: revised, text: 'title\nkeyword\nend' }).mockResolvedValue(null);

  render(<BotDocumentSettings botId="one" assertCurrent={current} />);
  await screen.findByText(label('empty'));
  expect(ports.import).not.toHaveBeenCalled();
  fireEvent.click(button('import'));
  await screen.findByText('note.md');
  expect(ports.import).toHaveBeenNthCalledWith(1, { botId: 'one' });
  fireEvent.click(screen.getByRole('button', { name: `${label('replaceNamed')} note.md` }));
  await screen.findByText(`${label('version')} 2`);
  expect(ports.import).toHaveBeenNthCalledWith(2, { botId: 'one', replace: { documentId: document.documentId, version: 1 } });
  expect(ports.finishImport).toHaveBeenCalledTimes(2);
  expect(ports.finishImport).toHaveBeenCalledWith({ botId: 'one', reviewId: 'preview-id', approved: true });
  confirm.mockClear();

  const keywords = screen.getByRole('textbox', { name: label('query') });
  fireEvent.change(keywords, { target: { value: 'keyword' } });
  fireEvent.keyDown(keywords, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('button', { name: /note.md.*line/ }));
  expect(ports.open).toHaveBeenCalledWith({ botId: 'one', citation: revised });
  expect((await screen.findByText('keyword', { selector: 'mark' })).textContent).toBe('keyword');
  expect((screen.getByRole('region', { name: label('source') })).textContent).toContain(`${label('line')} 2`);
  expect(screen.getByText(/title/, { selector: 'pre' }).textContent).toBe('title\nkeyword\nend');

  const remove = () => fireEvent.click(screen.getByRole('button', { name: `${label('deleteNamed')} note.md` }));
  confirm.mockResolvedValueOnce(false);
  remove();
  await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  expect(ports.delete).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: `${label('deleteNamed')} note.md` }).disabled).toBe(false));
  remove();
  await screen.findByText(label('empty'));
  expect(ports.delete).toHaveBeenCalledWith({ botId: 'one', documentId: document.documentId, version: 2 });
  expect(screen.queryByRole('region', { name: label('source') })).toBeNull();
  expect(screen.queryByRole('button', { name: /note.md.*line/ })).toBeNull();
  await screen.findByText(label('noHits'));
  fireEvent.click(button('rebuild'));
  await screen.findByText(`${label('rebuilt')} 0`);
  expect(ports.rebuild).toHaveBeenCalledWith({ botId: 'one' });
});

it('keeps cancel quiet, explains invalid input and quota, and retries a real unavailable response without enabling anything', async () => {
  const ports = api();
  ports.list.mockRejectedValueOnce(createIpcError('PERMISSION_DENIED', 'private runtime unavailable'));
  ports.import.mockResolvedValueOnce({ status: 'canceled' })
    .mockRejectedValueOnce(createIpcError('INVALID_PARAMS', 'private path'))
    .mockRejectedValueOnce(createIpcError('PRECONDITION_FAILED', 'The companion document store has reached its size limit'));
  render(<BotDocumentSettings botId="one" assertCurrent={current} />);
  await screen.findByText(label('unavailable'));
  expect(screen.queryByText(label('empty'))).toBeNull();
  expect((button('import') as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'commonUi.retry' }));
  await screen.findByText(label('empty'));
  fireEvent.click(button('import'));
  await waitFor(() => expect((button('import') as HTMLButtonElement).disabled).toBe(false));
  expect(ports.list).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(button('import'));
  await screen.findByText(label('invalidFile'));
  expect(screen.queryByText('private path')).toBeNull();
  fireEvent.click(button('import'));
  await screen.findByText(label('capacity'));
  expect(screen.getByText(label('empty'))).toBeTruthy();
});

it('clears displayed material on authority rejection and handles a stale citation without a filesystem open', async () => {
  const ports = api();
  ports.list.mockResolvedValue([document]);
  ports.open.mockResolvedValueOnce(null);
  ports.rebuild.mockRejectedValueOnce(createIpcError('PERMISSION_DENIED', 'authority revoked'));
  render(<BotDocumentSettings botId="one" assertCurrent={current} />);
  await screen.findByText('note.md');
  query();
  fireEvent.click(await screen.findByRole('button', { name: /note.md.*line/ }));
  await screen.findByText(label('stale'));
  expect(screen.queryByRole('region', { name: label('source') })).toBeNull();
  await waitFor(() => expect((button('search') as HTMLButtonElement).disabled).toBe(false));
  query();
  fireEvent.click(await screen.findByRole('button', { name: /note.md.*line/ }));
  await screen.findByText('keyword', { selector: 'mark' });
  fireEvent.click(button('rebuild'));
  await screen.findByText(label('unavailable'));
  expect(screen.queryByText('note.md')).toBeNull();
  expect(screen.queryByText('keyword', { selector: 'mark' })).toBeNull();
});

it('drops late open results and aborts a pending delete confirmation when the partner changes', async () => {
  const ports = api();
  ports.list.mockImplementation(async ({ botId }) => botId === 'one' ? [document] : []);
  let finishOpen!: (result: Awaited<ReturnType<CompanionDocumentBridge['open']>>) => void;
  ports.open.mockImplementationOnce(() => new Promise(resolve => { finishOpen = resolve; }));
  const view = render(<BotDocumentSettings botId="one" assertCurrent={current} />);
  await screen.findByText('note.md');
  query();
  fireEvent.click(await screen.findByRole('button', { name: /note.md.*line/ }));
  await waitFor(() => expect(ports.open).toHaveBeenCalledOnce());
  view.rerender(<BotDocumentSettings botId="two" assertCurrent={current} />);
  await screen.findByText(label('empty'));
  await act(async () => finishOpen({ ...hit, text: 'old secret' }));
  expect(screen.queryByText('old secret')).toBeNull();
  expect(screen.queryByText('note.md')).toBeNull();

  let releaseConfirmation!: (allowed: boolean) => void;
  let confirmationSignal!: AbortSignal;
  confirm.mockImplementationOnce((_options, signal: AbortSignal) => {
    confirmationSignal = signal;
    return new Promise<boolean>(resolve => { releaseConfirmation = resolve; });
  });
  view.rerender(<BotDocumentSettings botId="one" assertCurrent={current} />);
  await screen.findByText('note.md');
  fireEvent.click(screen.getByRole('button', { name: `${label('deleteNamed')} note.md` }));
  await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  view.rerender(<BotDocumentSettings botId="two" assertCurrent={current} />);
  expect(confirmationSignal.aborted).toBe(true);
  await act(async () => releaseConfirmation(true));
  await screen.findByText(label('empty'));
  expect(ports.delete).not.toHaveBeenCalled();
});

it('rechecks access on window focus and contains a later list failure', async () => {
  const ports = api();
  ports.list.mockResolvedValueOnce([document]).mockRejectedValueOnce(Error('hidden path'));
  render(<BotDocumentSettings botId="one" assertCurrent={current} />);
  await screen.findByText('note.md');
  fireEvent(window, new Event('focus'));
  await screen.findByText(label('failed'));
  expect(screen.queryByText('note.md')).toBeNull();
  expect(screen.queryByText('hidden path')).toBeNull();
  expect(screen.queryByText(label('empty'))).toBeNull();
});

it('does not approve a selected snapshot until the owner confirms the displayed text', async () => {
  const ports = api();
  ports.import.mockResolvedValue({ status: 'review', reviewId: 'preview-id', filename: 'fixture.txt', text: '<private preview>' });
  ports.finishImport.mockResolvedValue({ status: 'canceled' });
  confirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
  let finish!: (accepted: boolean) => void;
  render(<BotDocumentSettings botId="one" assertCurrent={current} />);
  await screen.findByText(label('empty'));
  fireEvent.click(button('import'));
  await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  const confirmation = confirm.mock.calls[0]![0];
  const preview = render(confirmation.content);
  expect(screen.getByText('<private preview>')).toBeTruthy();
  expect(ports.finishImport).not.toHaveBeenCalled();
  preview.unmount();
  await act(async () => finish(false));
  expect(ports.finishImport).toHaveBeenCalledWith({ botId: 'one', reviewId: 'preview-id', approved: false });
  expect(ports.list).toHaveBeenCalledTimes(1);
});

it('revokes a confirmed preview still being saved when the partner changes', async () => {
  const ports = api();
  ports.import.mockResolvedValue({ status: 'review', reviewId: 'old-review', filename: 'fixture.txt', text: 'old material' });
  let settle!: (value: Awaited<ReturnType<CompanionDocumentBridge['finishImport']>>) => void;
  ports.finishImport.mockImplementation(({ approved }) => approved
    ? new Promise(resolve => { settle = resolve; })
    : Promise.resolve({ status: 'canceled' }));
  const view = render(<BotDocumentSettings botId="one" assertCurrent={current} />);
  await screen.findByText(label('empty'));
  fireEvent.click(button('import'));
  await waitFor(() => expect(ports.finishImport).toHaveBeenCalledWith({ botId: 'one', reviewId: 'old-review', approved: true }));
  view.rerender(<BotDocumentSettings botId="two" assertCurrent={current} />);
  await waitFor(() => expect(ports.finishImport).toHaveBeenCalledWith({ botId: 'one', reviewId: 'old-review', approved: false }));
  await act(async () => settle({ status: 'canceled' }));
  await screen.findByText(label('empty'));
  expect(ports.finishImport).toHaveBeenCalledTimes(2);
  expect(screen.queryByText('old material')).toBeNull();
});
