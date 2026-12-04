import { MemoryError, type MakerMemoryStore, type MemoryErrorCode } from '@cindy/maker-core';
import { createBotMemoryService, type BotMemorySettingsService } from './botMemoryService.js';
import { protectedMemoryWorker } from './protectedMemoryWorker.desktop.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const MEMORY_ERROR_CODES: Record<MemoryErrorCode, true> = {
  'invalid-type': true, 'invalid-slug': true, 'invalid-frontmatter': true, 'invalid-filename': true,
  'shard-too-large': true, 'description-too-long': true, 'title-too-long': true,
  'description-has-newline': true, 'version-conflict': true, 'already-exists': true,
  'not-found': true, 'ambiguous-address': true, 'path-traversal': true, 'io-error': true,
  'not-ready': true,
};

function isMemoryErrorCode(value: string): value is MemoryErrorCode {
  return Object.hasOwn(MEMORY_ERROR_CODES, value);
}

async function fromWorker<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'COMPANION_STAGING_REVIEW_REQUIRED') {
      throwIpcError('PRECONDITION_FAILED', 'COMPANION_STAGING_REVIEW_REQUIRED');
    }
    if (error instanceof Error && 'code' in error && typeof error.code === 'string' &&
        isMemoryErrorCode(error.code)) {
      throw new MemoryError(error.code, 'Private memory operation failed');
    }
    throw error;
  }
}

/** Settings operations use the owner-authorized worker without enabling automatic memory. */
export function createProtectedBotMemorySettingsService(
  requestRefresh: (sessionId: string) => Promise<unknown>,
): BotMemorySettingsService {
  return createBotMemoryService({
    requestRefresh,
    async resolveStore(botId) {
      const binding = await protectedMemoryWorker.bind(botId);
      const store: Pick<MakerMemoryStore, 'list' | 'search' | 'read' | 'write' | 'update' | 'delete'> = {
        list: async () => (await fromWorker(binding.userVisibleSnapshot())).records,
        search: (query, options) => fromWorker(binding.userSearch(query, options)),
        read: filename => fromWorker(binding.userRead(filename)),
        write: options => fromWorker(binding.userWrite(options)),
        update: (filename, expectedUpdatedAt, changes) => fromWorker(binding.userUpdate(filename, expectedUpdatedAt, changes)),
        async delete(filename, expectedUpdatedAt) {
          const expected = expectedUpdatedAt ?? (await fromWorker(binding.userRead(filename))).frontmatter.updatedAt;
          await fromWorker(binding.userDelete(filename, expected));
        },
      };
      return { store, owner: { canonicalSessionId: binding.canonicalSessionId, assertCurrent: binding.assertCurrent } };
    },
  });
}
