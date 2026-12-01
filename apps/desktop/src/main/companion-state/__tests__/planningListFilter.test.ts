import { describe, expect, it } from 'vitest';
import { filterPlanningList } from '../planningListFilter.js';

describe('planning list filter',()=>{
  it('keeps an empty list empty and rejects filters without bucket scope',()=>{
    expect(filterPlanningList([],{kind:'bucket',category:'travel',status:'pending'})).toEqual([]);
    expect(()=>filterPlanningList([],{kind:'wish',category:'food'})).toThrow('COMPANION_PLANNING_INVALID_INPUT');
    expect(()=>filterPlanningList([],{status:'pending'})).toThrow('COMPANION_PLANNING_INVALID_INPUT');
  });
});
