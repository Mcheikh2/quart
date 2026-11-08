import type { Metadata } from 'next';
import Link from 'next/link';
import { t } from '@quart/shared';
import { getRequestLocale } from '@/server/locale';
import { getWebViewer } from '@/server/web-session';
import { LangSwitch } from './(auth)/LangSwitch';
import { StatusPage } from './StatusPage';
import s from './status.module.css';

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'notFound.title') };
}

/**
 * Unknown URLs and notFound(), in the request's language: back to Today when signed in, else to
 * the log-in page.
 */
export default async function NotFound() {
  const locale = await getRequestLocale();
  const signedIn = (await getWebViewer()) !== null;
  return (
    <StatusPage
      tag="404"
      code={t(locale, 'notFound.code')}
      title={t(locale, 'notFound.title')}
      body={t(locale, 'notFound.body')}
      topRight={<LangSwitch locale={locale} />}
      actions={
        signedIn ? (
          <Link className={s.btn} href="/today">
            {t(locale, 'notFound.toToday')}
          </Link>
        ) : (
          <Link className={s.btn} href="/login">
            {t(locale, 'notFound.toLogin')}
          </Link>
        )
      }
    />
  );
}
