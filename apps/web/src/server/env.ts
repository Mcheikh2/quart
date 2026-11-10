/** The app's public address, without a trailing slash. */
export const APP_URL = (process.env.APP_URL ?? 'http://localhost:3000').replace(/\/+$/, '');

/** The desktop app's default `QUART_SELLER_CONTACT`, so both say the same address in development. */
const DEV_SELLER_CONTACT = 'contact@quart.app';

/**
 * The seller's address (`SELLER_CONTACT_EMAIL`), on the suspended page and in the seat-limit
 * message (spec §5.3a). Read at first use, not at start-up, so `next build` runs without it; in
 * production a page that needs it fails rather than show customers a made-up address.
 */
export function sellerContactEmail(): string {
  const value = process.env.SELLER_CONTACT_EMAIL?.trim();
  if (value) return value;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('SELLER_CONTACT_EMAIL is required in production');
  }
  return DEV_SELLER_CONTACT;
}
