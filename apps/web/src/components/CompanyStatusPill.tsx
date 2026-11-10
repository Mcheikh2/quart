import type { CompanyDisplayStatus } from '@/server/company-status';
import type { IconName } from './Icon';
import { Pill, type PillTone } from './Pill';

/** What the seller sees of a company's state: `displayStatus()` derives it from status and plan. */
export type { CompanyDisplayStatus };

/** A company's status as a shape and a tint (spec §3.4). */
export const COMPANY_PILL: Record<CompanyDisplayStatus, { icon: IconName; tone: PillTone }> = {
  trial: { icon: 'hourglass', tone: 'trial' },
  active: { icon: 'check', tone: 'active' },
  read_only: { icon: 'lock', tone: 'ro' },
  suspended: { icon: 'no-entry', tone: 'susp' },
};

/** A company's status: its icon and the given (translated) label. */
export function CompanyStatusPill({ status, label }: { status: CompanyDisplayStatus; label: string }) {
  return <Pill {...COMPANY_PILL[status]} label={label} />;
}
