import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import { createCompanionDocumentIndex, isSupportedDocumentText, type ApprovedText, type DocumentCitation } from './knowledgeDocuments.js';
import { createScopedStateFile, type TransactionLock } from './store.js';
import { assertId, type Scope } from './types.js';
import type { CompanionDocumentRevision, CompanionDocumentSummary } from '../../shared/companionDocuments.js';

const id = z.string().min(1).max(256);
const versionNumber = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const reservation = z.strictObject({
  authorizationEpoch: id, publicationId: z.uuid(), snapshotDigest: digest,
});
const publication = z.strictObject({
  version: versionNumber, publicationId: z.uuid(), snapshotDigest: digest, filename: z.string(), text: z.string(),
});
const entry = z.strictObject({
  latestVersion: versionNumber, pending: reservation.optional(), published: publication.optional(),
});
const ledger = z.strictObject({
  schema: z.literal(1), ownerId: id, botId: id, documents: z.record(id, entry),
});

type Ledger = z.infer<typeof ledger>;
type Entry = z.infer<typeof entry>;
type Publication = z.infer<typeof publication>;
type Ticket = Readonly<Scope & z.infer<typeof reservation> & { documentId: string; version: number }>;
type Citation = DocumentCitation & { readonly publicationId: string };

function snapshotDigest({ filename, text }: ApprovedText): string {
  return createHash('sha256').update(JSON.stringify([filename, text])).digest('hex');
}

function validateLedger(input: unknown) {
  const checked = ledger.parse(input);
  if (Object.keys((input as Ledger).documents).length !== Object.keys(checked.documents).length)
    throw Error('COMPANION_DOCUMENT_LEDGER_INVALID');
  for (const [documentId, { latestVersion, pending, published }] of Object.entries(checked.documents)) {
    assertId(documentId);
    if (!published) continue;
    const validRevision = pending ? published.version < latestVersion : published.version === latestVersion;
    if (!validRevision || !isSupportedDocumentText(published) || snapshotDigest(published) !== published.snapshotDigest)
      throw Error('COMPANION_DOCUMENT_LEDGER_INVALID');
  }
}

function ownEntry(state: Ledger, documentId: string): Entry | undefined {
  return Object.hasOwn(state.documents, documentId) ? state.documents[documentId] : undefined;
}

function addToIndex(index: ReturnType<typeof createCompanionDocumentIndex>, scope: Readonly<Scope>,
  documentId: string, document: Publication) {
  const ticket = index.begin(scope, documentId, document.version);
  if (!ticket || !index.commit(ticket, document)) throw Error('COMPANION_DOCUMENT_LEDGER_INVALID');
}

