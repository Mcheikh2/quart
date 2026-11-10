import type { CompanyPlan, CompanyStatus } from '@/server/db/schema';

/*
 * How a company's state reads to the seller (spec §5.3a). No I/O and only type imports, so client
 * components can use it as well. Client code takes the status and plan types from here, so it never
 * names the database module, even for a type (test/shell.test.tsx).
 */

export type { CompanyPlan, CompanyStatus };

/** The one pill a company shows. The status tabs split companies by it, with no overlap. */
export type CompanyDisplayStatus = 'suspended' | 'read_only' | 'trial' | 'active';

/** Suspended, then read-only, then the trial plan ("Essai"); anything else is active. */
export function displayStatus(c: { status: CompanyStatus; plan: CompanyPlan }): CompanyDisplayStatus {
  if (c.status === 'suspended') return 'suspended';
  if (c.status === 'read_only') return 'read_only';
  return c.plan === 'trial' ? 'trial' : 'active';
}

export type TrialState = { kind: 'none' } | { kind: 'running'; endsAt: Date } | { kind: 'ended'; endedAt: Date };

/**
 * Where a company's trial stands. Only the trial plan has one. Expiry is manual until billing
 * (Plan 5): a trial whose date has passed stays on the trial plan and reads `ended` until the
 * seller acts. It ends at `trialEndsAt` itself, so "ending soon" counts only dates still ahead.
 * The database refuses a trial plan with no end date (companies_trial_has_end); for such a value
 * passed in anyway, there is nothing to count down.
 */
export function trialState(c: { plan: CompanyPlan; trialEndsAt: Date | null }, now: Date): TrialState {
  if (c.plan !== 'trial' || c.trialEndsAt === null) return { kind: 'none' };
  return c.trialEndsAt.getTime() > now.getTime()
    ? { kind: 'running', endsAt: c.trialEndsAt }
    : { kind: 'ended', endedAt: c.trialEndsAt };
}

/**
 * Where a signed-in customer must go instead of the page they asked for, or null to let them
 * through (`requireWebViewer` applies it to every customer page and server action). A suspended
 * company's members only see `/suspended`. Read-only members keep the dashboard: they can view and
 * export, they just can't track.
 */
export function customerHome(viewer: { companyStatus: CompanyStatus }): '/suspended' | null {
  return viewer.companyStatus === 'suspended' ? '/suspended' : null;
}
