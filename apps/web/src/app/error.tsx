'use client';

import { t } from '@quart/shared';
import { useDocumentLocale } from './document-locale';
import { StatusPage, errorDigest } from './StatusPage';
import s from './status.module.css';

/**
 * A page that failed to render, inside the root layout: in the page's language (`<html lang>`),
 * with a retry and the way home.
 */
export default function ErrorPage({ error, retry }: { error: unknown; retry: () => void }) {
  const locale = useDocumentLocale();
  const digest = errorDigest(error);
  return (
    <StatusPage
      title={t(locale, 'errorPage.title')}
      body={t(locale, 'errorPage.body')}
      note={digest ? t(locale, 'errorPage.reference', { id: digest }) : undefined}
      actions={
        <>
          <button type="button" className={s.btn} onClick={() => retry()}>
            {t(locale, 'errorPage.retry')}
          </button>
          {/* a plain link, a full reload: the router may be what failed */}
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
          <a className={`${s.btn} ${s.ghost}`} href="/">
            {t(locale, 'errorPage.home')}
          </a>
        </>
      }
    />
  );
}
