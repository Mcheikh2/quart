import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { t } from '@quart/shared';
import { Sheet } from '@/components/Sheet';
import { clerkHome, currentClerkAccount } from '@/server/auth/clerk-home';
import { getRequestLocale } from '@/server/locale';
import { ForgotForm } from './ForgotForm';
import s from '../auth.module.css';

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'auth.forgot.title') };
}

/** "Mot de passe oublié" (`/forgot?email=…`, the address typed on the log-in carried over). */
export default async function ForgotPage({ searchParams }: { searchParams: Promise<{ email?: string | string[] }> }) {
  const account = await currentClerkAccount();
  if (account) redirect(clerkHome(account.resolved));
  const locale = await getRequestLocale();
  const { email } = await searchParams;
  const typed = typeof email === 'string' ? email.slice(0, 320) : '';
  return (
    <>
      <Sheet as="div" className={s.sheet}>
        <h1 className={s.title}>{t(locale, 'auth.forgot.title')}</h1>
        <p className={s.lede}>{t(locale, 'auth.forgot.lede')}</p>
        <ForgotForm locale={locale} initialEmail={typed} />
      </Sheet>
      <p className={s.alt}>
        {t(locale, 'auth.forgot.remembered')}{' '}
        <Link className={s.link} href={typed ? `/login?email=${encodeURIComponent(typed)}` : '/login'}>
          {t(locale, 'auth.login.submit')}
        </Link>
      </p>
    </>
  );
}
