import { assertId, type Scope } from './types.js';

const CHUNK_SIZE = 400;
const CHUNK_OVERLAP = 80;
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' });

interface DocumentLocation {
  /** Offsets are zero-based UTF-16, with an exclusive end. Lines are one-based and inclusive. */
  readonly startOffset: number;
  readonly endOffset: number;
  readonly startLine: number;
  readonly endLine: number;
}

interface DocumentVersion extends Readonly<Scope> {
  readonly documentId: string;
  readonly version: number;
}

export interface DocumentCitation extends DocumentVersion {
  readonly kind: 'companion-document';
  readonly chunkIndex: number;
}

export interface ApprovedText {
  readonly filename: string;
  readonly text: string;
}

export function isSupportedDocumentText({ filename, text }: ApprovedText): boolean {
  return /^[^/\\:\u0000-\u001f]+\.(?:md|txt)$/i.test(filename) && !/[\uD800-\uDFFF]/u.test(text);
}

interface DocumentExcerpt {
  readonly filename: string;
  readonly text: string;
  readonly location: DocumentLocation;
  readonly citation: DocumentCitation;
}

interface IndexedChunk {
  readonly location: DocumentLocation;
  readonly terms: ReadonlyMap<string, number>;
  readonly termCount: number;
}

interface IndexedDocument extends ApprovedText, DocumentVersion {
  readonly chunks: readonly IndexedChunk[];
}

interface DocumentEntry {
  readonly latestVersion: number;
  readonly pending?: DocumentVersion;
  readonly published?: IndexedDocument;
}

function lineAt(lineStarts: readonly number[], offset: number): number {
  let low = 0;
  let high = lineStarts.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (lineStarts[mid]! <= offset) low = mid + 1;
    else high = mid;
  }
  return low;
}

function startsWithLowSurrogate(text: string, offset: number): boolean {
  const unit = text.charCodeAt(offset);
  return unit >= 0xdc00 && unit <= 0xdfff;
}

/** Split original text without normalizing its content or coordinates. */
export function splitCompanionDocument(text: string): DocumentLocation[] {
  const chunks: DocumentLocation[] = [];
  const lineStarts = [0];
  let paragraphStart: number | undefined;
  let paragraphEnd = 0;

  function finishParagraph() {
    if (paragraphStart === undefined) return;
    let start = paragraphStart;
    while (start < paragraphEnd) {
      let end = Math.min(start + CHUNK_SIZE, paragraphEnd);
      if (end < paragraphEnd && startsWithLowSurrogate(text, end)) end--;
      chunks.push({
        startOffset: start, endOffset: end,
        startLine: lineAt(lineStarts, start), endLine: lineAt(lineStarts, end - 1),
      });
      if (end === paragraphEnd) break;
      start = end - CHUNK_OVERLAP;
      if (startsWithLowSurrogate(text, start)) start++;
    }
    paragraphStart = undefined;
  }

  function readLine(start: number, end: number) {
    const line = text.slice(start, end);
    const trimmedStart = line.trimStart();
    if (!trimmedStart) {
      finishParagraph();
      return;
    }
    paragraphStart ??= start + line.length - trimmedStart.length;
    paragraphEnd = start + line.trimEnd().length;
  }

  let lineStart = 0;
  for (const newline of text.matchAll(/\r\n|\r|\n/g)) {
    readLine(lineStart, newline.index);
    lineStart = newline.index + newline[0].length;
    lineStarts.push(lineStart);
  }
  readLine(lineStart, text.length);
  finishParagraph();
  return chunks;
}

function wordCounts(text: string): { terms: Map<string, number>; termCount: number } {
  const terms = new Map<string, number>();
  let termCount = 0;
  for (const part of wordSegmenter.segment(text.normalize('NFKC').toLowerCase())) {
    if (!part.isWordLike) continue;
    terms.set(part.segment, (terms.get(part.segment) ?? 0) + 1);
    termCount++;
  }
  return { terms, termCount };
}

function excerpt(document: IndexedDocument, chunkIndex: number): DocumentExcerpt | undefined {
  const chunk = document.chunks[chunkIndex];
  if (!chunk) return;
  const { ownerId, botId, documentId, version, filename } = document;
  const { startOffset, endOffset } = chunk.location;
  return {
    filename, text: document.text.slice(startOffset, endOffset), location: { ...chunk.location },
    citation: { kind: 'companion-document', ownerId, botId, documentId, version, chunkIndex },
  };
}

/**
 * Unregistered, in-memory host port. The caller validates file consent and
 * UTF-8 decoding and supplies a live check bound to the captured owner/bot
 * generation. Versions are monotonically increasing integers per document.
 */
