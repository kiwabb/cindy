import { readCompanionProfilePet } from './profilePet.js';
import { createHash } from 'node:crypto';
import { isCurrentCompanionScene, type CompanionSceneForGeneration } from '../companion-life-context/scheduleAdapter.js';

interface CompanionScope {
  readonly ownerId: string;
  readonly botId: string;
  readonly sessionId: string;
}

export interface CompanionContext extends CompanionScope {
  /** Changes when the active account, canonical session or effective profile changes. */
  readonly generation: number;
  readonly soul: string;
}

/** Output contract of the verified schedule reader. */
export interface CompanionLifeSlot {
  readonly date: string;
  readonly timezone: string;
  readonly start: string;
  readonly end: string;
  readonly activity: string;
  readonly outfit?: string;
  readonly location?: string;
  readonly scene?: CompanionSceneForGeneration;
}

export interface CompanionLifeState {
  readonly kind: 'fictional';
  readonly pet?: string;
  readonly plan?: Omit<CompanionLifeSlot, 'scene'> & { readonly source: 'verified-life-plan' };
  readonly scene?: CompanionSceneForGeneration;
}

type MediaKind = 'selfie' | 'candid' | 'voice';

interface MediaRequest {
  /** Host-issued job ID. */
  readonly id: string;
  readonly kind: MediaKind;
  readonly useLifeState: boolean;
  readonly referenceAssetId?: string;
}

interface PreparedMediaJob extends MediaRequest {
  readonly life: CompanionLifeState;
  readonly contextKey: string;
}

export interface CompanionMediaAsset extends CompanionScope {
  readonly id: string;
  readonly purpose: 'reference' | 'reply';
  readonly mime: string;
  readonly producerJobId?: string;
}

interface MediaClaim {
  readonly jobId: string;
  readonly messageId: string;
  readonly assetId: string;
}

export interface CommittedCompanionMedia extends CompanionScope {
  readonly jobId: string;
  readonly messageId: string;
  readonly kind: MediaKind;
  readonly role: 'assistant' | 'user';
  readonly attachmentAssetIds: readonly string[];
  readonly committedAt: number;
}

interface AlbumPhoto extends MediaClaim {
  readonly kind: 'selfie' | 'candid';
  readonly mime: string;
  readonly committedAt: number;
}

interface CompanionMediaHost {
  getContext(): CompanionContext | undefined;
  now(): Date;
  /** Bind the native reader to the managed bot home, current owner and exactly this instant. */
  readLifeSchedule(soul: string, at: Date): Promise<CompanionLifeSlot | undefined>;
  /** Resolve immutable IDs through the authorized native asset store. No path fallback. */
  getAsset(scope: CompanionScope, id: string): CompanionMediaAsset | undefined;
  /** Query the durable assistant message and its media receipt using the same owner scope. */
  getCommittedMedia(scope: CompanionScope, messageId: string, jobId: string): CommittedCompanionMedia | undefined;
}

const OPAQUE_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
const AUDIO_MIME = new Set(['audio/mpeg', 'audio/ogg', 'audio/mp4', 'audio/wav']);

function matchesScope(scope: CompanionScope, row: CompanionScope): boolean {
  return row.ownerId === scope.ownerId && row.botId === scope.botId && row.sessionId === scope.sessionId;
}

function soulHash(soul: string): string {
  return createHash('sha256').update(soul.trim(), 'utf8').digest('hex');
}

function scopeKey(context: CompanionContext): string {
  return JSON.stringify([context.ownerId, context.botId, context.sessionId, context.generation, soulHash(context.soul)]);
}

export function isCurrentCompanionMediaLife(life: CompanionLifeState, soul: string, now: Date): boolean {
  return life.plan ? remainsInSlot(life.plan, now) && (!life.scene || isCurrentCompanionScene(life.scene, {
    soulSha256: soulHash(soul), slot: life.plan, at: now.getTime(),
  })) : !life.scene;
}

export function remainsInSlot(slot: CompanionLifeSlot, now: Date): boolean {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: slot.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map(({ type, value }) => [type, value]));
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const time = `${parts.hour}:${parts.minute}`;
  return slot.date === date && slot.start <= time && time < slot.end;
}

