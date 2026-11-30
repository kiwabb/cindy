export interface CompanionDocumentSummary {
  documentId: string;
  version: number;
  filename: string;
}

export type CompanionDocumentRevision = Pick<CompanionDocumentSummary, 'documentId' | 'version'>;

export interface CompanionDocumentCitation extends CompanionDocumentRevision {
  kind: 'companion-document';
  publicationId: string;
  chunkIndex: number;
}

export interface CompanionDocumentLocation {
  startOffset: number;
  endOffset: number;
  startLine: number;
  endLine: number;
}

export interface CompanionDocumentExcerpt {
  filename: string;
  text: string;
  location: CompanionDocumentLocation;
  citation: CompanionDocumentCitation;
}

export interface CompanionDocumentSearch {
  mode: 'lexical-bm25';
  hits: (CompanionDocumentExcerpt & { score: number })[];
}

export type CompanionDocumentImport =
  | { status: 'canceled' | 'stale' | 'review-expired' }
  | { status: 'imported'; document: CompanionDocumentSummary };

export type CompanionDocumentReview =
  | { status: 'canceled' }
  | { status: 'review'; reviewId: string; filename: string; text: string };

export interface CompanionDocumentBridge {
  import(request: { botId: string; replace?: CompanionDocumentRevision }): Promise<CompanionDocumentReview>;
  finishImport(request: { botId: string; reviewId: string; approved: boolean }): Promise<CompanionDocumentImport>;
  list(request: { botId: string }): Promise<CompanionDocumentSummary[]>;
  search(request: { botId: string; query: string; limit?: number }): Promise<CompanionDocumentSearch>;
  /** Returns the full approved snapshot; location highlights the cited passage in that text. */
  open(request: { botId: string; citation: CompanionDocumentCitation }): Promise<CompanionDocumentExcerpt | null>;
  delete(request: { botId: string } & CompanionDocumentRevision): Promise<boolean>;
  rebuild(request: { botId: string }): Promise<{ mode: 'lexical-bm25'; documentCount: number }>;
}

export const COMPANION_DOCUMENT_CHANNELS = {
  import: 'local-db:bots:documents:import',
  finishImport: 'local-db:bots:documents:finish-import',
  list: 'local-db:bots:documents:list',
  search: 'local-db:bots:documents:search',
  open: 'local-db:bots:documents:open',
  delete: 'local-db:bots:documents:delete',
  rebuild: 'local-db:bots:documents:rebuild',
} as const;
