import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { realpathSync, renameSync } from 'node:fs';
import path from 'node:path';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import { validateState } from './validation.js';
import { initialState, assertId, type Scope, type State } from './types.js';
import { withContextualPublicationLock } from './contextualPublicationLock.js';

export type TransactionLock = <T>(file: string, run: () => Promise<T>) => Promise<T>;
export interface StateStore {
  read(): Promise<State>;
  update<T>(revision: number | undefined, mutate: (state: State) => T): Promise<T>;
}
const MAX_BYTES = 4 * 1024 * 1024;
/** Private owner root supplied by Main; never a project/workdir or a guessed cwd. */
export function createStateStore(ownerRoot: string, scope: Scope, assertCurrent: () => void,
  lock: TransactionLock): StateStore {
  const file = createScopedStateFile(ownerRoot, scope, '', assertCurrent, lock, {
    initial: initialState, validate: validateState,
  });
  return { read: file.read, update<T>(revision: number | undefined, mutate: (state: State) => T) {
    return file.transact(assertCurrent, state => {
      if (revision !== undefined && state.revision !== revision) throw new Error('COMPANION_CAS_CONFLICT');
      const value = mutate(state);
      state.revision++;
      return { value, changed: true };
    });
  } };
}

/** Atomically store one private, versioned document alongside the existing state file. */
export function createScopedStateFile<T extends Scope>(ownerRoot: string, scope: Scope,
  variant: '' | '-planning' | '-affect' | '-wish-outreach' | '-knowledge-documents' | '-letters', assertCurrent: () => void, lock: TransactionLock, codec: {
    initial(scope: Scope): T;
    validate(value: unknown): void;
    strictRead?: boolean;
    beforeCommit?(): Promise<void>;
    beforeRename?(): void;
  }) {
  scope = Object.freeze({ ownerId: scope.ownerId, botId: scope.botId });
  assertId(scope.ownerId); assertId(scope.botId);
  if (!path.isAbsolute(ownerRoot)) throw new Error('COMPANION_PRIVATE_ROOT_REQUIRED');
  const directory = path.join(ownerRoot, 'companion-state');
  const key = createHash('sha256').update(JSON.stringify([scope.ownerId, scope.botId])).digest('hex');
  const file = path.join(directory, `${key}${variant}.json`);
  async function read(): Promise<T> {
    assertCurrent();
    let fileSeen = false;
    try {
      if ((await fs.realpath(directory)) !== directory) throw new Error('COMPANION_PRIVATE_ROOT_REDIRECTED');
      const before = await fs.lstat(file);
      fileSeen = true;
      if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1)
        throw new Error('COMPANION_STATE_INVALID_FILE');
      const bytes = await readBoundedFileNoFollow(file, MAX_BYTES, {
        containWithin: directory, nonBlocking: true, rejectHardLinks: true,
      });
      if (!bytes) throw new Error('COMPANION_STATE_INVALID_FILE');
      const text = codec.strictRead ? new TextDecoder('utf-8', { fatal: true }).decode(bytes) : bytes.toString('utf8');
      const data = JSON.parse(text) as T;
      codec.validate(data);
      if (data.ownerId !== scope.ownerId || data.botId !== scope.botId)
        throw new Error('COMPANION_STATE_INVALID');
      assertCurrent();
      return data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && (!codec.strictRead || !fileSeen)) {
        assertCurrent();
        return codec.initial(scope);
      }
      throw error; // A damaged file is never replaced with defaults.
    }
  }
  return { read, async transact<R>(assertMutation: () => void,
    mutate: (state: T) => { value: R; changed: boolean }): Promise<R> {
    assertMutation();
    assertCurrent();
    if (variant !== '' && realpathSync(ownerRoot) !== ownerRoot)
      throw new Error('COMPANION_PRIVATE_ROOT_REDIRECTED');
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    // Reject redirected storage. Host owner-root verification remains mandatory.
    if ((await fs.realpath(directory)) !== directory) throw new Error('COMPANION_PRIVATE_ROOT_REDIRECTED');
    const commit = () => lock(`${file}.lock`, async () => {
      assertCurrent();
      const state = await read();
      assertMutation();
      const { value, changed } = mutate(state);
      if (!changed) return value;
      codec.validate(state);
      const bytes = JSON.stringify(state);
      if (Buffer.byteLength(bytes) > MAX_BYTES) throw new Error('COMPANION_STATE_FULL');
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        const handle = await fs.open(temp, 'wx', 0o600);
        try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
        if (codec.beforeCommit) await codec.beforeCommit();
        assertCurrent();
        assertMutation();
        // Do not yield to the owner/turn invalidation path between the final fence and commit.
        if (realpathSync(directory) !== directory) throw new Error('COMPANION_PRIVATE_ROOT_REDIRECTED');
        // A deadline can pass during the synchronous path lookup.
        codec.beforeRename?.();
        renameSync(temp, file);
        return value;
      } finally { await fs.rm(temp, { force: true }); }
    });
    return variant === '-planning' || variant === '-affect'
      ? withContextualPublicationLock(ownerRoot, scope, commit)
      : commit();
  } };
}
