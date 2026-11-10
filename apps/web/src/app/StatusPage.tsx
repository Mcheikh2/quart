import type { ReactNode } from 'react';
import { Sheet } from '@/components/Sheet';
import { MarkMono } from '@/components/Wordmark';
import s from './status.module.css';

/**
 * The frame of the not-found and error pages: the sign-in pages' sheet on frost, under the mark in
 * one colour (mark-mono, 32 px) instead of the wordmark, a quieter brand for a page that went
 * wrong. No hooks, so server and client pages can both use it.
 */
export function StatusPage({
  code,
  title,
  body,
  actions,
  note,
  footer,
}: {
  /** A small line above the title ("Erreur 404"). */
  code?: string;
  title: string;
  body: string;
  actions: ReactNode;
  /** Small print at the sheet's foot (the error reference). */
  note?: string;
  /** Under the sheet (FR / EN). */
  footer?: ReactNode;
}) {
  return (
    <div className={s.page}>
      {/* a plain link: the error pages may render without the router */}
      {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
      <a className={s.home} href="/">
        <MarkMono size={32} />
      </a>
      <main className={s.main}>
        <Sheet as="div" className={s.sheet}>
          {code && <p className={s.code}>{code}</p>}
          <h1 className={s.title}>{title}</h1>
          <p className={s.lede}>{body}</p>
          <div className={s.acts}>{actions}</div>
          {note && <p className={s.note}>{note}</p>}
        </Sheet>
      </main>
      {footer && <div className={s.foot}>{footer}</div>}
    </div>
  );
}

/** The digest Next gives a server error, which matches the server's log line. */
export function errorDigest(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('digest' in error)) return undefined;
  return typeof error.digest === 'string' ? error.digest : undefined;
}
