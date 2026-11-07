import { cookies, headers } from 'next/headers';
import { pickLocale, type Locale } from '@quart/shared';
import { getWebViewer } from '@/server/web-session';

export const LOCALE_COOKIE = 'quart_locale';

export function isLocale(value: unknown): value is Locale {
  return value === 'fr' || value === 'en';
}

/** Logged-in user's locale, else the quart_locale cookie, else the Accept-Language header. */
export async function getRequestLocale(): Promise<Locale> {
  const viewer = await getWebViewer();
  if (viewer) return viewer.locale;
  const saved = (await cookies()).get(LOCALE_COOKIE)?.value;
  if (isLocale(saved)) return saved;
  return pickLocale((await headers()).get('accept-language'));
}
