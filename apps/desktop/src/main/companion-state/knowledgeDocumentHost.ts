import path from 'node:path';
import { z } from 'zod';
import type { CompanionDocumentBridge, CompanionDocumentCitation, CompanionDocumentImport } from '../../shared/companionDocuments.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isSupportedDocumentText } from './knowledgeDocuments.js';
import { createCompanionDocumentStore } from './knowledgeDocumentStore.js';

export const MAX_COMPANION_DOCUMENT_BYTES = 512 * 1024;

const target = { botId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/) };
const revision = { documentId: z.uuid(), version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) };
const schemas = {
  import: z.strictObject({ ...target, replace: z.strictObject(revision).optional() }),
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

function publicCitation({ kind, documentId, version, publicationId, chunkIndex }: CompanionDocumentCitation) {
  return { kind, documentId, version, publicationId, chunkIndex };
}

/** Explicit owner actions only. No assistant-tool registration or workspace discovery. */
export function createCompanionDocumentHost(deps: {
  resolve(botId: string): Promise<Owner>;
  read(selectedPath: string): Promise<Uint8Array | null>;
}): Omit<{ [K in keyof CompanionDocumentBridge]: (raw: unknown) => ReturnType<CompanionDocumentBridge[K]> }, 'import'> & {
  import(raw: unknown, choose: () => Promise<string | null>): Promise<CompanionDocumentImport>;
} {
  async function access(botId: string) {
    const owner = await deps.resolve(botId);
    owner.assertCurrent();
    if (owner.scope.botId !== botId) throwIpcError('PERMISSION_DENIED', 'Private companion access required');
    return { owner, scope: owner.scope, store: createCompanionDocumentStore(owner) };
  }

  return {
    async import(raw, choose) {
      const request = parse(schemas.import, raw);
      const { owner, scope, store } = await access(request.botId);
      const selected = await choose();
      owner.assertCurrent();
      if (selected === null) return { status: 'canceled' };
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
      const document = await store.importApproved(scope, { filename, text }, request.replace);
      owner.assertCurrent();
      return document ? { status: 'imported', document } : { status: 'stale' };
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
