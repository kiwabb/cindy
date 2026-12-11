import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import type { PiCompanionNativeVersion } from './piCompanionAdoption.js';

export type PiTranscriptProofErrorCode = 'INVALID_PATH' | 'UNAVAILABLE' | 'CHANGED' | 'LINE_TOO_LARGE' | 'INVALID_TRANSCRIPT' | 'UNVERIFIED';
type PiTranscriptProofStage = 'unspecified' | 'arguments' | 'branch' | 'parent' | 'source-prefix' |
  'empty-header' | 'unexpected-entry' | 'system-patch' | 'trigger' | 'assistant' | 'edit' | 'trigger-edit' | 'missing-edit';
type EntryType = 'message' | 'compaction' | 'branch_summary' | 'custom_message' | 'label' | 'session_info' | 'other';
type EntryRole = 'user' | 'assistant' | 'toolResult' | 'tool' | 'system' | 'developer' | 'custom' | 'other';
type EntryPosition = 'before-trigger' | 'after-trigger' | 'after-assistant' | 'after-edit';
type EntryDetail = { entryType: EntryType; role: EntryRole | null; position: EntryPosition };

function entryType(value: unknown): EntryType {
  switch (value) {
    case 'message': case 'compaction': case 'branch_summary': case 'custom_message': case 'label': case 'session_info': return value;
    default: return 'other';
  }
}
function entryRole(value: unknown): EntryRole | null {
  switch (value) {
    case null: case undefined: return null;
    case 'user': case 'assistant': case 'toolResult': case 'tool': case 'system': case 'developer': case 'custom': return value;
    default: return 'other';
  }
}
function entryPosition(state: 'before' | 'trigger' | 'assistant' | 'edited'): EntryPosition {
  switch (state) {
    case 'before': return 'before-trigger';
    case 'trigger': return 'after-trigger';
    case 'assistant': return 'after-assistant';
    case 'edited': return 'after-edit';
  }
}

/** The message and code are deliberately independent of file names and transcript contents. */
export class PiTranscriptProofError extends Error {
  constructor(readonly code: PiTranscriptProofErrorCode, readonly stage: PiTranscriptProofStage = 'unspecified',
    readonly detail: EntryDetail | null = null) {
    super(`Pi transcript proof: ${code}`);
    this.name = 'PiTranscriptProofError';
  }
}

type Row = Record<string, unknown>;
type Entry = { parent: string | null; digest: string; kind: 'other' | 'trigger' | 'assistant' | 'edit' | 'system-patch' | 'forbidden'; patchHash?: string; valid?: boolean; target?: string; replacement?: unknown; entryType?: EntryType; role?: EntryRole | null };
type Scan = { entries: Map<string, Entry>; parentSession: unknown; emptyHeaderValid: boolean; version: string };
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;

