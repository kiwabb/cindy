import fs from 'node:fs';
import Module from 'node:module';

// Mirror Vite's ?raw imports from actual files; storage and locking stay unmodified.
const loader = Module as unknown as {
  _load(request: string, parent: NodeModule | null, isMain: boolean): unknown;
  _resolveFilename(request: string, parent: NodeModule | null, isMain: boolean): string;
};
const previous = loader._load;
loader._load = function (request, parent, isMain) {
  if (request.endsWith('?raw')) return fs.readFileSync(loader._resolveFilename(request.slice(0, -4), parent, isMain), 'utf8');
  return previous.call(this, request, parent, isMain);
};
// Node IPC adapts the real utility-process parent port for a separate-process regression test.
const parent = {
  postMessage(message: unknown) { process.send?.(message); },
  on(event: 'message', listener: (event: { data: unknown }) => void) {
    if (event === 'message') process.on('message', data => listener({ data }));
  },
};
Object.defineProperty(process, 'parentPort', { value: parent });
// The process entry reads parentPort at module load, so the bridge must be installed first.
void import('../../personalLegacyMemoryProcess.js').catch(error => { console.error(error); process.exit(1); });
