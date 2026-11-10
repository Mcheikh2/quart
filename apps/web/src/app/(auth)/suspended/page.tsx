import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { t } from '@quart/shared';
import { getCompanyName } from '@/app/(app)/data';
import { rich } from '@/app/(app)/today/rich';
import { initials } from '@/app/(app)/today/view';
import { Button } from '@/components/Button';
import { Icon } from '@/components/Icon';
import { Sheet } from '@/components/Sheet';
import { cx } from '@/components/cx';
import { customerHome } from '@/server/company-status';
import { sellerContactEmail } from '@/server/env';
import { getRequestLocale } from '@/server/locale';
import { getWebViewer } from '@/server/web-session';
import { logoutAction } from '../actions';
import auth from '../auth.module.css';
import s from './suspended.module.css';

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'company.suspendedTitle') };
}

/**
 * "Compte suspendu" (docs/design/admin-screens.html, "customer"): what a suspended company's member
 * sees after signing in, in the sign-in pages' frame (this group's layout: the wordmark, the sheet,
 * FR / EN). The desktop app's sentence (`company.suspended`) with the seller's address as a link,
 * what happens to the hours, then who is signed in and "Se déconnecter". No tabs: every other
 * customer page and action sends them here (`requireWebViewer`), so this page reads the viewer with
 * `getWebViewer` and sends anyone not suspended on to their dashboard.
 */
export default async function SuspendedPage() {
  const viewer = await getWebViewer();
  if (!viewer) redirect('/login');
  if (customerHome(viewer) !== '/suspended') redirect('/today');
  const { locale } = viewer;
  const contact = sellerContactEmail();
  const company = await getCompanyName(viewer.companyId);

  return (
    <Sheet as="div" className={cx(auth.sheet, s.sheet)}>
      <span className={s.mark}>
        <Icon name="no-entry" className={s.markIcon} />
      </span>
      <h1 className={auth.title}>{t(locale, 'company.suspendedTitle')}</h1>
      <p className={s.body}>
        {rich(t(locale, 'company.suspended'), { email: <a href={`mailto:${contact}`}>{contact}</a> })}
      </p>
      <p className={s.kept}>{t(locale, 'company.suspendedKept')}</p>
      <div className={s.who}>
        <span className={s.avatar} aria-hidden="true">
          {initials(viewer.name)}
        </span>
        <p>
          <b>{viewer.name}</b>
          <span>{company}</span>
        </p>
        <form action={logoutAction}>
          <Button type="submit" variant="ghost" icon="sign-out">
            {t(locale, 'shell.logout')}
          </Button>
        </form>
      </div>
    </Sheet>
  );
}
