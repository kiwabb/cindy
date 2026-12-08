import { randomUUID } from 'node:crypto';
import { AgentStartupCleanupPendingError, PI_COMPANION_OFFLINE_SOURCE } from '@cindy/maker-core';
import type { AgentSessionHandle, CompanionProactiveNativeState, CompanionProactiveStage, Maker, PiCompanionEmptyStage, Session } from '@cindy/maker-core';
import { prepareColdPiCompanionOptions } from '../maker-host/companionOfflineContext.js';
import { createPiCompanionSnapshot, resolvePiCompanionPrivateRoot } from './piCompanionSnapshot.js';

type TurnContext = Parameters<Session['stageCompanionProactive']>[0]['hostTurnContext'];
type SwitchInput = Parameters<Session['switchCompanionNative']>[0];
type RestoreInput = Parameters<Session['restoreCompanionNative']>[0];
type ConfirmInput = Parameters<Session['confirmCompanionNative']>[0];
type NativeStage = CompanionProactiveStage;
type EmptyStage = PiCompanionEmptyStage;

type Common = {
  runtimeInstanceId: string;
  canonicalSourcePath: string | null;
  validate(): Promise<void>;
  tryAcquire(): Promise<boolean>;
  close(): Promise<void>;
};
type NativeSource = Common & {
  canonicalSourcePath: string;
  stage(prompt: string, signal: AbortSignal, hostTurnContext?: TurnContext, beforeDispatch?: () => Promise<void>): Promise<NativeStage>;
  observe(): Promise<CompanionProactiveNativeState>;
  switch(input: SwitchInput): Promise<void>;
  restore(input: RestoreInput): Promise<void>;
  confirm(input: ConfirmInput): Promise<void>;
};
export type PiCompanionSource =
  | (NativeSource & { kind: 'live'; session: Session })
  | (NativeSource & { kind: 'offline'; snapshotPath: string; sourceVersion: string })
  | (Common & { kind: 'empty'; canonicalSourcePath: null; stage(prompt: string, signal: AbortSignal, hostTurnContext?: TurnContext, beforeDispatch?: () => Promise<void>): Promise<EmptyStage> });

