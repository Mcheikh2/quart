/**
 * The desktop's sign-in, from a Clerk token to a Quart device key (Plan 3C, spec §4.2): the
 * token source signs the person in to Clerk, and `POST /api/v1/auth/device-exchange` trades the
 * token for a device key and `me`. What the exchange refuses is branched on by its error CODE
 * (four codes share 401).
 *
 * Everything here is a sign-in result. A 401 from the exchange is never "the device key was
 * revoked": no device key is in use yet, and the tracker's revoked-key sign-out never sees it.
 */
import {
  DEVICE_EXCHANGE_ERRORS,
  type DeviceExchangeError,
  type DeviceExchangeRequest,
  type DeviceInfo,
  type DeviceLoginResponse,
} from '@quart/shared'
import { QuartApiError, QuartNetworkError } from '../api/errors'
import { isSignInCancelled, type ClerkTokenSource } from './clerk-token-source'

/** Why a sign-in ended without a device key. `generic` covers `validation`, `internal` and the unexpected. */
export type ClerkSignInFailure = 'cancelled' | 'offline' | 'generic' | Exclude<DeviceExchangeError, 'validation'>

export type ClerkSignInResult = { ok: true; login: DeviceLoginResponse } | { ok: false; failure: ClerkSignInFailure }

export interface ClerkSignInDeps {
  source: ClerkTokenSource
  exchange: (req: DeviceExchangeRequest) => Promise<DeviceLoginResponse>
  device: DeviceInfo
  /** Ends the Clerk session: best effort, bounded, never throws. */
  endClerkSession: () => Promise<void>
  log: (message: string) => void
}

/**
 * Refusals that name the account (it exists, but can't track here). Clerk's session is ended,
 * so the next sign-in shows the form and can use another account.
 */
const ACCOUNT_REFUSALS: ReadonlySet<ClerkSignInFailure> = new Set([
  'account_incomplete',
  'account_deactivated',
  'seller_account',
  'company_suspended',
])

/**
 * Signs in once. A token refused as `unauthorized` (it expired on the way, or its Clerk session
 * ended) starts the sign-in again, once, with a fresh token; refused again, the attempt ends.
 * `clerk_unavailable`, offline and the generic failures keep Clerk's session, so the person's
 * retry (a new `signInWithClerk`) takes a fresh token without signing in to Clerk again.
 */
export async function signInWithClerk(deps: ClerkSignInDeps): Promise<ClerkSignInResult> {
  for (let attempt = 1; ; attempt++) {
    let clerkToken: string
    try {
      clerkToken = await deps.source.getToken()
    } catch (e) {
      if (isSignInCancelled(e)) return fail('cancelled')
      if (e instanceof QuartNetworkError) return fail('offline')
      deps.log(`Sign-in failed: no Clerk token (${describe(e)})`)
      return fail('generic')
    }
    let login: DeviceLoginResponse
    try {
      login = await deps.exchange({ clerkToken, ...deps.device })
    } catch (e) {
      const failure = exchangeFailure(e)
      if (failure === 'unauthorized' && attempt === 1) continue
      if (failure === 'unauthorized' || ACCOUNT_REFUSALS.has(failure)) await deps.endClerkSession()
      // Only the error's class and code: never the request, which holds the token.
      if (failure === 'generic') deps.log(`Sign-in failed: ${describe(e)}`)
      return fail(failure)
    }
    if (!isLogin(login)) {
      deps.log('Sign-in failed: the exchange answered without a device key')
      return fail('generic')
    }
    return { ok: true, login }
  }
}

const fail = (failure: ClerkSignInFailure): ClerkSignInResult => ({ ok: false, failure })

const KNOWN = new Set<string>(DEVICE_EXCHANGE_ERRORS)

function exchangeFailure(e: unknown): ClerkSignInFailure {
  if (e instanceof QuartNetworkError) return 'offline'
  if (e instanceof QuartApiError && KNOWN.has(e.code) && e.code !== 'validation') {
    return e.code as Exclude<DeviceExchangeError, 'validation'>
  }
  return 'generic'
}

function isLogin(v: unknown): v is DeviceLoginResponse {
  const r = v as Partial<DeviceLoginResponse> | null
  return typeof r?.token === 'string' && r.token !== '' && typeof r.me?.user?.id === 'string' && typeof r.me.company === 'object'
}

/** An error's class and message, without its cause (a request's body is never part of it). */
export function describe(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message}` : 'unknown error'
}
