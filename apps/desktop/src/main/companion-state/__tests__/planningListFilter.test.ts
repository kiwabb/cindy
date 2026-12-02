import { describe, expect, it } from 'vitest';
import { filterPlanningList, bucketStatistics } from '../planningListFilter.js';

describe('planning list filter',()=>{
  it('reports zero counts for an empty shared list',()=>{
    expect(bucketStatistics([])).toEqual({pending:0,done:0,dropped:0,total:0});
  });
  it('keeps an empty list empty and rejects filters without bucket scope',()=>{
    expect(filterPlanningList([],{kind:'bucket',category:'travel',status:'pending'})).toEqual([]);
    expect(filterPlanningList([],{kind:'wish',status:'pending'})).toEqual([]);
    expect(filterPlanningList([],{kind:'wish',urgency:'high'})).toEqual([]);
    expect(()=>filterPlanningList([],{kind:'bucket',urgency:'high'})).toThrow('COMPANION_PLANNING_INVALID_INPUT');
    expect(()=>filterPlanningList([],{urgency:'high'})).toThrow('COMPANION_PLANNING_INVALID_INPUT');
    expect(filterPlanningList([],{kind:'wish',status:'fulfilled'})).toEqual([]);
    expect(()=>filterPlanningList([],{kind:'wish',status:'done'})).toThrow('COMPANION_PLANNING_INVALID_INPUT');
    expect(()=>filterPlanningList([],{kind:'bucket',status:'fulfilled'})).toThrow('COMPANION_PLANNING_INVALID_INPUT');
    expect(()=>filterPlanningList([],{kind:'date',status:'pending'})).toThrow('COMPANION_PLANNING_INVALID_INPUT');
    expect(()=>filterPlanningList([],{kind:'wish',category:'food'})).toThrow('COMPANION_PLANNING_INVALID_INPUT');
    expect(()=>filterPlanningList([],{status:'pending'})).toThrow('COMPANION_PLANNING_INVALID_INPUT');
  });
});

it('appends completion notes without exceeding the stored note limit', async()=>{
  const { appendCompletionNote } = await import('../planningListFilter.js');
  expect(appendCompletionNote('', '')).toBe('');
  expect(appendCompletionNote('a','b')).toBe('a — b');
  expect(appendCompletionNote('a','')).toBe('a');
  expect(()=>appendCompletionNote('x'.repeat(1000),'b')).toThrow('COMPANION_PLANNING_INVALID_INPUT');
});

it('computes an empty upcoming date window and rejects invalid windows', async()=>{
  const { upcomingPersonalDates } = await import('../originalOutreach.js');
  expect(upcomingPersonalDates([], '2026-01-01', 7)).toEqual([]);
  expect(()=>upcomingPersonalDates([], '2026-01-01', 367)).toThrow('COMPANION_DATE_WINDOW_INVALID');
});

