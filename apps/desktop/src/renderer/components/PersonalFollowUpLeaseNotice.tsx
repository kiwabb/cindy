import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/contexts/AuthContext';
import { ErrorNotice } from '@/components/ui/error-notice';
import type { PersonalFollowUpLeaseNoticeState } from '../../shared/personalFollowUpLeaseNotice';

/** Keep ordinary task content mounted while the private follow-up store is unavailable. */
export function PersonalFollowUpLeaseNotice() {
  const { t } = useTranslation();
  const { canEnterApp, dataOwnerId, dataOwnerGeneration } = useAuth();
  const [state, setState] = useState<PersonalFollowUpLeaseNoticeState>(null);
  useEffect(() => {
    setState(null);
    if (!canEnterApp || !dataOwnerId) return;
    return window.electronAPI?.personalFollowUpLease?.observe(setState);
  }, [canEnterApp, dataOwnerId, dataOwnerGeneration]);
  if (!canEnterApp || !dataOwnerId || (state !== 'busy' && state !== 'unavailable')) return null;
  return (
    <div className="pointer-events-none fixed inset-x-3 top-28 z-50 mx-auto max-w-xl">
      <ErrorNotice className="pointer-events-auto" role="status" aria-live="polite"
        message={t('scheduler.personalFollowUpNotice.title')}
        description={t(`scheduler.personalFollowUpNotice.${state}`)} />
    </div>
  );
}
