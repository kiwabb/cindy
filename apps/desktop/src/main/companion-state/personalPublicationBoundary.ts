import {
  blockPersonalOutreachPublications,
  confirmPersonalOutreachOwnerWorkerTerminated,
  drainPersonalOutreachPublications,
  PersonalOutreachUnknownOutcomeError,
} from '../scheduler-host/personalOutreachPublicationGate.js';

/** Stop admission synchronously and settle every publication accepted by this owner. */
export async function quiescePersonalPublications(terminateUnknownWorker?: () => Promise<void>): Promise<void> {
  blockPersonalOutreachPublications();
  try {
    await drainPersonalOutreachPublications();
  } catch (error) {
    if (!(error instanceof PersonalOutreachUnknownOutcomeError) || !terminateUnknownWorker) throw error;
    await terminateUnknownWorker();
    confirmPersonalOutreachOwnerWorkerTerminated();
    await drainPersonalOutreachPublications();
  }
}