it('calculates elapsed calendar days and original relationship landmarks', async()=>{
  const { declaredRelationshipAge, describeCompanionConversationGap, elapsedCalendarDays, nextCompanionMilestone } = await import('../originalOutreach.js');
  expect(describeCompanionConversationGap(95 * 60_000))
    .toEqual({ elapsedMinutes: 95, interval: 'hours', approximate: 2, noteworthyPause: true });
  expect(describeCompanionConversationGap(150 * 60_000).approximate).toBe(2);
  expect(describeCompanionConversationGap(210 * 60_000).approximate).toBe(4);
  expect(describeCompanionConversationGap(1_440 * 60_000)).toMatchObject({ interval: 'days', approximate: 1 });
  expect(describeCompanionConversationGap(0).noteworthyPause).toBe(false);
  expect(describeCompanionConversationGap(20 * 60_000).noteworthyPause).toBe(true);
  expect(elapsedCalendarDays('2024-02-28','2024-03-01')).toEqual({days:2,landmark:false,approximateAge:{years:0,months:0,days:2}});
  expect(elapsedCalendarDays('2024-12-31','2025-01-07')).toEqual({days:7,landmark:true,approximateAge:{years:0,months:0,days:7}});
  expect(elapsedCalendarDays('2025-01-02','2025-01-01')).toEqual({days:-1,landmark:false});
  expect(nextCompanionMilestone('2024-02-28', '2024-02-29')).toEqual({
    todayIsMilestone: true, next: { date: '2024-03-06', targetDays: 7, daysUntil: 6 },
  });
  expect(nextCompanionMilestone('2020-01-01', '2023-01-01').next).toEqual({
    date: '2023-12-31', targetDays: 1460, daysUntil: 364,
  });
  expect(()=>elapsedCalendarDays('2025-02-29','2025-03-01')).toThrow('COMPANION_DATE_INVALID');
  const { readCompanionFirstChatDate, readCompanionMilestoneStart } = await import('../../maker-ipc/companionCharacterName.js');
  const declaration = '首次对话日期：2024-12-31';
  expect(readCompanionMilestoneStart(declaration)).toBeUndefined();
  expect(readCompanionMilestoneStart(declaration + '\n对话里程碑：开启')).toBe('2024-12-31');
  expect(readCompanionMilestoneStart(declaration + '\n对话里程碑：开启\nShare relationship milestones: off')).toBeUndefined();
  expect(declaredRelationshipAge(readCompanionFirstChatDate(declaration), '2025-01-07'))
    .toMatchObject({ status: 'available', days: 7, todayIsMilestone: true, next: { targetDays: 30 } });
  expect(readCompanionFirstChatDate(declaration + '\nFirst chat date: 2025-01-02')).toBeUndefined();
  expect(declaredRelationshipAge(readCompanionFirstChatDate(''), '2025-01-07')).toEqual({ status: 'unavailable' });
  expect(declaredRelationshipAge('2025-01-02', '2025-01-01')).toEqual({ status: 'unavailable' });
  expect(declaredRelationshipAge('2025-02-29', '2025-03-01')).toEqual({ status: 'unavailable' });
  const { prepareLetterBrief } = await import('../letterBrief.js');
  const today = '2025-01-07';
  const now = Date.parse(today);
  const firstChatDate = readCompanionFirstChatDate(declaration);
  expect(prepareLetterBrief('anniversary', today, now, [], { elapsedDays: 2, firstChatDate }))
    .toMatchObject({ elapsedDays: 2, relationshipAgeDays: 7 });
  expect(prepareLetterBrief('anniversary', today, now, [], {})).not.toHaveProperty('relationshipAgeDays');
  expect(prepareLetterBrief('anniversary', today, now, [], { firstChatDate: '2025-02-29' }))
    .not.toHaveProperty('relationshipAgeDays');


});

it('returns an empty letter index when there are no letters', async()=>{
  const { letterIndex } = await import('../letterBrief.js');
  expect(letterIndex([])).toEqual([]);
});

it('returns no recent affect records for an empty history', async()=>{
  const { recentAffect } = await import('../affectTimeline.js');
  expect(recentAffect([], 0, 7)).toEqual([]);
  expect(()=>recentAffect([], 0, 91)).toThrow('COMPANION_PLANNING_INVALID_INPUT');
});

it('shows unknown rather than invented moods for empty trend days', async()=>{
  const { affectTrend } = await import('../affectTimeline.js');
  const trend = affectTrend([], 0, 'UTC');
  expect(trend).toHaveLength(14);
  expect(trend.every(day => day.count === 0 && day.sentiment === null && day.intensity === null)).toBe(true);
});

it('reports progress against the original retained memory thresholds', async () => {
  const { companionMemoryMilestoneProgress } = await import('../originalOutreach.js');
  expect(companionMemoryMilestoneProgress(0)).toEqual({ count: 0, reached: [], next: 50, remaining: 50 });
  expect(companionMemoryMilestoneProgress(49)).toMatchObject({ reached: [], next: 50, remaining: 1 });
  expect(companionMemoryMilestoneProgress(50)).toEqual({ count: 50, reached: [50], next: 100, remaining: 50 });
  expect(companionMemoryMilestoneProgress(500)).toMatchObject({ reached: [50, 100, 200, 500], next: 1000 });
  expect(companionMemoryMilestoneProgress(1000)).toMatchObject({ reached: [50, 100, 200, 500, 1000], next: null, remaining: null });
});

it('uses the original proactive milestones and reports when outreach was last delivered', async () => {
  const { companionOutreachMilestoneProgress } = await import('../originalOutreach.js');
  expect(companionOutreachMilestoneProgress(0, null)).toEqual({
    count: 0, lastDeliveredAt: null, reached: [], next: 10, remaining: 10,
  });
  expect(companionOutreachMilestoneProgress(9, 1000)).toMatchObject({ next: 10, remaining: 1 });
  expect(companionOutreachMilestoneProgress(10, 1000)).toEqual({
    count: 10, lastDeliveredAt: '1970-01-01T00:00:01.000Z', reached: [10], next: 50, remaining: 40,
  });
  expect(companionOutreachMilestoneProgress(500, 1000)).toMatchObject({
    reached: [10, 50, 100, 200, 500], next: null, remaining: null,
  });
});
