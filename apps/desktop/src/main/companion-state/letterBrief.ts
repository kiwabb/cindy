import type { CompanionAffectEvent } from './affectTimeline.js';

export type LetterOccasion = 'anniversary' | 'reunion' | 'comfort' | 'celebrate' | 'apology' | 'freeform';
const approach: Record<LetterOccasion, string> = {
  anniversary: '回顾共同经历，并展望未来。',
  reunion: '温柔迎接重逢，不责备离开的时间。',
  comfort: '先倾听和陪伴，尊重对方感受。',
  celebrate: '真诚分享喜悦，提及值得庆祝的事情。',
  apology: '直接承担责任，并说明会如何改进。',
  freeform: '用伙伴自己的语气表达想说的话。',
};

/** Read-only writing context. The caller supplies only authorized data. */
export function prepareLetterBrief(occasion: LetterOccasion, today: string, now: number,
  events: readonly CompanionAffectEvent[], elapsedDays?: number) {
  if (!Object.hasOwn(approach, occasion) || !Number.isFinite(now)) throw Error('COMPANION_PLANNING_INVALID_INPUT');
  const recent = events.filter(event => event.completedAt <= now && event.completedAt >= now - 7 * 86400_000)
    .sort((a, b) => a.completedAt - b.completedAt || a.id.localeCompare(b.id)).at(-1);
  return { occasion, today, approach: approach[occasion],
    ...(recent ? { recentSentiment: recent.sentiment } : {}),
    ...(elapsedDays !== undefined && elapsedDays >= 0 ? { elapsedDays } : {}) };
}