export function createCompanionDocumentIndex(binding: Readonly<Scope>, isCurrent: () => boolean) {
  const { ownerId, botId } = binding;
  assertId(ownerId);
  assertId(botId);
  const documents = new Map<string, DocumentEntry>();
  let revoked = false;

  function revoke() {
    revoked = true;
    documents.clear();
  }

  function allows(scope: Readonly<Scope>): boolean {
    if (revoked || scope.ownerId !== ownerId || scope.botId !== botId) return false;
    if (isCurrent()) return true;
    revoke();
    return false;
  }

  function begin(scope: Readonly<Scope>, documentId: string, version: number): DocumentVersion | undefined {
    if (!allows(scope)) return;
    assertId(documentId);
    const previous = documents.get(documentId);
    if (!Number.isSafeInteger(version) || version <= (previous?.latestVersion ?? 0)) return;
    const pending = Object.freeze({ ownerId, botId, documentId, version });
    documents.set(documentId, { latestVersion: version, pending, published: previous?.published });
    return pending;
  }

  function commit(ticket: DocumentVersion, input: ApprovedText): boolean {
    if (!allows(ticket) || documents.get(ticket.documentId)?.pending !== ticket) return false;
    const { filename, text } = input;
    if (!isSupportedDocumentText({ filename, text })) return false;
    const chunks = splitCompanionDocument(text).map(location => ({
      location, ...wordCounts(text.slice(location.startOffset, location.endOffset)),
    }));
    if (!allows(ticket) || documents.get(ticket.documentId)?.pending !== ticket) return false;
    documents.set(ticket.documentId, { latestVersion: ticket.version, published: { ...ticket, filename, text, chunks } });
    return true;
  }

  /** A late delete of an older revision cannot drop a newer reservation or publication. */
  function remove(scope: Readonly<Scope>, documentId: string, expectedVersion: number): boolean {
    if (!allows(scope)) return false;
    const entry = documents.get(documentId);
    if (!entry || entry.latestVersion !== expectedVersion || (!entry.pending && !entry.published)) return false;
    documents.set(documentId, { latestVersion: expectedVersion });
    return true;
  }

  function search(scope: Readonly<Scope>, query: string, limit = 5) {
    if (!allows(scope)) return;
    const terms = wordCounts(query).terms;
    const result: { mode: 'lexical-bm25'; hits: Array<DocumentExcerpt & { readonly score: number }> } = {
      mode: 'lexical-bm25', hits: [],
    };
    if (terms.size === 0 || !Number.isSafeInteger(limit) || limit < 1) return result;
    const corpus = Array.from(documents.values()).flatMap(({ published }) => published
      ? published.chunks.map((chunk, chunkIndex) => ({ document: published, chunk, chunkIndex })) : []);
    if (!corpus.length) return result;

    const totalTerms = corpus.reduce((total, { chunk }) => total + chunk.termCount, 0);
    if (!totalTerms) return result;
    const averageLength = totalTerms / corpus.length;
    const inverseFrequency = Array.from(terms.keys(), term => {
      const frequency = corpus.reduce((count, { chunk }) => count + Number(chunk.terms.has(term)), 0);
      return [term, Math.log1p((corpus.length - frequency + 0.5) / (frequency + 0.5))] as const;
    });
    const k1 = 1.2;
    const b = 0.75;
    const ranked = corpus.map(hit => {
      const lengthNorm = k1 * (1 - b + b * hit.chunk.termCount / averageLength);
      const score = inverseFrequency.reduce((sum, [term, idf]) => {
        const frequency = hit.chunk.terms.get(term) ?? 0;
        return sum + idf * frequency * (k1 + 1) / (frequency + lengthNorm);
      }, 0);
      return { ...hit, score };
    }).filter(hit => hit.score > 0).sort((left, right) => {
      if (left.score !== right.score) return right.score - left.score;
      const leftId = left.document.documentId;
      const rightId = right.document.documentId;
      if (leftId !== rightId) return leftId < rightId ? -1 : 1;
      return left.chunkIndex - right.chunkIndex;
    });
    if (!allows(scope)) return;
    result.hits = ranked.slice(0, limit).flatMap(({ document, chunkIndex, score }) => {
      const found = excerpt(document, chunkIndex);
      return found ? [{ ...found, score }] : [];
    });
    return result;
  }

  function openCitation(scope: Readonly<Scope>, citation: DocumentCitation): DocumentExcerpt | undefined {
    if (!allows(scope) || citation.kind !== 'companion-document' || citation.ownerId !== ownerId || citation.botId !== botId
      || !Number.isSafeInteger(citation.chunkIndex) || citation.chunkIndex < 0) return;
    const document = documents.get(citation.documentId)?.published;
    if (!document || document.version !== citation.version) return;
    return excerpt(document, citation.chunkIndex);
  }

  return { begin, commit, remove, search, openCitation, revoke };
}
