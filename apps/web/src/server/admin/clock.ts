import type { Locale } from '@quart/shared';

/**
 * The seller team's time zone. Times on the seller screens (when a lock ends, when the sign-in
 * step expires, when the session ends) are shown in it; Task 11 counts "this week" in it too.
 */
export const ADMIN_TIMEZONE = 'Europe/Paris';

/** "14:47": a 24-hour time in the seller's time zone. */
export function adminTime(at: Date, locale: Locale): string {
  return new Intl.DateTimeFormat(locale === 'fr' ? 'fr-FR' : 'en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: ADMIN_TIMEZONE,
  }).format(at);
}
