import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { errorPayload, okPayload } from './_payload.js';

// Original playful prompts, not a real almanac, astrological calculation or prediction.
const PROMPTS = {
  cn: ['给今天留一点从容。', '为自己找一个小小的快乐。', '把好奇心留给一件新鲜事。'],
  en: ['Leave a little room for curiosity today.', 'Make space for a small, pleasant surprise.', 'Take a quiet moment just for yourself.'],
  jp: ['今日は小さな楽しみを見つけよう。', 'ひと息つく時間を大切に。', '好奇心の向く先を楽しもう。'],
  in: ['Make a little room for a cheerful moment.', 'Give your curiosity some space today.', 'Take a gentle pause when you need one.'],
} as const;
const COLORS = ['米白','浅蓝','淡绿','琥珀','丁香紫'] as const;

/** Explicit entertainment only; no profile inference, storage, network or sending. */
export function registerDailyFortuneTool(registry: XdtHelperToolRegistry): void {
  registry.register({
    name:'daily_fortune', category:'cindy',
    description:'按指定文化风格生成可重复的趣味运势短句，仅供娱乐，不是真实黄历或预测；不读取个人资料或主动发送。',
    inputShape:{
      culture:z.enum(['cn','en','jp','in']).optional(),
      sign:z.string().trim().min(1).max(40).optional(),
      date:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    },
    handler:async ({culture='cn',sign,date}) => {
      const now=new Date();
      const key=date ?? `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
      const parsed=new Date(`${key}T00:00:00Z`);
      if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0,10)!==key) return errorPayload('INVALID_DATE','日期无效，请使用 YYYY-MM-DD。');
      const hash=createHash('sha256').update(`${key}\0${culture}\0${sign ?? ''}`).digest();
      const texts=PROMPTS[culture];
      return okPayload({kind:'entertainment',culture,date:key,sign:sign ?? null,text:texts[hash[0]! % texts.length],lucky_number:1 + hash[1]! % 9,...(culture==='cn' ? {lucky_color:COLORS[hash[2]! % COLORS.length]} : {})});
    },
  });
}
