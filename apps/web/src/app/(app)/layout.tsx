import Link from 'next/link';
import { t } from '@quart/shared';
import { roleCan } from '@/server/permissions';
import { requireWebViewer } from '@/server/web-session';
import { LangSwitch } from '../(auth)/LangSwitch';
import { AccountMenu } from './AccountMenu';
import { getCompanyName } from './data';
import { TopNav, type NavLink } from './TopNav';
import { initials } from './today/view';
import s from './shell.module.css';

/**
 * Top bar of every signed-in page: wordmark, the pages the viewer's role can use, FR / EN and
 * the account menu. Pages of later plans (timesheets, screenshots, reports) are not listed yet.
 */
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const viewer = await requireWebViewer();
  const locale = viewer.locale;
  const company = await getCompanyName(viewer.companyId);

  const links: NavLink[] = [{ href: '/today', label: t(locale, 'nav.today') }];
  if (roleCan(viewer.role, 'projects.manage')) {
    links.push({ href: '/projects', label: t(locale, 'nav.projects') });
  }
  if (roleCan(viewer.role, 'people.manage')) links.push({ href: '/team', label: t(locale, 'nav.team') });
  if (roleCan(viewer.role, 'settings.manage')) {
    links.push({ href: '/settings', label: t(locale, 'nav.settings') });
  }

  return (
    <div className={s.app}>
      <header className={s.top}>
        <Link className={s.logo} href="/today">
          Quart
        </Link>
        <TopNav links={links} label={t(locale, 'shell.nav')} />
        <LangSwitch locale={locale} />
        <AccountMenu
          initials={initials(viewer.name)}
          name={viewer.name}
          company={company}
          label={t(locale, 'shell.account')}
          logout={t(locale, 'shell.logout')}
        />
      </header>
      <main>{children}</main>
    </div>
  );
}
