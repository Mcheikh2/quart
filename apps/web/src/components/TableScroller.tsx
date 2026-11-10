'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { cx } from './cx';
import s from './Table.module.css';

/**
 * The Table's sheet, which scrolls sideways when the table is wider than it. Only while it does
 * is it a region (named by the table's caption, so the name is said once) and a tab stop, so a
 * keyboard can scroll it (Safari never focuses a scroller by itself); when everything fits it is
 * a plain box with no stop that does nothing. It measures on mount, when its box or the table
 * resizes, and when the rows change. The rows themselves stay server-rendered (`head`, `children`).
 */
export function TableScroller({
  label,
  head,
  children,
  className,
}: {
  label: string;
  head?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const captionId = `${useId()}-caption`;
  const [overflows, setOverflows] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const check = () => setOverflows(el.scrollWidth > el.clientWidth);
    check();
    const resized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(check);
    resized?.observe(el);
    if (el.firstElementChild) resized?.observe(el.firstElementChild);
    const changed = new MutationObserver(check);
    changed.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      resized?.disconnect();
      changed.disconnect();
    };
  }, []);

  return (
    <div className={s.frame}>
      <div
        ref={ref}
        className={s.sheet}
        role={overflows ? 'region' : undefined}
        aria-labelledby={overflows ? captionId : undefined}
        tabIndex={overflows ? 0 : undefined}
      >
        <table className={cx(s.table, className)}>
          <caption id={captionId} className={s.caption}>
            {label}
          </caption>
          {head && <thead>{head}</thead>}
          <tbody>{children}</tbody>
        </table>
      </div>
    </div>
  );
}
