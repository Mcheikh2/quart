import type { Metadata } from 'next';
import Link from 'next/link';
import { t } from '@quart/shared';
import { buttonClass } from '@/components/Button';
import { getRequestLocale } from '@/server/locale';
import { getWebViewer } from '@/server/web-session';
import { LangSwitch } from './(auth)/LangSwitch';
import { StatusPage } from './StatusPage';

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
      code={t(locale, 'notFound.code')}
      title={t(locale, 'notFound.title')}
      body={t(locale, 'notFound.body')}
      footer={<LangSwitch locale={locale} />}
      actions={
        signedIn ? (
          <Link className={buttonClass('primary')} href="/today">
            {t(locale, 'notFound.toToday')}
          </Link>
        ) : (
          <Link className={buttonClass('primary')} href="/login">
            {t(locale, 'notFound.toLogin')}
          </Link>
        )
      }
    />
  );
}
