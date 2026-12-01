import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { errorPayload, okPayload } from './_payload.js';

// Work metadata only. No recordings, lyrics, playback claims, or external links.
const WORKS = {
  calm:[{title:'Gymnopédie No. 1',artist:'Erik Satie'},{title:'Clair de lune',artist:'Claude Debussy'}],
  reflective:[{title:'Piano Sonata No. 14 (Moonlight)',artist:'Ludwig van Beethoven'},{title:'Nocturne Op. 9 No. 2',artist:'Frédéric Chopin'}],
  bright:[{title:'Eine kleine Nachtmusik',artist:'Wolfgang Amadeus Mozart'},{title:'The Four Seasons: Spring',artist:'Antonio Vivaldi'}],
} as const;

/** An explicitly fictional scene suggestion; does not inspect or operate a player. */
export function registerSceneMusicTool(registry:XdtHelperToolRegistry):void {
  registry.register({
    name:'scene_music',category:'cindy',
    description:'为指定心情提供一首离线场景音乐建议；不读取播放器、不声称实际播放、不自动发送。',
    inputShape:{mood:z.enum(['calm','reflective','bright']).optional(),date:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()},
    handler:async ({mood='calm',date})=>{
      const now=new Date();
      const key=date ?? `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
      const parsed=new Date(`${key}T00:00:00Z`);
      if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0,10)!==key) return errorPayload('INVALID_DATE','日期无效，请使用 YYYY-MM-DD。');
      const hash=createHash('sha256').update(`${key}\0${mood}`).digest();
      const work=WORKS[mood][hash[0]! % WORKS[mood].length]!;
      return okPayload({kind:'scene_suggestion',playback:'not_checked',mood,date:key,title:work.title,artist:work.artist});
    },
  });
}
