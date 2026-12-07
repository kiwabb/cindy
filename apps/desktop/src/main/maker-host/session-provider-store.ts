/**
 * session-provider-store —— 每个会话显式选定的供应商 id(per-session 路由用)。
 *
 * 写入:`SET_MODEL` 携带 providerId 时。读取:路由层(loopback proxy 的 routingTransform
 * 经 host resolver)决定本会话请求发去哪个上游、用哪把钥匙。
 *
 * 语义:
 *   - 有 providerId  → 路由按 catalog 的 RoutingDescriptor(统一路由器,见 provider-route.ts)。
 *   - 无 / null      → 路由走**默认**(cc: spawn-aware 默认 / codex: decideCodexRoute),
 *                      与未升级行为逐字节一致(no-break)。
 *
 * 内存为主(运行中会话即时生效,支持会话中途切换);持久化到 `sessions.provider_id`
 * 由 renderer 经 local-db sessions:update 落盘(与 model/effort 同模式),进程重启后
 * 由 hydrate 回填(老会话该列为空 → 不写入 → 默认路由)。
 */

const bySession = new Map<string, string | null>();
const hostedBindings = new Map<string, { allowsModel?: (providerId: string, model: string) => boolean }>();
export type SessionRouteChange = { model?: string; providerId?: string | null; agentKind?: string; agentDeviceId?: string | null };
const providerFences = new Map<string, (next: SessionRouteChange) => Promise<void>>();
let providerOwnerEpoch = 0;
let nextProviderRevision = 0;
const providerRevisions = new Map<string, number>();
const bumpProviderRevision = (sessionId: string) => providerRevisions.set(sessionId, ++nextProviderRevision);

/** Captures an exact owner and route incarnation, including same-value ABA writes. */
export function captureSessionProviderStamp(sessionId: string): () => boolean {
  const ownerEpoch = providerOwnerEpoch;
  const revision = providerRevisions.get(sessionId);
  return () => providerOwnerEpoch === ownerEpoch && providerRevisions.get(sessionId) === revision;
}

/** Invalidate pre-boundary async publications without changing current provider mappings. */
export function invalidateSessionProviderOwnerEpoch(): void {
  providerOwnerEpoch++;
}

/** Register only while an owner-scoped live memory binding needs route fencing. */
export function registerSessionProviderChangeFence(
  sessionId: string, fence: (next: SessionRouteChange) => Promise<void>,
): () => void {
  if (providerFences.has(sessionId)) throw new Error('Session provider change fence already registered');
  providerFences.set(sessionId, fence);
  return () => { if (providerFences.get(sessionId) === fence) providerFences.delete(sessionId); };
}

/** For session-id-only route authorities, before mutating the live route or its DB row. */
export function fenceSessionRouteChange(sessionId: string, next: SessionRouteChange): Promise<void> {
  return providerFences.get(sessionId)?.(next) ?? Promise.resolve();
}
export function hasSessionRouteChangeFence(sessionId: string): boolean {
  return providerFences.has(sessionId);
}
export async function hydrateSessionProviderAfterFence(sessionId: string, providerId: string | null): Promise<void> {
  if (bySession.has(sessionId)) return;
  const next = normalizeSessionProviderId(providerId) ?? null;
  const fence = providerFences.get(sessionId);
  const ownerEpoch = providerOwnerEpoch;
  if (fence && next !== null) {
    await fence({ providerId: next });
    if (providerOwnerEpoch !== ownerEpoch) throw new Error('Session provider owner changed during memory fence');
    if (bySession.has(sessionId)) return;
    if (providerFences.has(sessionId) && providerFences.get(sessionId) !== fence)
      throw new Error('Session provider changed during memory fence');
  }
  if (!bySession.has(sessionId)) { bumpProviderRevision(sessionId); bySession.set(sessionId, next); }
}

function assertProviderMutationAllowed(sessionId: string, providerId: string | null): void {
  if (providerFences.has(sessionId) && (bySession.get(sessionId) ?? null) !== providerId)
    throw new Error('Session provider change requires its memory fence');
}

async function prepareProviderMutation(sessionId: string, providerId: string | null, clear: boolean): Promise<(commit?: () => void) => void> {
  const next = normalizeSessionProviderId(providerId) ?? null;
  const previous = bySession.get(sessionId) ?? null;
  const fence = providerFences.get(sessionId);
  const ownerEpoch = providerOwnerEpoch;
  const revision = providerRevisions.get(sessionId);
  if (fence && previous !== next) await fence({ providerId: next });
  let committed = false;
  return (commit) => {
    if (committed || providerOwnerEpoch !== ownerEpoch || providerRevisions.get(sessionId) !== revision ||
        (bySession.get(sessionId) ?? null) !== previous ||
        (providerFences.has(sessionId) && providerFences.get(sessionId) !== fence))
      throw new Error('Session provider changed during memory fence');
    committed = true;
    commit?.();
    bumpProviderRevision(sessionId);
    hostedBindings.delete(sessionId);
    if (clear) bySession.delete(sessionId); else bySession.set(sessionId, next);
  };
}

/** Prepare the fence, then synchronously publish in an existing SQLite commit turn. */
export function prepareSessionProviderChange(sessionId: string, providerId: string | null): Promise<(commit?: () => void) => void> {
  return prepareProviderMutation(sessionId, providerId, false);
}

export function prepareSessionProviderClear(sessionId: string): Promise<(commit?: () => void) => void> {
  return prepareProviderMutation(sessionId, null, true);
}

