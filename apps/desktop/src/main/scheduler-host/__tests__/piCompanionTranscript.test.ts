import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { readPiCompanionEmptyTranscriptProof, readPiCompanionNativeVersion, readPiCompanionTranscriptProof } from '../piCompanionTranscript.js';

// Production proof controls whether a native fork can be adopted. Unlike the
// journal tests, these unit cases use real temporary JSONL files: a forged
// off-branch reply, reverted edit, or changed file must never prove delivery.
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

type Row = Record<string, unknown>;
const line = (rows: Row[]) => `${rows.map(row => JSON.stringify(row)).join('\n')}\n`;
const sha = (data: string) => createHash('sha256').update(data).digest('hex');

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'pi-transcript-proof-')));
  roots.push(root);
  const sourcePath = path.join(root, 'source.jsonl');
  const forkPath = path.join(root, 'fork.jsonl');
  const base: Row[] = [
    { type: 'message', id: 'base', parentId: null, message: { role: 'user', content: 'previous' } },
    { type: 'model_change', id: 'model', parentId: 'base', provider: 'fake', modelId: 'fake' },
    { type: 'thinking_level_change', id: 'thinking', parentId: 'model', thinkingLevel: 'off' },
    { type: 'custom', id: 'source-leaf', parentId: 'thinking', customType: 'fake', data: {} },
  ];
  const sourceRows: Row[] = [{ type: 'session', version: 3, id: 'source' }, ...base];
  const forkRows: Row[] = [
    { type: 'session', version: 3, id: 'fork', timestamp: '2026-01-01T00:00:00.000Z', cwd: root, parentSession: sourcePath }, ...structuredClone(base),
    { type: 'message', id: 'trigger', parentId: 'source-leaf', message: { role: 'user', content: 'internal fake prompt' } },
    { type: 'message', id: 'assistant', parentId: 'trigger', message: { role: 'assistant', stopReason: 'stop', content: [
      { type: 'thinking', thinking: 'fake' }, { type: 'text', text: 'Hello ' }, { type: 'text', text: '朋友' },
    ] } },
    { type: 'context_edit', id: 'edit', parentId: 'assistant', targetId: 'trigger', replacement: null },
  ];
  const input = { sourcePath, forkPath, sourceLeafId: 'source-leaf', forkLeafId: 'edit', triggerEntryId: 'trigger', assistantEntryId: 'assistant', responseHash: sha('Hello 朋友') };
  const save = async () => {
    await Promise.all([fs.writeFile(sourcePath, line(sourceRows)), fs.writeFile(forkPath, line(forkRows))]);
  };
  await save();
  return { root, sourceRows, forkRows, input, save };
}

it('verifies the active branch and hashes complete files including off-branch entries', async () => {
  const f = await fixture();
  f.forkRows.push({ type: 'message', id: 'other', parentId: 'source-leaf', message: { role: 'user', content: 'another branch' } });
  await f.save();
  const proof = await readPiCompanionTranscriptProof(f.input);
  expect(proof).toEqual({
    source: { path: f.input.sourcePath, leaf: 'source-leaf', version: sha(line(f.sourceRows)) },
    fork: { path: f.input.forkPath, leaf: 'edit', version: sha(line(f.forkRows)) },
    forkContentVerified: true,
  });
  expect(await readPiCompanionNativeVersion({ path: f.input.forkPath, leaf: 'other' })).toEqual({
    path: f.input.forkPath, leaf: 'other', version: sha(line(f.forkRows)),
  });
});

it.each(['wrong parent', 'changed fork'])('does not access the journal source after a %s', async scenario => {
  const f = await fixture();
  if (scenario === 'wrong parent') {
    f.forkRows[0]!.parentSession = path.join(f.root, 'other.jsonl');
    await f.save();
  }
  const original = fs.realpath.bind(fs);
  let forkLookups = 0;
  const realpath = vi.spyOn(fs, 'realpath').mockImplementation(async (file, ...args) => {
    if (scenario === 'changed fork' && file === f.input.forkPath && ++forkLookups === 2) {
      await fs.appendFile(f.input.forkPath, '\n');
    }
    return original(file, ...args);
  });
  const open = vi.spyOn(fs, 'open');
  const lstat = vi.spyOn(fs, 'lstat');
  await expect(readPiCompanionTranscriptProof(f.input)).rejects.toMatchObject({
    code: scenario === 'wrong parent' ? 'UNVERIFIED' : 'CHANGED',
  });
  expect(realpath.mock.calls.some(([file]) => file === f.input.sourcePath)).toBe(false);
  expect(lstat.mock.calls.some(([file]) => file === f.input.sourcePath)).toBe(false);
  expect(open.mock.calls.some(([file]) => file === f.input.sourcePath)).toBe(false);
});

