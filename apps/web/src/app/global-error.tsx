'use client';

import { t } from '@quart/shared';
import { Button, buttonClass } from '@/components/Button';
import { useDocumentLocale } from './document-locale';
import { StatusPage, errorDigest } from './StatusPage';
import '@quart/ui-tokens/fonts.css';
import '@quart/ui-tokens/tokens.css';
import './globals.css';

/**
 * The root layout itself failed: this replaces the whole document, so it brings the styles and
 * the font, and reads the language from the `<html lang>` it replaces (else the browser's).
 */
export default function GlobalError({ error, retry }: { error: unknown; retry: () => void }) {
  const locale = useDocumentLocale();
  const digest = errorDigest(error);
  return (
    <html lang={locale}>
      <body>
        <title>{`${t(locale, 'errorPage.title')} · Quart`}</title>
        <StatusPage
          title={t(locale, 'errorPage.title')}
          body={t(locale, 'errorPage.body')}
          note={digest ? t(locale, 'errorPage.reference', { id: digest }) : undefined}
          actions={
            <>
              <Button variant="primary" onClick={() => retry()}>
                {t(locale, 'errorPage.retry')}
              </Button>
              {/* a plain link, a full reload: the root layout itself failed */}
              {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
              <a className={buttonClass('secondary')} href="/">
                {t(locale, 'errorPage.home')}
              </a>
            </>
          }
        />
      </body>
    </html>
  );
}
