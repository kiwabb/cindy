import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { personalVerifiedSchemaVersion } from '../cindy-make/personalSharedSchema.js';
import { isCindyPersonalRuntime } from '../cindy-make/versionRuntimeIdentity.js';
import { CompanionOutreachLedger, type CompanionOutreachLedgerBackend } from './companionOutreachLedger.js';

let active: { ownerRoot: string; backend: CompanionOutreachLedgerBackend } | undefined;

export function installPersonalOutreachLedger(ownerRoot: string, backend: CompanionOutreachLedgerBackend): () => void {
  if (active) throw new Error('Previous personal outreach ledger is not closed');
  const registration = { ownerRoot, backend };
  active = registration;
  return () => { if (active === registration) active = undefined; };
}

/** Select a host-owned guard; callers cannot supply database paths or trust mode. */
export function createCompanionOutreachLedger(ownerRoot: string, botId: string): CompanionOutreachLedger {
  if (isCindyPersonalRuntime()) {
    if (isAppSessionBoundaryPending()) throw new Error('Companion owner is changing');
    const version = personalVerifiedSchemaVersion();
    if (version === null) throw new Error('Companion owner database is not verified');
    if (version === 155) {
      if (!active || active.ownerRoot !== ownerRoot) throw new Error('Personal outreach ledger is unavailable');
      return new CompanionOutreachLedger(ownerRoot, botId, active.backend);
    }
  }
  return new CompanionOutreachLedger(ownerRoot, botId);
}
