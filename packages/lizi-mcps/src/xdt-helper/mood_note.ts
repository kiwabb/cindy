import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { errorPayload, okPayload } from './_payload.js';

// Original creative snippets, not attributed quotations or observations about the user.
const NOTES = {
  zh: {
    missing: ['有些牵挂，隔着距离也有回声。', '想念可以慢一点说，让它在心里坐一会儿。'],
    sad: ['难过的时候，不必急着替它找到结尾。', '今天的心事，可以先轻轻放在这里。'],
    reflective: ['夜色安静下来，思绪也有了自己的位置。', '有些答案要等一会儿，才听得清。'],
  },
  en: {
    missing: ['Distance leaves room for a thought to linger.', 'A quiet thought can travel a long way.'],
    sad: ['A difficult day does not need a tidy ending.', 'Let this moment rest without an answer.'],
    reflective: ['Quiet gives a thought somewhere to settle.', 'Some answers take their time to become clear.'],
  },
} as const;

/** On-demand creative text only: no inference, persistence, network or sending. */
export function registerMoodNoteTool(registry: XdtHelperToolRegistry): void {
  registry.register({
    name:'mood_note', category:'cindy',
    description:'按明确指定的心情提供一条原创心情短句供参考；不推断真实情绪，不自动发送。轻松心情返回跳过。',
    inputShape:{
      mood:z.enum(['missing','sad','reflective','light']),
      language:z.enum(['zh','en']).optional(),
      date:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    },
    handler:async ({mood,language='zh',date}) => {
      const now = new Date();
      const key = date ?? `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
      const parsed = new Date(`${key}T00:00:00Z`);
      if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0,10) !== key) return errorPayload('INVALID_DATE','日期无效，请使用 YYYY-MM-DD。');
      if (mood === 'light') return okPayload({kind:'skip',mood,language,date:key});
      const pool = NOTES[language][mood];
      const index = createHash('sha256').update(`${key}\0${mood}\0${language}`).digest()[0]! % pool.length;
      return okPayload({kind:'creative_suggestion',mood,language,date:key,text:pool[index]});
    },
  });
}
