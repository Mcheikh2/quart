import { t, type Locale } from '@quart/shared';

type Key = Parameters<typeof t>[1];

/** `one` or `many` by the language's rule: French counts 0 and 1 as singular. */
export function pluralKey<K extends Key>(locale: Locale, count: number, one: K, many: K): K {
  const singular = locale === 'fr' ? count < 2 : count === 1;
  return singular ? one : many;
}

/**
 * One of `one`/`many` by the language's rule (French counts 0 and 1 as singular), with `{count}`
 * filled in, and any other placeholders from `vars`.
 */
export function plural(
  locale: Locale,
  count: number,
  one: Key,
  many: Key,
  vars: Record<string, string | number> = {},
): string {
  return t(locale, pluralKey(locale, count, one, many), { ...vars, count });
}
