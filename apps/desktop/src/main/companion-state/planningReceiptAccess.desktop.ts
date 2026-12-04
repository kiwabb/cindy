import { and, eq, inArray, isNull } from 'drizzle-orm';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath } from '../appSessionState.js';
import { getDbClient } from '../localDb/client/current.js';
import { messageToCamel } from '../localDb/mapper.js';
import { botProfiles, botSessionLinks, messages, sessions } from '../localDb/schema.js';
import type { Message } from '../../renderer/lib/ccAgent.types.js';
import { isCompanionPlanningTool } from '../../shared/companionPlanningReceipt.js';
import { createPlanningReceiptStore, type PlanningOperation } from './privatePlanning.js';

const pendingOperations = new Map<string, () => void>();
export function noteLivePlanningReceipt(operationId: string, current: () => void) {
  const stop = onAppSessionInvalidated(() => forget());
  const forget = () => { stop(); pendingOperations.delete(operationId); };
  pendingOperations.set(operationId, () => {
    try { current(); } catch (error) { forget(); throw error; }
  });
  return forget;
}

function isPendingLive(operationId: string) {
  const active = pendingOperations.get(operationId);
  if (!active) return false;
  try { active(); return true; } catch { return false; }
}

export function readPlanningOperationId(raw: unknown): string | undefined {
  const limit = 4096;
  const serialized = typeof raw === 'string';
  if (serialized && raw.length > limit) return;
  try {
    const payload = (serialized ? JSON.parse(raw) : raw) as { ok?: unknown; result?: { status?: unknown; operationId?: unknown } };
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    const id = payload.result?.operationId;
    if (payload.ok === true && payload.result?.status === 'staged'
      && typeof id === 'string' && /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(id)
      && (serialized || JSON.stringify(payload).length <= limit)) return id;
  } catch { /* Ordinary tool output has no receipt. */ }
}

export function isPlanningReceiptEvidence(role: string, content: unknown): boolean {
  if (role === 'tool_result') return !!readPlanningOperationId(content);
  return role === 'tool_use' && isCompanionPlanningTool(parseMessageToolUse({ role, content }).toolName);
}

export function capturePlanningReceiptOwner() {
  const ownerId = getActiveAppSession().dataOwnerId;
  const epoch = activeOwnerScopeKey();
  const root = ownerScopedUserDataPath();
  const db = getDbClient();
  const current = () => {
    if (!ownerId || isAppSessionBoundaryPending() || ownerId !== getActiveAppSession().dataOwnerId
      || epoch !== activeOwnerScopeKey() || db !== getDbClient() || root !== ownerScopedUserDataPath())
      throw Error('COMPANION_PLANNING_SCOPE_CHANGED');
  };
  current();
  return { db, ownerId: ownerId!, root, current };
}
type ReceiptOwner = ReturnType<typeof capturePlanningReceiptOwner>;

async function openCanonical(owner: ReceiptOwner, sessionId: string) {
  owner.current();
  const [row] = await owner.db.drizzle.select({ botId: botProfiles.id }).from(botProfiles)
    .innerJoin(botSessionLinks, eq(botSessionLinks.botId, botProfiles.id))
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(eq(botProfiles.canonicalSessionId, sessionId), eq(botSessionLinks.sessionId, sessionId),
      eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt), eq(botProfiles.status, 'active'),
      isNull(botProfiles.hiddenAt), eq(sessions.source, 'bot'), eq(sessions.status, 'active'))).limit(1);
  owner.current();
  if (!row) return;
  const scope = { ownerId: owner.ownerId, botId: row.botId };
  return [createPlanningReceiptStore(owner.root, scope, owner.current),
    createPlanningReceiptStore(owner.root, scope, owner.current, 'letters')] as const;
}

function isPlanningUse(row: Message) {
  return row.role === 'tool_use' && isCompanionPlanningTool(parseMessageToolUse(row).toolName);
}

async function recoverReceiptRows(owner: ReceiptOwner, sessionId: string,
  rows: Message[], receipts: Map<string, PlanningOperation>) {
  // Publication may have committed just before a crash or before the result
  // callback ran. Only replay the display join, never the planning command.
  const unbound = new Set([...receipts].filter(([, value]) => !value.toolUseClientId).map(([id]) => id));
  if (!unbound.size) return new Map<string, string>();
  const tools = rows.filter(row => isPlanningUse(row) && row.agentMeta?.replyToClientId && row.toolUseId);
  const ids = [...new Set(tools.map(row => row.toolUseId!))];
  const matches = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (let start = 0; start < ids.length; start += 100) {
    const result = await owner.db.drizzle.select().from(messages).where(and(eq(messages.sessionId, sessionId),
      eq(messages.role, 'tool_result'), inArray(messages.toolUseId, ids.slice(start, start + 100)),
      isNull(messages.rewindAt))).limit(201);
    owner.current();
    // Corrupt or unusually dense results are not an unambiguous claim.
    if (result.length > 200) return new Map<string, string>();
    for (const row of result) {
      const stored = messageToCamel(row);
      const operationId = readPlanningOperationId(stored.content);
      if (!operationId || !unbound.has(operationId)) continue;
      const receipt = receipts.get(operationId)!;
      const uses = tools.filter(tool => tool.toolUseId === stored.toolUseId);
      if (uses.length !== 1) continue;
      const tool = uses[0];
      const request = parseMessageToolUse(tool).input as { action?: unknown } | null;
      // The outline strips tool arguments. The qualified native tool name,
      // owner-authored source on both rows and exact nonce-bearing result
      // supply the historical claim.
      if (request?.action !== undefined && request.action !== 'write'
        || tool.agentMeta?.replyToClientId !== receipt.userMessageId
        || stored.agentMeta?.replyToClientId !== receipt.userMessageId) continue;
      if (matches.has(operationId)) ambiguous.add(operationId);
      matches.set(operationId, tool.clientId);
    }
  }
  for (const id of ambiguous) matches.delete(id);
  return matches;
}

