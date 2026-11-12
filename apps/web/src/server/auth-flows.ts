/**
 * The sign-in pages' server side, as translated results. Since Plan 3C the person's account,
 * password, address check and session are Clerk's, done in the browser by Clerk's custom flows
 * (`app/(auth)/clerk-flows.ts`). What is left for Quart is to make the company or the membership
 * for the signed-in Clerk user, and these flows do that for `ctx.clerkUser`: the Clerk user as
 * Clerk has it now (asked on the server, never taken from the browser). Its VERIFIED primary
 * address is the person's address; a form's `email` field is never read.
 */
import { IANAZone } from 'luxon';
import { t, type Locale, type MessageKey } from '@quart/shared';
import type { ClerkUserInfo } from '@/server/auth/clerk-types';
import { normalizeEmail } from '@/server/auth/sessions';
import { resolveClerkUser } from '@/server/auth/viewer';
import { signUpCompany } from '@/server/companies';
import type { Db } from '@/server/db/client';
import { AppError } from '@/server/errors';
import { acceptInvite, invitedAddress, type InviteRef } from '@/server/invites';

export type FieldName = 'companyName' | 'ownerName' | 'name' | 'email' | 'password' | 'timezone';

/** `error` is already translated; `field` says where to show it (none: above the button). */
export type FlowResult =
  | { ok: true; userId: string }
  | { ok: false; error: string; field?: FieldName };

export interface FlowContext {
  locale: Locale;
  now: Date;
  /** The signed-in Clerk user the flow acts for, as Clerk has it now. */
  clerkUser: ClerkUserInfo;
}

function text(form: FormData, key: string): string {
  const v = form.get(key);
  return typeof v === 'string' ? v : '';
}

function fail(
  ctx: Pick<FlowContext, 'locale'>,
  key: MessageKey,
  field?: FieldName,
  vars?: Record<string, string>,
): FlowResult {
  const error = t(ctx.locale, key, vars);
  return field ? { ok: false, field, error } : { ok: false, error };
}

const isUniqueViolation = (err: unknown) =>
  (err as { code?: unknown } | null)?.code === '23505' ||
  (err as { cause?: { code?: unknown } } | null)?.cause?.code === '23505';

/** Every code the sign-up and invite services can throw, as a translated message. */
function fromAppError(err: unknown, ctx: FlowContext): FlowResult {
  if (!(err instanceof AppError)) throw err;
  switch (err.code) {
    case 'email_taken':
      return fail(ctx, 'auth.error.emailTaken');
    case 'email_unverified':
      return fail(ctx, 'auth.error.emailUnverified');
    case 'already_member':
      return fail(ctx, 'auth.error.alreadyMember');
    case 'invite_expired':
      return fail(ctx, 'auth.error.inviteExpired');
    case 'invite_used':
      return fail(ctx, 'auth.error.inviteUsed');
    case 'not_found':
      return fail(ctx, 'auth.error.inviteNotFound');
    default: // validation (already checked field by field) and anything unexpected
      return fail(ctx, 'auth.generic');
  }
}

/**
 * Creates the company, its owner (linked to the Clerk user, with the Clerk user's verified
 * address) and the owner membership: the end of a sign-up, right after the email code, or
 * "Terminer la création de votre entreprise". Idempotent per Clerk user: once the account has a
 * Quart user, a second submit (a double click, a retry, two tabs) makes nothing and succeeds.
 */
export async function completeSignupFlow(db: Db, form: FormData, ctx: FlowContext): Promise<FlowResult> {
  const { clerkUser } = ctx;
  if (!clerkUser.emailVerified || !clerkUser.primaryEmail) return fail(ctx, 'auth.error.emailUnverified');

  /** What the account already is to Quart: its company (done), deactivated, a seller, or nothing yet. */
  const already = async (): Promise<FlowResult | null> => {
    const known = await resolveClerkUser(db, clerkUser.id, ctx.now);
    if (known.kind === 'viewer') return { ok: true, userId: known.viewer.userId };
    if (known.kind === 'deactivated') return fail(ctx, 'auth.deactivated');
    if (known.kind === 'super_admin') return fail(ctx, 'auth.generic');
    return null;
  };
  const done = await already();
  if (done) return done;

  const companyName = text(form, 'companyName').trim();
  const ownerName = text(form, 'ownerName').trim();
  const timezone = text(form, 'timezone');
  const chosen = text(form, 'locale');
  const locale: Locale = chosen === 'fr' || chosen === 'en' ? chosen : ctx.locale;

  if (!companyName) return fail(ctx, 'auth.error.companyName', 'companyName');
  if (!ownerName) return fail(ctx, 'auth.error.name', 'ownerName');
  if (!IANAZone.isValidZone(timezone)) return fail(ctx, 'auth.error.timezone', 'timezone');

  try {
    const { userId } = await signUpCompany(db, {
      companyName,
      ownerName,
      email: normalizeEmail(clerkUser.primaryEmail),
      clerkUserId: clerkUser.id,
      locale,
      timezone,
      now: ctx.now,
    });
    return { ok: true, userId };
  } catch (err) {
    // The same account a moment earlier (two submits at once) made its company: done. Otherwise
    // another Quart account holds the address (a seller, never linked by address).
    if ((err instanceof AppError && err.code === 'email_taken') || isUniqueViolation(err)) {
      return (await already()) ?? fail(ctx, 'auth.error.emailTaken');
    }
    return fromAppError(err, ctx);
  }
}

/** Joins the invite's company as the signed-in Clerk user (see `acceptInvite` for who may). */
export async function acceptInviteFlow(db: Db, ref: InviteRef, form: FormData, ctx: FlowContext): Promise<FlowResult> {
  const name = text(form, 'name').trim();
  if (!name) return fail(ctx, 'auth.error.name', 'name');

  try {
    const { userId } = await acceptInvite(db, { ...ref, name, clerkUser: ctx.clerkUser, locale: ctx.locale, now: ctx.now });
    return { ok: true, userId };
  } catch (err) {
    if (err instanceof AppError && err.code === 'invite_wrong_email') {
      // the link's holder may see the address it was sent to: it's in the invite page already
      const email = await invitedAddress(db, ref);
      return email ? fail(ctx, 'auth.error.inviteWrongEmail', undefined, { email }) : fail(ctx, 'auth.error.inviteNotFound');
    }
    // The address belongs to an account in another company: the invite form has no email field.
    if (err instanceof AppError && err.code === 'email_taken') return fail(ctx, 'auth.error.inviteEmailTaken');
    return fromAppError(err, ctx);
  }
}
