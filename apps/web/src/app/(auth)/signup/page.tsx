import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { t } from '@quart/shared';
import { Sheet } from '@/components/Sheet';
import { clerkHome, currentClerkAccount } from '@/server/auth/clerk-home';
import { getRequestLocale } from '@/server/locale';
import { SignupForm } from './SignupForm';
import s from '../auth.module.css';

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'auth.signup.title') };
}

/** The sign-up (Clerk's custom flow, in `SignupForm`); `?edit=1` is "Modifier l'e-mail". */
export default async function SignupPage({ searchParams }: { searchParams: Promise<{ edit?: string | string[] }> }) {
  const account = await currentClerkAccount();
  if (account) redirect(clerkHome(account.resolved));
  const locale = await getRequestLocale();
  const { edit } = await searchParams;
  return (
    <>
      <Sheet as="div" className={s.sheet}>
        <h1 className={s.title}>{t(locale, 'auth.signup.title')}</h1>
        <p className={s.lede}>{t(locale, 'auth.signup.lede')}</p>
        <SignupForm locale={locale} nowIso={new Date().toISOString()} edit={edit === '1'} />
      </Sheet>
      <p className={s.alt}>
        {t(locale, 'auth.signup.haveAccount')}{' '}
        <Link className={s.link} href="/login">
          {t(locale, 'auth.signup.loginLink')}
        </Link>
      </p>
    </>
  );
}
