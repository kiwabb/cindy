// Electron exposes original-fs as the unpatched Node filesystem; this fixture runs under Node.
const Module = require('node:module');
const original = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'original-fs') return original.call(this, 'node:fs', parent, isMain);
  if (request.endsWith('?raw')) {
    const path = require('node:path');
    const fs = require('node:fs');
    return fs.readFileSync(path.resolve(path.dirname(parent.filename),request.slice(0,-4)),'utf8');
  }
  return original.call(this, request, parent, isMain);
};