it('proves a native empty session without relying on a fabricated source file', async () => {
  const f = await fixture();
  delete f.forkRows[0]!.parentSession;
  f.forkRows.splice(1, 4);
  f.forkRows[1]!.parentId = null;
  f.forkRows.splice(1, 0, { type: 'model_change', id: 'setup', parentId: null, provider: 'fake', modelId: 'fake' });
  f.forkRows[2]!.parentId = 'setup';
  await f.save();
  expect(await readPiCompanionEmptyTranscriptProof(f.input)).toEqual({
    fork: { path: f.input.forkPath, leaf: 'edit', version: sha(line(f.forkRows)) }, forkContentVerified: true,
  });
});

// Pi's native section diff precedes the trigger; prior fixtures never exercised it.
// Tier: unit. Real fork files prove a valid update without allowing arbitrary system turns.
it.each(['resumed', 'empty'])('proves a %s native branch with Pi section updates before its trigger', async kind => {
  const f = await fixture();
  if (kind === 'empty') {
    delete f.forkRows[0]!.parentSession;
    f.forkRows.splice(1, 4);
  }
  const trigger = f.forkRows[kind === 'empty' ? 1 : 5]!;
  if (kind === 'empty') trigger.parentId = null;
  const patch = { type: 'message', id: 'system-patch', parentId: trigger.parentId, message: {
    role: 'system', content: '', sections: { preamble: 'Companion identity', tools: null },
    toolsRemoved: [{ name: 'read' }], timestamp: Date.now(),
  } };
  f.forkRows.splice(f.forkRows.indexOf(trigger), 0, patch);
  trigger.parentId = patch.id;
  await f.save();
  const input = { ...f.input, systemPatchHash: sha(JSON.stringify(patch.message)) };
  const proof = kind === 'empty' ? await readPiCompanionEmptyTranscriptProof(input)
    : await readPiCompanionTranscriptProof(input);
  expect(proof.fork).toEqual({ path: f.input.forkPath, leaf: 'edit', version: sha(line(f.forkRows)) });
});

it.each(['resumed', 'empty'])('rejects a forged or missing Pi section patch against the live witness in a %s fork', async kind => {
  const f = await fixture();
  if (kind === 'empty') {
    delete f.forkRows[0]!.parentSession;
    f.forkRows.splice(1, 4);
  }
  const trigger = f.forkRows[kind === 'empty' ? 1 : 5]!;
  if (kind === 'empty') trigger.parentId = null;
  await f.save();
  const patch = { type: 'message', id: 'system-patch', parentId: trigger.parentId, message: {
    role: 'system', content: '', sections: { preamble: 'Trusted native section', tools: null },
    timestamp: 1740000000000,
  } };
  const systemPatchHash = sha(JSON.stringify(patch.message));
  const prove = (witness?: string | null) => kind === 'empty'
    ? readPiCompanionEmptyTranscriptProof({ ...f.input, systemPatchHash: witness })
    : readPiCompanionTranscriptProof({ ...f.input, systemPatchHash: witness });
  await expect(prove(systemPatchHash)).rejects.toMatchObject({ code: 'UNVERIFIED', stage: 'system-patch' });
  f.forkRows.splice(f.forkRows.indexOf(trigger), 0, patch);
  trigger.parentId = patch.id;
  await f.save();
  await expect(prove()).rejects.toMatchObject({ code: 'UNVERIFIED', stage: 'system-patch' });
  expect((await prove(systemPatchHash)).forkContentVerified).toBe(true);
  patch.message.sections.preamble = 'Forged section text';
  await f.save();
  const error = await prove(systemPatchHash).catch(value => value);
  expect(error).toMatchObject({ code: 'UNVERIFIED', stage: 'system-patch' });
  expect(JSON.stringify(error)).not.toContain('Forged section text');
});

