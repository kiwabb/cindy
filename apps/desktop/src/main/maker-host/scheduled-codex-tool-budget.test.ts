import { expect, it } from 'vitest';
import { assertScheduledCodexToolBudget } from './scheduled-codex-tool-budget.js';

it('measures UTF-8 and rejects oversized tools without exposing descriptions', () => {
  const description = '界'.repeat(349_526);
  const body = { tools: [{ name: 'exec', description }] };
  const rejected: unknown[] = [];
  expect(() => assertScheduledCodexToolBudget(body, item => rejected.push(item))).toThrow('SCHEDULED_CODEX_TOOL_DESCRIPTION_TOO_LARGE');
  expect(rejected).toEqual([{ index: 0, name: 'exec', bytes: 1_048_578 }]);
  expect(() => assertScheduledCodexToolBudget({ tools: [{ name: 'exec', description: 'x'.repeat(1_048_576) }] })).not.toThrow();
});
