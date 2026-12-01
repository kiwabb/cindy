import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { FileText, Search, Upload } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { extractIpcError } from '@/utils/ipcError';
import type {
  CompanionDocumentBridge,
  CompanionDocumentCitation,
  CompanionDocumentExcerpt,
  CompanionDocumentLocation,
  CompanionDocumentSearch,
  CompanionDocumentSummary,
} from '../../../shared/companionDocuments';
import { useBotTranslation } from './botPronounContext';

type Props = { botId: string; assertCurrent(): void };
type Action = { api: CompanionDocumentBridge; check(): void; signal: AbortSignal };
type Feedback = { key: string; count?: number; error?: boolean };

export function BotDocumentSettings(props: Props) {
  return <ScopedDocuments key={props.botId} {...props} />;
}

function ScopedDocuments({ botId, assertCurrent }: Props) {
  const { t } = useBotTranslation();
  const { confirm } = useConfirmDialog();
  const headingId = useId();
  const [documents, setDocuments] = useState<CompanionDocumentSummary[] | null>(null);
  const [query, setQuery] = useState('');
  const [resultLimit, setResultLimit] = useState('5');
  const [results, setResults] = useState<CompanionDocumentSearch | null>(null);
  const [source, setSource] = useState<CompanionDocumentExcerpt | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [busy, setBusy] = useState(true);
  const operation = useRef<AbortController | null>(null);
  const lastSearch = useRef('');
  const lastLimit = useRef(5);
  const highlighted = useRef<HTMLElement>(null);

  useLayoutEffect(() => () => {
    operation.current?.abort();
    operation.current = null;
  }, [assertCurrent]);
  useEffect(() => {
    if (source) highlighted.current?.scrollIntoView?.({ block: 'nearest' });
  }, [source]);

  const run = useCallback(async (work: (action: Action) => Promise<void>) => {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    const { signal } = controller;
    const check = () => {
      signal.throwIfAborted();
      assertCurrent();
    };
    try {
      check();
      setBusy(true);
      setFeedback(null);
      const api = window.electronAPI?.localDb?.bots?.companionDocuments;
      if (!api) {
        setFeedback({ key: 'unavailable', error: true });
        return;
      }
      await work({ api, check, signal });
    } catch (error) {
      try { check(); } catch { return; }
      const ipc = extractIpcError(error);
      const capacity = ipc?.code === 'PRECONDITION_FAILED' && ipc.message.includes('has reached its size limit');
      if (capacity) setFeedback({ key: 'capacity', error: true });
      else if (ipc?.code === 'INVALID_PARAMS') setFeedback({ key: 'invalidFile', error: true });
      else {
        // Revoke the display on failed access and require a fresh list before another action.
        setDocuments(null);
        setResults(null);
        setSource(null);
        const unavailable = ipc?.code === 'PERMISSION_DENIED';
        setFeedback({ key: unavailable ? 'unavailable' : 'failed', error: true });
      }
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        if (!signal.aborted) setBusy(false);
      }
    }
  }, [assertCurrent]);

  const refresh = useCallback(async ({ api, check }: Action) => {
    const listed = await api.list({ botId });
    check();
    setDocuments(listed);
    if (lastSearch.current) {
      const result = await api.search({ botId, query: lastSearch.current, limit: lastLimit.current });
      check();
      setResults(result);
    }
  }, [botId]);

  useEffect(() => {
    void run(refresh);
    const onFocus = () => {
      if (operation.current) return;
      setDocuments(null);
      setResults(null);
      setSource(null);
      void run(refresh);
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [run, refresh]);

  async function refreshAfterChange(action: Action, status: Feedback) {
    setDocuments(null);
    setResults(null);
    setSource(null);
    await refresh(action);
    action.check();
    setFeedback(status);
  }

  function importDocument(previous?: CompanionDocumentSummary) {
    void run(async action => {
      const replace = previous && { documentId: previous.documentId, version: previous.version };
      const review = await action.api.import(replace ? { botId, replace } : { botId });
      if (review.status === 'canceled') return;

      const decision = { botId, reviewId: review.reviewId };
      const cancel = () => { void action.api.finishImport({ ...decision, approved: false }).catch(() => {}); };
      if (action.signal.aborted) { cancel(); return; }
      action.signal.addEventListener('abort', cancel, { once: true });
      try {
        action.check();
        const approved = await confirm({
          title: review.filename,
          description: t('bots.documents.review'),
          content: <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words text-start text-12">{review.text}</pre>,
          confirmText: t(previous ? 'bots.documents.replace' : 'bots.documents.import'),
          contentSelectable: true,
        }, action.signal);
        action.check();
        const result = await action.api.finishImport({ ...decision, approved });
        action.check();
        if (!approved || result.status === 'canceled') return;
        if (result.status === 'review-expired') {
          setFeedback({ key: 'reviewExpired', error: true });
          return;
        }
        await refreshAfterChange(action, { key: result.status === 'stale' ? 'stale' : previous ? 'replaced' : 'imported' });
      } catch (error) {
        if (!action.signal.aborted) cancel();
        throw error;
      } finally {
        action.signal.removeEventListener('abort', cancel);
      }
    });
  }

  function deleteDocument(document: CompanionDocumentSummary) {
    void run(async action => {
      const accepted = await confirm({
        title: t('bots.documents.deleteTitle', { filename: document.filename }),
        description: t('bots.documents.deleteDescription'),
        confirmVariant: 'destructive',
        confirmText: t('bots.documents.delete'),
      }, action.signal);
      action.check();
      if (!accepted) return;
      const deleted = await action.api.delete({ botId, documentId: document.documentId, version: document.version });
      action.check();
      await refreshAfterChange(action, { key: deleted ? 'deleted' : 'stale' });
    });
  }

  function search() {
    const term = query.trim();
    if (!term) return;
    void run(async ({ api, check }) => {
      setResults(null);
      setSource(null);
      const limit = Number(resultLimit);
      const result = await api.search({ botId, query: term, limit });
      check();
      lastSearch.current = term;
      lastLimit.current = limit;
      setResults(result);
    });
  }

  function clearSearch() {
    setQuery('');
    lastSearch.current = '';
    setResults(null);
    setSource(null);
  }

  function open(citation: CompanionDocumentCitation) {
    void run(async action => {
      setSource(null);
      const snapshot = await action.api.open({ botId, citation });
      action.check();
      if (snapshot) setSource(snapshot);
      else await refreshAfterChange(action, { key: 'stale' });
    });
  }

  function rebuild() {
    void run(async action => {
      const result = await action.api.rebuild({ botId });
      action.check();
      await refreshAfterChange(action, { key: 'rebuilt', count: result.documentCount });
    });
  }

  const ready = documents !== null;
  const lineLabel = ({ startLine: start, endLine: end }: CompanionDocumentLocation) => start === end
    ? t('bots.documents.line', { start }) : t('bots.documents.lines', { start, end });

  return (
    <section aria-labelledby={headingId} aria-busy={busy} className="flex min-w-0 flex-col gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={headingId} className="flex min-w-0 items-center gap-2 text-14 font-medium">
          <FileText size={16} aria-hidden="true" /> {t('bots.documents.title')}
        </h3>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" size="sm" disabled={busy || !ready} onClick={() => importDocument()}>
            <Upload size={14} aria-hidden="true" /> {t('bots.documents.import')}
          </Button>
          <Button variant="secondary" tone="quiet" size="sm" disabled={busy || !ready} onClick={rebuild}>
            {t('bots.documents.rebuild')}
          </Button>
        </div>
      </div>
      <p className="text-12 text-[var(--text-secondary)]">{t('bots.documents.hint')}</p>
      {busy ? <span className="flex items-center gap-2 text-12 text-[var(--text-secondary)]" role="status">
        <Spinner size={12} /> {t('bots.documents.loading')}
      </span> : null}
      {feedback ? <p role={feedback.error ? 'alert' : 'status'} className="text-12 text-[var(--text-secondary)]">
        {feedback.count === undefined ? t(`bots.documents.${feedback.key}`) : t(`bots.documents.${feedback.key}`, { total: feedback.count })}
      </p> : null}
      {!ready && !busy && feedback ? <div>
        <Button variant="secondary" size="sm" onClick={() => void run(refresh)}>{t('commonUi.retry')}</Button>
      </div> : null}
      {ready ? <>
        {documents.length ? <ul className="flex flex-col gap-1">
          {documents.map(document => <li key={document.documentId} className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] py-2">
            <div className="min-w-0 break-words">
              <p className="text-13">{document.filename}</p>
              <p className="text-12 text-[var(--text-secondary)]">{t('bots.documents.version', { version: document.version })}</p>
            </div>
            <div className="flex flex-wrap gap-1">
              <Button variant="secondary" tone="quiet" size="sm" disabled={busy}
                aria-label={t('bots.documents.replaceNamed', { filename: document.filename })} onClick={() => importDocument(document)}>
                {t('bots.documents.replace')}
              </Button>
              <Button variant="secondary" tone="quiet" size="sm" disabled={busy}
                aria-label={t('bots.documents.deleteNamed', { filename: document.filename })} onClick={() => deleteDocument(document)}>
                {t('bots.documents.delete')}
              </Button>
            </div>
          </li>)}
        </ul> : <p className="text-13 text-[var(--text-secondary)]">{t('bots.documents.empty')}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-12 text-[var(--text-secondary)]">{t('bots.documents.resultLimit')}</span>
          <Select label={t('bots.documents.resultLimit')} size="compact" width="xs" value={resultLimit} disabled={busy}
            options={['5', '10', '20'].map(value => ({ value, label: value }))} onValueChange={setResultLimit} />
          <div className="min-w-0 flex-1">
            <Input size="md" ariaLabel={t('bots.documents.query')} placeholder={t('bots.documents.query')}
              value={query} maxLength={512} disabled={busy} onChange={value => {
                setQuery(value);
                if (!value.trim()) {
                  lastSearch.current = '';
                  setResults(null);
                  setSource(null);
                }
              }}
              onKeyDown={event => {
                if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  clearSearch();
                  return;
                }
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  search();
                }
              }} />
          </div>
          <Button variant="secondary" size="sm" disabled={busy || !query.trim()} onClick={search}>
            <Search size={14} aria-hidden="true" /> {t('bots.documents.search')}
          </Button>
          {query ? <Button variant="secondary" tone="quiet" size="sm" disabled={busy} onClick={clearSearch}>
            {t('settings.search.clear')}
          </Button> : null}
        </div>
        {results && (results.hits.length ? <ul className="flex flex-col gap-2">
          {results.hits.map(hit => <li key={`${hit.citation.publicationId}:${hit.citation.chunkIndex}`}>
            <Button variant="secondary" size="sm" disabled={busy}
              aria-label={`${hit.filename} · ${lineLabel(hit.location)}`}
              onClick={() => open(hit.citation)}>
              <span className="min-w-0 truncate">{hit.filename}</span> <span>{lineLabel(hit.location)}</span>
            </Button>
            <p className="mt-1 line-clamp-2 break-words text-12 text-[var(--text-secondary)]">{hit.text}</p>
          </li>)}
        </ul> : <p role="status" className="text-13 text-[var(--text-secondary)]">{t('bots.documents.noHits')}</p>)}
        {source ? <section aria-label={t('bots.documents.source')} className="min-w-0 border-t border-[var(--border-default)] pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="min-w-0 break-words text-13 font-medium">{source.filename} · {lineLabel(source.location)}</h4>
            <Button variant="secondary" tone="quiet" size="sm" onClick={() => setSource(null)}>{t('bots.documents.close')}</Button>
          </div>
          <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--border-default)] p-3 text-12">
            {source.text.slice(0, source.location.startOffset)}
            <mark ref={highlighted} className="doc-search-mark">
              {source.text.slice(source.location.startOffset, source.location.endOffset)}
            </mark>
            {source.text.slice(source.location.endOffset)}
          </pre>
        </section> : null}
      </> : null}
    </section>
  );
}
