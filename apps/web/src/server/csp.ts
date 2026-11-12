/**
 * The web app's Content-Security-Policy (Plan 3C, spec §5.3 "cookie isolation"): a strict,
 * nonce-based policy on every page, so a script-injection bug can't reach Clerk's `__session`
 * cookie (domain-wide and readable by scripts) or a signed-in seller's session.
 *
 * - **Scripts** run only with this request's nonce (`'strict-dynamic'` lets those scripts load
 *   their own: Next's chunks, Clerk's script, Cloudflare's bot check). Next puts the nonce on its
 *   own scripts when it finds it in the request's policy (the proxy hands it on), and Clerk's
 *   provider reads it from `x-nonce`. Development adds `'unsafe-eval'` (React's dev tools need it).
 * - **Live mode** allows exactly the hosts Clerk's custom flows need (spec §4.2, Clerk's CSP
 *   guide): the instance's Frontend API host (from the publishable key), Cloudflare's bot check
 *   (`challenges.cloudflare.com`), Clerk's bot protection (`*.protect.clerk.com`), Clerk's images
 *   (`img.clerk.com`), `blob:` workers, and Clerk's telemetry. **Fake mode** allows none of them:
 *   `'self'` and the nonce only.
 * - **Styles** keep `'unsafe-inline'`: pages render `style` attributes (bar widths, charts) and
 *   Clerk's bot check styles itself. A nonce there would switch `'unsafe-inline'` off.
 * - **Never framed** (`frame-ancestors 'none'`), the seller area included; no plugins, no
 *   `<base>` elsewhere, forms post to this origin only.
 *
 * Pure and dependency-free: the proxy calls it on every request.
 */

export const CLERK_BOT_CHECK = 'https://challenges.cloudflare.com';
export const CLERK_PROTECT = 'https://*.protect.clerk.com';
export const CLERK_IMAGES = 'https://img.clerk.com';
export const CLERK_TELEMETRY = 'https://clerk-telemetry.com';

export type CspMode = 'fake' | 'live';

/**
 * The Frontend API host a Clerk publishable key names (`pk_test_` or `pk_live_`, then the host and
 * a `$`, in base64), or null for anything else. Only a plain host name passes, so nothing from the
 * environment can add a source or a directive to the policy.
 */
export function frontendApiFromPublishableKey(key: string | undefined | null): string | null {
  const match = /^pk_(?:test|live)_([A-Za-z0-9+/=_-]+)$/.exec(key?.trim() ?? '');
  if (!match) return null;
  let decoded: string;
  try {
    decoded = atob(match[1]!.replace(/-/g, '+').replace(/_/g, '/'));
  } catch {
    return null;
  }
  if (!decoded.endsWith('$')) return null;
  const host = decoded.slice(0, -1).toLowerCase();
  return /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(host) ? host : null;
}

/** A fresh nonce for one response: 16 random bytes, base64. */
export function newNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let raw = '';
  for (const b of bytes) raw += String.fromCharCode(b);
  return btoa(raw);
}

export interface CspInput {
  nonce: string;
  mode: CspMode;
  /** The Frontend API host (live mode); without it, no Frontend API source is listed. */
  frontendApi: string | null;
  /** `next dev`: React's development build needs `'unsafe-eval'`. */
  dev: boolean;
}

/** The policy's directives, in order (a test reads them back). */
export function cspDirectives({ nonce, mode, frontendApi, dev }: CspInput): Array<[string, string[]]> {
  const live = mode === 'live';
  const fapi = live && frontendApi ? [`https://${frontendApi}`] : [];
  return [
    ['default-src', ["'self'"]],
    [
      'script-src',
      [
        "'self'",
        `'nonce-${nonce}'`,
        "'strict-dynamic'",
        // for browsers without 'strict-dynamic' (CSP 2), the hosts Clerk's scripts come from
        ...(live ? [...fapi, CLERK_BOT_CHECK, CLERK_PROTECT] : []),
        ...(dev ? ["'unsafe-eval'"] : []),
      ],
    ],
    ['style-src', ["'self'", "'unsafe-inline'"]],
    ['img-src', ["'self'", 'data:', 'blob:', ...(live ? [CLERK_IMAGES] : [])]],
    ['font-src', ["'self'"]],
    // `:*` because a source with no port matches 443 only, and Clerk's protection uses others
    ['connect-src', ["'self'", ...(live ? [...fapi, `${CLERK_PROTECT}:*`, CLERK_TELEMETRY] : [])]],
    ['worker-src', ["'self'", ...(live ? ['blob:'] : [])]],
    ['frame-src', live ? [CLERK_BOT_CHECK, CLERK_PROTECT] : ["'none'"]],
    ['object-src', ["'none'"]],
    ['base-uri', ["'self'"]],
    ['form-action', ["'self'"]],
    ['frame-ancestors', ["'none'"]],
  ];
}

export function contentSecurityPolicy(input: CspInput): string {
  return cspDirectives(input)
    .map(([name, values]) => `${name} ${values.join(' ')}`)
    .join('; ');
}
