import { createCompanionWishReceipts } from '../../../scheduler-host/companionWishReceipts.js';
import type { Binding } from '../../types.js';

async function main() {
  const [ownerRoot, scope, wishId, slot] = process.argv.slice(2);
  const binding: Binding = JSON.parse(scope);
  let publishCalls = 0;
  const receipts = createCompanionWishReceipts({
    ownerRoot, binding,
    assertCurrent() {},
    withPublicationLock: action => action(),
    async beforeDispatch() { return 'publish'; },
    async publish() {
      publishCalls++;
      throw Error('Fixture publisher lost its acknowledgement');
    },
  });
  const result = await receipts.attempt(slot, wishId, `attempt:${slot}`);
  process.stdout.write(JSON.stringify({ pid: process.pid, status: result?.receipt.status ?? null, publishCalls }));
}

void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
