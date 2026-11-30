import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createPlanningReceiptStore } from '../privatePlanning.js';
import { bindPlanningResult, capturePlanningReceiptOwner, isPlanningReceiptEvidence, noteLivePlanningReceipt, projectPlanningReceipts, readPlanningOperationId } from '../planningReceiptAccess.desktop.js';
import { messageToCamel } from '../../localDb/mapper.js';

const fixture = vi.hoisted(() => ({ root: '', owner: 'owner', canonical: true, result: null as unknown, extraResult: null as unknown, use: null as unknown, extraUse: null as unknown }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => fixture.owner,
  getActiveAppSession: () => ({ dataOwnerId: fixture.owner }),
  isAppSessionBoundaryPending: () => false, onAppSessionInvalidated: () => () => {},
  ownerScopedUserDataPath: () => fixture.root,
}));
vi.mock('../../localDb/client/current.js', () => {
  const db = { drizzle: { select: (fields?: unknown) => {
    const chain = {
      from: () => chain, innerJoin: () => chain, where: () => chain,
      limit: async (n: number) => fields ? fixture.canonical ? [{ botId: 'bot' }] : []
        : n === 2 ? [fixture.use, fixture.extraUse].filter(Boolean) : [fixture.result, n === 201 && fixture.extraResult].filter(Boolean),
    };
    return chain;
  } } };
  return { getDbClient: () => db };
});

