import type { CompanionAffectEvent } from './affectTimeline.js';
import { declaredRelationshipAge } from './originalOutreach.js';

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
  events: readonly CompanionAffectEvent[], dates: { elapsedDays?: number; firstChatDate?: string },
  names: { senderName?: string; recipientName?: string } = {}) {
  if (!Object.hasOwn(approach, occasion) || !Number.isFinite(now)) throw Error('COMPANION_PLANNING_INVALID_INPUT');
  const { elapsedDays, firstChatDate } = dates;
  const age = declaredRelationshipAge(firstChatDate, today);
  const recent = events.filter(event => event.completedAt <= now && event.completedAt >= now - 7 * 86400_000)
    .sort((a, b) => a.completedAt - b.completedAt || a.id.localeCompare(b.id)).at(-1);
  const weekday = new Intl.DateTimeFormat('en', { weekday: 'long', timeZone: 'UTC' })
    .format(new Date(`${today}T12:00:00Z`));
  return { occasion, today, weekday, approach: approach[occasion], ...names,
    targetLengthChars: [500, 1200],
    writingRules: [
      '用角色自己的语气写散文式正文，不加小标题或项目符号，不照抄歌词、引语或别人的信。',
      names.recipientName ? '用已声明的收信称呼开头。' : '没有明确的收信称呼时，用自然的称呼，不猜名字。',
      names.senderName ? '用角色名落款。' : '没有明确的落款名时，不猜名字。',
    ],
    ...(age.status === 'available' ? { relationshipAgeDays: age.days } : {}),
    ...(recent ? { recentSentiment: recent.sentiment } : {}),
    ...(elapsedDays !== undefined && elapsedDays >= 0 ? { elapsedDays } : {}) };
}

/** Summaries omit full text; opening a letter is a separate, explicit request. */
export function letterIndex(items: readonly import('./privatePlanning.js').PrivatePlanningItem[]) {
  return items.filter(item => item.kind === 'letter').map(item => {
    if (item.kind !== 'letter') throw Error('COMPANION_PLANNING_INVALID_INPUT');
    const summary = [...item.content.replace(/\s+/gu, ' ').trim()].slice(0, 80).join('');
    return { id: item.id, title: item.text, occasion: item.occasion, createdAt: item.createdAt,
      updatedAt: item.updatedAt, summary };
  }).sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
}
