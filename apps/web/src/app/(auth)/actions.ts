'use server';

/**
 * The sign-in pages' actions (Plan 3C). The password, the address check and the session are
 * Clerk's, through Clerk's custom flows in the browser (`clerk-flows.ts`); these actions only make
 * what Quart keeps, for the Clerk user signed in on THIS request, as Clerk has it now (asked here,
 * never taken from the browser):
 *
 * - `completeSignupAction`: the company, its owner and the owner membership (idempotent);
 * - `acceptInviteAction` / `acceptPendingInviteAction`: the membership an invitation offers, only
 *   for the Clerk account whose VERIFIED address is the invited one;
 * - `logoutAction`: ends the Clerk session (the account menu's form without JS; with JS, the
 *   browser signs out through Clerk itself).
 */
import { redirect } from 'next/navigation';
import { getClerk } from '@/server/auth/clerk';
import { clerkUser, forgetClerkUser } from '@/server/auth/clerk-users';
import { resolveClerkUser } from '@/server/auth/viewer';
import { acceptInviteFlow, completeSignupFlow, type FlowContext, type FlowResult } from '@/server/auth-flows';
import { getDb } from '@/server/db/client';
import type { InviteRef } from '@/server/invites';
import { getRequestLocale } from '@/server/locale';
import type { FormState } from './form-state';

/** Entered values to show again after an error. A password is never one of them. */
function keep(form: FormData, keys: string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const key of keys) {
    const v = form.get(key);
    if (typeof v === 'string') values[key] = v;
  }
  return values;
}

function failed(res: Extract<FlowResult, { ok: false }>, form: FormData, keys: string[]): FormState {
  const state: FormState = { error: res.error, values: keep(form, keys) };
  if (res.field) state.field = res.field;
  return state;
}

/**
 * The signed-in Clerk user, fresh from Clerk (its cached copy is dropped first, so an address
 * verified or changed a moment ago counts), with the request's locale; `signedOut` where nobody is.
 */
async function signedInContext(signedOut: string): Promise<FlowContext> {
  const clerkUserId = await getClerk().currentUserId();
  if (!clerkUserId) redirect(signedOut);
  forgetClerkUser(clerkUserId);
  const now = new Date();
  const locale = await getRequestLocale();
  const info = await clerkUser(clerkUserId, now);
  if (!info) redirect(signedOut);
  return { locale, now, clerkUser: info };
}

const COMPANY_FIELDS = ['companyName', 'ownerName', 'timezone', 'locale'];

export async function completeSignupAction(_prev: FormState, form: FormData): Promise<FormState> {
  const ctx = await signedInContext('/login');
  const res = await completeSignupFlow(await getDb(), form, ctx);
  if (!res.ok) return failed(res, form, COMPANY_FIELDS);
  redirect('/today');
}

async function acceptAs(ref: InviteRef, ctx: FlowContext, form: FormData): Promise<FormState> {
  const res = await acceptInviteFlow(await getDb(), ref, form, ctx);
  if (!res.ok) return failed(res, form, ['name']);
  redirect('/today');
}

/** The invitation behind a link (`/invite/<token>`), for the signed-in Clerk user. */
export async function acceptInviteAction(token: string, _prev: FormState, form: FormData): Promise<FormState> {
  const ctx = await signedInContext(`/invite/${encodeURIComponent(token)}`);
  return acceptAs({ token }, ctx, form);
}

/**
 * The pending invitation for the signed-in account's verified address (`/finish`, after a sign-in
 * with no Quart user yet). Quart finds the invite itself; nothing the browser posts names it.
 */
export async function acceptPendingInviteAction(_prev: FormState, form: FormData): Promise<FormState> {
  const ctx = await signedInContext('/login');
  const known = await resolveClerkUser(await getDb(), ctx.clerkUser.id, ctx.now);
  if (known.kind !== 'no_user' || !known.pendingInvite) redirect(known.kind === 'no_user' ? '/finish' : '/');
  return acceptAs({ inviteId: known.pendingInvite }, ctx, form);
}

export async function logoutAction(): Promise<void> {
  await getClerk().signOut();
  redirect('/login');
}
