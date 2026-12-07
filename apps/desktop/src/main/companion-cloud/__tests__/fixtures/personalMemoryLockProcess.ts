import { withOwnerBotMemoryLock } from '../../personalMemoryLock.js';

async function main() {
  const [root, botId, operation] = process.argv.slice(2);
  try {
    await withOwnerBotMemoryLock(root, botId, () => {}, async () => {
      if (operation === 'hold') {
        process.stdout.write('HOLDING\n');
        const { promise, resolve } = Promise.withResolvers<void>();
        process.stdin.once('data', () => resolve());
        await promise;
      } else {
        process.stdout.write('ENTERED\n');
      }
    }, operation === 'hold' ? undefined : 0);
    process.stdout.write('DONE\n');
  } catch (error) {
    if (error instanceof Error && error.message === 'COMPANION_MEMORY_LOCK_UNAVAILABLE') {
      process.stdout.write('BLOCKED\n');
    } else {
      console.error(error);
      process.exitCode = 1;
    }
  }
}
void main();
