import Link from 'next/link';
import s from './Tabs.module.css';

export interface TabItem {
  href: string;
  label: string;
  current: boolean;
  /** A number after the label (rows behind the tab, for instance). */
  count?: number;
}

/**
 * Top navigation as in the kit: links, the current one in graphite with a cobalt underline and
 * `aria-current="page"`. It stretches to its container's height, so in a 56 px bar the underline
 * sits on the bar's bottom rule.
 */
export function Tabs({ label, items }: { label: string; items: TabItem[] }) {
  return (
    <nav className={s.tabs} aria-label={label}>
      {items.map((item) => (
        <Link
          key={item.href}
          href={item.href}
          className={s.tab}
          aria-current={item.current ? 'page' : undefined}
        >
          {item.label}
          {item.count !== undefined && <span className={s.count}>{item.count}</span>}
        </Link>
      ))}
    </nav>
  );
}
