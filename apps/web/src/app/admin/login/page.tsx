import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { t } from '@quart/shared';
import { Sheet } from '@/components/Sheet';
import { cx } from '@/components/cx';
import { getAdmin } from '@/server/admin/require-admin';
import { getRequestLocale } from '@/server/locale';
import auth from '../../(auth)/auth.module.css';
import { SignInFrame } from '../SignInFrame';
import a from '../admin.module.css';
import { AdminLoginForm } from './AdminLoginForm';

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'admin.area') };
}

/** /admin/login: its own door, with the tag, two steps announced, and the way back for customers. */
export default async function AdminLoginPage() {
  if (await getAdmin()) redirect('/admin');
  const locale = await getRequestLocale();
  return (
    <SignInFrame locale={locale}>
      <Sheet as="div" className={cx(auth.sheet, a.narrow)}>
        <h1 className={auth.title}>{t(locale, 'admin.area')}</h1>
        <p className={auth.lede}>{t(locale, 'admin.login.lede')}</p>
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
