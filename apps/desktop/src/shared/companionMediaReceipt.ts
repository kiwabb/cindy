export const COMPANION_MEDIA_CLIENT_PREFIX = 'host-companion-media-';

/** Native assistant message metadata; the asset is verified against the media ledger on readback. */
export interface CompanionMediaReceipt {
  version: 1;
  kind: 'selfie' | 'candid' | 'voice';
  assetId: string;
  storage?: 'message';
}
