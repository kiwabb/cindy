const running = new Map<string, Promise<void>>();

/** Keep a companion photo's byte verification and first reference ahead of same-hash unlink. */
export async function withBlobLifecycleLock<T>(hash: string, run: () => Promise<T>): Promise<T> {
  const previous = running.get(hash);
  let release!: () => void;
  const finished = new Promise<void>(resolve => { release = resolve; });
  running.set(hash, finished);
  try {
    await previous;
    return await run();
  } finally {
    release();
    if (running.get(hash) === finished) running.delete(hash);
  }
}