export async function openPiCompanionSource(options: {
  maker: Maker; sessionId: string; ownerRoot: string; sourcePath: string | null;
  assertCurrent(): void; signal: AbortSignal;
}): Promise<PiCompanionSource | null> {
  const { maker, sessionId, ownerRoot, sourcePath, assertCurrent, signal } = options;
  const check = () => { signal.throwIfAborted(); assertCurrent(); };
  check();
  const privateRoot = resolvePiCompanionPrivateRoot(ownerRoot, true)!;
  check();
  const runtimeInstanceId = randomUUID();
  const session = maker.getSession(sessionId);
  let release: (() => void) | undefined;
  let closed = false;
  const closeLease = () => { release?.(); release = undefined; };
  if (session) {
    if (!sourcePath) throw new Error('Pi companion live source is unavailable');
    const current = () => {
      assertCurrent();
      if (closed || maker.getSession(sessionId) !== session) throw new Error('Pi companion live session changed');
    };
    const ready = () => { signal.throwIfAborted(); current(); };
    const validate = async () => { ready(); };
    return {
      kind: 'live', session, canonicalSourcePath: sourcePath, runtimeInstanceId, validate,
      async stage(prompt, stageSignal, hostTurnContext, beforeDispatch) {
        ready();
        const result = await session.stageCompanionProactive({ prompt, tempRoot: privateRoot, signal: AbortSignal.any([signal, stageSignal]), ...(hostTurnContext ? { hostTurnContext } : {}), ...(beforeDispatch ? { beforeDispatch } : {}) });
        try {
          ready();
          stageSignal.throwIfAborted();
          if (result.sourcePath !== sourcePath) throw new Error('Pi companion source changed');
          return result;
        } catch (error) { await result.discard(); throw error; }
      },
      async tryAcquire() {
        ready();
        if (release) return true;
        const lease = session.tryAcquireCompanionTurnLease();
        if (!lease) return false;
        release = lease;
        return true;
      },
      async observe() { current(); const result = await session.observeCompanionNative(); current(); return result; },
      async switch(input) { ready(); await session.switchCompanionNative(input); current(); },
      async restore(input) { current(); await session.restoreCompanionNative(input); current(); },
      async confirm(input) { current(); await session.confirmCompanionNative(input); current(); },
      async close() { closed = true; closeLease(); },
    };
  }
  const coldOptions = await prepareColdPiCompanionOptions(sessionId, check);
  check();
  if (!coldOptions) return null;
  if ((coldOptions.resumeSessionId ?? null) !== sourcePath) throw new Error('Pi companion source binding changed');
  const current = () => { assertCurrent(); if (closed) throw new Error('Pi companion source is closed'); };
  const ready = () => { signal.throwIfAborted(); current(); };
  if (!sourcePath) {
    return {
      kind: 'empty', canonicalSourcePath: null, runtimeInstanceId,
      async validate() { ready(); },
      async stage(prompt, stageSignal, hostTurnContext, beforeDispatch) {
        ready();
        const result = await maker.stageEmptyPiCompanion({ ...coldOptions, sessionId }, {
          prompt, tempRoot: privateRoot, signal: AbortSignal.any([signal, stageSignal]), ...(hostTurnContext ? { hostTurnContext } : {}), ...(beforeDispatch ? { beforeDispatch } : {}),
        });
        try { ready(); stageSignal.throwIfAborted(); return result; }
        catch (error) { await result.discard(); throw error; }
      },
      async tryAcquire() {
        ready();
        if (release) return true;
        const lease = maker.tryAcquireColdPiCommit(sessionId);
        if (!lease) return false;
        release = () => lease.release();
        return true;
      },
      async close() { closed = true; closeLease(); },
    };
  }
  const snapshot = await createPiCompanionSnapshot({ ownerRoot: privateRoot, sourcePath, assertCurrent, signal });
  let handle: AgentSessionHandle | undefined;
  try {
    check();
    await snapshot.assertUnchanged(); check();
    handle = await maker.openPiCompanionOfflineSource({
      ...coldOptions, sessionId, resumeSessionId: snapshot.path,
      [PI_COMPANION_OFFLINE_SOURCE]: { sourcePath, tempRoot: privateRoot },
      onPiCompanionWriterSpawned: pid => snapshot.bindWriter(pid),
    }, signal);
    check();
    await snapshot.assertUnchanged(); check();
  } catch (error) {
    if (handle) {
      try { await handle.close({ reason: 'navigation' }); }
      catch (closeError) {
        const stopped = Promise.withResolvers<void>();
        throw new AgentStartupCleanupPendingError('Pi companion source cleanup remains unconfirmed', {
          cause: closeError, whenStopped: stopped.promise,
          retryCleanup: async () => { await handle!.close({ reason: 'navigation' }); stopped.resolve(); await snapshot.dispose(); },
        });
      }
    } else if (error instanceof AgentStartupCleanupPendingError) {
      void error.whenStopped.then(() => snapshot.dispose()).catch(() => {});
      throw error;
    }
    await snapshot.dispose();
    throw error;
  }
  const native = handle;
  const validate = async () => { ready(); await snapshot.assertUnchanged(); ready(); };
  const toNative = (path: string) => path === sourcePath ? snapshot.path : path;
  return {
    kind: 'offline', canonicalSourcePath: sourcePath, snapshotPath: snapshot.path,
    sourceVersion: snapshot.sourceVersion, runtimeInstanceId, validate,
    async stage(prompt, stageSignal, hostTurnContext, beforeDispatch) {
      await validate();
      if (!native.stageCompanionProactive) throw new Error('Pi companion native operations unavailable');
      const result = await native.stageCompanionProactive({ prompt, tempRoot: privateRoot, signal: AbortSignal.any([signal, stageSignal]), ...(hostTurnContext ? { hostTurnContext } : {}), ...(beforeDispatch ? { beforeDispatch } : {}) });
      try {
        await validate(); stageSignal.throwIfAborted();
        if (result.sourcePath !== sourcePath) throw new Error('Pi companion source changed');
        return result;
      } catch (error) { await result.discard(); throw error; }
    },
    async tryAcquire() {
      ready();
      if (release) { await validate(); return true; }
      const lease = maker.tryAcquireColdPiCommit(sessionId);
      if (!lease) return false;
      release = () => lease.release();
      await validate();
      return true;
    },
    async observe() {
      current();
      if (!native.observeCompanionNative) throw new Error('Pi companion native operations unavailable');
      const result = await native.observeCompanionNative(); current();
      return { ...result, path: result.path === snapshot.path ? sourcePath : result.path };
    },
    async switch(input) {
      ready();
      if (!native.switchCompanionNative) throw new Error('Pi companion native operations unavailable');
      await native.switchCompanionNative({ ...input, expectedPath: toNative(input.expectedPath), targetPath: toNative(input.targetPath) }); current();
    },
    async restore(input) {
      current();
      if (!native.restoreCompanionNative) throw new Error('Pi companion native operations unavailable');
      await native.restoreCompanionNative({ ...input, expectedPath: toNative(input.expectedPath), targetPath: toNative(input.targetPath) }); current();
    },
    async confirm(input) {
      current();
      if (!native.confirmCompanionNative) throw new Error('Pi companion native operations unavailable');
      await native.confirmCompanionNative({ ...input, targetPath: toNative(input.targetPath) }); current();
    },
    async close() {
      if (closed) return;
      await native.close({ reason: 'navigation' });
      await snapshot.dispose();
      closed = true;
      closeLease();
    },
  };
}