// Tier: unit. A valid native patch followed by its removal must not prove the effective branch.
it('rejects a resumed fork whose context edit removes the witnessed native patch', async () => {
  const f = await fixture();
  const patch = { type: 'message', id: 'system-patch', parentId: 'source-leaf', message: {
    role: 'system', content: '', sections: { preamble: 'Trusted native section' }, timestamp: 1740000000000,
  } };
  const input = { ...f.input, systemPatchHash: sha(JSON.stringify(patch.message)) };
  f.forkRows.splice(5, 0, patch);
  f.forkRows[6]!.parentId = patch.id;
  await f.save();
  expect((await readPiCompanionTranscriptProof(input)).forkContentVerified).toBe(true);
  f.forkRows.splice(8, 0, { type: 'context_edit', id: 'remove-patch', parentId: 'assistant',
    targetId: patch.id, replacement: null });
  f.forkRows[9]!.parentId = 'remove-patch';
  await f.save();
  await expect(readPiCompanionTranscriptProof(input)).rejects.toMatchObject({
    code: 'UNVERIFIED', stage: 'system-patch',
  });
});

it.each(['free-form', 'tool-addition', 'duplicate', 'after-trigger'])(
  'rejects a %s system message and identifies its location without exposing contents', async scenario => {
    const f = await fixture();
    const patch = { type: 'message', id: 'system-patch', parentId: 'source-leaf', message: {
      role: 'system', content: '', sections: { preamble: 'Companion identity' }, timestamp: Date.now(),
    } } as Row;
    if (scenario === 'free-form') (patch.message as Row).content = 'Untrusted instructions';
    if (scenario === 'tool-addition') (patch.message as Row).toolsAdded = [{ name: 'bash' }];
    if (scenario === 'after-trigger') {
      patch.parentId = 'trigger';
      f.forkRows.splice(6, 0, patch);
      f.forkRows[7]!.parentId = 'system-patch';
    } else {
      f.forkRows.splice(5, 0, patch);
      f.forkRows[6]!.parentId = 'system-patch';
    }
    if (scenario === 'duplicate') {
      f.forkRows.splice(6, 0, { ...patch, id: 'second-patch', parentId: 'system-patch' });
      f.forkRows[7]!.parentId = 'second-patch';
    }
    await f.save();
    const error = await readPiCompanionTranscriptProof({ ...f.input, systemPatchHash: sha(JSON.stringify(patch.message)) }).catch(value => value);
    expect(error).toMatchObject({
      code: 'UNVERIFIED', stage: 'unexpected-entry',
      detail: { entryType: 'message', role: 'system', position: scenario === 'after-trigger' ? 'after-trigger' : 'before-trigger' },
    });
    expect(JSON.stringify(error)).not.toContain('Untrusted instructions');
  },
);
// Unit: real fork proof rejects an unexpected active entry while exposing only
// fixed diagnostic categories; the earlier rejection tests did not inspect them.
it.each([
  ['before-trigger', 'message', 'user', 'message', 'user'],
  ['after-trigger', 'message', 'toolResult', 'message', 'toolResult'],
  ['after-assistant', 'compaction', undefined, 'compaction', null],
  ['after-edit', 'branch_summary', 'developer', 'branch_summary', 'developer'],
  ['after-trigger', 'custom_message', 'custom', 'custom_message', 'custom'],
  ['after-trigger', 'label', 'tool', 'label', 'tool'],
  ['after-trigger', 'session_info', 'system', 'session_info', 'system'],
  ['after-trigger', 'message', 'assistant', 'message', 'assistant'],
  ['after-trigger', 'private type\nsecret', 'private role\nsecret', 'other', 'other'],
] as const)('categorizes an unexpected entry at %s', async (position, type, role, expectedType, expectedRole) => {
  const f = await fixture();
  const nextIndex = position === 'before-trigger' ? 5 : position === 'after-trigger' ? 6 : position === 'after-assistant' ? 7 : 8;
  const parentId = nextIndex === 5 ? 'source-leaf' : String(f.forkRows[nextIndex - 1]!.id);
  f.forkRows.splice(nextIndex, 0, { type, id: 'extra', parentId, message: { role, content: 'private content' } });
  if (f.forkRows[nextIndex + 1]) f.forkRows[nextIndex + 1]!.parentId = 'extra';
  else f.input.forkLeafId = 'extra';
  await f.save();
  const error = await readPiCompanionTranscriptProof(f.input).catch(value => value);
  expect(error).toMatchObject({ code: 'UNVERIFIED', stage: 'unexpected-entry',
    detail: { entryType: expectedType, role: expectedRole, position } });
  expect(JSON.stringify(error)).not.toContain('private');
});

