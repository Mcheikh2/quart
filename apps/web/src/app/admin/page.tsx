import type { Metadata } from 'next';
import { t } from '@quart/shared';
import { buttonClass } from '@/components/Button';
import { Icon } from '@/components/Icon';
import { Sheet } from '@/components/Sheet';
import { cx } from '@/components/cx';
import { adminTime } from '@/server/admin/clock';
import { ADMIN_SECOND_FACTOR_MAX_MINUTES, requireAdmin } from '@/server/admin/require-admin';
import { getRequestLocale } from '@/server/locale';
import auth from '../(auth)/auth.module.css';
import { LogoutButton } from '../(auth)/flow-ui';
import { signOutAction } from './actions';
import { SignInFrame } from './SignInFrame';
import a from './admin.module.css';

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'admin.area') };
}

/**
 * Where a seller lands once signed in. Until the companies list exists (Task 11; Task 13 turns
 * this page into a redirect to it), it says who is signed in, until when, and offers to sign out
 * (through Clerk in the browser; `signOutAction` without JS, or when that fails).
 */
export default async function AdminHomePage() {
  const admin = await requireAdmin();
  const locale = await getRequestLocale();
  // let in until 12 hours after the second factor (it doesn't slide)
  const until = new Date(admin.secondFactorAt.getTime() + ADMIN_SECOND_FACTOR_MAX_MINUTES * 60_000);
  return (
    <SignInFrame locale={locale}>
      <Sheet as="div" className={cx(auth.sheet, a.narrow)}>
        <h1 className={auth.title}>{t(locale, 'admin.area')}</h1>
        <p className={a.who}>
          <b>{admin.name}</b>
          <span>{admin.email}</span>
        </p>
        <p className={a.until}>
          <Icon name="hourglass" />
          {t(locale, 'admin.signedInUntil', { time: adminTime(until, locale) })}
        </p>
        <LogoutButton to="/admin/login" action={signOutAction} className={buttonClass()}>
          <Icon name="sign-out" />
          {t(locale, 'admin.signOut')}
        </LogoutButton>
      </Sheet>
    </SignInFrame>
  );
}
