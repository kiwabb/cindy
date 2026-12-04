import { requestExplicitUtilityText } from '../utility-model/oneShotCandidates.js';
import type { NightlyMemoryTicket } from './nightlyMemoryAuthorization.js';

/** One subscription request only; the host owns fresh executor authority and cancellation. */
export async function requestNightlyMemoryText(input: {
  ticket: NightlyMemoryTicket;
  prompt: string;
  signal: AbortSignal;
  claim(ticket: NightlyMemoryTicket): Promise<void>;
  assertCurrent(ticket: NightlyMemoryTicket): Promise<void>;
  assertSelectedModel(model: string): Promise<void>;
}): Promise<string> {
  if (typeof input.prompt !== 'string' || input.prompt.length > 131072) throw Error('NIGHTLY_PROMPT_INVALID');
  if (input.ticket.providerId !== 'openai' || input.ticket.protocol !== 'cindy-subscription' || input.ticket.agentDeviceId !== null)
    throw Error('NIGHTLY_ROUTE_CHANGED');
  input.signal.throwIfAborted();
  await input.assertCurrent(input.ticket);
  await input.assertSelectedModel(input.ticket.model);
  await input.claim(input.ticket);
  input.signal.throwIfAborted();
  const result = await requestExplicitUtilityText(input.prompt, {
    source: 'nightly-memory', providerId: 'openai', agentKind: 'codex', model: input.ticket.model,
    signal: input.signal, timeoutMs: 60000, maxTokens: 4096, singleSubscriptionAttempt: true,
    beforeDispatch: async route => {
      await input.assertCurrent(input.ticket);
      await input.assertSelectedModel(input.ticket.model);
      await input.assertCurrent(input.ticket);
      input.signal.throwIfAborted();
      if (route.providerId !== 'openai' || route.agentKind !== 'codex' || route.model !== input.ticket.model)
        throw Error('NIGHTLY_ROUTE_CHANGED');
      return true;
    },
  });
  await input.assertCurrent(input.ticket);
  input.signal.throwIfAborted();
  if (!result.ok || result.providerId !== 'openai' || result.model !== input.ticket.model)
    throw Error('NIGHTLY_ROUTE_UNAVAILABLE');
  return result.text;
}
