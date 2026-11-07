import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { t } from '@quart/shared';
import { getRequestLocale } from '@/server/locale';
import { getWebViewer } from '@/server/web-session';
import { SignupForm } from './SignupForm';
import s from '../auth.module.css';

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'auth.signup.title') };
}

export default async function SignupPage() {
  if (await getWebViewer()) redirect('/today');
  const locale = await getRequestLocale();
  return (
    <>
      <h1 className={s.title}>{t(locale, 'auth.signup.title')}</h1>
      <p className={s.lede}>{t(locale, 'auth.signup.lede')}</p>
      <SignupForm locale={locale} nowIso={new Date().toISOString()} />
      <p className={s.alt}>
        {t(locale, 'auth.signup.haveAccount')}{' '}
        <Link className={s.link} href="/login">
          {t(locale, 'auth.signup.loginLink')}
        </Link>
      </p>
    </>
  );
}
