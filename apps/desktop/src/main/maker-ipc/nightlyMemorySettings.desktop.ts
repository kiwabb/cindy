import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { isPersonalSharedSchema155 } from '../cindy-make/personalSharedSchema.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { createNightlyMemorySettings } from './nightlyMemorySettings.js';
import { protectedMemoryWorker } from './protectedMemoryWorker.desktop.js';

/** This route is deliberately local subscription-only; no saved route is replaced. */
export async function listNightlySubscriptionModels() {
  const catalog = getActiveCatalog();
  if (catalog.providers.find(provider => provider.id === 'openai')?.access?.kind !== 'subscription') return [];
  const providers = await getDesktopProviderService().listProviders({ allowSideEffects: false, catalog });
  const provider = providers.find(item => item.id === 'openai');
  if (!provider?.connected || provider.suspended) return [];
  return (provider.models.codex ?? []).map(model => ({ id: model.id, label: model.name || model.id }));
}

export const nightlyMemorySettings = createNightlyMemorySettings(protectedMemoryWorker, listNightlySubscriptionModels, isPersonalSharedSchema155);
