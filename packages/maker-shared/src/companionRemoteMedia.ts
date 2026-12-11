export type CompanionRemoteMediaKind = 'voice' | 'photo';

export interface CompanionRemoteMediaLocator {
  sessionId: string;
  clientId: string;
  kind: CompanionRemoteMediaKind;
  revision: string;
}

const ROOT = 'cindy-media://companion-remote/v1/';
const REVISION = /^[0-9a-f]{64}$/;

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && value !== '.' && value !== '..';
}

/** A locator is never an authorization grant. The Host rechecks its row on every fetch. */
export function companionRemoteMediaUrl(input: CompanionRemoteMediaLocator): string | null {
  if (!validId(input.sessionId) || !validId(input.clientId) ||
      (input.kind !== 'voice' && input.kind !== 'photo') || !REVISION.test(input.revision)) return null;
  return `${ROOT}${encodeURIComponent(input.sessionId)}/${encodeURIComponent(input.clientId)}/${input.kind}/${input.revision}`;
}

export function parseCompanionRemoteMediaUrl(raw: unknown): CompanionRemoteMediaLocator | null {
  if (typeof raw !== 'string' || !raw.startsWith(ROOT)) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'cindy-media:' || url.hostname !== 'companion-remote' ||
        url.username || url.password || url.port || url.search || url.hash) return null;
    const segments = url.pathname.split('/');
    if (segments.length !== 6 || segments[1] !== 'v1') return null;
    const result: CompanionRemoteMediaLocator = {
      sessionId: decodeURIComponent(segments[2]!),
      clientId: decodeURIComponent(segments[3]!),
      kind: segments[4] as CompanionRemoteMediaKind,
      revision: segments[5]!,
    };
    return companionRemoteMediaUrl(result) === raw ? result : null;
  } catch {
    return null;
  }
}
