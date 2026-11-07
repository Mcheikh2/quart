'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

const REFRESH_MS = 45_000;

/**
 * Re-renders the page from the server every 45 s while the tab is visible, and right away when
 * the tab comes back after a longer absence. Nothing animates, so reduced motion has nothing to
 * turn off.
 */
export function AutoRefresh() {
  const router = useRouter();

  useEffect(() => {
    let last = Date.now();
    const refresh = () => {
      last = Date.now();
      router.refresh();
    };
    const visible = () => document.visibilityState === 'visible';
    const timer = window.setInterval(() => {
      if (visible()) refresh();
    }, REFRESH_MS);
    const onVisibility = () => {
      if (visible() && Date.now() - last >= REFRESH_MS) refresh();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [router]);

  return null;
}
