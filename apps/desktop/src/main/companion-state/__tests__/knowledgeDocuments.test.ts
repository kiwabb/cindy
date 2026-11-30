import { expect, it } from 'vitest';
import { createCompanionDocumentIndex, splitCompanionDocument } from '../knowledgeDocuments.js';

/**
 * H20 approved local document contract, unit tier. Exercise the host port and
 * original-text slices rather than the chat index. Existing history tests do
 * not cover document versions, owner/bot isolation or late doc publication.
 * Minimal race: reserve a version, delete or revoke it, then resume its write.
 */
const scope = { ownerId: 'owner-a', botId: 'bot-a' };

function setup(isCurrent = () => true) {
  const index = createCompanionDocumentIndex(scope, isCurrent);
  const write = (documentId: string, version: number, filename: string, text: string) => {
    const ticket = index.begin(scope, documentId, version);
    expect(ticket).toBeDefined();
    expect(index.commit(ticket!, { filename, text })).toBe(true);
  };
  return { index, write };
}

it('maps paragraph chunks to unchanged UTF-16 slices and inclusive lines across newline forms', () => {
  const text = '  开场 😀  \r\n第二行  \r\n \t\r\n\r最后段 \r';
  const chunks = splitCompanionDocument(text);
  expect(chunks.map(({ startLine, endLine }) => [startLine, endLine])).toEqual([[1, 2], [5, 5]]);
  expect(chunks.map(({ startOffset, endOffset }) => text.slice(startOffset, endOffset)))
    .toEqual(['开场 😀  \r\n第二行', '最后段']);
  expect(splitCompanionDocument(' \r\n\t\n')).toEqual([]);
  const long = 'x' + '😀'.repeat(230);
  const windows = splitCompanionDocument(long);
  expect(windows).toHaveLength(2);
  expect(windows[0]!.endOffset).toBe(399);
  expect(windows[1]!.startOffset).toBe(319);
  for (const { startOffset, endOffset } of windows) {
    const slice = long.slice(startOffset, endOffset);
    expect(Buffer.from(slice, 'utf8').toString('utf8')).toBe(slice);
  }
});

it('ranks keyword hits with BM25 and returns verifiable separate sources for same-name files', () => {
  const { index, write } = setup();
  write('tea', 1, '同名.md', '茶叶 茶叶 冲泡');
  write('notes', 1, '同名.md', '茶叶 记录 无关');
  const result = index.search(scope, '茶叶')!;
  expect(result.mode).toBe('lexical-bm25');
  expect(result.hits.map(hit => hit.citation.documentId)).toEqual(['tea', 'notes']);
  expect(result.hits[0]!.score).toBeGreaterThan(result.hits[1]!.score);
  expect(index.search(scope, '茶叶', 1)?.hits).toHaveLength(1);
  expect(index.search(scope, '不存在')?.hits).toEqual([]);
  const citation = result.hits[0]!.citation;
  expect(index.openCitation(scope, citation)).toMatchObject({
    filename: '同名.md', text: '茶叶 茶叶 冲泡', location: { startLine: 1, endLine: 1 },
  });
  expect(index.openCitation(scope, { ...citation, chunkIndex: 99 })).toBeUndefined();
});

it('keeps the current version until replacement commits and rejects an older asynchronous write', async () => {
  const { index, write } = setup();
  write('doc', 1, 'file.txt', 'originaltext');
  const oldCitation = index.search(scope, 'originaltext')!.hits[0]!.citation;
  const older = index.begin(scope, 'doc', 2)!;
  const late = Promise.resolve().then(() => index.commit(older, { filename: 'file.txt', text: 'lateword' }));
  const latest = index.begin(scope, 'doc', 3)!;
  expect(index.openCitation(scope, oldCitation)?.text).toBe('originaltext');
  expect(index.remove(scope, 'doc', 2)).toBe(false);
  expect(index.commit({ ...latest }, { filename: 'file.txt', text: 'forged' })).toBe(false);
  expect(index.commit(latest, { filename: 'file.txt', text: 'newversion' })).toBe(true);
  expect(await late).toBe(false);
  expect(index.openCitation(scope, oldCitation)).toBeUndefined();
  expect(index.search(scope, 'lateword originaltext forged')?.hits).toEqual([]);
  expect(index.search(scope, 'newversion')?.hits[0]?.citation.version).toBe(3);
});

it('deletes only the chosen document and tombstones an unfinished version', () => {
  const { index, write } = setup();
  write('doc', 1, 'same.txt', 'alpha');
  write('other', 1, 'same.txt', 'beta');
  const citation = index.search(scope, 'alpha')!.hits[0]!.citation;
  const inFlight = index.begin(scope, 'doc', 2)!;
  expect(index.remove(scope, 'doc', 2)).toBe(true);
  expect(index.openCitation(scope, citation)).toBeUndefined();
  expect(index.commit(inFlight, { filename: 'same.txt', text: 'alpha' })).toBe(false);
  expect(index.begin(scope, 'doc', 2)).toBeUndefined();
  expect(index.search(scope, 'alpha beta')?.hits.map(hit => hit.citation.documentId)).toEqual(['other']);
  write('doc', 3, 'same.txt', 'alpha');
  expect(index.search(scope, 'alpha')?.hits[0]?.citation.version).toBe(3);
  expect(index.openCitation(scope, citation)).toBeUndefined();
});

it('rejects owner or bot mismatches and discards a revoked index including reserved writes', () => {
  let current = true;
  const { index, write } = setup(() => current);
  write('doc', 1, 'safe.md', 'privateword');
  const citation = index.search(scope, 'privateword')!.hits[0]!.citation;
  const pending = index.begin(scope, 'doc', 2)!;
  for (const wrong of [{ ...scope, ownerId: 'owner-b' }, { ...scope, botId: 'bot-b' }]) {
    expect(index.begin(wrong, 'doc', 2)).toBeUndefined();
    expect(index.search(wrong, 'privateword')).toBeUndefined();
    expect(index.openCitation(wrong, citation)).toBeUndefined();
    expect(index.openCitation(scope, { ...citation, ...wrong })).toBeUndefined();
    expect(index.remove(wrong, 'doc', 2)).toBe(false);
  }
  current = false;
  expect(index.commit(pending, { filename: 'safe.md', text: 'privateword' })).toBe(false);
  current = true;
  expect(index.openCitation(scope, citation)).toBeUndefined();
  expect(index.search(scope, 'privateword')).toBeUndefined();
});

it('keeps the reservation usable when input has an unsupported name or cannot round-trip as UTF-8', () => {
  const { index } = setup();
  const ticket = index.begin(scope, 'doc', 1)!;
  for (const bad of [{ filename: 'file.pdf', text: 'word' }, { filename: '../file.md', text: 'word' },
    { filename: 'file.md', text: '\ud800' }]) {
    expect(index.commit(ticket, bad)).toBe(false);
  }
  expect(index.commit(ticket, { filename: 'file.MD', text: 'word' })).toBe(true);
  expect(index.commit(ticket, { filename: 'file.MD', text: 'duplicate' })).toBe(false);
});
