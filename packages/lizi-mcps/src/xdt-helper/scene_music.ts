import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { errorPayload, okPayload } from './_payload.js';

// Work metadata only. No recordings, lyrics, playback claims, or external links.
const WORKS = {
  calm: [
    { title: 'Gymnopédie No. 1', artist: 'Erik Satie' },
    { title: 'Clair de lune', artist: 'Claude Debussy' },
  ],
  reflective: [
    { title: 'Piano Sonata No. 14 (Moonlight)', artist: 'Ludwig van Beethoven' },
    { title: 'Nocturne Op. 9 No. 2', artist: 'Frédéric Chopin' },
  ],
  bright: [
    { title: 'Eine kleine Nachtmusik', artist: 'Wolfgang Amadeus Mozart' },
    { title: 'The Four Seasons: Spring', artist: 'Antonio Vivaldi' },
  ],
} as const;

function listeningSlot(hour: number) {
  if (hour >= 5 && hour < 11) return 'morning';
  if (hour >= 11 && hour < 17) return 'afternoon';
  if (hour >= 17 && hour < 22) return 'evening';
  return 'night';
}

const MOOD_BY_SLOT = {
  morning: 'bright',
  afternoon: 'calm',
  evening: 'reflective',
  night: 'calm',
} as const;

/** A fictional scene suggestion. Actual listening is outside the tool's scope. */
export function registerSceneMusicTool(registry: XdtHelperToolRegistry): void {
  registry.register({
    name: 'scene_music',
    category: 'cindy',
    description: '按此刻的时段推荐一首离线场景音乐。同一小时及心情下推荐保持一致。默认用本机日期和小时，指定 date 但不指定 hour 时按该日中午选曲；可用 mood 指定心情。结果是建议，不能当作已播放。',
    inputShape: {
      mood: z.enum(['calm', 'reflective', 'bright']).optional(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      hour: z.number().int().min(0).max(23).optional(),
    },
    handler: async ({ mood, date, hour }) => {
      const now = new Date();
      const month = String(now.getMonth() + 1).padStart(2, '0');
      const day = String(now.getDate()).padStart(2, '0');
      const key = date ?? `${now.getFullYear()}-${month}-${day}`;
      const parsed = new Date(`${key}T00:00:00Z`);
      if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== key)
        return errorPayload('INVALID_DATE', '日期无效，请使用 YYYY-MM-DD。');

      const listeningHour = hour ?? (date === undefined ? now.getHours() : 12);
      const slot = listeningSlot(listeningHour);
      const selectedMood = mood ?? MOOD_BY_SLOT[slot];
      const pool = WORKS[selectedMood];
      const hash = createHash('sha256').update(`${key}\0${listeningHour}\0${selectedMood}`).digest();
      const work = pool[hash.readUInt32BE(0) % pool.length]!;
      return okPayload({
        kind: 'scene_suggestion', playback: 'not_checked', mood: selectedMood, date: key,
        hour: listeningHour, slot, title: work.title, artist: work.artist,
      });
    },
  });
}
