import { en } from './en';
import { fr } from './fr';

export type Locale = 'fr' | 'en';

type Widen<T> = T extends string ? string : { -readonly [K in keyof T]: Widen<T[K]> };
/** The shape every dictionary must have, derived from `en`. */
export type Messages = Widen<typeof en>;

type Paths<T, P extends string = ''> = {
  [K in keyof T & string]: T[K] extends string ? `${P}${K}` : Paths<T[K], `${P}${K}.`>;
}[keyof T & string];

export type MessageKey = Paths<typeof en>;

export { en, fr };

const dictionaries: Record<Locale, Messages> = { en, fr };

export function t(
  locale: Locale,
  key: MessageKey,
  vars?: Record<string, string | number>,
): string {
  let node: unknown = dictionaries[locale];
  for (const part of key.split('.')) {
    node = (node as Record<string, unknown> | undefined)?.[part];
  }
  const template = typeof node === 'string' ? node : key;
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (m, name: string) =>
    name in vars ? String(vars[name]) : m,
  );
}

export function pickLocale(acceptLanguage: string | null): Locale {
  const first = acceptLanguage?.split(',')[0]?.trim().toLowerCase() ?? '';
  return first.startsWith('fr') ? 'fr' : 'en';
}