function fail(code: PiTranscriptProofErrorCode, stage?: PiTranscriptProofStage, detail?: EntryDetail): never { throw new PiTranscriptProofError(code, stage, detail); }
function object(value: unknown): Row | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : null;
}
function validId(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.length <= 512; }
/** Pi v1.5.2 persists its section diff before the user trigger; not a free-form system turn. */
function isNativeSystemPatch(message: Row | null): boolean {
  if (!message || message.role !== 'system' || message.content !== '' ||
      !Number.isFinite(message.timestamp) ||
      Object.keys(message).some(key => !['role', 'content', 'sections', 'timestamp', 'toolsRemoved'].includes(key))) return false;
  const sections = object(message.sections);
  if (!sections || !Object.keys(sections).length ||
      Object.entries(sections).some(([key, value]) => !/^[a-z][a-z0-9_-]*$/.test(key) ||
        (value !== null && typeof value !== 'string'))) return false;
  return message.toolsRemoved === undefined || (Array.isArray(message.toolsRemoved) &&
    message.toolsRemoved.every(tool => {
      const removed = object(tool);
      return removed && Object.keys(removed).length === 1 &&
        typeof removed.name === 'string' && removed.name.length > 0;
    }));
}
function sameState(a: BigIntStats, b: BigIntStats): boolean {
  return a.isFile() && b.isFile() && a.nlink === 1n && b.nlink === 1n &&
    a.dev !== 0n && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino &&
    a.mode === b.mode && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

interface OpenTranscript { path: string; handle: FileHandle; initial: BigIntStats }
async function openTranscript(file: string): Promise<OpenTranscript> {
  if (!path.isAbsolute(file) || path.normalize(file) !== file || path.extname(file) !== '.jsonl') fail('INVALID_PATH');
  let handle: FileHandle | undefined;
  try {
    const real = await fs.realpath(file);
    if (real !== file) fail('INVALID_PATH');
    const before = await fs.lstat(file, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) fail('INVALID_PATH');
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const initial = await handle.stat({ bigint: true });
    if (!sameState(before, initial)) fail('CHANGED');
    return { path: file, handle, initial };
  } catch (error) {
    await handle?.close();
    if (error instanceof PiTranscriptProofError) throw error;
    fail('UNAVAILABLE');
  }
}

async function checkUnchanged(file: OpenTranscript): Promise<void> {
  try {
    const real = await fs.realpath(file.path);
    const pathState = await fs.lstat(file.path, { bigint: true });
    const handleState = await file.handle.stat({ bigint: true });
    if (real !== file.path || !sameState(file.initial, handleState) || !sameState(file.initial, pathState)) fail('CHANGED');
  } catch (error) {
    if (error instanceof PiTranscriptProofError) throw error;
    fail('CHANGED');
  }
}

async function scan(file: OpenTranscript, expected?: { trigger: string; assistant: string; responseHash: string }): Promise<Scan> {
  if (file.initial.size > BigInt(Number.MAX_SAFE_INTEGER)) fail('UNAVAILABLE');
  const entries = new Map<string, Entry>();
  const hash = createHash('sha256');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let parentSession: unknown;
  let emptyHeaderValid = false;
  let lineNumber = 0;
  let pending: Buffer[] = [];
  let pendingLength = 0;
  const consume = (bytes: Buffer) => {
    if (!bytes.length) fail('INVALID_TRANSCRIPT');
    let row: Row | null;
    try { row = object(JSON.parse(decoder.decode(bytes))); } catch { fail('INVALID_TRANSCRIPT'); }
    if (!row) fail('INVALID_TRANSCRIPT');
    lineNumber++;
    if (lineNumber === 1) {
      if (row.type !== 'session' || !validId(row.id)) fail('INVALID_TRANSCRIPT');
      emptyHeaderValid = row.version === 3 && typeof row.timestamp === 'string' && Number.isFinite(Date.parse(row.timestamp)) &&
        typeof row.cwd === 'string' && path.isAbsolute(row.cwd) && !Object.hasOwn(row, 'parentSession');
      parentSession = row.parentSession;
      return;
    }
    if (!validId(row.id) || entries.has(row.id) || (row.parentId !== null && !validId(row.parentId)) ||
        (row.parentId !== null && !entries.has(row.parentId as string)) || typeof row.type !== 'string') fail('INVALID_TRANSCRIPT');
    const entry: Entry = { parent: row.parentId as string | null, digest: createHash('sha256').update(bytes).digest('hex'), kind: 'other' };
    if (expected && row.id === expected.trigger) {
      const message = object(row.message);
      entry.kind = 'trigger';
      entry.valid = row.type === 'message' && message?.role === 'user';
    } else if (expected && row.id === expected.assistant) {
      const message = object(row.message);
      const content = message?.content;
      let text = '';
      let valid = Array.isArray(content);
      if (Array.isArray(content)) for (const item of content) {
        const block = object(item);
        if (block?.type === 'text' && typeof block.text === 'string') text += block.text;
        else if (block?.type !== 'thinking') valid = false;
      }
      entry.kind = 'assistant';
      entry.valid = row.type === 'message' && message?.role === 'assistant' && message.stopReason === 'stop' &&
        valid && text.trim().length > 0 && createHash('sha256').update(text, 'utf8').digest('hex') === expected.responseHash;
    } else if (expected && row.type === 'message' && isNativeSystemPatch(object(row.message))) {
      entry.kind = 'system-patch';
      entry.patchHash = createHash('sha256').update(JSON.stringify(row.message)).digest('hex');
      entry.entryType = 'message';
      entry.role = 'system';
    } else if (row.type === 'context_edit') {
      entry.kind = 'edit';
      if (validId(row.targetId)) entry.target = row.targetId;
      entry.replacement = row.replacement;
      entry.valid = validId(row.targetId) && Object.hasOwn(row, 'replacement');
    } else if (expected && row.type !== 'model_change' && row.type !== 'thinking_level_change' && row.type !== 'custom') {
      entry.kind = 'forbidden';
      entry.entryType = entryType(row.type);
      entry.role = entryRole(object(row.message)?.role);
    }
    entries.set(row.id, entry);
  };
  const add = (part: Buffer) => {
    pendingLength += part.length;
    if (pendingLength > MAX_LINE_BYTES) fail('LINE_TOO_LARGE');
    if (part.length) pending.push(part);
  };
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  let position = 0;
  while (BigInt(position) < file.initial.size) {
    const remaining = file.initial.size - BigInt(position);
    const length = remaining < BigInt(buffer.length) ? Number(remaining) : buffer.length;
    const { bytesRead } = await file.handle.read(buffer, 0, length, position);
    if (!bytesRead) fail('CHANGED');
    position += bytesRead;
    const chunk = buffer.subarray(0, bytesRead);
    hash.update(chunk);
    let start = 0;
    for (let i = 0; i < chunk.length; i++) if (chunk[i] === 10) {
      const part = chunk.subarray(start, i);
      if (pendingLength + part.length > MAX_LINE_BYTES) fail('LINE_TOO_LARGE');
      consume(pendingLength ? Buffer.concat([...pending, part], pendingLength + part.length) : part);
      pending = []; pendingLength = 0; start = i + 1;
    }
    if (start < chunk.length) add(Buffer.from(chunk.subarray(start)));
  }
  if (BigInt(position) !== file.initial.size) fail('CHANGED');
  if (pendingLength) consume(Buffer.concat(pending, pendingLength));
  if (!lineNumber) fail('INVALID_TRANSCRIPT');
  return { entries, parentSession, emptyHeaderValid, version: hash.digest('hex') };
}

function branch(entries: Map<string, Entry>, leaf: string | null): Array<[string, Entry]> {
  const result: Array<[string, Entry]> = [];
  for (let id = leaf; id !== null;) {
    const entry = entries.get(id);
    if (!entry) fail('UNVERIFIED', 'branch');
    result.push([id, entry]);
    id = entry.parent;
  }
  return result.reverse();
}

/** Only pass paths captured directly from a trusted local Pi handle, never renderer paths. */
export async function readPiCompanionNativeVersion({ path: filePath, leaf }: { path: string; leaf: string | null }): Promise<PiCompanionNativeVersion> {
  if (leaf !== null && !validId(leaf)) fail('UNVERIFIED', 'arguments');
  const file = await openTranscript(filePath);
  try {
    const data = await scan(file);
    branch(data.entries, leaf);
    await checkUnchanged(file);
    return { path: file.path, leaf, version: data.version };
  } catch (error) {
    if (error instanceof PiTranscriptProofError) throw error;
    fail('UNAVAILABLE');
  } finally { await file.handle.close(); }
}

/** Independently verify the complete active branch, not line order or the journal's assertion. */
export async function readPiCompanionTranscriptProof(input: {
  sourcePath: string; forkPath: string; sourceLeafId: string | null; forkLeafId: string;
  triggerEntryId: string; assistantEntryId: string; responseHash: string;
  systemPatchHash?: string | null;
}): Promise<{ source: PiCompanionNativeVersion; fork: PiCompanionNativeVersion; forkContentVerified: true }> {
  if ((input.sourceLeafId !== null && !validId(input.sourceLeafId)) || !validId(input.forkLeafId) ||
      !validId(input.triggerEntryId) || !validId(input.assistantEntryId) || input.triggerEntryId === input.assistantEntryId ||
      typeof input.responseHash !== 'string' || !/^[a-f0-9]{64}$/.test(input.responseHash) ||
      (input.systemPatchHash != null && !/^[a-f0-9]{64}$/.test(input.systemPatchHash))) fail('UNVERIFIED', 'arguments');
  if (path.dirname(input.sourcePath) !== path.dirname(input.forkPath) || input.sourcePath === input.forkPath) fail('INVALID_PATH');
  // The fork is the DB-authorized file during recovery. Do not touch the
  // journal's source path until its parent relationship has been established.
  const fork = await openTranscript(input.forkPath);
  let source: OpenTranscript | undefined;
  try {
    const forkData = await scan(fork, { trigger: input.triggerEntryId, assistant: input.assistantEntryId, responseHash: input.responseHash });
    if (forkData.parentSession !== input.sourcePath) fail('UNVERIFIED', 'parent');
    await checkUnchanged(fork);
    source = await openTranscript(input.sourcePath);
    const sourceData = await scan(source);
    const sourceBranch = branch(sourceData.entries, input.sourceLeafId);
    const forkBranch = branch(forkData.entries, input.forkLeafId);
    if (forkBranch.length <= sourceBranch.length ||
        sourceBranch.some(([id, entry], i) => forkBranch[i]?.[0] !== id || forkBranch[i]?.[1].digest !== entry.digest)) fail('UNVERIFIED', 'source-prefix');
    let state: 'before' | 'trigger' | 'assistant' | 'edited' = 'before';
    let systemPatched = false;
    let patchId: string | null = null;
    for (const [id, entry] of forkBranch.slice(sourceBranch.length)) {
      if (entry.kind === 'forbidden') fail('UNVERIFIED', 'unexpected-entry', {
        entryType: entry.entryType!, role: entry.role ?? null, position: entryPosition(state),
      });
      if (entry.kind === 'system-patch') {
        if (state !== 'before' || systemPatched) fail('UNVERIFIED', 'unexpected-entry', {
          entryType: 'message', role: 'system', position: entryPosition(state),
        });
        if (!input.systemPatchHash || entry.patchHash !== input.systemPatchHash) fail('UNVERIFIED', 'system-patch');
        systemPatched = true;
        patchId = id;
      } else if (entry.kind === 'trigger') {
        if (state !== 'before' || !entry.valid) fail('UNVERIFIED', 'trigger');
        if (patchId && entry.parent !== patchId) fail('UNVERIFIED', 'system-patch');
        state = 'trigger';
      } else if (entry.kind === 'assistant') {
        if (state !== 'trigger' || !entry.valid) fail('UNVERIFIED', 'assistant');
        state = 'assistant';
      } else if (entry.kind === 'edit') {
        if (!entry.valid) fail('UNVERIFIED', 'edit');
        if (patchId && entry.target === patchId) fail('UNVERIFIED', 'system-patch');
        if (entry.target === input.assistantEntryId) fail('UNVERIFIED', 'edit');
        if (entry.target === input.triggerEntryId) {
          if (entry.replacement !== null || (state !== 'assistant' && state !== 'edited')) fail('UNVERIFIED', 'trigger-edit');
          state = 'edited';
        }
      }
    }
    if (systemPatched !== !!input.systemPatchHash) fail('UNVERIFIED', 'system-patch');
    if (state !== 'edited') fail('UNVERIFIED', 'missing-edit');
    await Promise.all([checkUnchanged(source), checkUnchanged(fork)]);
    return {
      source: { path: source.path, leaf: input.sourceLeafId, version: sourceData.version },
      fork: { path: fork.path, leaf: input.forkLeafId, version: forkData.version },
      forkContentVerified: true,
    };
  } catch (error) {
    if (error instanceof PiTranscriptProofError) throw error;
    return fail('UNAVAILABLE');
  } finally {
    await Promise.all([source?.handle.close(), fork.handle.close()]);
  }
}

/** Proves a native new-session fork without manufacturing an empty source file. */
export async function readPiCompanionEmptyTranscriptProof(input: {
  forkPath: string; forkLeafId: string; triggerEntryId: string; assistantEntryId: string; responseHash: string;
  systemPatchHash?: string | null;
}): Promise<{ fork: PiCompanionNativeVersion; forkContentVerified: true }> {
  if (!validId(input.forkLeafId) || !validId(input.triggerEntryId) || !validId(input.assistantEntryId) ||
      input.triggerEntryId === input.assistantEntryId || typeof input.responseHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(input.responseHash) ||
      (input.systemPatchHash != null && !/^[a-f0-9]{64}$/.test(input.systemPatchHash))) fail('UNVERIFIED', 'arguments');
  const fork = await openTranscript(input.forkPath);
  try {
    const data = await scan(fork, { trigger: input.triggerEntryId, assistant: input.assistantEntryId, responseHash: input.responseHash });
    if (!data.emptyHeaderValid) fail('UNVERIFIED', 'empty-header');
    let state: 'before' | 'trigger' | 'assistant' | 'edited' = 'before';
    let systemPatched = false;
    let patchId: string | null = null;
    for (const [id, entry] of branch(data.entries, input.forkLeafId)) {
      if (entry.kind === 'forbidden') fail('UNVERIFIED', 'unexpected-entry', {
        entryType: entry.entryType!, role: entry.role ?? null, position: entryPosition(state),
      });
      if (entry.kind === 'system-patch') {
        if (state !== 'before' || systemPatched) fail('UNVERIFIED', 'unexpected-entry', {
          entryType: 'message', role: 'system', position: entryPosition(state),
        });
        if (!input.systemPatchHash || entry.patchHash !== input.systemPatchHash) fail('UNVERIFIED', 'system-patch');
        systemPatched = true;
        patchId = id;
      } else if (entry.kind === 'trigger') {
        if (state !== 'before' || !entry.valid) fail('UNVERIFIED', 'trigger');
        if (patchId && entry.parent !== patchId) fail('UNVERIFIED', 'system-patch');
        state = 'trigger';
      } else if (entry.kind === 'assistant') {
        if (state !== 'trigger' || !entry.valid) fail('UNVERIFIED', 'assistant');
        state = 'assistant';
      } else if (entry.kind === 'edit') {
        if (!entry.valid || entry.target !== input.triggerEntryId || entry.replacement !== null ||
            (state !== 'assistant' && state !== 'edited')) fail('UNVERIFIED', 'edit');
        state = 'edited';
      }
    }
    if (systemPatched !== !!input.systemPatchHash) fail('UNVERIFIED', 'system-patch');
    if (state !== 'edited') fail('UNVERIFIED', 'missing-edit');
    await checkUnchanged(fork);
    return { fork: { path: fork.path, leaf: input.forkLeafId, version: data.version }, forkContentVerified: true };
  } catch (error) {
    if (error instanceof PiTranscriptProofError) throw error;
    fail('UNAVAILABLE');
  } finally { await fork.handle.close(); }
}