export async function setSessionProviderAfterFence(sessionId: string, providerId: string | null): Promise<void> {
  if (!providerFences.has(sessionId)) { setSessionProvider(sessionId, providerId); return; }
  const commit = await prepareSessionProviderChange(sessionId, providerId);
  commit();
}

export async function clearSessionProviderAfterFence(sessionId: string): Promise<void> {
  if (!providerFences.has(sessionId)) { clearSessionProvider(sessionId); return; }
  const commit = await prepareSessionProviderClear(sessionId);
  commit();
}

/** Canonical provider id used by runtime routing and every persistence adapter. */
export function normalizeSessionProviderId(
  providerId: string | null | undefined,
): string | null | undefined {
  if (providerId === undefined) return undefined;
  if (typeof providerId !== 'string') return null;
  return providerId.trim() || null;
}

/** 设定某会话的供应商(SET_MODEL 携带 providerId 时调用)。null/'' = 清除显式选择。 */
export function setSessionProvider(sessionId: string, providerId: string | null): void {
  assertProviderMutationAllowed(sessionId, normalizeSessionProviderId(providerId) ?? null);
  bumpProviderRevision(sessionId);
  hostedBindings.delete(sessionId);
  bySession.set(sessionId, normalizeSessionProviderId(providerId) ?? null);
}

/**
 * 托管任务不创建本机 Session，也不经过 prepareStartOptions，须在启动 Agent 前登记来源。
 * 每次运行持有独立登记：重连后的新运行、普通写入或账号清理都会令旧登记失效，
 * 迟到的换源/回滚/收尾不能覆盖新运行或重新写回已清掉的来源。
 */
export function bindHostedSessionProvider(
  sessionId: string,
  providerId: string,
  allowsModel?: (providerId: string, model: string) => boolean,
): {
  setProvider(providerId: string): void;
  release(): void;
} {
  assertProviderMutationAllowed(sessionId, normalizeSessionProviderId(providerId) ?? null);
  bumpProviderRevision(sessionId);
  const binding = { allowsModel };
  hostedBindings.set(sessionId, binding);
  bySession.set(sessionId, normalizeSessionProviderId(providerId) ?? null);
  return {
    setProvider(nextProviderId) {
      if (hostedBindings.get(sessionId) !== binding) return;
      assertProviderMutationAllowed(sessionId, normalizeSessionProviderId(nextProviderId) ?? null);
      bumpProviderRevision(sessionId);
      bySession.set(sessionId, normalizeSessionProviderId(nextProviderId) ?? null);
    },
    release() {
      if (hostedBindings.get(sessionId) !== binding) return;
      clearSessionProvider(sessionId);
    },
  };
}

/** Only remote owner tasks carry this gate; ordinary local sessions retain their routing behavior. */
export function hasHostedSessionModelAccess(sessionId: string | null | undefined): boolean {
  return !!sessionId && !!hostedBindings.get(sessionId)?.allowsModel;
}

/** Model is the exact catalog identity, resolved from the request's actual provider and wire model. */
export function hostedSessionModelAllowed(sessionId: string, providerId: string, model: string): boolean {
  try { return hostedBindings.get(sessionId)?.allowsModel?.(providerId, model) ?? true; }
  catch { return false; }
}

/**
 * 启动派发边界(`prepareStartOptions` 钩子)冻结调用方携带的来源:登记须早于第一次
 * send 且不经 DB 往返 —— renderer 那份排在 createSession 之后、落库失败只记日志,
 * 会让会话永久未登记而恒走默认路由。`undefined` = 调用方未携带选择,不写入:
 * learn-host 等路径自己在 createSession 前写好 store,写 null 会清掉它们的选择。
 * proxy 在 createSession 返回前反解不到 sessionId,首 turn 误路由(#4154)不在此闭合。
 */
export function freezeSessionProviderAtStart(
  sessionId: string,
  providerId: string | null | undefined,
): Promise<void> {
  return providerId !== undefined ? setSessionProviderAfterFence(sessionId, providerId) : Promise.resolve();
}

/** 读取某会话的供应商;未设置或已清除返回 null(调用方据此走默认路由)。 */
export function getSessionProvider(sessionId: string): string | null {
  return bySession.get(sessionId) ?? null;
}

/** 内存里是否已有该会话的来源条目(含显式 null)。未 hydrate 时为 false。 */
export function hasSessionProvider(sessionId: string): boolean {
  return bySession.has(sessionId);
}

/**
 * 从持久化值回填(会话加载时调用)。仅在内存尚无该会话条目时写入,
 * 不覆盖运行中已有的更新值(避免 DB 旧值盖掉本次 turn 刚切的供应商)。
 */
export function hydrateSessionProvider(sessionId: string, providerId: string | null): void {
  if (!bySession.has(sessionId)) {
    assertProviderMutationAllowed(sessionId, normalizeSessionProviderId(providerId) ?? null);
    bumpProviderRevision(sessionId);
    bySession.set(sessionId, normalizeSessionProviderId(providerId) ?? null);
  }
}

/** 会话关闭/销毁时清理内存条目。 */
export function clearSessionProvider(sessionId: string): void {
  assertProviderMutationAllowed(sessionId, null);
  bumpProviderRevision(sessionId);
  hostedBindings.delete(sessionId);
  bySession.delete(sessionId);
}

/** 账户 / app-session 边界清理全部 owner-scoped 路由。 */
export function clearAllSessionProviders(): void {
  for (const sessionId of providerFences.keys()) assertProviderMutationAllowed(sessionId, null);
  invalidateSessionProviderOwnerEpoch();
  providerRevisions.clear();
  hostedBindings.clear();
  bySession.clear();
}
