import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import type { NightlyMemoryBridge, NightlyMemoryStatus, ProtectedArchiveReview, ProtectedMemoryBridge, ProtectedMemoryDecision, ProtectedMemoryMigrationStatus } from '../../../shared/protectedMemory';
import { useBotTranslation } from './botPronounContext';

type Props = { botId: string; assertCurrent(): void; migration: ProtectedMemoryBridge; nightly: NightlyMemoryBridge };

/** This control is mounted only on the local private-memory settings target. */
export function ProtectedMemoryControl({ botId, assertCurrent, migration, nightly }: Props) {
  const { t } = useBotTranslation();
  const { confirm } = useConfirmDialog();
  const [review, setReview] = useState<ProtectedMemoryMigrationStatus | null>(null);
  const [archive, setArchive] = useState<ProtectedArchiveReview | null>(null);
  const [stagingArchives, setStagingArchives] = useState<Array<{ id: string; kind: 'review' | 'interrupted' }>>([]);
  const [setting, setSetting] = useState<NightlyMemoryStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [failed, setFailed] = useState(false);
  const [model, setModel] = useState('');
  const [timezone, setTimezone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const [time, setTime] = useState('03:00');
  const [dailyCalls, setDailyCalls] = useState('1');
  const [ageArchiveEnabled, setAgeArchiveEnabled] = useState(false);
  const load = useCallback(async () => {
    assertCurrent();
    let next: ProtectedMemoryMigrationStatus;
    try {
      next = await migration.status({ botId });
    } catch (error) {
      // A missing canonical task must not prevent the owner from seeing and revoking existing consent.
      const value = await nightly.get({ botId });
      assertCurrent(); setReview(null); setSetting(value);
      throw error;
    }
    assertCurrent(); setReview(next);
    if (next.state === 'not-staged' || next.state === 'pending') { setSetting(null); setArchive(null); setStagingArchives([]); return; }
    const value = await nightly.get({ botId });
    assertCurrent(); setSetting(value);
    const retained = next.state === 'ready' ? await migration.stagingArchives({ botId }) : [];
    assertCurrent(); setStagingArchives(retained);
    if (next.state === 'ready' && !next.conflicts.length) {
      const archived = await migration.archived({ botId });
      assertCurrent(); setArchive(archived);
    } else setArchive(null);
    if (value.configuration) {
      setModel(value.configuration.model); setTimezone(value.configuration.timezone);
      setTime(`${String(value.configuration.hour).padStart(2, '0')}:${String(value.configuration.minute).padStart(2, '0')}`);
      setDailyCalls(String(value.configuration.dailyCalls));
      setAgeArchiveEnabled(value.configuration.ageArchiveEnabled);
    }
  }, [assertCurrent, botId, migration, nightly]);
  useEffect(() => { let live = true; setBusy(true); setFailed(false);
    void load().catch(() => { if (live) setFailed(true); }).finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [load]);
  const run = async (operation: () => Promise<unknown>, refresh = true) => {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setFailed(false);
    try { assertCurrent(); await operation(); assertCurrent(); if (refresh) await load(); }
    catch { try { assertCurrent(); setFailed(true); } catch { /* The owner or view changed. */ } }
    finally { busyRef.current = false; try { assertCurrent(); setBusy(false); } catch { /* Closed views cannot receive results. */ } }
  };
  const stage = async () => {
    if (!await confirm({ title: t('bots.memory.protected.title'), description: `${t('bots.memory.protected.stageConfirm')} ${t('bots.memory.protected.blockedCloud')}`,
      confirmText: t('bots.memory.protected.stage') })) return;
    await run(() => migration.stage({ botId }));
  };
  const restartReview = async () => {
    if (!review || review.state !== 'pending') return;
    if (!await confirm({ title: t('bots.memory.protected.restartReview'), description: t('bots.memory.protected.restartDescription'),
      confirmText: t('bots.memory.protected.restartReview') })) return;
    await run(() => migration.restartReview({ botId, expectedManifest: review.manifest, expectedRevision: review.revision }));
  };
  const complete = async () => {
    if (!review || review.state !== 'pending' || review.needsRestart || review.conflicts.length || review.ledgers.some(ledger => ledger.state === 'pending')) return;
    if (!await confirm({ title: t('bots.memory.protected.title'), description: t('bots.memory.protected.confirmDescription'),
      confirmText: t('bots.memory.protected.confirm') })) return;
    await run(() => migration.confirm({ botId, manifest: review.manifest }));
  };
  const decide = async (item: Extract<ProtectedMemoryMigrationStatus, { conflicts: unknown }>['conflicts'][number], decision: ProtectedMemoryDecision['decision']) => {
    if (!review || (review.state !== 'pending' && review.state !== 'ready') || review.needsRestart) return;
    if (decision === 'import' && item.tombstone) return;
    await run(() => migration.resolve({ botId, id: item.id, expectedManifest: review.manifest,
      expectedRevision: review.revision, decision }));
  };
  const decideLedger = async (ledger: Extract<ProtectedMemoryMigrationStatus, { ledgers: unknown }>['ledgers'][number], decision: 'include' | 'exclude') => {
    if (!review || (review.state !== 'pending' && review.state !== 'ready') || review.needsRestart) return;
    await run(() => migration.reviewLedger({ botId, ledgerId: ledger.id, fingerprint: ledger.fingerprint, decision,
      expectedManifest: review.manifest, expectedRevision: review.revision }));
  };
  const discardStaging = async (archiveId: string) => {
    if (!await confirm({ title: t('bots.memory.protected.discardStaging'),
      description: t('bots.memory.protected.discardStagingDescription'), confirmText: t('bots.memory.protected.discardStaging') })) return;
    await run(() => migration.discardStagingArchive({ botId, archiveId }));
  };
  const restoreArchive = async (filename: string) => {
    if (!archive || !await confirm({ title: t('bots.memory.protected.archiveRestore'),
      description: t('bots.memory.protected.archiveRestoreConfirm'), confirmText: t('bots.memory.protected.archiveRestore') })) return;
    await run(() => migration.restoreArchive({ botId, filename, expectedRevision: archive.revision }));
  };
  const saveNightly = async (enabled: boolean) => {
    if (!setting) return;
    if (!enabled) { await run(() => nightly.set({ botId, expectedRevision: setting.revision, configuration: null })); return; }
    const match = /^(\d{2}):(\d{2})$/.exec(time);
    if (!match || !model || !timezone.trim()) { setFailed(true); return; }
    if (!await confirm({ title: t('bots.memory.protected.nightlyTitle'), description: t('bots.memory.protected.nightlyConfirm', { model }),
      confirmText: t('bots.memory.protected.enable') })) return;
    await run(() => nightly.set({ botId, expectedRevision: setting.revision,
      configuration: { model, timezone: timezone.trim(), hour: Number(match[1]), minute: Number(match[2]), dailyCalls: Number(dailyCalls), ageArchiveEnabled } }));
  };
  return <section className="flex min-w-0 flex-col gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-3" aria-busy={busy}>
    <h3 className="text-13 font-medium">{t('bots.memory.protected.title')}</h3>
    <p className="text-12 text-[var(--text-secondary)]">{t('bots.memory.protected.boundary')}</p>
    <p className="text-12 text-[var(--text-secondary)]">{t('bots.memory.protected.blockedCloud')}</p>
    <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run(() => migration.openLegacyFolders({ botId }), false)}>{t('bots.memory.protected.openLegacyFolders')}</Button>
    {review?.state === 'not-staged' && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void stage()}>{t('bots.memory.protected.stage')}</Button>}
    {review && review.state !== 'not-staged' && review.state !== 'blocked' && <>
      {review.needsRestart && <p role="status" className="text-12 text-[var(--text-secondary)]">{t('bots.memory.protected.restartDescription')}</p>}
      {review.state === 'pending' && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void restartReview()}>{t('bots.memory.protected.restartReview')}</Button>}
      {review.ledgers.map(ledger => <article key={ledger.id} className="flex flex-col gap-2 border-t border-[var(--border-default)] pt-2">
        <h4 className="text-13 font-medium">{t(`bots.memory.protected.ledger.${ledger.rootLabel}`)}</h4>
        <p className="text-12 text-[var(--text-secondary)]">{t('bots.memory.protected.ledger.counts', { sources: ledger.sourceCount, jobs: ledger.jobCount, derivations: ledger.derivationCount, suppressions: ledger.suppressionCount })}</p>
        <p className="break-all text-12">{ledger.fingerprint}</p>
        <div className="flex gap-2"><Button size="sm" variant="secondary" disabled={busy || review.needsRestart || review.state === 'ready' || ledger.state === 'included'} onClick={() => void decideLedger(ledger, 'include')}>{t('bots.memory.protected.ledger.include')}</Button>
          <Button size="sm" variant="secondary" disabled={busy || review.needsRestart || ledger.state === 'excluded'} onClick={() => void decideLedger(ledger, 'exclude')}>{t('bots.memory.protected.ledger.exclude')}</Button></div>
      </article>)}
      {review.conflicts.map(item => <article key={item.id} className="flex min-w-0 flex-col gap-2 border-t border-[var(--border-default)] pt-2">
        <h4 className="text-13 font-medium">{item.filename ?? t('bots.memory.protected.unreadable')}</h4>
        {item.kind === 'unreadable' ? <p className="text-12">{t('bots.memory.protected.unreadable')}</p> : <>
          <div><span className="text-12">{t('bots.memory.protected.before')}</span><pre className="whitespace-pre-wrap break-words text-12">{item.before ?? '—'}</pre></div>
          <div><span className="text-12">{t('bots.memory.protected.after')}</span><pre className="whitespace-pre-wrap break-words text-12">{item.after ?? '—'}</pre></div>
          {item.current && <div><span className="text-12">{t('bots.memory.protected.current')}</span><pre className="whitespace-pre-wrap break-words text-12">{item.current.title}{'\n'}{item.current.body}</pre></div>}
        </>}
        {item.tombstone && <p className="text-12 text-[var(--text-secondary)]">{t('bots.memory.protected.deleted')}</p>}
        <div className="flex flex-wrap gap-2"><Button size="sm" variant="secondary" disabled={busy || review.needsRestart} onClick={() => void decide(item, 'keep-current')}>{t('bots.memory.protected.keep')}</Button>
          <Button size="sm" variant="secondary" disabled={busy || review.needsRestart || !item.canImport || item.tombstone} onClick={() => void decide(item, 'import')}>{t('bots.memory.protected.import')}</Button></div>
      </article>)}
      {review.state === 'pending' && !review.needsRestart && !review.conflicts.length && review.ledgers.every(ledger => ledger.state !== 'pending') && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void complete()}>{t('bots.memory.protected.confirm')}</Button>}
      {review.state === 'ready' && stagingArchives.length > 0 && <div className="flex flex-col gap-2">
        <p className="text-12 text-[var(--text-secondary)]">{t('bots.memory.protected.stagingNotice')}</p>
        {stagingArchives.map(item => <div key={item.id} className="flex flex-wrap items-center gap-2">
          <span className="break-all text-12">{item.id}</span>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void discardStaging(item.id)}>{t('bots.memory.protected.discardStaging')}</Button>
        </div>)}
      </div>}
      {review.state === 'ready' && !review.conflicts.length && setting && <div className="flex flex-col gap-2">
        <h4 className="text-13 font-medium">{t('bots.memory.protected.nightlyTitle')}</h4>
        <p className="text-12 text-[var(--text-secondary)]">{t('bots.memory.protected.nightlyHint')}</p>
        <p className="text-12 text-[var(--text-secondary)]">{t('bots.memory.protected.scheduleHint')}</p>
        <FormField label={t('bots.memory.protected.model')}>{control =>
          <Select {...control} label={t('bots.memory.protected.model')} value={model} options={setting.models.map(item => ({ value: item.id, label: item.label }))} onValueChange={setModel} disabled={busy || !setting.available} width="full" />}</FormField>
        <FormField label={t('bots.memory.protected.timezone')}>{control =>
          <Input {...control} value={timezone} onChange={setTimezone} disabled={busy} />}</FormField>
        <FormField label={t('bots.memory.protected.time')}>{control =>
          <Input {...control} type="time" value={time} onChange={setTime} disabled={busy} />}</FormField>
        <FormField label={t('bots.memory.protected.budget')}>{control =>
          <Select {...control} label={t('bots.memory.protected.budget')} value={dailyCalls} options={Array.from({ length: 8 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))} onValueChange={setDailyCalls} disabled={busy} width="full" />}</FormField>
        <label className="flex items-center gap-2 text-12"><Checkbox checked={ageArchiveEnabled} onChange={event => setAgeArchiveEnabled(event.target.checked)} disabled={busy} />{t('bots.memory.protected.ageArchive')}</label>
        <div className="flex gap-2"><Button size="sm" disabled={busy || !setting.available || !model} onClick={() => void saveNightly(true)}>{setting.enabled ? t('bots.save') : t('bots.memory.protected.enable')}</Button>
          {setting.enabled && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void saveNightly(false)}>{t('bots.memory.protected.disable')}</Button>}</div>
        {!setting.available && <p className="text-12">{t('bots.memory.protected.unavailable')}</p>}
      </div>}
      {review.state === 'ready' && !review.conflicts.length && archive && <section className="flex flex-col gap-2">
        <h4 className="text-13 font-medium">{t('bots.memory.protected.archiveTitle')}</h4>
        {archive.entries.map(item => <article key={item.filename} className="flex flex-col gap-2 border-t border-[var(--border-default)] pt-2">
          <p className="text-13 font-medium">{item.title}</p><pre className="whitespace-pre-wrap break-words text-12">{item.body}</pre>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void restoreArchive(item.filename)}>{t('bots.memory.protected.archiveRestore')}</Button>
        </article>)}
      </section>}
      {review.state === 'ready' && review.conflicts.length > 0 && setting?.enabled && <div className="flex flex-col gap-2">
        <p className="text-12 text-[var(--text-secondary)]">{t('bots.memory.protected.unavailable')}</p>
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => void saveNightly(false)}>{t('bots.memory.protected.disable')}</Button>
      </div>}
    </>}
    {!review && setting?.enabled && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void saveNightly(false)}>{t('bots.memory.protected.disable')}</Button>}
    {review?.state === 'blocked' && setting?.enabled && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void saveNightly(false)}>{t('bots.memory.protected.disable')}</Button>}
    {failed && <p role="alert" className="text-12">{t('bots.memory.protected.error')}</p>}
    <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run(load, false)}>{t('bots.memory.protected.refresh')}</Button>
  </section>;
}
