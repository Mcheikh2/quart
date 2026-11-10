import type { Role } from '@/server/db/schema';

/*
 * Who may do what, by role alone (spec section 5, as data). No I/O and only type imports, so the
 * browser can use roleCan too: the top bar's navigation (app/(app)/nav.ts) runs in a client
 * component. permissions.ts adds the target checks on top of this table. Client code takes `Role`
 * from here, so it never names the database module, even for a type. test/shell.test.tsx walks
 * every client module and what it loads, and fails if it reaches the database, drizzle or node:.
 */

export type { Role };

export type Action =
  | 'board.view'
  | 'member.viewData'
  | 'time.edit'
  | 'approvals.decide'
  | 'projects.manage'
  | 'people.manage'
  | 'settings.manage'
  | 'billing.manage';

/**
 * How a target membership is checked when one is given:
 * - visible: must be in visibleMembershipIds (self, managed team, or whole company)
 * - managedOrAll: owner/admin may act on anyone in the company; a manager only on
 *   members of their own teams (never themselves, even if they sit in their own team)
 * Role-only actions (no rule.target) still require a given target to be in the viewer's company.
 */
export type TargetRule = 'visible' | 'managedOrAll';

export interface Rule {
  roles: readonly Role[];
  target?: TargetRule;
}

const ALL: readonly Role[] = ['owner', 'admin', 'manager', 'employee'];

/** Spec section 5, as data. */
export const RULES: Readonly<Record<Action, Rule>> = {
  'board.view': { roles: ALL },
  'member.viewData': { roles: ALL, target: 'visible' },
  'time.edit': { roles: ['owner', 'admin'], target: 'visible' },
  'approvals.decide': { roles: ['owner', 'admin', 'manager'], target: 'managedOrAll' },
  'projects.manage': { roles: ['owner', 'admin', 'manager'] },
  'people.manage': { roles: ['owner', 'admin'] },
  'settings.manage': { roles: ['owner', 'admin'] },
  'billing.manage': { roles: ['owner'] },
};

/**
 * Whether a role may take an action at all: no target, no I/O. For showing or hiding UI only;
 * the server still checks every request with assertCan.
 */
export function roleCan(role: Role, action: Action): boolean {
  return RULES[action].roles.includes(role);
}
