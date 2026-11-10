import Link from 'next/link';
import { t } from '@quart/shared';
import { Wordmark } from '@/components/Wordmark';
import { requireWebViewer } from '@/server/web-session';
import { LangSwitch } from '../(auth)/LangSwitch';
import { AccountMenu } from './AccountMenu';
import { getCompanyName } from './data';
import { TopNav } from './TopNav';
import { initials } from './today/view';
import s from './shell.module.css';

/**
 * Every signed-in page (a-today.png): a paper top bar on a 1 px rule with the wordmark, the tabs
 * of the pages the viewer's role can open (nav.ts), FR / EN and the account menu; the page below
 * on frost. No search box: search is not built.
 */
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const viewer = await requireWebViewer();
  const locale = viewer.locale;
  const company = await getCompanyName(viewer.companyId);

  return (
    <div className={s.app}>
      <header className={s.top}>
        <Link className={s.logo} href="/today">
          <Wordmark height={24} />
        </Link>
        <TopNav role={viewer.role} locale={locale} label={t(locale, 'shell.nav')} />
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
