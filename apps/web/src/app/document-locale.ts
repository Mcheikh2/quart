import { useSyncExternalStore } from 'react';
import { pickLocale, type Locale } from '@quart/shared';

/** The page's language as the root layout wrote it in `<html lang>`, else the browser's. */
export function documentLocale(lang: string | undefined, browser: string | undefined): Locale {
  return pickLocale(lang || browser || null);
}

const noSubscribe = () => () => {};

/**
 * For the error pages, which are client components without the request: the language of the
 * page they replace. English on the server, which has no document.
 */
export function useDocumentLocale(): Locale {
  return useSyncExternalStore(
    noSubscribe,
    () => documentLocale(document.documentElement.lang, navigator.language),
    () => 'en',
  );
}
