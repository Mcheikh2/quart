import type { Metadata } from 'next';
import { t } from '@quart/shared';
import { Sheet } from '@/components/Sheet';
import { getRequestLocale } from '@/server/locale';
import s from '../../auth.module.css';

type Search = { searchParams: Promise<{ cancelled?: string | string[] }> };

const outcome = async (searchParams: Search['searchParams']) =>
  (await searchParams).cancelled === undefined ? 'done' : 'cancelled';

export async function generateMetadata({ searchParams }: Search): Promise<Metadata> {
  return {
    title: t(await getRequestLocale(), `auth.connect.${await outcome(searchParams)}Title`),
    robots: { index: false, follow: false },
  };
}

/**
 * Where the app sends the browser once it has its answer, so the code doesn't stay in the address
 * bar. It only says what happened, so it needs no session.
 */
export default async function ConnectDonePage({ searchParams }: Search) {
  const locale = await getRequestLocale();
  const end = await outcome(searchParams);
  return (
    <Sheet as="div" className={s.sheet}>
      <h1 className={s.title}>{t(locale, `auth.connect.${end}Title`)}</h1>
      <p className={s.lede}>{t(locale, `auth.connect.${end}Lede`)}</p>
    </Sheet>
  );
}
