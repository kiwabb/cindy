import { COMPANION_MEDIA_CLIENT_PREFIX, type CompanionMediaReceipt } from '../../shared/companionMediaReceipt.js';
import { createCompanionMedia, isCurrentCompanionMediaLife, type CompanionContext, type CompanionLifeSlot } from './index.js';
import type { ScenePublicationWindow } from '../companion-life-context/publicationWindow.js';

type Media = ReturnType<typeof createCompanionMedia>;
type Job = NonNullable<Awaited<ReturnType<Media['prepare']>>>;
type Request = Parameters<Media['prepare']>[0];
export type NativeAssetPurpose = 'reference' | 'reply' | 'generated' | 'committed' | 'album';
export type NativeMediaAsset = { id: string; mime: string; url: string };

export interface NativeTarget extends CompanionContext {
  clearBoundary: number | null;
  rewindGeneration: number;
  agentKind: 'cc' | 'codex' | 'pi' | 'acp' | null;
}

export interface NativeMediaBody {
  clientId: string;
  role: 'assistant';
  content: string;
  createdAt: number;
  agentMeta: { companionMedia: CompanionMediaReceipt };
}

export interface NativeMediaRow extends NativeMediaBody {
  id: string;
}

export interface NativeAlbumPage {
  limit: number;
  visibleSince?: number;
  messageId?: string;
  before?: { createdAt: number; messageId: string };
}

