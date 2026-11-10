import { t, type Locale, type MessageKey } from '@quart/shared';
import type { Viewer } from '@/server/auth/viewer';
import { roleCan, type Action } from '@/server/role-rules';

export interface NavItem {
  href: string;
  label: string;
  /** The page shown, or a page under it. */
  current: boolean;
}

/**
 * The built pages, in the top bar's order, and what a role needs to open each one. A later plan
 * adds its pages here (timesheets, screenshots, reports); nothing links to a page not built yet.
 */
const PAGES: ReadonlyArray<{ href: string; label: MessageKey; needs?: Action }> = [
  { href: '/today', label: 'nav.today' },
  { href: '/projects', label: 'nav.projects', needs: 'projects.manage' },
  { href: '/team', label: 'nav.team', needs: 'people.manage' },
  { href: '/settings', label: 'nav.settings', needs: 'settings.manage' },
];

/**
 * The top bar's tabs: the pages the viewer's role can open, the one at `pathname` current. Pure
 * and free of server I/O: the client top bar calls it with the router's pathname, so the current
 * tab follows client-side navigation (the layout itself does not re-render).
 */
export function navItems(viewer: Pick<Viewer, 'role'>, pathname: string, locale: Locale): NavItem[] {
  return PAGES.filter((page) => !page.needs || roleCan(viewer.role, page.needs)).map((page) => ({
    href: page.href,
    label: t(locale, page.label),
    current: pathname === page.href || pathname.startsWith(`${page.href}/`),
  }));
}
