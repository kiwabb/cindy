import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as media from '../../blobStore.desktop';
import * as ledger from '../../ledger';
import { deleteZeroRefBlobs, ZERO_REF_BUFFER_MS } from '../../recycler';
import { SHARED_BLOB_PROTOCOL, type SharedBlobPorts } from '../../sharedBlobFence';
import { createSharedBlobLifecycle } from '../../sharedBlobLifecycle';
import * as schema from '../../../localDb/schema';

const [, , root, hash] = process.argv;
const files = ['a', 'b'].map(owner => path.join(root, owner + '.sqlite'));
const connect = (owner: number, readonly = false) => new Database(files[owner], { readonly, fileMustExist: true });
const visible = () => existsSync(path.join(media.getBlobsRoot(), hash.slice(0, 2), hash + '.png'));
const release = new Map<number, () => void>();
let active = true;
let epoch = 0;
let retainedWriter: Database.Database | undefined;
type Command = { id: number; action: string; owner?: number; pause?: boolean; incomplete?: boolean; aborted?: boolean; retain?: boolean; incompatible?: boolean };
function pauseAt(id: number, point: string): Promise<void> {
  const gate = new Promise<void>(resolve => release.set(id, resolve));
  send(id, point);
  return gate.finally(() => { release.delete(id); });
}

function send(id: number, value: unknown) {
  process.send?.({ id, value });
}

async function handle(input: Command) {
  const { id, action, owner = 0 } = input;
  if (action === 'resume') {
    release.get(id)?.();
    return;
  }
  if (action === 'logout' || action === 'login') {
    retainedWriter?.close();
    retainedWriter = undefined;
    active = action === 'login';
    epoch++;
    send(id, active ? 'signed-in' : 'signed-out');
    return;
  }
  const generation = epoch;
  const operation = { isCurrent: () => active && epoch === generation,
    signal: input.aborted ? AbortSignal.abort() : undefined };
  const ports: SharedBlobPorts = {
    warehouseRoot: media.getBlobsRoot(),
    waitMs: 0,
    withInventoryLease: run => run(input.incomplete ? undefined : {
      protocolVersion: input.incompatible ? undefined : SHARED_BLOB_PROTOCOL,
      owners: files.map((_, index) => async candidate => {
        if (index === 1 && input.pause) await pauseAt(id, 'reading-offline-owner');
        const db = connect(index, true);
        try {
          if (db.prepare('SELECT 1 FROM media_refs WHERE hash = ? LIMIT 1').get(candidate)) return true;
          const cutoff = Date.now() - ZERO_REF_BUFFER_MS;
          return !!db.prepare('SELECT 1 FROM media_blobs WHERE hash = ? AND (created_at >= ? OR last_access_at >= ?)')
            .get(candidate, cutoff, cutoff);
        } finally {
          db.close();
        }
      }),
    }),
  };
  if (action === 'legacy' || action === 'collect' || action === 'disabled-budget') {
    const raw = connect(owner);
    const db = drizzle(raw, { schema });
    try {
      const collect = () => deleteZeroRefBlobs({ hashes: [hash], live: new Set() }, db);
      if (action === 'legacy') send(id, await collect());
      else {
        const lifecycle = createSharedBlobLifecycle({
          ...ports, captureOwner: () => ({ db, isCurrent: operation.isCurrent }),
          deletionEnabled: action === 'collect',
        });
        const batch = lifecycle.begin({ signal: operation.signal, maxCandidates: 1, capacity: { used: 1, limit: 1 } });
        const result = await batch.collect(hash, async (captured, stillCurrent) => {
          assert.equal(captured, db);
          stillCurrent();
          return collect();
        });
        send(id, action === 'disabled-budget' ? { result, state: batch.state() }
          : result.status === 'completed' ? result.value : result.reason);
      }
    } finally {
      raw.close();
    }
    return;
  }
  if (action === 'add' || action === 'remove') {
    const lifecycle = createSharedBlobLifecycle({
      ...ports, captureOwner: () => ({ db: owner, isCurrent: operation.isCurrent }),
    });
    const batch = lifecycle.begin({ signal: operation.signal, maxCandidates: 0 });
    const result = await batch.mutate(hash, async fixedOwner => {
      const db = connect(fixedOwner);
      try {
        if (input.pause) await pauseAt(id, 'inside-lock');
        if (!operation.isCurrent()) return 'stale';
        if (action === 'add') {
          if (!visible()) return 'missing-bytes';
          await ledger.addRef({ hash, refKind: 'message', refId: 'fixture-message', originSessionId: 'fixture-session',
            originKind: 'tool' }, drizzle(db, { schema }));
          if (input.retain) {
            assert.equal(retainedWriter, undefined);
            retainedWriter = db;
          }
        } else {
          const row = db.prepare('SELECT id FROM media_refs WHERE hash = ?').get(hash) as { id: string };
          assert.ok(row);
          await ledger.removeRefById(row.id, drizzle(db, { schema }));
          retainedWriter?.close();
          retainedWriter = undefined;
        }
        return 'completed';
      } finally {
        if (retainedWriter !== db) db.close();
      }
    });
    send(id, result.status === 'completed' ? result.value : result.reason);
    return;
  }
  throw new Error('unexpected fixture command');
}

process.on('message', (message: Parameters<typeof handle>[0]) => {
  void handle(message).catch((error: unknown) => {
    process.send?.({ id: message.id, error: error instanceof Error ? error.message : String(error) });
  });
});
