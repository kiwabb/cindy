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
