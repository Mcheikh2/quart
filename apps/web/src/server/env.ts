import { DEFAULT_DESKTOP_ORIGIN } from '@quart/shared';
import { isPlainEmail } from '@/server/email';

/** The app's public address, without a trailing slash. */
export const APP_URL = (process.env.APP_URL ?? 'http://localhost:3000').replace(/\/+$/, '');

/**
 * The origin of the desktop's sign-in window (`QUART_DESKTOP_ORIGIN`, default `quart-auth://app`),
 * without a trailing slash: `device-exchange` accepts only Clerk session tokens made for it (their
 * `azp`). Read at each use. A blank value is the default, never "any origin".
 */
export function desktopOrigin(): string {
  return process.env.QUART_DESKTOP_ORIGIN?.trim().replace(/\/+$/, '') || DEFAULT_DESKTOP_ORIGIN;
}

/** The desktop app's default `QUART_SELLER_CONTACT`, so both say the same address in development. */
const DEV_SELLER_CONTACT = 'contact@quart.app';

/**
 * Which Clerk Quart talks to: the real one (`live`), or the fake (`fake`, for tests and keyless
 * local runs, set with `QUART_FAKE_CLERK=1`). Called at first use, by the request proxy and by
 * instrumentation's `register()`, so a misconfigured server fails at start-up and on every request
 * rather than half-working.
 *
 * - **Production** refuses fake mode, always (`NEXT_PHASE` included), and needs `CLERK_SECRET_KEY`,
 *   `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` and `CLERK_WEBHOOK_SIGNING_SECRET`. `next build` itself
 *   runs without the keys (Next sets `NEXT_PHASE` while building); the server it builds checks them.
 * - **Development and tests** take fake mode with no keys. Without it, they need the two keys, and
 *   say so, rather than let Clerk's keyless mode create an application over the network.
 */
export type ClerkMode = 'fake' | 'live';

const PRODUCTION_CLERK_KEYS = ['CLERK_SECRET_KEY', 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY', 'CLERK_WEBHOOK_SIGNING_SECRET'] as const;
const DEVELOPMENT_CLERK_KEYS = ['CLERK_SECRET_KEY', 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY'] as const;

const missing = (names: readonly string[]) => names.filter((name) => !process.env[name]?.trim());

export function clerkMode(): ClerkMode {
  const flag = process.env.QUART_FAKE_CLERK?.trim() ?? '';
  if (flag && flag !== '1') {
    throw new Error(`QUART_FAKE_CLERK must be unset or exactly QUART_FAKE_CLERK=1 (got "${flag}")`);
  }
  const fake = flag === '1';
  if (process.env.NODE_ENV === 'production') {
    // first, whatever else the environment says (NEXT_PHASE included: it is only read at run time)
    if (fake) throw new Error('QUART_FAKE_CLERK=1 is for tests and local runs: production refuses it');
    // `next build` runs without the keys; it never gets the fake either
    if (process.env.NEXT_PHASE === 'phase-production-build') return 'live';
    const absent = missing(PRODUCTION_CLERK_KEYS);
    if (absent.length > 0) throw new Error(`${absent.join(', ')} ${absent.length > 1 ? 'are' : 'is'} required in production`);
    return 'live';
  }
  if (fake) return 'fake';
  const absent = missing(DEVELOPMENT_CLERK_KEYS);
  if (absent.length > 0) {
    throw new Error(
      `No Clerk keys (${absent.join(', ')}): put the development instance's keys in apps/web/.env.local, ` +
        'or run without Clerk with QUART_FAKE_CLERK=1',
    );
  }
  return 'live';
}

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
