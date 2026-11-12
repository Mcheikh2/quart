import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { t } from '@quart/shared';
import { ADMIN_PATHS, getAdminAccess } from '@/server/admin/require-admin';
import { getClerk } from '@/server/auth/clerk';
import { forgetClerkUser } from '@/server/auth/clerk-users';
import { getRequestLocale } from '@/server/locale';
import { SignInFrame } from '../SignInFrame';
import { SetupFlow } from './SetupFlow';

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'admin.setup.title') };
}

/**
 * The authenticator's setup on Clerk (`SetupFlow`): only for a seller signed in to Clerk whose
 * account has no authenticator yet. Anyone else goes where the session stands.
 *
 * It asks Clerk afresh rather than trusting the server's minute-old answer: a seller whose
 * authenticator was just turned on (even if the setup's own hint never reached the server) is
 * sent on at once, never shown a new key for an account that already has one. It costs one Backend
 * API call per visit, for a seller only (anyone else is sent on before Clerk is asked).
 */
export default async function AdminSetupPage() {
  const clerkUserId = await getClerk().currentUserId();
  if (clerkUserId) forgetClerkUser(clerkUserId);
  const access = await getAdminAccess();
  if (access.kind !== 'setup') redirect(ADMIN_PATHS[access.kind]);
  const locale = await getRequestLocale();
  return (
    <SignInFrame locale={locale}>
      <SetupFlow locale={locale} email={access.seller.email} />
    </SignInFrame>
  );
}
