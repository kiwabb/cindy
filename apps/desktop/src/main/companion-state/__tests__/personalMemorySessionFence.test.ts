import { expect, it } from 'vitest';
import { capturePersonalMemorySession, enterPersonalMemorySession, registerPersonalMemorySession } from '../personalMemorySessionFence.js';

it('drains only posted work and prevents a queued old request entering a replacement binding', async () => {
  const binding = registerPersonalMemorySession('session');
  try {
    const sent = capturePersonalMemorySession('session');
    const queued = capturePersonalMemorySession('session');
    const leave = enterPersonalMemorySession(sent);
    let drained = false;
    const drain = binding.quiesce().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    expect(() => enterPersonalMemorySession(queued)).toThrow('COMPANION_SESSION_QUIESCING');
    leave();
    await drain;
    binding.close();
    const replacement = registerPersonalMemorySession('session');
    try { expect(() => enterPersonalMemorySession(queued)).toThrow('COMPANION_SESSION_QUIESCING'); }
    finally { replacement.close(); }
  } finally { binding.close(); }
});
