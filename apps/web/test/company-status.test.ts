import { describe, expect, it } from 'vitest';
import { customerHome, displayStatus, trialState, type CompanyDisplayStatus } from '@/server/company-status';
import type { CompanyPlan, CompanyStatus } from '@/server/db/schema';

const DAY = 86_400_000;
const NOW = new Date('2026-11-10T12:00:00Z');

describe('displayStatus', () => {
  it('one pill per company: suspended, then read-only, then the trial plan, then active', () => {
    const cases: Array<[CompanyStatus, CompanyPlan, CompanyDisplayStatus]> = [
      ['suspended', 'trial', 'suspended'],
      ['read_only', 'paid', 'read_only'],
      ['active', 'trial', 'trial'],
      ['active', 'free', 'active'],
      ['active', 'paid', 'active'],
    ];
    for (const [status, plan, shown] of cases) {
      expect(displayStatus({ status, plan }), `${status} + ${plan}`).toBe(shown);
    }
  });

  it('the status tabs split the companies with no overlap: every pair shows exactly one pill', () => {
    const statuses: CompanyStatus[] = ['active', 'read_only', 'suspended'];
    const plans: CompanyPlan[] = ['trial', 'paid', 'free'];
    for (const status of statuses) {
      for (const plan of plans) {
        const shown = displayStatus({ status, plan });
        if (status !== 'active') expect(shown, `${status} + ${plan}`).toBe(status);
        else expect(shown, plan).toBe(plan === 'trial' ? 'trial' : 'active');
      }
    }
  });
});

describe('trialState', () => {
  it('a paid or free plan has no trial, whatever its date', () => {
    const endsAt = new Date(NOW.getTime() + DAY);
    expect(trialState({ plan: 'paid', trialEndsAt: endsAt }, NOW)).toEqual({ kind: 'none' });
    expect(trialState({ plan: 'free', trialEndsAt: null }, NOW)).toEqual({ kind: 'none' });
  });

  it('a trial ending tomorrow is running', () => {
    const endsAt = new Date(NOW.getTime() + DAY);
    expect(trialState({ plan: 'trial', trialEndsAt: endsAt }, NOW)).toEqual({ kind: 'running', endsAt });
  });

  it('a trial that ended yesterday has ended, and the plan stays trial until someone acts', () => {
    const endedAt = new Date(NOW.getTime() - DAY);
    expect(trialState({ plan: 'trial', trialEndsAt: endedAt }, NOW)).toEqual({ kind: 'ended', endedAt });
  });

  it('a trial ending at this very instant has ended: "ending soon" counts only dates not yet passed', () => {
    expect(trialState({ plan: 'trial', trialEndsAt: NOW }, NOW)).toEqual({ kind: 'ended', endedAt: NOW });
  });

  it('a trial plan with no end date has nothing to count down', () => {
    expect(trialState({ plan: 'trial', trialEndsAt: null }, NOW)).toEqual({ kind: 'none' });
  });
});

describe('customerHome', () => {
  it('customerHome sends suspended viewers to /suspended and lets active and read_only through', () => {
    expect(customerHome({ companyStatus: 'suspended' })).toBe('/suspended');
    // read-only members keep the dashboard: they view and export, they just can't track
    expect(customerHome({ companyStatus: 'read_only' })).toBeNull();
    expect(customerHome({ companyStatus: 'active' })).toBeNull();
  });
});
