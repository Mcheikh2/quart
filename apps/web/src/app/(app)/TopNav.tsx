'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import s from './shell.module.css';

export interface NavLink {
  href: string;
  label: string;
}

/** The app's pages, the current one underlined. Only pages the viewer's role can use. */
export function TopNav({ links, label }: { links: NavLink[]; label: string }) {
  const pathname = usePathname();
  return (
    <nav className={s.nav} aria-label={label}>
      {links.map(({ href, label: text }) => {
        const on = pathname === href || pathname.startsWith(`${href}/`);
        return (
          <Link
            key={href}
            href={href}
            className={on ? `${s.link} ${s.on}` : s.link}
            aria-current={on ? 'page' : undefined}
          >
            {text}
          </Link>
        );
      })}
    </nav>
  );
}
