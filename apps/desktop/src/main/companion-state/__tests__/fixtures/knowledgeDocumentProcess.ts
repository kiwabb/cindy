import { once } from 'node:events';
import { createCompanionDocumentStore } from '../../knowledgeDocumentStore.js';

const scope = { ownerId: 'owner', botId: 'bot' };
const documentId = 'knowledge-fixture';
const snapshot = (text: string) => ({ filename: 'knowledge.md', text });
const original = snapshot('originalfixture');
const delayed = snapshot('delayedfixture');
const updated = snapshot('updatedfixture');

type Store = ReturnType<typeof createCompanionDocumentStore>;
type Ticket = NonNullable<Awaited<ReturnType<Store['begin']>>>;
type Citation = Awaited<ReturnType<Store['search']>>['hits'][number]['citation'];
export type Reserved = { pid: number; ticket: Ticket; citation: Citation };
export type Deleted = { pid: number; wrongEpochCommitted: boolean; removed: boolean; oldVisible: boolean };
export type LateResult = { pid: number; committed: boolean; oldVisible: boolean; originalHits: number; delayedHits: number };
export type Updated = { pid: number; committed: boolean; reopenedText: string | null; oldVisible: boolean };

function open(ownerRoot: string, authorizationEpoch: string) {
  return createCompanionDocumentStore({ ownerRoot, scope, authorizationEpoch, assertCurrent() {} });
}

function print(value: object) {
  process.stdout.write(JSON.stringify(value) + '\n');
}

async function waitForParent(value: Reserved | Deleted) {
  const proceed = once(process.stdin, 'data');
  print(value);
  await proceed;
  process.stdin.pause();
}

async function main() {
  const [role, root, input] = process.argv.slice(2);
  if (!root) throw Error('Missing temporary fixture root');
  const pid = process.pid;
  if (role === 'older') {
    const store = open(root, 'epoch-old');
    const first = await store.begin(scope, documentId, 1, original);
    if (!first || !await store.commit(first, original)) throw Error('Could not publish the fixture');
    const citation = (await store.search(scope, original.text)).hits[0]?.citation;
    const ticket = await store.begin(scope, documentId, 2, delayed);
    if (!citation || !ticket) throw Error('Could not reserve the later fixture version');
    await waitForParent({ pid, ticket, citation });

    const committed = await store.commit(ticket, delayed);
    const reopened = open(root, 'epoch-old');
    const oldVisible = !!await reopened.openCitation(scope, citation);
    const originalHits = (await reopened.search(scope, original.text)).hits.length;
    const delayedHits = (await reopened.search(scope, delayed.text)).hits.length;
    print({ pid, committed, oldVisible, originalHits, delayedHits } satisfies LateResult);
    return;
  }
  if (role !== 'newer' || !input) throw Error('Missing successor fixture input');
  const { ticket, citation } = JSON.parse(input) as Reserved;
  const store = open(root, 'epoch-new');
  const wrongEpochCommitted = await store.commit(ticket, delayed);
  const removed = await store.remove(scope, documentId, 2);
  const oldVisible = !!await open(root, 'epoch-new').openCitation(scope, citation);
  await waitForParent({ pid, wrongEpochCommitted, removed, oldVisible });

  const next = await store.begin(scope, documentId, 3, updated);
  const committed = !!next && await store.commit(next, updated);
  const reopened = open(root, 'epoch-new');
  const hit = (await reopened.search(scope, updated.text)).hits[0];
  const reopenedText = hit ? (await reopened.openCitation(scope, hit.citation))?.text ?? null : null;
  print({ pid, committed, reopenedText, oldVisible: !!await reopened.openCitation(scope, citation) } satisfies Updated);
}

void main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
