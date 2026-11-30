import { useTranslation } from 'react-i18next';
import type { CompanionPlanningReceiptStatus } from '../../../shared/companionPlanningReceipt';

const label = {
  pending: 'chat.companionPlanningReceipt.pending',
  saved: 'chat.companionPlanningReceipt.saved',
  not_saved: 'chat.companionPlanningReceipt.notSaved',
  conflict: 'chat.companionPlanningReceipt.conflict',
  unknown: 'chat.companionPlanningReceipt.unknown',
} as const;

export function CompanionPlanningReceiptLabel({ status }: { status?: CompanionPlanningReceiptStatus }) {
  const { t } = useTranslation();
  if (!status || !Object.hasOwn(label, status)) return null;
  return <div role="status" className="px-2 pb-1 pl-[30px] text-12 text-muted-foreground">{t(label[status])}</div>;
}
