import { constants, createReadStream, createWriteStream, promises as fs } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createInterface } from 'node:readline';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';

export async function verifyPiForkTranscript(
  file: string,
  expected: { triggerEntryId: string; assistantEntryId: string; forkLeafId: string; text: string },
): Promise<void> {
  let trigger = false;
  let assistant = false;
  let edit = false;
  let lastId: unknown;
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const entry: unknown = JSON.parse(line);
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Invalid Pi fork transcript');
      const row = entry as Record<string, unknown>;
      if (typeof row.id === 'string') lastId = row.id;
      const message = row.message && typeof row.message === 'object' && !Array.isArray(row.message)
        ? row.message as Record<string, unknown> : undefined;
      if (row.id === expected.triggerEntryId) trigger = row.type === 'message' && message?.role === 'user';
      if (row.id === expected.assistantEntryId) {
        const content = message?.content;
        const text = Array.isArray(content) ? content.filter((block): block is { type: 'text'; text: string } =>
          block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('') : '';
        assistant = row.type === 'message' && message?.role === 'assistant'
          && message.stopReason === 'stop' && text === expected.text;
      }
      if (row.id === expected.forkLeafId) {
        edit = row.type === 'context_edit' && row.targetId === expected.triggerEntryId && row.replacement === null;
      }
    }
  } finally {
    lines.close();
  }
  if (!trigger || !assistant || !edit || lastId !== expected.forkLeafId) {
    throw new Error('Pi companion response was not persisted in the native transcript');
  }
}

/** Preserve Pi's native clone while replacing its private snapshot parent with the real source. */
export async function persistPiForkParent(forkPath: string, snapshotPath: string, sourcePath: string): Promise<void> {
  const input = await fs.open(forkPath, 'r');
  let headerBytes: number;
  let header: Record<string, unknown>;
  try {
    const buffer = Buffer.alloc(128 * 1024);
    const { bytesRead } = await input.read(buffer, 0, buffer.length, 0);
    const newline = buffer.subarray(0, bytesRead).indexOf(10);
    if (newline < 0) throw new Error('Pi fork session header is unavailable');
    headerBytes = newline + 1;
    const parsed: unknown = JSON.parse(buffer.subarray(0, newline).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid Pi fork session header');
    header = parsed as Record<string, unknown>;
    if (header.type !== 'session' || header.parentSession !== snapshotPath || typeof header.id !== 'string') {
      throw new Error('Pi fork parent session was not confirmed');
    }
  } finally {
    await input.close();
  }
  const temporary = `${forkPath}.${randomBytes(12).toString('hex')}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify({ ...header, parentSession: sourcePath })}\n`, { flag: 'wx', mode: 0o600 });
    await pipeline(createReadStream(forkPath, { start: headerBytes }), createWriteStream(temporary, { flags: 'a' }));
    const output = await fs.open(temporary, 'r+');
    try { await output.sync(); } finally { await output.close(); }
    await fs.rename(temporary, forkPath);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/** Filesystem identity retained only by the runtime that created the fork. */
export interface PiForkOwnership {
  path: string;
  device: bigint;
  inode: bigint;
  size: bigint;
  hash: string;
}

async function identifyPiFork(file: string): Promise<PiForkOwnership> {
  const fd = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile()) throw new Error('Pi companion fork is not a regular file');
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await fd.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
    const after = await fd.stat({ bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
        || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error('Pi companion fork changed during identification');
    }
    return { path: file, device: after.dev, inode: after.ino, size: after.size, hash: hash.digest('hex') };
  } finally {
    await fd.close();
  }
}

/** Remove only the unchanged, still-owned branch. Caller proves it was not adopted. */
export async function discardPiFork(owned: PiForkOwnership): Promise<void> {
  const current = await identifyPiFork(owned.path);
  if (current.device !== owned.device || current.inode !== owned.inode
      || current.size !== owned.size || current.hash !== owned.hash) {
    throw new Error('Pi companion fork no longer matches its creation identity');
  }
  const entry = await fs.lstat(owned.path, { bigint: true });
  if (!entry.isFile() || entry.dev !== owned.device || entry.ino !== owned.inode || entry.size !== owned.size) {
    throw new Error('Pi companion fork path changed before discard');
  }
  await fs.unlink(owned.path);
}

/** Publish without replacing an existing native session, including across volumes. */
export async function publishPiFork(
  forkPath: string,
  sourcePath: string,
  onPublished: (ownership: PiForkOwnership) => void,
): Promise<string> {
  return publishPiForkInDirectory(forkPath, path.dirname(sourcePath), onPublished);
}

/** Publish a native new session into the normal session directory without replacing an entry. */
export async function publishPiForkInDirectory(
  forkPath: string,
  sessionDirectory: string,
  onPublished: (ownership: PiForkOwnership) => void,
): Promise<string> {
  const destination = path.join(sessionDirectory, `cindy-companion-${randomBytes(16).toString('hex')}.jsonl`);
  const identity = await identifyPiFork(forkPath);
  try {
    await fs.link(forkPath, destination);
    onPublished({ ...identity, path: destination });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    const temporary = path.join(sessionDirectory, `.companion-${randomBytes(16).toString('hex')}.tmp`);
    try {
      await fs.copyFile(forkPath, temporary, constants.COPYFILE_EXCL);
      const output = await fs.open(temporary, 'r+');
      try { await output.sync(); } finally { await output.close(); }
      const copiedIdentity = await identifyPiFork(temporary);
      if (copiedIdentity.size !== identity.size || copiedIdentity.hash !== identity.hash) {
        throw new Error('Pi companion fork copy changed during publication');
      }
      await fs.link(temporary, destination);
      onPublished({ ...copiedIdentity, path: destination });
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }
  return destination;
}
