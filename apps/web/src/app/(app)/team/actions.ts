'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { AppError } from '@/server/errors';
import type { Role } from '@/server/db/schema';
import { createInvite, INVITE_DAYS, listPendingInvites } from '@/server/invites';
import { changeRole, deactivateMember } from '@/server/members';
import { createTeam, setTeamComposition } from '@/server/teams';
import { runAction, text, type ActionState, type MessageLink } from '../action';

/** `contact`: words of `error` that link to the seller (the seat limit's "contactez-nous"). */
export type InviteResult =
  | { ok: false; error: string; contact?: MessageLink }
  | { ok: true; email: string; url: string; days: number; reissued: boolean };

const INVITABLE = ['admin', 'manager', 'employee'] as const;
type Invitable = (typeof INVITABLE)[number];
const ROLES: readonly string[] = ['owner', 'admin', 'manager', 'employee'];

function invitable(role: string): Invitable {
  return (INVITABLE as readonly string[]).includes(role) ? (role as Invitable) : 'employee';
}

/** A refusal as the panel shows it: the sentence, and its link to the seller if it has one. */
function refused(res: { error: string; contact?: MessageLink }): InviteResult {
  return res.contact ? { ok: false, error: res.error, contact: res.contact } : { ok: false, error: res.error };
}

export async function inviteAction(form: FormData): Promise<InviteResult> {
  const res = await runAction(
    async ({ db, viewer, now }) => {
      const email = text(form, 'email');
      const invite = await createInvite(db, viewer, { email, role: invitable(text(form, 'role')), now });
      revalidatePath('/team');
      return { url: invite.url, email: email.trim().toLowerCase() };
    },
    { validation: 'team.error.email' },
  );
  if (res.error !== undefined) return refused(res);
  return { ok: true, email: res.value.email, url: res.value.url, days: INVITE_DAYS, reissued: false };
}

/** A pending invite's link cannot be shown again (only a hash is stored), so this issues a new one. */
export async function reissueInviteAction(inviteId: string): Promise<InviteResult> {
  const res = await runAction(async ({ db, viewer, now }) => {
    const pending = (await listPendingInvites(db, viewer, now)).find((i) => i.id === inviteId);
    if (!pending) throw new AppError('not_found', 404);
    const invite = await createInvite(db, viewer, {
      email: pending.email,
      role: invitable(pending.role),
      now,
    });
    revalidatePath('/team');
    return { url: invite.url, email: pending.email };
  });
  if (res.error !== undefined) return refused(res);
  return { ok: true, email: res.value.email, url: res.value.url, days: INVITE_DAYS, reissued: true };
}

export async function changeRoleAction(membershipId: string, role: string): Promise<ActionState> {
  const res = await runAction(async ({ db, viewer }) => {
    if (!ROLES.includes(role)) return;
    await changeRole(db, viewer, membershipId, role as Role);
    revalidatePath('/team');
  });
  return res.error !== undefined ? { error: res.error } : {};
}

export async function deactivateAction(form: FormData): Promise<ActionState> {
  const res = await runAction(
    async ({ db, viewer, now }) => {
      await deactivateMember(db, viewer, text(form, 'membershipId'), now);
    },
    { validation: 'team.error.selfDeactivate' },
  );
  if (res.error !== undefined) return { error: res.error };
  revalidatePath('/team');
  redirect('/team');
}

export async function createTeamAction(form: FormData): Promise<ActionState> {
  const res = await runAction(
    async ({ db, viewer }) => {
      await createTeam(db, viewer, text(form, 'name'));
      revalidatePath('/team');
    },
    { validation: 'team.error.teamName' },
  );
  return res.error !== undefined ? { error: res.error } : {};
}

export async function saveTeamAction(form: FormData): Promise<ActionState> {
  const res = await runAction(async ({ db, viewer }) => {
    const ids = (key: string) => form.getAll(key).filter((v): v is string => typeof v === 'string');
    await setTeamComposition(db, viewer, text(form, 'teamId'), {
      managerIds: ids('managers'),
      memberIds: ids('members'),
    });
  });
  if (res.error !== undefined) return { error: res.error };
  revalidatePath('/team');
  redirect('/team');
}
