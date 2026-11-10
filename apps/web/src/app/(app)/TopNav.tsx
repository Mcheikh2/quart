'use client';

import { usePathname } from 'next/navigation';
import type { Locale } from '@quart/shared';
import { Tabs } from '@/components/Tabs';
import type { Role } from '@/server/role-rules';
import { navItems } from './nav';
import s from './shell.module.css';

/**
 * The top bar's tabs. Client-side because the layout does not re-render on navigation: the current
 * tab comes from the router's pathname, the list from the viewer's role (nav.ts).
 */
export function TopNav({ role, locale, label }: { role: Role; locale: Locale; label: string }) {
  const pathname = usePathname() ?? '';
  return (
    <div className={s.nav}>
      <Tabs label={label} items={navItems({ role }, pathname, locale)} />
    </div>
  );
}