export async function projectPlanningReceipts(sessionId: string, input: Message[], owner?: ReceiptOwner): Promise<Message[]> {
  // History and live rows can both reach this boundary. Only the sidecar may
  // supply a status, including when lookup fails or the row is not eligible.
  const rows = input.some(row => row.agentMeta && Object.hasOwn(row.agentMeta, 'companionPlanningReceipt'))
    ? input.map(row => {
      if (!row.agentMeta || !Object.hasOwn(row.agentMeta, 'companionPlanningReceipt')) return row;
      const { companionPlanningReceipt: _claim, ...agentMeta } = row.agentMeta;
      return { ...row, agentMeta };
    })
    : input;
  if (!rows.some(isPlanningUse)) return rows;
  try {
    const scope = owner ?? capturePlanningReceiptOwner();
    const store = await openCanonical(scope, sessionId);
    if (!store) return rows;
    const receiptLists = await Promise.all(store.map(ledger => ledger.listForSession(sessionId)));
    const entries = receiptLists.flat();
    if (new Set(entries.map(([operationId]) => operationId)).size !== entries.length) return rows;
    const receipts = new Map(entries);
    const recovered = await recoverReceiptRows(scope, sessionId, rows, receipts);
    scope.current();
    const index = new Map<string, PlanningOperation['status']>();
    const ambiguous = new Set<string>();
    for (const [operationId, operation] of receipts) {
      const clientId = operation.toolUseClientId ?? recovered.get(operationId);
      if (!clientId) continue;
      if (index.has(clientId)) { ambiguous.add(clientId); continue; }
      index.set(clientId, operation.status === 'pending' && !isPendingLive(operationId) ? 'unknown' : operation.status);
    }
    for (const clientId of ambiguous) index.delete(clientId);
    return rows.map(row => {
      const status = isPlanningUse(row) ? index.get(row.clientId) : undefined;
      return status ? { ...row, agentMeta: { ...row.agentMeta, companionPlanningReceipt: status } } : row;
    });
  } catch {
    // Keep ordinary history usable when no authoritative receipt can be read.
    return rows;
  }
}

export async function bindPlanningResult(owner: ReceiptOwner, input: {
  sessionId: string; instanceId: string; generation: number;
  operationId: string; toolUseId: string; resultClientId: string;
}): Promise<string | undefined> {
  const store = await openCanonical(owner, input.sessionId);
  if (!store) return;
  const db = owner.db.drizzle;
  const [result] = await db.select().from(messages).where(and(eq(messages.sessionId, input.sessionId),
    eq(messages.clientId, input.resultClientId), eq(messages.toolUseId, input.toolUseId),
    eq(messages.role, 'tool_result'), isNull(messages.rewindAt))).limit(1);
  if (!result) return;
  const stored = messageToCamel(result);
  if (readPlanningOperationId(stored.content) !== input.operationId) return;
  const uses = await db.select().from(messages).where(and(eq(messages.sessionId, input.sessionId),
    eq(messages.toolUseId, input.toolUseId), eq(messages.role, 'tool_use'), isNull(messages.rewindAt))).limit(2);
  if (uses.length !== 1) return;
  const tool = messageToCamel(uses[0]);
  if (!isPlanningUse(tool) || (parseMessageToolUse(tool).input as { action?: unknown } | null)?.action !== 'write') return;
  const matches = (await Promise.all(store.map(async ledger => ({ ledger, operation: await ledger.get(input.operationId) }))))
    .filter(entry => entry.operation);
  if (matches.length !== 1) return;
  const { ledger, operation } = matches[0];
  if (!operation || stored.agentMeta?.replyToClientId !== operation.userMessageId
    || tool.agentMeta?.replyToClientId !== operation.userMessageId) return;
  owner.current();
  const clientId = uses[0].clientId;
  return await ledger.bind(input.operationId, input, clientId) ? clientId : undefined;
}

export async function readPlanningReceiptRow(owner: ReceiptOwner, sessionId: string, clientId: string) {
  const [row] = await owner.db.drizzle.select().from(messages).where(and(eq(messages.sessionId, sessionId),
    eq(messages.clientId, clientId), eq(messages.role, 'tool_use'), isNull(messages.rewindAt))).limit(1);
  owner.current();
  if (!row) return;
  const [message] = await projectPlanningReceipts(sessionId, [messageToCamel(row)], owner);
  owner.current();
  return message;
}
