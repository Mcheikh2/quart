import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { t } from '@quart/shared';
import { getRequestLocale } from '@/server/locale';
import { getWebViewer } from '@/server/web-session';
import { LoginForm } from './LoginForm';
import s from '../auth.module.css';

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'auth.login.title') };
}

export default async function LoginPage() {
  if (await getWebViewer()) redirect('/today');
  const locale = await getRequestLocale();
  return (
    <>
      <h1 className={s.title}>{t(locale, 'auth.login.title')}</h1>
      <p className={`${s.lede} ${s.ledeTight}`}>{t(locale, 'auth.login.lede')}</p>
      <LoginForm locale={locale} />
      <p className={s.alt}>
        {t(locale, 'auth.login.newHere')}{' '}
        <Link className={s.link} href="/signup">
          {t(locale, 'auth.login.signupLink')}
        </Link>
      </p>
    </>
  );
}
