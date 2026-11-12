import { isPlainEmail } from '@/server/email';

/** The app's public address, without a trailing slash. */
export const APP_URL = (process.env.APP_URL ?? 'http://localhost:3000').replace(/\/+$/, '');

/** The desktop app's default `QUART_SELLER_CONTACT`, so both say the same address in development. */
const DEV_SELLER_CONTACT = 'contact@quart.app';

/** The last unusable value warned about, so development says it once, not on every request. */
let warnedSellerContact: string | undefined;

/**
 * The seller's address (`SELLER_CONTACT_EMAIL`), on the suspended page and in the seat-limit
 * message (spec §5.3a). Read at first use, not at start-up, so `next build` runs without it.
 *
 * It must be one plain address, because it goes into `mailto:` links as it stands: a typo, a
 * second address, a display name or `?subject=…` would make a broken or surprising link. In
 * production a missing or unusable value fails the page rather than show customers a made-up
 * address; in development it falls back to the default, with a warning.
 */
export function sellerContactEmail(): string {
  const value = process.env.SELLER_CONTACT_EMAIL?.trim();
  if (value && isPlainEmail(value)) return value;
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      value
        ? 'SELLER_CONTACT_EMAIL must be one plain email address (like contact@quart.app)'
        : 'SELLER_CONTACT_EMAIL is required in production',
    );
  }
  if (value && warnedSellerContact !== value) {
    warnedSellerContact = value;
    console.warn(
      `[env] SELLER_CONTACT_EMAIL is not one plain email address; using ${DEV_SELLER_CONTACT} instead.`,
    );
  }
  return DEV_SELLER_CONTACT;
}
