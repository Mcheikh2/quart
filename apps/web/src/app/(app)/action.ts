import { t, type Locale } from '@quart/shared';
import type { Viewer } from '@/server/auth/viewer';
import { getDb, type Db } from '@/server/db/client';
import { AppError } from '@/server/errors';
import { requireWebViewer } from '@/server/web-session';

type Key = Parameters<typeof t>[1];

/** What a form action hands back to its form: nothing on success, or a translated message. */
export interface ActionState {
  error?: string;
}

/** The translated message for a service error. `validation` is the form's own wording, when it has one. */
export function errorMessage(locale: Locale, err: unknown, validation?: Key): string {
  if (err instanceof AppError) {
    switch (err.code) {
      case 'validation':
        return t(locale, validation ?? 'errors.validation');
      case 'forbidden':
      case 'unauthorized':
        return t(locale, 'errors.forbidden');
      case 'not_found':
        return t(locale, 'errors.notFound');
      case 'last_owner':
        return t(locale, 'errors.lastOwner');
      case 'role_not_manager':
        return t(locale, 'errors.roleNotManager');
      case 'already_member':
        return t(locale, 'team.error.alreadyMember');
      case 'company_read_only':
        return t(locale, 'errors.readOnly');
      case 'seat_limit':
        // createInvite sends the counts: { used, seats }.
        return t(locale, 'team.invite.seatLimit', err.details);
    }
  }
  return t(locale, 'errors.generic');
}

/** Next's redirect() and notFound() travel as errors; they must not be swallowed. */
function isControlFlow(err: unknown): boolean {
  const digest = (err as { digest?: unknown } | null)?.digest;
  return typeof digest === 'string' && digest.startsWith('NEXT_');
}

/**
 * Runs a form action as the signed-in viewer. A service error comes back as a translated message
 * instead of a crash; the services themselves re-check permissions.
 */
export async function runAction<T = void>(
  work: (ctx: { db: Db; viewer: Viewer; now: Date }) => Promise<T>,
  opts: { validation?: Key } = {},
): Promise<{ error: string } | { error?: undefined; value: T }> {
  const viewer = await requireWebViewer();
  try {
    return { value: await work({ db: await getDb(), viewer, now: new Date() }) };
  } catch (err) {
    if (isControlFlow(err)) throw err;
    if (!(err instanceof AppError)) console.error(err);
    return { error: errorMessage(viewer.locale, err, opts.validation) };
  }
}

export function text(form: FormData, key: string): string {
  const v = form.get(key);
  return typeof v === 'string' ? v : '';
}
