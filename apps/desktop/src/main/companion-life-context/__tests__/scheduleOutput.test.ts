import { describe, expect, it } from 'vitest';
import { addOptionalScheduleDetails } from '../scheduleOutput.mjs';

describe('schedule generator optional detail output', () => {
  const validated = [{start:'00:00',end:'12:00',activity:'rest'}, {start:'12:00',end:'24:00',activity:'sketch'}];
  it('retains only bounded optional fields from matching validated slots', () => {
    const raw=[{...validated[0],outfit:' jacket ',location:' studio '},{...validated[1]}];
    expect(addOptionalScheduleDetails(raw,validated)).toEqual([{...validated[0],outfit:'jacket',location:'studio'},validated[1]]);
    expect(validated[0]).not.toHaveProperty('outfit');
  });
  it('rejects invalid fields, unmatched slots and mismatched lengths', () => {
    for (const raw of [[{...validated[0],outfit:'a\nb'},validated[1]], [{...validated[0],location:' '.repeat(4)},validated[1]], [{...validated[0],outfit:'x'.repeat(121)},validated[1]], [{...validated[0],end:'11:00'},validated[1]], [validated[0]]]) {
      expect(()=>addOptionalScheduleDetails(raw,validated)).toThrow();
    }
  });
});
