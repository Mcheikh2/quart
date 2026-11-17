/**
 * Where the tracker gets a Clerk session token to trade for a Quart device key (Plan 3C, spec
 * §4.2). The tracker depends on this interface only:
 * - 6b's sign-in window (`@clerk/electron` in its own sandboxed window on `quart-auth://app`)
 *   implements it for real;
 * - a development build can use a fake one (`fake-clerk-token-source.ts`) against a fake-mode web.
 *
 * A token is used once, at once: it lasts about a minute, and it is never stored or logged.
 */
export interface ClerkTokenSource {
  /**
   * Runs the sign-in (the window, or a Clerk session that is still signed in) and resolves with
   * a fresh session token, made for the desktop's origin. Rejects with `SignInCancelled` when the
   * person closes the sign-in, with a `QuartNetworkError` when it can't be reached, and with any
   * other error when it fails. Called again for each attempt: a retry always takes a new token.
   */
  getToken(): Promise<string>
  /** Ends the Clerk session (sign-out, or an account that can't sign in here). Best effort. */
  signOut(): Promise<void>
}

/** The person closed the sign-in: not an error, nothing to say. */
export class SignInCancelled extends Error {
  constructor() {
    super('The sign-in was closed')
    this.name = 'SignInCancelled'
  }
}

export const isSignInCancelled = (e: unknown): e is SignInCancelled => e instanceof SignInCancelled

/** Until 6b's sign-in window exists, a build without the fake has no way to sign in. */
export const NO_CLERK_SIGN_IN: ClerkTokenSource = {
  getToken: async () => {
    throw new Error('the Clerk sign-in window is not built yet (Plan 3C Task 6b)')
  },
  signOut: async () => undefined,
}

/**
 * The token source of this build: the fake one in a development build started with
 * `QUART_FAKE_CLERK=1` (signing in as `QUART_DEV_EMAIL`), otherwise the real sign-in.
 *
 * `import.meta.env.DEV` is replaced with `false` in a production build, so the branch and the
 * fake's module are dropped from it entirely (test/dev-only.test.tsx checks the bundle).
 */
export async function clerkTokenSource(
  env: Record<string, string | undefined>,
  opts: { baseUrl: () => string },
): Promise<ClerkTokenSource> {
  if (import.meta.env.DEV && env['QUART_FAKE_CLERK'] === '1') {
    const { createFakeClerkTokenSource } = await import('./fake-clerk-token-source')
    return createFakeClerkTokenSource({
      baseUrl: opts.baseUrl,
      email: env['QUART_DEV_EMAIL']?.trim() ?? '',
      password: env['QUART_DEV_PASSWORD'] || undefined,
    })
  }
  return NO_CLERK_SIGN_IN
}
