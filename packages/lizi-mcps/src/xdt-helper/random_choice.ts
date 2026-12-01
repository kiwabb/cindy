import { randomInt } from 'node:crypto';
import { z } from 'zod';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { errorPayload, okPayload } from './_payload.js';

/** Local random draws; no shell, network, persistence, or model invocation. */
export function registerRandomChoiceTool(registry: XdtHelperToolRegistry): void {
  registry.register({
    name: 'random_choice', category: 'cindy',
    description: '为掷骰、抽签或随机选择生成真实随机结果。整数范围含两端；选项按位置不放回抽取。不要用于生成密码。',
    inputShape: {
      kind: z.enum(['integer', 'items']),
      min: z.number().int().min(-1_000_000_000).max(1_000_000_000).optional(),
      max: z.number().int().min(-1_000_000_000).max(1_000_000_000).optional(),
      items: z.array(z.string().trim().min(1).max(200)).min(1).max(100).optional(),
      count: z.number().int().min(1).max(50).optional(),
    },
    handler: async ({kind, min, max, items, count}) => {
      if (kind === 'integer') {
        if (min === undefined || max === undefined || min > max || items !== undefined || count !== undefined)
          return errorPayload('INVALID_ARGS', '整数模式需要 min 和 max，且 min 不大于 max。');
        return okPayload({ kind, value: randomInt(min, max + 1), min, max });
      }
      if (!items || count === undefined || count > items.length || min !== undefined || max !== undefined)
        return errorPayload('INVALID_ARGS', '选项模式需要 items 和 count，抽取数不能超过选项数。');
      const remaining = [...items]; const selected: string[] = [];
      for (let i = 0; i < count; i++) selected.push(remaining.splice(randomInt(remaining.length), 1)[0]!);
      return okPayload({ kind, items: selected });
    },
  });
}
