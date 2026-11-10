import type { Metadata } from 'next';
import { t } from '@quart/shared';
import { getRequestLocale } from '@/server/locale';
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

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const locale = await getRequestLocale();
  return (
    <html lang={locale}>
      <body>{children}</body>
    </html>
  );
}
