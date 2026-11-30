import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { CompanionDocumentBridge, CompanionDocumentCitation, CompanionDocumentImport } from '../../shared/companionDocuments.js';
import { readBoundedFileNoFollowWithStat } from '../utils/readBoundedFile.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isSupportedDocumentText } from './knowledgeDocuments.js';
import { createCompanionDocumentStore } from './knowledgeDocumentStore.js';

export const MAX_COMPANION_DOCUMENT_BYTES = 512 * 1024;

export async function readSelectedDocument(selectedPath: string) {
  const selected = path.normalize(selectedPath);
  const canonical = await realpath(selected);
  if (path.relative(selected, canonical) !== '') return null;
  const opened = await readBoundedFileNoFollowWithStat(selected, MAX_COMPANION_DOCUMENT_BYTES, {
    containWithin: path.dirname(canonical), nonBlocking: true, rejectHardLinks: true, verifyContentStability: true,
  });
  if (!opened || path.relative(selected, await realpath(selected)) !== '') return null;
  const current = await lstat(selected, { bigint: true });
  // The stable open handle can outlive a same-name replacement on disk.
  if (!current.isFile() || current.nlink !== 1n || current.dev !== opened.stat.dev || current.ino !== opened.stat.ino)
    return null;
  return opened.bytes;
}

export interface PreparedDocumentImport {
  botId: string;
  preview: Readonly<{ filename: string; text: string }>;
  assertCurrent(): void;
  publish(assertReviewCurrent?: () => void): Promise<CompanionDocumentImport>;
}

const target = { botId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/) };
const revision = { documentId: z.uuid(), version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) };
const schemas = {
  import: z.strictObject({ ...target, replace: z.strictObject(revision).optional() }),
  finishImport: z.strictObject({ ...target, reviewId: z.uuid(), approved: z.boolean() }),
  list: z.strictObject(target),
  search: z.strictObject({ ...target, query: z.string().trim().min(1).max(512), limit: z.number().int().min(1).max(20).optional() }),
  open: z.strictObject({ ...target, citation: z.strictObject({ ...revision, kind: z.literal('companion-document'),
    publicationId: z.uuid(), chunkIndex: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }) }),
  delete: z.strictObject({ ...target, ...revision }),
  rebuild: z.strictObject(target),
};

type Owner = Parameters<typeof createCompanionDocumentStore>[0] & { assertAuthorized(): Promise<void> };

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throwIpcError('INVALID_PARAMS', 'Invalid companion document request');
  return result.data;
}

export function parseDocumentReview(raw: unknown) {
  return parse(schemas.finishImport, raw);
}

function publicCitation({ kind, documentId, version, publicationId, chunkIndex }: CompanionDocumentCitation) {
  return { kind, documentId, version, publicationId, chunkIndex };
}

/** Explicit owner actions only. No assistant-tool registration or workspace discovery. */
export function createCompanionDocumentHost(deps: {
  resolve(botId: string): Promise<Owner>;
  read(selectedPath: string): Promise<Uint8Array | null>;
}): Omit<{ [K in keyof CompanionDocumentBridge]: (raw: unknown) => ReturnType<CompanionDocumentBridge[K]> }, 'import' | 'finishImport'> & {
  prepareImport(raw: unknown, choose: () => Promise<string | null>): Promise<PreparedDocumentImport | undefined>;
} {
  async function access(botId: string) {
    const owner = await deps.resolve(botId);
    owner.assertCurrent();
    if (owner.scope.botId !== botId) throwIpcError('PERMISSION_DENIED', 'Private companion access required');
    return { owner, scope: owner.scope, store: createCompanionDocumentStore(owner) };
  }

  return {
    async prepareImport(raw, choose) {
      const request = parse(schemas.import, raw);
      const { owner, scope } = await access(request.botId);
      const selected = await choose();
      owner.assertCurrent();
      if (selected === null) return;
      await owner.assertAuthorized();
      owner.assertCurrent();
      const filename = path.basename(selected);
      if (!path.isAbsolute(selected) || filename.length > 255 || !isSupportedDocumentText({ filename, text: '' }))
        throwIpcError('INVALID_PARAMS', 'Select one Markdown or plain-text file');
      const bytes = await deps.read(selected);
      owner.assertCurrent();
      if (!bytes || bytes.byteLength > MAX_COMPANION_DOCUMENT_BYTES)
        throwIpcError('INVALID_PARAMS', 'The selected document cannot be read within the permitted size and location');
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
      catch { throwIpcError('INVALID_PARAMS', 'The selected document must be valid UTF-8'); }
      if (text.includes('\0')) throwIpcError('INVALID_PARAMS', 'The selected document must be plain text');
      await owner.assertAuthorized();
      owner.assertCurrent();
      const preview = Object.freeze({ filename, text });
      return { botId: scope.botId, preview, assertCurrent: owner.assertCurrent, async publish(assertReviewCurrent) {
        const assertCurrent = () => {
          owner.assertCurrent();
          assertReviewCurrent?.();
        };
        assertCurrent();
        await owner.assertAuthorized();
        assertCurrent();
        // The store repeats this guard immediately before the synchronous rename.
        const store = createCompanionDocumentStore({ ...owner, assertCurrent });
        // Publish the approved in-memory snapshot, never reopen its former path.
        const document = await store.importApproved(scope, preview, request.replace);
        owner.assertCurrent();
        return document ? { status: 'imported', document } : { status: 'stale' };
      } };
    },
    async list(raw) {
      const { botId } = parse(schemas.list, raw);
      const { store, scope } = await access(botId);
      return store.list(scope);
    },
    async search(raw) {
      const { botId, query, limit } = parse(schemas.search, raw);
      const { store, scope } = await access(botId);
      const result = await store.search(scope, query, limit);
      return { mode: result.mode, hits: result.hits.map(hit => ({ ...hit, citation: publicCitation(hit.citation) })) };
    },
    async open(raw) {
      const { botId, citation } = parse(schemas.open, raw);
      const { store, scope } = await access(botId);
      const found = await store.openCitation(scope, { ...citation, ...scope }, 'snapshot');
      return found ? { ...found, citation: publicCitation(found.citation) } : null;
    },
    async delete(raw) {
      const { botId, documentId, version } = parse(schemas.delete, raw);
      const { store, scope, owner } = await access(botId);
      const removed = await store.removePublished(scope, { documentId, version });
      owner.assertCurrent();
      return removed;
    },
    async rebuild(raw) {
      const { botId } = parse(schemas.rebuild, raw);
      const { store, scope } = await access(botId);
      return store.rebuild(scope);
    },
  };
}
