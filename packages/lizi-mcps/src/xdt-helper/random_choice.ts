import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { errorPayload, okPayload } from './_payload.js';

/** Local random draws; no shell, network, persistence, or model invocation. */
export function registerRandomChoiceTool(registry: XdtHelperToolRegistry): void {
  registry.register({
    name: 'random_choice', category: 'cindy',
    description: '为掷骰、抽签或随机选择生成随机整数、浮点数、UUID。整数范围含两端；选项按位置不放回抽取，默认抽一个，超出选项数时取全部。不要用于生成密码。',
    inputShape: {
      kind: z.enum(['integer', 'float', 'uuid', 'items']),
      min: z.number().finite().min(-1_000_000_000).max(1_000_000_000).optional(),
      max: z.number().finite().min(-1_000_000_000).max(1_000_000_000).optional(),
      items: z.array(z.string().trim().min(1).max(200)).min(1).max(100).optional(),
      count: z.number().int().min(0).max(1_000_000).optional(),
    },
    handler: async ({kind, min, max, items, count}) => {
      if (kind === 'uuid') {
        if (min !== undefined || max !== undefined || items !== undefined || count !== undefined)
          return errorPayload('INVALID_ARGS', 'UUID 模式不接受其他参数。');
        return okPayload({ kind, value: randomUUID() });
      }
      if (kind === 'float') {
        if (min === undefined || max === undefined || min >= max || items !== undefined || count !== undefined)
          return errorPayload('INVALID_ARGS', '浮点数模式需要 min 小于 max。');
        const fraction = randomBytes(6).readUIntBE(0, 6) / 2 ** 48;
        return okPayload({ kind, value: min + (max - min) * fraction, min, max });
      }
      if (kind === 'integer') {
        if (min === undefined || max === undefined || !Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min > max || items !== undefined || count !== undefined)
          return errorPayload('INVALID_ARGS', '整数模式需要 min 和 max，且 min 不大于 max。');
        return okPayload({ kind, value: randomInt(min, max + 1), min, max });
      }
      if (!items || min !== undefined || max !== undefined)
        return errorPayload('INVALID_ARGS', '选项模式需要 items。');
      const remaining = [...items]; const selected: string[] = [];
      const draws = Math.min(count ?? 1, remaining.length);
      for (let i = 0; i < draws; i++) selected.push(remaining.splice(randomInt(remaining.length), 1)[0]!);
      return okPayload({ kind, items: selected });
    },
  });
}
