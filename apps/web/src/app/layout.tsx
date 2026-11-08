import type { Metadata } from 'next';
import { t } from '@quart/shared';
import { getRequestLocale } from '@/server/locale';
import { archivo } from './fonts';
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
    <html lang={locale} className={archivo.variable}>
      <body>{children}</body>
    </html>
  );
}
