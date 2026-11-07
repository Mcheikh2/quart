import { t, type Locale } from '@quart/shared';

type Key = Parameters<typeof t>[1];

/** One of `one`/`many` by the language's rule (French counts 0 and 1 as singular). */
export function plural(locale: Locale, count: number, one: Key, many: Key): string {
  const singular = locale === 'fr' ? count < 2 : count === 1;
  return t(locale, singular ? one : many, { count });
}
