import { AsyncLocalStorage } from 'node:async_hooks';

interface FollowUpBinding {
  botId: string;
  ownerScope: string;
  workingDir: string;
}

const binding = new AsyncLocalStorage<FollowUpBinding & { active: boolean }>();

/** Only the validated main-process follow-up creation path establishes this scope. */
export async function withPersonalFollowUpBinding<T>(value: FollowUpBinding, action: () => Promise<T>): Promise<T> {
  const scope = { ...value, active: true };
  try {
    return await binding.run(scope, action);
  } finally {
    scope.active = false;
  }
}

export function currentPersonalFollowUpBinding(): FollowUpBinding | undefined {
  const scope = binding.getStore();
  return scope?.active ? scope : undefined;
}
