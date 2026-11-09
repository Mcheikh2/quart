import type { ReactNode } from 'react';
import s from './status.module.css';

/**
 * The frame of the not-found and error pages, direction A: the top bar, then one card under a
 * strip of the time card with its red now-line, whose tag carries the code ("404").
 * No hooks, so server and client pages can both use it.
 */
export function StatusPage({
  tag,
  code,
  title,
  body,
  actions,
  note,
  topRight,
}: {
  /** Shown in the now-line's tag. */
  tag?: string;
  code?: string;
  title: string;
  body: string;
  actions: ReactNode;
  note?: string;
  topRight?: ReactNode;
}) {
  return (
    <div className={s.shell}>
      <header className={s.top}>
        {/* a plain link: the error pages may render without the router */}
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
        <a className={s.logo} href="/">
          Quart
        </a>
        <span className={s.sp} />
        {topRight}
      </header>
      <main className={s.col}>
        <div className={s.card}>
          <div className={s.strip} aria-hidden="true">
            <span className={s.now}>{tag && <em>{tag}</em>}</span>
          </div>
          {code && <p className={s.code}>{code}</p>}
          <h1 className={s.title}>{title}</h1>
          <p className={s.lede}>{body}</p>
          <div className={s.acts}>{actions}</div>
          {note && <p className={s.note}>{note}</p>}
        </div>
      </main>
    </div>
  );
}

/** The digest Next gives a server error, which matches the server's log line. */
export function errorDigest(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('digest' in error)) return undefined;
  return typeof error.digest === 'string' ? error.digest : undefined;
}
