import type { Metadata } from 'next';
import { headers } from 'next/headers';
import type { ReactNode } from 'react';
import { t } from '@quart/shared';
import { clerkMode } from '@/server/env';
import { getRequestLocale } from '@/server/locale';
import { ClerkFlowsProvider } from './(auth)/clerk-flows';
// Instrument Sans from the bundled file (no font request leaves the app), then the Graduation
// tokens, then the base styles that use them.
import '@quart/ui-tokens/fonts.css';
import '@quart/ui-tokens/tokens.css';
import './globals.css';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getRequestLocale();
  return {
    title: { default: 'Quart', template: '%s · Quart' },
    description: t(locale, 'meta.description'),
  };
}

/**
 * With the real Clerk, its provider around the page (rendered per request, with this response's
 * CSP nonce for its script). Fake mode never loads Clerk's code: the import is inside.
 */
async function ClerkRoot({ live, children }: { live: boolean; children: ReactNode }) {
  if (!live) return children;
  const { ClerkProvider } = await import('@clerk/nextjs');
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  return (
    <ClerkProvider dynamic nonce={nonce}>
      {children}
    </ClerkProvider>
  );
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  const locale = await getRequestLocale();
  const mode = clerkMode();
  return (
    <ClerkRoot live={mode === 'live'}>
      <html lang={locale}>
        <body>
          <ClerkFlowsProvider mode={mode}>{children}</ClerkFlowsProvider>
        </body>
      </html>
    </ClerkRoot>
  );
}