interface NativePorts {
  isCurrent(): boolean;
  now(): Date;
  readTarget(): Promise<NativeTarget | undefined>;
  readLifeSchedule(soul: string, at: Date): Promise<CompanionLifeSlot | undefined>;
  readAsset(target: NativeTarget, id: string, purpose: NativeAssetPurpose, jobId?: string, messageId?: string): Promise<NativeMediaAsset | undefined>;
  lock<T>(action: () => Promise<T>, generatedHash?: string): Promise<T>;
  readRow(clientId: string): Promise<NativeMediaRow | undefined>;
  listRows(page: NativeAlbumPage): Promise<{ rows: NativeMediaRow[]; before?: { createdAt: number; messageId: string } }>;
  write(body: NativeMediaBody, check: () => Promise<void>, target: NativeTarget, signal?: AbortSignal,
    newAssetId?: string, sceneWindow?: ScenePublicationWindow): Promise<NativeMediaRow>;
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;

function photoLink(url: string): string {
  return `![照片](${url})`;
}

function captionAsText(value: string): string {
  return value.trim().replace(/[\\!\[\]()<>`]/g, '\\$&');
}

function matchesTarget(left: NativeTarget, right: NativeTarget): boolean {
  return left.ownerId === right.ownerId && left.botId === right.botId && left.sessionId === right.sessionId &&
    left.generation === right.generation && left.soul.trim() === right.soul.trim() &&
    left.clearBoundary === right.clearBoundary && left.rewindGeneration === right.rewindGeneration &&
    left.agentKind === right.agentKind;
}

function matchesReceipt(row: NativeMediaRow, kind: Request['kind'], asset: NativeMediaAsset): boolean {
  const receipt = row.agentMeta?.companionMedia;
  return row.role === 'assistant' && receipt?.version === 1 && receipt.kind === kind &&
    receipt.assetId === asset.id && row.content.endsWith(photoLink(asset.url));
}

export function createNativeCompanionMedia(ports: NativePorts) {
  async function currentTarget(signal?: AbortSignal) {
    if (!ports.isCurrent() || signal?.aborted) return;
    const target = await ports.readTarget();
    if (ports.isCurrent() && !signal?.aborted) return target;
  }

  function contract(target: NativeTarget, reference?: NativeMediaAsset, reply?: { asset: NativeMediaAsset; jobId: string }, row?: NativeMediaRow) {
    return createCompanionMedia({
      getContext: () => ports.isCurrent() ? target : undefined,
      now: ports.now,
      readLifeSchedule: ports.readLifeSchedule,
      getAsset: (_scope, id) => {
        if (reply?.asset.id === id) {
          return { ...target, id, mime: reply.asset.mime, purpose: 'reply', producerJobId: reply.jobId };
        }
        if (reference?.id === id) return { ...target, id, mime: reference.mime, purpose: 'reference' };
      },
      getCommittedMedia: (_scope, messageId, jobId) => {
        if (!row || row.id !== messageId || row.clientId !== COMPANION_MEDIA_CLIENT_PREFIX + jobId) return;
        const receipt = row.agentMeta.companionMedia;
        return {
          ...target, jobId, messageId, kind: receipt.kind, role: row.role,
          attachmentAssetIds: [receipt.assetId], committedAt: row.createdAt,
        };
      },
    });
  }

  async function verifiedPhoto(target: NativeTarget, jobId: string, row: NativeMediaRow | undefined) {
    const receipt = row?.agentMeta.companionMedia;
    if (!row || !receipt || (receipt.kind !== 'selfie' && receipt.kind !== 'candid') || !ID.test(receipt.assetId)) return;
    const asset = await ports.readAsset(target, receipt.assetId, receipt.storage === 'message' ? 'committed' : 'album', jobId, row.id);
    if (asset && matchesReceipt(row, receipt.kind, asset)) return { row, asset };
  }

  return {
    async readLifeState(signal?: AbortSignal) {
      const target = await currentTarget(signal);
      if (!target) return;
      const life = await contract(target).readLifeState(signal);
      const latest = await currentTarget(signal);
      if (life && latest && matchesTarget(target, latest) && isCurrentCompanionMediaLife(life, latest.soul, ports.now())) return life;
    },

    async prepare(request: Request, signal?: AbortSignal) {
      // Voice has to attach to the existing final answer, not create another assistant bubble.
      if (request.kind === 'voice') return;
      const target = await currentTarget(signal);
      if (!target) return;
      const reference = request.referenceAssetId && ID.test(request.referenceAssetId)
        ? await ports.readAsset(target, request.referenceAssetId, 'reference', request.id) : undefined;
      const job = await contract(target, reference).prepare(request, signal);
      const latest = await currentTarget(signal);
      if (job && latest && matchesTarget(target, latest) && isCurrentCompanionMediaLife(job.life, latest.soul, ports.now())) {
        return { target, job };
      }
    },

    async publish(
      prepared: { target: NativeTarget; job: Job }, assetId: string, caption: string,
      signal?: AbortSignal, generated = false,
    ) {
      return ports.lock(async () => {
        const { target, job } = prepared;
        if (job.kind === 'voice') throw new Error('COMPANION_MEDIA_VOICE_APPEND_UNAVAILABLE');
        const clientId = COMPANION_MEDIA_CLIENT_PREFIX + job.id;
        async function authorize() {
          const active = await currentTarget(signal);
          if (!active || !matchesTarget(active, target) || !ID.test(assetId)) throw new Error('COMPANION_MEDIA_STALE');
          const asset = await ports.readAsset(active, assetId, generated ? 'generated' : 'reply', job.id);
          if (!asset) throw new Error('COMPANION_MEDIA_ASSET_UNAVAILABLE');
          return { active, asset };
        }
        const { active, asset } = await authorize();

        async function verify(row: NativeMediaRow) {
          if (row.clientId !== clientId || !matchesReceipt(row, job.kind, asset)) {
            throw new Error('COMPANION_MEDIA_RECEIPT_MISMATCH');
          }
          if (generated && (row.agentMeta.companionMedia.storage !== 'message' ||
            !await ports.readAsset(active, assetId, 'committed', job.id, row.id))) {
            throw new Error('COMPANION_MEDIA_RECEIPT_MISMATCH');
          }
          return row;
        }

        // Recover an already committed publication via the native unique key, including after restart.
        const existing = await ports.readRow(clientId);
        if (existing) {
          await authorize();
          const latest = await currentTarget(signal);
          if (!latest || !matchesTarget(target, latest)) throw new Error('COMPANION_MEDIA_STALE');
          return verify(existing);
        }
        async function check() {
          const fresh = await authorize();
          const reference = job.referenceAssetId
            ? await ports.readAsset(fresh.active, job.referenceAssetId, 'reference', job.id) : undefined;
          const permitted = await contract(fresh.active, reference, { asset: fresh.asset, jobId: job.id })
            .authorizeCommit(job, assetId, signal);
          const latest = await currentTarget(signal);
          if (!permitted || !latest || !matchesTarget(target, latest) || fresh.asset.url !== asset.url ||
              !isCurrentCompanionMediaLife(job.life, latest.soul, ports.now())) {
            throw new Error('COMPANION_MEDIA_STALE');
          }
        }

        await check();
        const scene = job.life.scene;
        let sceneWindow: ScenePublicationWindow | undefined;
        if (scene) {
          const { weather, publicItems } = scene.context;
          const records = weather ? [weather, ...publicItems] : publicItems;
          sceneWindow = { ...scene.slot, validUntil: Math.min(...records.map(record =>
            Math.min(record.endsAt, record.source.validUntil))) };
        }
        // The native writer stages the row and calls check before and after committing it.
        const row = await ports.write({
          clientId,
          role: 'assistant',
          content: [captionAsText(caption), photoLink(asset.url)].filter(Boolean).join('\n\n'),
          createdAt: Math.max(ports.now().getTime(), (active.clearBoundary ?? -1) + 1),
          agentMeta: { companionMedia: { version: 1, kind: job.kind, assetId,
            ...(generated ? { storage: 'message' as const } : {}) } },
        }, check, active, signal, generated ? assetId : undefined, sceneWindow);
        return verify(row);
      }, generated ? assetId : undefined);
    },

    /** Recover a durable job without replaying publication or reusing the generation grant. */
    async findPublishedPhoto(jobId: string) {
      const target = await currentTarget();
      if (!target || !ID.test(jobId)) return;
      const saved = await verifiedPhoto(target, jobId, await ports.readRow(COMPANION_MEDIA_CLIENT_PREFIX + jobId));
      const latest = await currentTarget();
      if (saved && latest && matchesTarget(target, latest)) return saved.row;
    },

    /** Reopen only the photo attached to the selected, visible history row. */
    async reopenAlbumPhoto(messageId: string, signal?: AbortSignal) {
      if (!ID.test(messageId)) return;
      const target = await currentTarget(signal);
      if (!target) return;

      const page = { limit: 1, messageId };
      const { rows: [row] } = await ports.listRows(page);
      if (row?.id !== messageId || !row.clientId.startsWith(COMPANION_MEDIA_CLIENT_PREFIX)) return;
      const jobId = row.clientId.slice(COMPANION_MEDIA_CLIENT_PREFIX.length);
      if (!ID.test(jobId)) return;
      const saved = await verifiedPhoto(target, jobId, row);
      if (!saved) return;

      const { rows: [stillVisible] } = await ports.listRows(page);
      const latest = await currentTarget(signal);
      if (!latest || !matchesTarget(target, latest) || stillVisible?.id !== messageId ||
          stillVisible.clientId !== row.clientId ||
          !matchesReceipt(stillVisible, row.agentMeta.companionMedia.kind, saved.asset)) return;
      return photoLink(saved.asset.url);
    },

    async readAlbum(page: NativeAlbumPage, signal?: AbortSignal) {
      const target = await currentTarget(signal);
      if (!target || !Number.isSafeInteger(page.limit) || page.limit < 1 || page.limit > 30 ||
          (page.visibleSince !== undefined && !Number.isSafeInteger(page.visibleSince)) ||
          (page.before && (!Number.isSafeInteger(page.before.createdAt) || !ID.test(page.before.messageId)))) return [];
      const photos: Array<{ jobId: string; messageId: string; assetId: string; kind: 'selfie' | 'candid'; mime: string; committedAt: number; caption: string | undefined }> = [];
      let before = page.before;
      // Bound database and asset work even when every recent receipt is unusable.
      for (let scanned = 0; scanned < 300 && photos.length < page.limit; scanned += 30) {
        const batch = await ports.listRows({ ...page, limit: 30, before });
        const items = await Promise.all(batch.rows.map(async row => {
          const jobId = row.clientId.slice(COMPANION_MEDIA_CLIENT_PREFIX.length);
          if (!row.clientId.startsWith(COMPANION_MEDIA_CLIENT_PREFIX) || !ID.test(jobId)) return [];
          const saved = await verifiedPhoto(target, jobId, row);
          if (!saved) return [];
          const { asset } = saved;
          return contract(target, undefined, { asset, jobId }, row).projectAlbum(
            [{ jobId, messageId: row.id, assetId: asset.id }],
            page.visibleSince === undefined ? undefined : { visibleSince: page.visibleSince },
          ).map(photo => {
            const caption = row.content.slice(0, -photoLink(asset.url).length)
              .replace(/\s+/g, ' ').trim();
            return { ...photo, caption: Array.from(caption).slice(0, 240).join('') || undefined };
          });
        }));
        const latest = await currentTarget(signal);
        if (!latest || !matchesTarget(target, latest)) return [];
        photos.push(...items.flat());
        if (!batch.before || page.messageId !== undefined) break;
        before = batch.before;
      }
      return photos.slice(0, page.limit);
    },
  };
}
