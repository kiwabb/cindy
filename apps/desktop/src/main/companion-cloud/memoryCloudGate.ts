/** Serializes this process's cloud memory transfers with migration of the same bot. */
const active = new Map<string, Promise<void>>();

export async function withMemoryCloudGate<T>(botId: string, work: () => Promise<T>): Promise<T> {
  const previous = active.get(botId);
  const { promise, resolve } = Promise.withResolvers<void>();
  active.set(botId, promise);
  await previous;
  try { return await work(); }
  finally { resolve(); if (active.get(botId) === promise) active.delete(botId); }
}
