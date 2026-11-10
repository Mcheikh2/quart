import type { Locale } from '@quart/shared';

/** U+00A0, NO-BREAK SPACE, spelt as an escape so no editor can turn it into a plain space unseen. */
const NBSP = '\u00a0';

/** "2 novembre" / "2 November", every space a no-break one so the day never wraps from the month. */
export function longDate(at: Date, timeZone: string, locale: Locale): string {
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', timeZone })
    .format(at)
    .replace(/\s/g, NBSP);
}