it('categorizes unexpected entries in an empty fork without exposing their content', async () => {
  const f = await fixture();
  delete f.forkRows[0]!.parentSession;
  f.forkRows.splice(1, 4);
  f.forkRows[1]!.parentId = 'extra';
  f.forkRows.splice(1, 0, { type: 'message', id: 'extra', parentId: null, message: { role: 'user', content: 'private content' } });
  await f.save();
  await expect(readPiCompanionEmptyTranscriptProof(f.input)).rejects.toMatchObject({
    code: 'UNVERIFIED', stage: 'unexpected-entry', detail: { entryType: 'message', role: 'user', position: 'before-trigger' },
  });
});

it.each(['parent session', 'prior user', 'prior assistant', 'tool result', 'tool call', 'missing edit', 'wrong response', 'hidden trigger reverted', 'assistant off branch'])(
  'rejects %s in an alleged empty session', async scenario => {
    const f = await fixture();
    delete f.forkRows[0]!.parentSession;
    f.forkRows.splice(1, 4);
    const trigger = f.forkRows[1]!;
    const assistant = f.forkRows[2]!;
    const edit = f.forkRows[3]!;
    trigger.parentId = null;
    if (scenario === 'parent session') f.forkRows[0]!.parentSession = f.input.sourcePath;
    if (scenario === 'prior user' || scenario === 'prior assistant' || scenario === 'tool result') {
      const role = scenario === 'prior user' ? 'user' : scenario === 'prior assistant' ? 'assistant' : 'toolResult';
      f.forkRows.splice(1, 0, { type: 'message', id: 'prior', parentId: null, message: { role, content: 'fake' } });
      trigger.parentId = 'prior';
    }
    if (scenario === 'tool call') (assistant.message as Row).content = [{ type: 'toolCall', id: 'tool', name: 'fake', arguments: {} }];
    if (scenario === 'missing edit') f.input.forkLeafId = 'assistant';
    if (scenario === 'wrong response') f.input.responseHash = sha('different');
    if (scenario === 'hidden trigger reverted') {
      f.forkRows.push({ type: 'context_edit', id: 'revert', parentId: 'edit', targetId: 'trigger', replacement: 'visible' });
      f.input.forkLeafId = 'revert';
    }
    if (scenario === 'assistant off branch') {
      f.forkRows.splice(f.forkRows.indexOf(edit), 0, { type: 'message', id: 'decoy', parentId: 'trigger', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'fake' }] } });
      edit.parentId = 'decoy';
    }
    await f.save();
    await expect(readPiCompanionEmptyTranscriptProof(f.input)).rejects.toMatchObject({ code: 'UNVERIFIED' });
  },
);

