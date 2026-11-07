import { IANAZone } from 'luxon';
import { t, type Locale, type MessageKey } from '@quart/shared';
import { createSession, loginWithPassword, revokeSession } from '@/server/auth/sessions';
import { viewerFromToken } from '@/server/auth/viewer';
import { isValidEmail, MIN_PASSWORD_LENGTH, signUpCompany } from '@/server/companies';
import type { Db } from '@/server/db/client';
import { AppError } from '@/server/errors';
import { acceptInvite } from '@/server/invites';

export type FieldName = 'companyName' | 'ownerName' | 'name' | 'email' | 'password' | 'timezone';

/** `error` is already translated; `field` says where to show it (none: above the button). */
export type FlowResult =
  | { ok: true; token: string }
  | { ok: false; error: string; field?: FieldName };

export interface FlowContext {
  locale: Locale;
  now: Date;
}

function text(form: FormData, key: string): string {
  const v = form.get(key);
  return typeof v === 'string' ? v : '';
}

function fail(ctx: FlowContext, key: MessageKey, field?: FieldName): FlowResult {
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

async function webToken(db: Db, userId: string, now: Date): Promise<string> {
  return (await createSession(db, userId, { kind: 'web', now })).token;
}

export async function signUpFlow(db: Db, form: FormData, ctx: FlowContext): Promise<FlowResult> {
  const companyName = text(form, 'companyName').trim();
  const ownerName = text(form, 'ownerName').trim();
  const email = text(form, 'email').trim();
  const password = text(form, 'password');
  const timezone = text(form, 'timezone');
  const chosen = text(form, 'locale');
  const locale: Locale = chosen === 'fr' || chosen === 'en' ? chosen : ctx.locale;

  if (!companyName) return fail(ctx, 'auth.error.companyName', 'companyName');
  if (!ownerName) return fail(ctx, 'auth.error.name', 'ownerName');
  if (!isValidEmail(email)) return fail(ctx, 'auth.error.email', 'email');
  if (password.length < MIN_PASSWORD_LENGTH) return fail(ctx, 'auth.error.password', 'password');
  if (!IANAZone.isValidZone(timezone)) return fail(ctx, 'auth.error.timezone', 'timezone');

  try {
    const { userId } = await signUpCompany(db, {
      companyName,
      ownerName,
      email,
      password,
      locale,
      timezone,
      now: ctx.now,
    });
    return { ok: true, token: await webToken(db, userId, ctx.now) };
  } catch (err) {
    return fromAppError(err, ctx);
  }
}

export async function loginFlow(db: Db, form: FormData, ctx: FlowContext): Promise<FlowResult> {
  const found = await loginWithPassword(db, text(form, 'email'), text(form, 'password'));
  if (!found) return fail(ctx, 'auth.invalid', 'password');

  const token = await webToken(db, found.userId, ctx.now);
  // A deactivated member (or one without a company) must not get a web session.
  if (!(await viewerFromToken(db, token, ctx.now, { kind: 'web' }))) {
    await revokeSession(db, token);
    return fail(ctx, 'auth.deactivated', 'password');
  }
  return { ok: true, token };
}

export async function acceptInviteFlow(
  db: Db,
  inviteToken: string,
  form: FormData,
  ctx: FlowContext,
): Promise<FlowResult> {
  const name = text(form, 'name').trim();
  const password = text(form, 'password');
  if (!name) return fail(ctx, 'auth.error.name', 'name');
  if (password.length < MIN_PASSWORD_LENGTH) return fail(ctx, 'auth.error.password', 'password');

  try {
    const { userId } = await acceptInvite(db, {
      token: inviteToken,
      name,
      password,
      locale: ctx.locale,
      now: ctx.now,
    });
    return { ok: true, token: await webToken(db, userId, ctx.now) };
  } catch (err) {
    // The invite form has no email field, so this one is a form-level message.
    if (err instanceof AppError && err.code === 'email_taken') {
      return fail(ctx, 'auth.error.inviteEmailTaken');
    }
    return fromAppError(err, ctx);
  }
}