/** Host-only adapter. File approval, scope and authorization generation are supplied by Main. */
export function createCompanionDocumentStore(input: {
  ownerRoot: string;
  scope: Readonly<Scope>;
  authorizationEpoch: string;
  assertCurrent(): void;
  assertAuthorized?(): Promise<void>;
  assertBeforeRename?(): void;
}) {
  const { ownerRoot, authorizationEpoch, assertCurrent } = input;
  const scope = Object.freeze({ ownerId: input.scope.ownerId, botId: input.scope.botId });
  assertId(authorizationEpoch);
  const directory = path.join(ownerRoot, 'companion-state');

  function assertBound() {
    assertCurrent();
    if (realpathSync(ownerRoot) !== ownerRoot || !lstatSync(ownerRoot).isDirectory())
      throw Error('COMPANION_PRIVATE_ROOT_REDIRECTED');
    const child = lstatSync(directory, { throwIfNoEntry: false });
    if (child && (!child.isDirectory() || realpathSync(directory) !== directory))
      throw Error('COMPANION_PRIVATE_ROOT_REDIRECTED');
  }

  const lock: TransactionLock = (file, run) =>
    withCrossProcessLock(file, { label: 'companion-knowledge-documents', waitMs: 3000 }, async status => {
      if (!status.held) throw Error('COMPANION_STATE_BUSY');
      return run();
    });
  const disk = createScopedStateFile<Ledger>(ownerRoot, scope, '-knowledge-documents', assertBound, lock, {
    initial: owner => ({ ...owner, schema: 1, documents: {} }),
    validate: validateLedger,
    strictRead: true,
    beforeCommit: input.assertAuthorized,
    beforeRename: input.assertBeforeRename,
  });

  function assertScope(request: Readonly<Scope>) {
    if (request.ownerId !== scope.ownerId || request.botId !== scope.botId)
      throw Error('COMPANION_DOCUMENT_SCOPE_CHANGED');
    assertBound();
  }

  async function begin(request: Readonly<Scope>, documentId: string, version: number, approved: ApprovedText): Promise<Ticket | undefined> {
    assertScope(request);
    assertId(documentId);
    const snapshot = { filename: approved.filename, text: approved.text };
    if (!versionNumber.safeParse(version).success || !isSupportedDocumentText(snapshot)) return;
    const pending = { authorizationEpoch, publicationId: randomUUID(), snapshotDigest: snapshotDigest(snapshot) };
    return disk.transact(assertBound, state => {
      const previous = ownEntry(state, documentId);
      if (version <= (previous?.latestVersion ?? 0)) return { value: undefined, changed: false };
      state.documents[documentId] = { latestVersion: version, pending, published: previous?.published };
      return { value: Object.freeze({ ...scope, documentId, version, ...pending }), changed: true };
    });
  }

  async function commit(ticket: Ticket, approved: ApprovedText): Promise<boolean> {
    assertScope(ticket);
    const { authorizationEpoch: epoch, documentId, version, publicationId, snapshotDigest: approvedDigest } = ticket;
    const snapshot = { filename: approved.filename, text: approved.text };
    if (epoch !== authorizationEpoch || !isSupportedDocumentText(snapshot) || snapshotDigest(snapshot) !== approvedDigest)
      return false;
    return disk.transact(assertBound, state => {
      const saved = ownEntry(state, documentId);
      if (!saved?.pending || saved.latestVersion !== version || saved.pending.authorizationEpoch !== epoch
          || saved.pending.publicationId !== publicationId || saved.pending.snapshotDigest !== approvedDigest)
        return { value: false, changed: false };
      state.documents[documentId] = {
        latestVersion: version,
        published: { ...snapshot, version, publicationId, snapshotDigest: approvedDigest },
      };
      return { value: true, changed: true };
    });
  }

  async function remove(request: Readonly<Scope>, documentId: string, expectedVersion: number): Promise<boolean> {
    assertScope(request);
    return disk.transact(assertBound, state => {
      const saved = ownEntry(state, documentId);
      if (!saved || saved.latestVersion !== expectedVersion || (!saved.pending && !saved.published))
        return { value: false, changed: false };
      state.documents[documentId] = { latestVersion: expectedVersion };
      return { value: true, changed: true };
    });
  }

  /** Dialog approval is already complete. Publish directly with no pending reservation. */
  async function importApproved(request: Readonly<Scope>, approved: ApprovedText,
    replace?: CompanionDocumentRevision): Promise<CompanionDocumentSummary | undefined> {
    assertScope(request);
    const documentId = replace?.documentId ?? randomUUID();
    assertId(documentId);
    const snapshot = { filename: approved.filename, text: approved.text };
    if (!isSupportedDocumentText(snapshot)) throw Error('COMPANION_DOCUMENT_INVALID_SNAPSHOT');
    return disk.transact(assertBound, state => {
      const previous = ownEntry(state, documentId);
      if (replace ? previous?.published?.version !== replace.version : !!previous)
        return { value: undefined, changed: false };
      const version = (previous?.latestVersion ?? 0) + 1;
      if (!versionNumber.safeParse(version).success) throw Error('COMPANION_DOCUMENT_VERSION_EXHAUSTED');
      state.documents[documentId] = {
        latestVersion: version,
        published: { ...snapshot, version, publicationId: randomUUID(), snapshotDigest: snapshotDigest(snapshot) },
      };
      return { value: { documentId, version, filename: snapshot.filename }, changed: true };
    });
  }

  function removePublished(request: Readonly<Scope>, { documentId, version }: CompanionDocumentRevision) {
    assertScope(request);
    return disk.transact(assertBound, state => {
      const saved = ownEntry(state, documentId);
      if (saved?.published?.version !== version) return { value: false, changed: false };
      state.documents[documentId] = { latestVersion: saved.latestVersion };
      return { value: true, changed: true };
    });
  }

  async function read<T>(request: Readonly<Scope>, project: (state: Ledger) => T): Promise<T> {
    assertScope(request);
    // Order rebuild and citation reads with updates. The transient index never leaves this transaction.
    const value = await disk.transact(assertBound, state => ({ value: project(state), changed: false }));
    if (input.assertAuthorized) await input.assertAuthorized();
    assertBound();
    return value;
  }

  function list(request: Readonly<Scope>) {
    return read(request, state => summaries(state));
  }

  function summaries(state: Ledger): CompanionDocumentSummary[] {
    return Object.entries(state.documents).flatMap(([documentId, { published }]) =>
      published ? [{ documentId, version: published.version, filename: published.filename }] : []);
  }

  function rebuildIndex(state: Ledger) {
    const index = createCompanionDocumentIndex(scope, () => true);
    for (const [documentId, { published }] of Object.entries(state.documents)) {
      if (published) addToIndex(index, scope, documentId, published);
    }
    return index;
  }

  function rebuild(request: Readonly<Scope>) {
    return read(request, state => ({
      mode: rebuildIndex(state).search(scope, '')!.mode,
      documentCount: summaries(state).length,
    }));
  }

  function search(request: Readonly<Scope>, query: string, limit?: number) {
    return read(request, state => {
      const index = rebuildIndex(state);
      const result = index.search(scope, query, limit)!;
      return { mode: result.mode, hits: result.hits.map(hit => ({
        ...hit, citation: { ...hit.citation, publicationId: ownEntry(state, hit.citation.documentId)!.published!.publicationId },
      })) };
    });
  }

  function openCitation(request: Readonly<Scope>, citation: Citation, view: 'excerpt' | 'snapshot' = 'excerpt') {
    return read(request, state => {
      const document = ownEntry(state, citation.documentId)?.published;
      if (!document || document.publicationId !== citation.publicationId || document.version !== citation.version)
        return;
      const index = createCompanionDocumentIndex(scope, () => true);
      addToIndex(index, scope, citation.documentId, document);
      const found = index.openCitation(scope, citation);
      if (found) return { ...found, text: view === 'snapshot' ? document.text : found.text, citation: { ...found.citation, publicationId: document.publicationId } };
    });
  }

  return { begin, commit, remove, importApproved, removePublished, list, search, rebuild, openCitation };
}