it.each(['off-branch assistant', 'off-branch trigger', 'missing edit', 'reverted edit', 'assistant edited', 'wrong text', 'invalid hash', 'tool result', 'extra user', 'user impersonates assistant', 'failed assistant', 'rewritten base', 'missing parent'])(
  'rejects %s instead of attesting an unproved response', async scenario => {
    const f = await fixture();
    const trigger = f.forkRows[5]!;
    const assistant = f.forkRows[6]!;
    const edit = f.forkRows[7]!;
    switch (scenario) {
      case 'off-branch assistant':
        f.forkRows.splice(7, 0, { type: 'message', id: 'decoy', parentId: 'trigger', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'other' }] } });
        edit.parentId = 'decoy';
        break;
      case 'off-branch trigger': assistant.parentId = 'source-leaf'; break;
      case 'missing edit': f.input.forkLeafId = 'assistant'; break;
      case 'reverted edit':
        f.forkRows.push({ type: 'context_edit', id: 'revert', parentId: 'edit', targetId: 'trigger', replacement: 'visible' });
        f.input.forkLeafId = 'revert';
        break;
      case 'assistant edited':
        f.forkRows.push({ type: 'context_edit', id: 'rewrite', parentId: 'edit', targetId: 'assistant', replacement: null });
        f.input.forkLeafId = 'rewrite';
        break;
      case 'wrong text': f.input.responseHash = sha('different'); break;
      case 'invalid hash': f.input.responseHash = 'not a sha256'; break;
      case 'tool result':
      case 'extra user':
        f.forkRows.splice(6, 0, { type: 'message', id: 'extra', parentId: 'trigger', message: { role: scenario === 'tool result' ? 'toolResult' : 'user', content: 'fake' } });
        assistant.parentId = 'extra';
        break;
      case 'user impersonates assistant': (assistant.message as Row).role = 'user'; break;
      case 'failed assistant': (assistant.message as Row).stopReason = 'error'; break;
      case 'rewritten base': (f.forkRows[1]!.message as Row).content = 'altered'; break;
      case 'missing parent': trigger.parentId = 'missing'; break;
    }
    await f.save();
    const stages: Record<string, string> = {
      'wrong text': 'assistant', 'failed assistant': 'assistant', 'missing edit': 'missing-edit',
      'rewritten base': 'source-prefix', 'tool result': 'unexpected-entry', 'invalid hash': 'arguments',
    };
    await expect(readPiCompanionTranscriptProof(f.input)).rejects.toMatchObject({
      code: scenario === 'missing parent' ? 'INVALID_TRANSCRIPT' : 'UNVERIFIED',
      ...(stages[scenario] ? { stage: stages[scenario] } : {}),
    });
  },
);

it('rejects a symlink even when it points at a valid session', async ctx => {
  const f = await fixture();
  const symlink = path.join(f.root, 'symlink.jsonl');
  try { await fs.symlink(f.input.sourcePath, symlink); } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) return ctx.skip();
    throw error;
  }
  await expect(readPiCompanionNativeVersion({ path: symlink, leaf: 'source-leaf' })).rejects.toMatchObject({ code: 'INVALID_PATH' });
});

it('rejects a multiply linked session file', async ctx => {
  const f = await fixture();
  const hardlink = path.join(f.root, 'hardlink.jsonl');
  try { await fs.link(f.input.sourcePath, hardlink); } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) return ctx.skip();
    throw error;
  }
  await expect(readPiCompanionNativeVersion({ path: f.input.sourcePath, leaf: 'source-leaf' })).rejects.toMatchObject({ code: 'INVALID_PATH' });
});

it('rejects noncanonical paths, missing files and forks outside the source directory', async () => {
  const f = await fixture();
  await expect(readPiCompanionNativeVersion({ path: path.join(f.root, 'missing.jsonl'), leaf: null })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  await expect(readPiCompanionNativeVersion({ path: `.${path.sep}source.jsonl`, leaf: null })).rejects.toMatchObject({ code: 'INVALID_PATH' });
  await expect(readPiCompanionTranscriptProof({ ...f.input, forkPath: path.join(f.root, 'subdir', 'fork.jsonl') })).rejects.toMatchObject({ code: 'INVALID_PATH' });
});

it('rejects a file changed after reading before the identity check completes', async () => {
  const f = await fixture();
  const original = fs.realpath.bind(fs);
  let count = 0;
  vi.spyOn(fs, 'realpath').mockImplementation(async (file, ...args) => {
    if (file === f.input.sourcePath && ++count === 2) await fs.appendFile(f.input.sourcePath, '\n');
    return original(file, ...args);
  });
  await expect(readPiCompanionTranscriptProof(f.input)).rejects.toMatchObject({ code: 'CHANGED' });
});

it('rejects oversized and malformed records rather than issuing a partial hash', async () => {
  const f = await fixture();
  await fs.writeFile(f.input.sourcePath, `${line(f.sourceRows)}${'x'.repeat(8 * 1024 * 1024 + 1)}`);
  await expect(readPiCompanionNativeVersion({ path: f.input.sourcePath, leaf: 'source-leaf' })).rejects.toMatchObject({ code: 'LINE_TOO_LARGE' });
  await fs.writeFile(f.input.sourcePath, `${line(f.sourceRows)}{broken}\n`);
  await expect(readPiCompanionNativeVersion({ path: f.input.sourcePath, leaf: 'source-leaf' })).rejects.toMatchObject({ code: 'INVALID_TRANSCRIPT' });
});
