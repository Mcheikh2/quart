'use client';

import { useEffect, useRef } from 'react';
import { LogoutButton } from '../(auth)/flow-ui';
import s from './shell.module.css';

interface Props {
  initials: string;
  name: string;
  company: string;
  label: string;
  logout: string;
}

/**
 * The initials avatar and its menu: who is signed in, and log out. A <details>, so it opens
 * without JS; with JS, a click outside, Escape or the keyboard moving focus out closes it.
 */
export function AccountMenu({ initials, name, company, label, logout }: Props) {
  const ref = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    const onPointer = (e: PointerEvent) => {
      const menu = ref.current;
      if (menu?.open && !(e.target instanceof Node && menu.contains(e.target))) menu.open = false;
    };
    const onKey = (e: KeyboardEvent) => {
      const menu = ref.current;
      if (e.key !== 'Escape' || !menu?.open) return;
      menu.open = false;
      menu.querySelector('summary')?.focus();
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  return (
    <details
      ref={ref}
      className={s.account}
      // The keyboard left (Tab past the last item, or Shift+Tab past the avatar): close, so the menu
      // doesn't float over the page. Focus going nowhere (a click on the menu's text) leaves it to
      // the outside-click rule.
      onBlur={(e) => {
        const next = e.relatedTarget;
        if (next instanceof Node && !e.currentTarget.contains(next)) e.currentTarget.open = false;
      }}
    >
      <summary className={s.me} aria-label={label} title={name}>
        {initials}
      </summary>
      <div className={s.menu}>
        <div className={s.id}>
          <span className={s.avatar} aria-hidden="true">
            {initials}
          </span>
          <p>
            <b>{name}</b>
            <span>{company}</span>
          </p>
        </div>
        {/* signs out through Clerk in the browser (the form posts the server action without JS) */}
        <LogoutButton className={s.item}>{logout}</LogoutButton>
      </div>
    </details>
  );
}