/** Desktop-host contracts only. Providers, publishing and retention storage are wired separately. */
export function createCompanionMedia(host: CompanionMediaHost) {
  async function capture(useLifeState: boolean, signal?: AbortSignal) {
    const context = host.getContext();
    if (!context?.soul.trim() || signal?.aborted) return;
    const key = scopeKey(context);
    const scope = { ownerId: context.ownerId, botId: context.botId, sessionId: context.sessionId };
    let slot: CompanionLifeSlot | undefined;
    if (useLifeState) {
      try {
        slot = await host.readLifeSchedule(context.soul, host.now());
      } catch {
        // An unavailable optional plan must not be treated as an actual activity.
      }
    }
    const latest = host.getContext();
    if (signal?.aborted || !latest || scopeKey(latest) !== key) return;
    const plan = slot && {
      date: slot.date, timezone: slot.timezone, start: slot.start, end: slot.end, activity: slot.activity,
      ...(slot.outfit !== undefined && { outfit: slot.outfit }),
      ...(slot.location !== undefined && { location: slot.location }),
      source: 'verified-life-plan' as const,
    };
    const scene = slot?.scene;
    const pet = readCompanionProfilePet(context.soul);
    const life: CompanionLifeState = Object.freeze({
      kind: 'fictional', plan: plan && Object.freeze(plan), ...(scene && { scene }), ...(pet && { pet }),
    });
    if (!isCurrentCompanionMediaLife(life, context.soul, host.now())) return;
    return { scope, life, profileKey: key, key: JSON.stringify(scene ? [key, plan, scene.sceneId] : [key, plan]) };
  }

  function findAsset(scope: CompanionScope, id: string, purpose: CompanionMediaAsset['purpose']) {
    if (!OPAQUE_ID.test(id)) return;
    const asset = host.getAsset(scope, id);
    return asset?.id === id && asset.purpose === purpose && matchesScope(scope, asset) ? asset : undefined;
  }

  function hasReference(scope: CompanionScope, request: MediaRequest): boolean {
    if (request.kind !== 'selfie') return request.referenceAssetId === undefined;
    if (!request.referenceAssetId) return false;
    const asset = findAsset(scope, request.referenceAssetId, 'reference');
    return !!asset && IMAGE_MIME.has(asset.mime);
  }

  function findReply(scope: CompanionScope, jobId: string, kind: MediaKind, assetId: string) {
    const asset = findAsset(scope, assetId, 'reply');
    const supported = kind === 'voice' ? AUDIO_MIME : IMAGE_MIME;
    return asset?.producerJobId === jobId && supported.has(asset.mime) ? asset : undefined;
  }

  return {
    async readLifeState(signal?: AbortSignal): Promise<CompanionLifeState | undefined> {
      return (await capture(true, signal))?.life;
    },

    async prepare(request: MediaRequest, signal?: AbortSignal): Promise<PreparedMediaJob | undefined> {
      const { id, kind, useLifeState, referenceAssetId } = request;
      const input = { id, kind, useLifeState, referenceAssetId };
      if (!OPAQUE_ID.test(id)) return;
      const current = await capture(useLifeState, signal);
      if (!current || signal?.aborted || (useLifeState && !current.life.plan) ||
          !hasReference(current.scope, input)) return;
      return Object.freeze({ ...input, life: current.life, contextKey: current.key });
    },

    /** Admission only. The native writer rechecks this at its publication boundary. */
    async authorizeCommit(job: PreparedMediaJob, outputAssetId: string, signal?: AbortSignal) {
      const current = await capture(job.useLifeState, signal);
      if (!current || job.contextKey !== current.key || job.life.scene !== current.life.scene || !hasReference(current.scope, job)) return;
      const asset = findReply(current.scope, job.id, job.kind, outputAssetId);
      const latest = host.getContext();
      if (!asset || !latest || scopeKey(latest) !== current.profileKey ||
          !isCurrentCompanionMediaLife(current.life, latest.soul, host.now()) || signal?.aborted) return;
      return asset;
    },

    /** Project one host-supplied page. Hiding entries never changes chat or releases asset references. */
    projectAlbum(claims: Iterable<MediaClaim>, options?: { visibleSince: number }): AlbumPhoto[] {
      const context = host.getContext();
      if (!context) return [];
      const { ownerId, botId, sessionId } = context;
      const scope = { ownerId, botId, sessionId };
      const photos = new Map<string, AlbumPhoto>();
      const candidates = new Set<string>();
      for (const { jobId, messageId, assetId } of claims) {
        if (!OPAQUE_ID.test(jobId) || !OPAQUE_ID.test(messageId) || !OPAQUE_ID.test(assetId)) continue;
        const candidate = JSON.stringify([jobId, messageId, assetId]);
        if (candidates.has(candidate)) continue;
        candidates.add(candidate);
        const row = host.getCommittedMedia(scope, messageId, jobId);
        if (!row || !matchesScope(scope, row) || row.role !== 'assistant' || row.messageId !== messageId ||
            row.jobId !== jobId || (row.kind !== 'selfie' && row.kind !== 'candid') ||
            !row.attachmentAssetIds.includes(assetId) || !Number.isFinite(row.committedAt) ||
            (options && row.committedAt < options.visibleSince)) continue;
        const asset = findReply(scope, jobId, row.kind, assetId);
        if (!asset) continue;
        photos.set(JSON.stringify([messageId, assetId]), {
          jobId, messageId, assetId, kind: row.kind, mime: asset.mime, committedAt: row.committedAt,
        });
      }
      return [...photos.values()].sort((left, right) => right.committedAt - left.committedAt);
    },
  };
}
