// Bridge Node child-process IPC to Electron utilityProcess parentPort without replacing storage or locks.
process.parentPort = {
  postMessage(message) { if (process.connected) process.send(message); },
  on(event, listener) { if (event === 'message') process.on('message', data => listener({data})); },
};
process.on('disconnect', () => process.exit(1));
require(process.argv[2]);
