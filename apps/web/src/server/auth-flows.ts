/**
 * The sign-up and invite forms' server side, as translated results. Since Plan 3C Quart has no
 * passwords and no web sessions of its own: the person's account, address check and session are
 * Clerk's, and each flow is told which Clerk user it acts for (`ctx.clerkUserId`). Plan 3C Task 3
 * calls them from the Clerk-backed actions, once Clerk's custom flow has verified the address.
 */
import { IANAZone } from 'luxon';
import { t, type Locale, type MessageKey } from '@quart/shared';
import { isValidEmail, signUpCompany } from '@/server/companies';
import type { Db } from '@/server/db/client';
import { AppError } from '@/server/errors';
import { acceptInvite } from '@/server/invites';

export type FieldName = 'companyName' | 'ownerName' | 'name' | 'email' | 'password' | 'timezone';

/** `error` is already translated; `field` says where to show it (none: above the button). */
export type FlowResult =
  | { ok: true; userId: string }
  | { ok: false; error: string; field?: FieldName };

export interface FlowContext {
  locale: Locale;
  now: Date;
  /** The Clerk user the flow acts for. */
  clerkUserId: string;
}

function text(form: FormData, key: string): string {
  const v = form.get(key);
  return typeof v === 'string' ? v : '';
}

function fail(ctx: Pick<FlowContext, 'locale'>, key: MessageKey, field?: FieldName): FlowResult {
  return field
    ? { ok: false, field, error: t(ctx.locale, key) }
    : { ok: false, error: t(ctx.locale, key) };
}

/** Every code the sign-up and invite services can throw, as a translated message. */
function fromAppError(err: unknown, ctx: FlowContext): FlowResult {
  if (!(err instanceof AppError)) throw err;
  switch (err.code) {
    case 'email_taken':
      return fail(ctx, 'auth.error.emailTaken', 'email');
    case 'invite_expired':
      return fail(ctx, 'auth.error.inviteExpired');
    case 'invite_used':
      return fail(ctx, 'auth.error.inviteUsed');
    case 'not_found':
      return fail(ctx, 'auth.error.inviteNotFound');
    default: // validation (already checked field by field above) and anything unexpected
      return fail(ctx, 'auth.generic');
  }
}

export async function signUpFlow(db: Db, form: FormData, ctx: FlowContext): Promise<FlowResult> {
  const companyName = text(form, 'companyName').trim();
  const ownerName = text(form, 'ownerName').trim();
  const email = text(form, 'email').trim();
  const timezone = text(form, 'timezone');
  const chosen = text(form, 'locale');
  const locale: Locale = chosen === 'fr' || chosen === 'en' ? chosen : ctx.locale;

  if (!companyName) return fail(ctx, 'auth.error.companyName', 'companyName');
  if (!ownerName) return fail(ctx, 'auth.error.name', 'ownerName');
  if (!isValidEmail(email)) return fail(ctx, 'auth.error.email', 'email');
  if (!IANAZone.isValidZone(timezone)) return fail(ctx, 'auth.error.timezone', 'timezone');

  try {
    const { userId } = await signUpCompany(db, {
      companyName,
      ownerName,
      email,
      clerkUserId: ctx.clerkUserId,
      locale,
      timezone,
      now: ctx.now,
    });
    return { ok: true, userId };
  } catch (err) {
    return fromAppError(err, ctx);
  }
}

export async function acceptInviteFlow(
  db: Db,
  inviteToken: string,
  form: FormData,
  ctx: FlowContext,
): Promise<FlowResult> {
  const name = text(form, 'name').trim();
  if (!name) return fail(ctx, 'auth.error.name', 'name');

  try {
    const { userId } = await acceptInvite(db, {
      token: inviteToken,
      name,
      clerkUserId: ctx.clerkUserId,
      locale: ctx.locale,
      now: ctx.now,
    });
    return { ok: true, userId };
  } catch (err) {
    // The invite form has no email field, so this one is a form-level message.
    if (err instanceof AppError && err.code === 'email_taken') {
      return fail(ctx, 'auth.error.inviteEmailTaken');
    }
    return fromAppError(err, ctx);
  }
}
