import { MemoryError } from '@cindy/maker-core';
import { createPersonalLegacyMemoryRuntime, type PersonalLegacyMemoryRuntime } from './personalLegacyMemoryRuntime.js';
import type { PersonalLegacyMemoryCommand, PersonalLegacyMemoryMessage } from './personalLegacyMemoryProtocol.js';

interface ParentPort {
  postMessage(message: PersonalLegacyMemoryMessage): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
}
const utilityProcess = process as unknown as { parentPort?: ParentPort };
const port = utilityProcess.parentPort;
if (!port) throw Error('Personal legacy memory requires a parent port');

let runtime: PersonalLegacyMemoryRuntime | undefined;
let started = false, closing = false;
let lane = Promise.resolve();
const post = (message: PersonalLegacyMemoryMessage) => port.postMessage(message);
const failure = (id: number, error: unknown): PersonalLegacyMemoryMessage => {
  const candidate = error instanceof Error ? error.message : '';
  const code = error instanceof MemoryError ? error.code : /^COMPANION_[A-Z_]+$/.test(candidate) ? candidate : 'PERSONAL_MEMORY_FAILED';
  return { type: 'error', id, code, message: 'Personal memory operation failed' };
};

port.on('message', event => {
  const command = event.data as PersonalLegacyMemoryCommand | undefined;
  if (!command || typeof command !== 'object') return;
  if (command.type === 'start') {
    if (started || closing) return;
    started = true;
    try {
      runtime = createPersonalLegacyMemoryRuntime(command.input);
      post({ type: 'started' });
    } catch (error) {
      post(failure(0, error));
      setImmediate(() => process.exit(1));
    }
    return;
  }
  if (command.type === 'close') {
    if (closing) return;
    closing = true;
    lane = lane.then(() => {
      runtime?.close();
      post({ type: 'closed' });
      setImmediate(() => process.exit(0));
    }).catch(error => {
      post(failure(0, error));
      setImmediate(() => process.exit(1));
    });
    return;
  }
  if (command.type !== 'execute' || !Number.isSafeInteger(command.id) || command.id < 1) return;
  if (!runtime || closing) { post(failure(command.id, Error('COMPANION_OWNER_CHANGED'))); return; }
  const current = runtime;
  lane = lane.then(async () => {
    try { post({ type: 'result', id: command.id, result: await current.execute(command) }); }
    catch (error) { post(failure(command.id, error)); }
  });
});

post({ type: 'ready' });