it.each(['legacy string', 'structured JSON'] as const)('recovers the issued owner operation without replay for %s', async encoding => {
  fixture.owner = 'owner';
  fixture.result = null;
  fixture.use = null;
  fixture.extraResult = null;
  fixture.extraUse = null;
  fixture.root = await realpath(await mkdtemp(path.join(tmpdir(), 'companion-planning-receipt-fixture-')));
  const owner = capturePlanningReceiptOwner();
  const store = createPlanningReceiptStore(fixture.root, { ownerId: 'owner', botId: 'bot' }, owner.current);
  const turn = { sessionId: 'session', instanceId: 'instance', generation: 1, userMessageId: 'user-message' };
  const receipt = await store.issue(turn, owner.current);
  const untrack = noteLivePlanningReceipt(receipt, owner.current);
  // Synthetic metadata on the same row verifies projection never replaces
  // independent Host fields. Native media publication normally owns an assistant row.
  const companionMedia = { version: 1, kind: 'selfie', assetId: 'fixture-media' };
  const baseline = { id: 'use-row', clientId: 'use-client', sessionId: turn.sessionId, toolUseId: 'engine-tool',
    role: 'tool_use', createdAt: 10, agentKind: 'pi', agentMeta: JSON.stringify({ replyToClientId: turn.userMessageId, companionMedia }) };
  const use = { ...baseline,
    content: JSON.stringify({ toolName: 'cindy_mcp_call_tool', input: { server: 'cindy_helper', tool: 'companion_planning', args: { action: 'write' } } }),
  };
  const payload = JSON.stringify({ ok: true, result: { status: 'staged', operationId: receipt, message: 'original tool output' } });
  const storedValue = encoding === 'structured JSON' ? payload : JSON.stringify(payload);
  const result = { ...baseline, id: 'result-row', clientId: 'result-client', role: 'tool_result', content: storedValue };
  const display = () => projectPlanningReceipts(turn.sessionId, [messageToCamel(use as Parameters<typeof messageToCamel>[0])], owner);
  const displayClaim = async () => {
    const row = messageToCamel(use as Parameters<typeof messageToCamel>[0]);
    row.agentMeta = { ...row.agentMeta, companionPlanningReceipt: 'saved' };
    const [projected] = await projectPlanningReceipts(turn.sessionId, [row], owner);
    return projected.agentMeta;
  };
  const link = { ...turn, operationId: receipt, toolUseId: use.toolUseId, resultClientId: result.clientId };
  try {
    expect(readPlanningOperationId(payload)).toBe(receipt);
    expect(readPlanningOperationId(JSON.stringify({ operationId: receipt }))).toBeUndefined();
    expect(await bindPlanningResult(owner, link)).toBeUndefined();
    expect((await display())[0].agentMeta?.companionPlanningReceipt).toBeUndefined();

    expect(await displayClaim()).not.toHaveProperty('companionPlanningReceipt');
    expect(await displayClaim()).toMatchObject({ companionMedia });

    // Conflict settles before the result row is published.
    expect(await store.settle(receipt, 'conflict')).toBeUndefined();
    fixture.result = result;
    fixture.use = { ...use, content: JSON.stringify({ toolName: 'mcp:other:companion_planning', input: { action: 'write' } }) };
    expect(await bindPlanningResult(owner, link)).toBeUndefined();
    fixture.use = use;
    expect(await bindPlanningResult(owner, { ...link, generation: 2 })).toBeUndefined();
    expect(await bindPlanningResult(owner, { ...link, instanceId: 'new-instance' })).toBeUndefined();
    // Replaying the genuine operation ID in another user's result must not
    // associate a receipt with this tool row during history recovery.
    fixture.result = { ...result, agentMeta: JSON.stringify({ replyToClientId: 'other-user-message' }) };
    expect(await displayClaim()).not.toHaveProperty('companionPlanningReceipt');
    fixture.result = result;
    const anotherId = 'eda788fe-365a-4df7-8a9d-ab6615f930c0';
    fixture.result = { ...result, content: storedValue.replace(receipt, anotherId) };
    expect(await bindPlanningResult(owner, link)).toBeUndefined();
    expect(await displayClaim()).not.toHaveProperty('companionPlanningReceipt');
    fixture.result = { ...result, agentMeta: JSON.stringify({ replyToClientId: 'another-user-message' }) };
    expect(await bindPlanningResult(owner, link)).toBeUndefined();
    expect(await displayClaim()).not.toHaveProperty('companionPlanningReceipt');
    fixture.result = result;
    fixture.use = { ...use, agentMeta: JSON.stringify({ replyToClientId: 'another-user-message' }) };
    expect(await bindPlanningResult(owner, link)).toBeUndefined();
    fixture.use = use;
    fixture.extraUse = { ...use, clientId: 'duplicate-tool' };
    expect(await bindPlanningResult(owner, link)).toBeUndefined();
    fixture.extraUse = null;
    fixture.extraResult = { ...result, clientId: 'duplicate-result' };
    expect(await displayClaim()).not.toHaveProperty('companionPlanningReceipt');
    fixture.extraResult = null;
    // Reload in the gap between committed outcome and any live binding/broadcast.
    expect((await display())[0].agentMeta).toMatchObject({ companionPlanningReceipt: 'conflict', companionMedia });
    expect(await bindPlanningResult(owner, link)).toBe('use-client');
    expect(await bindPlanningResult(owner, link)).toBeUndefined();
    fixture.result = null;
    expect((await display())[0].agentMeta?.companionPlanningReceipt).toBe('conflict');
    expect(await store.settle(receipt, 'not_saved')).toBe('use-client');
    expect((await display())[0].agentMeta?.companionPlanningReceipt).toBe('conflict');

    const interrupted = await store.issue({ ...turn, generation: 3 }, owner.current);
    await store.bind(interrupted, { ...turn, generation: 3 }, 'other-tool');
    const interruptedRows = [messageToCamel({ ...use, clientId: 'other-tool' } as Parameters<typeof messageToCamel>[0])];
    expect((await projectPlanningReceipts(turn.sessionId, interruptedRows, owner))[0].agentMeta?.companionPlanningReceipt).toBe('unknown');
    expect((await store.get(interrupted))?.status).toBe('pending');
    expect(await displayClaim()).toMatchObject({ companionPlanningReceipt: 'conflict', companionMedia });
    fixture.owner = 'new-owner';
    expect(await displayClaim()).not.toHaveProperty('companionPlanningReceipt');
    expect(await displayClaim()).toMatchObject({ companionMedia });
    expect((await display())[0].agentMeta?.companionPlanningReceipt).toBeUndefined();
    await expect(store.settle(interrupted, 'not_saved')).rejects.toThrow('COMPANION_PLANNING_SCOPE_CHANGED');
    expect(result.content).toBe(storedValue);
  } finally {
    untrack();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

it('identifies structured planning evidence at the ordinary IPC boundary', () => {
  const operationId = 'eda788fe-365a-4df7-8a9d-ab6615f930c0';
  const forged = { ok: true, result: { status: 'staged', operationId } };
  expect(isPlanningReceiptEvidence('tool_result', forged)).toBe(true);
  expect(isPlanningReceiptEvidence('tool_result', { ...forged, ok: false })).toBe(false);
  expect(readPlanningOperationId({ ...forged, extra: 'a'.repeat(4096) })).toBeUndefined();
});
