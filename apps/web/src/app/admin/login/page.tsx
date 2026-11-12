import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { t } from '@quart/shared';
import { Sheet } from '@/components/Sheet';
import { cx } from '@/components/cx';
import { ADMIN_PATHS, getAdminAccess } from '@/server/admin/require-admin';
import { getRequestLocale } from '@/server/locale';
import auth from '../../(auth)/auth.module.css';
import { SignInFrame } from '../SignInFrame';
import a from '../admin.module.css';
import { AdminLoginForm } from './AdminLoginForm';

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'admin.area') };
}

/**
 * /admin/login: its own door, with the tag, two steps announced, and the way back for customers. A
 * seller already signed in to Clerk goes on to where the session stands (the seller area, the
 * authenticator's setup, or the code step); anyone else signs in here.
 */
export default async function AdminLoginPage() {
  const access = await getAdminAccess();
  if (access.kind !== 'login') redirect(ADMIN_PATHS[access.kind]);
  const locale = await getRequestLocale();
  return (
    <SignInFrame locale={locale}>
      <Sheet as="div" className={cx(auth.sheet, a.narrow)}>
        <AdminLoginForm locale={locale} />
      </Sheet>
      <p className={auth.alt}>
        {t(locale, 'admin.login.customer')}{' '}
        <Link className={auth.link} href="/login">
          {t(locale, 'admin.login.customerLink')}
        </Link>
      </p>
    </SignInFrame>
  );
}
