/**
 * What Quart reads from Clerk, and the seam every call goes through (spec §8). The live seam
 * (`clerk-live.ts`) and the fake (`clerk-fake.ts`) both implement `ClerkSeam`; `clerk.ts` picks
 * one. The mappers here are pure, so the suite checks them on Clerk's own JSON shapes.
 *
 * Privacy (spec §2): Clerk holds identity only. Nothing here ever sends Clerk time, activity, apps
 * or screenshots; the only metadata Quart writes is the sign-up's company fields (spec §5.1).
 */
import { IANAZone } from 'luxon';
import type { Locale } from '@quart/shared';

/** A Clerk user, as Quart needs it. */
export interface ClerkUserInfo {
  id: string;
  /** The primary address as Clerk has it (any case), or null. */
  primaryEmail: string | null;
  /** Whether that primary address is verified. Only a verified address links or accepts an invite. */
  emailVerified: boolean;
  /** First and last name, '' when Clerk has none. */
  name: string;
  /** The authenticator app (TOTP) is on. Required for the seller (spec §5.3). */
  totpEnabled: boolean;
  /** Written by the browser during sign-up: never trusted, only read as a draft. */
  unsafeMetadata: Record<string, unknown>;
}

/** A verified webhook, reduced to what Quart acts on (spec §4.3). */
export type ClerkEvent =
  | { type: 'user.updated'; user: ClerkUserInfo }
  | { type: 'user.deleted'; userId: string }
  /** Anything else (`session.*`, `user.created`, …): acknowledged, nothing done. */
  | { type: 'ignored'; eventType: string };

export interface ClerkSeam {
  /** The signed-in Clerk user of this web request, or null. */
  currentUserId(): Promise<string | null>;
  /**
   * A Clerk session token from elsewhere (the desktop's sign-in window): its user when the token is
   * genuine, unexpired, made for one of `authorizedParties` (its `azp`) and its session still
   * active; otherwise null. An empty `authorizedParties` is always null (Clerk itself would skip
   * the `azp` check). Never throws for a bad token.
   */
  verifySessionToken(token: string, opts: { authorizedParties: string[] }): Promise<{ userId: string } | null>;
  /** The Clerk user, or null when Clerk doesn't know the id. */
  getUser(id: string): Promise<ClerkUserInfo | null>;
  /** The Clerk user with this address, or null (`superadmin:grant` only). */
  findUserByEmail(email: string): Promise<ClerkUserInfo | null>;
  /**
   * Minutes since this web session last passed a second factor (the token's `fva[1]`, read
   * directly), or null when it never did or nobody is signed in.
   */
  secondFactorAgeMinutes(): Promise<number | null>;
  /** The event of a webhook request signed with Quart's signing secret. Throws for anything else. */
  verifyWebhook(req: Request): Promise<ClerkEvent>;
  /** Creates a Clerk user with a verified address (command line and seeds only); its id. */
  createUser(input: { email: string; password: string; name: string }): Promise<string>;
  /** Deletes a Clerk user (Plan 4's erase). Deleting one that is already gone is fine. */
  deleteUser(id: string): Promise<void>;
  /** Ends this web request's Clerk session. */
  signOut(): Promise<void>;
}

/** The fields of Clerk's `UserJSON` (webhooks, Backend API) that Quart reads. */
export interface ClerkUserJSON {
  id: string;
  first_name: string | null;
  last_name: string | null;
  primary_email_address_id: string | null;
  email_addresses: ReadonlyArray<{
    id: string;
    email_address: string;
    verification: { status: string } | null;
  }>;
  totp_enabled: boolean;
  unsafe_metadata?: Record<string, unknown> | null;
}

/** "First Last", trimmed; '' when neither is set. */
export function fullName(first: string | null | undefined, last: string | null | undefined): string {
  return [first, last]
    .map((part) => part?.trim() ?? '')
    .filter(Boolean)
    .join(' ');
}

export function userInfoFromJSON(json: ClerkUserJSON): ClerkUserInfo {
  const primary = json.email_addresses.find((e) => e.id === json.primary_email_address_id) ?? null;
  return {
    id: json.id,
    primaryEmail: primary?.email_address ?? null,
    emailVerified: primary?.verification?.status === 'verified',
    name: fullName(json.first_name, json.last_name),
    totpEnabled: json.totp_enabled === true,
    unsafeMetadata: json.unsafe_metadata ?? {},
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A verified webhook payload (`{ type, data }`) as the event Quart acts on. */
export function eventFromWebhook(payload: { type: string; data: unknown }): ClerkEvent {
  const data = payload.data;
  if (payload.type === 'user.updated' && isRecord(data) && typeof data.id === 'string' && Array.isArray(data.email_addresses)) {
    return { type: 'user.updated', user: userInfoFromJSON(data as unknown as ClerkUserJSON) };
  }
  if (payload.type === 'user.deleted' && isRecord(data) && typeof data.id === 'string' && data.id) {
    return { type: 'user.deleted', userId: data.id };
  }
  return { type: 'ignored', eventType: payload.type };
}

/**
 * The second factor's age from the session's factor-verification-age claim (`fva`, minutes since
 * the last first and second factor; -1 when never): `fva[1]`, or null.
 */
export function secondFactorAge(fva: readonly [number, number] | null | undefined): number | null {
  const age = fva?.[1];
  return typeof age === 'number' && Number.isFinite(age) && age >= 0 ? age : null;
}

/**
 * The company fields Quart's sign-up form leaves in the Clerk sign-up's `unsafeMetadata`
 * (`companyName`, `timezone`, `locale`), so an interrupted sign-up can be finished ("Terminer la
 * création de votre entreprise", spec §5.1). The browser wrote them: only well-formed values are
 * kept, and the finishing step validates them again.
 */
export interface SignupDraft {
  companyName: string;
  timezone: string | null;
  locale: Locale | null;
}

const MAX_COMPANY_NAME = 200;

export function signupDraftFrom(meta: Record<string, unknown> | null | undefined): SignupDraft | null {
  const name = typeof meta?.companyName === 'string' ? meta.companyName.trim() : '';
  if (!name || name.length > MAX_COMPANY_NAME) return null;
  const timezone = typeof meta?.timezone === 'string' && IANAZone.isValidZone(meta.timezone) ? meta.timezone : null;
  const locale = meta?.locale === 'fr' || meta?.locale === 'en' ? meta.locale : null;
  return { companyName: name, timezone, locale };
}

const MAX_PERSON_NAME = 200;

/**
 * The name typed in Quart's sign-up or invitation form, which the browser leaves in the Clerk
 * sign-up's `unsafeMetadata.ownerName` next to the draft (Plan 3C Task 3), so "Terminer la création
 * de votre entreprise" can bring it back. Clerk's own first and last name stay unset, so the Clerk
 * instance needs no name fields. A draft like the others: shown again, validated on submit.
 */
export function signupOwnerNameFrom(meta: Record<string, unknown> | null | undefined): string | null {
  const name = typeof meta?.ownerName === 'string' ? meta.ownerName.trim() : '';
  return name && name.length <= MAX_PERSON_NAME ? name : null;
}
