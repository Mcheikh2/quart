import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { t } from '@quart/shared';
import { ADMIN_PATHS, getAdminAccess } from '@/server/admin/require-admin';
import { getRequestLocale } from '@/server/locale';
import { SignInFrame } from '../SignInFrame';
import { SetupFlow } from './SetupFlow';

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'admin.setup.title') };
}

/**
 * The authenticator's setup on Clerk (`SetupFlow`): only for a seller signed in to Clerk whose
 * account has no authenticator yet. Anyone else goes where the session stands.
 */
export default async function AdminSetupPage() {
  const access = await getAdminAccess();
  if (access.kind !== 'setup') redirect(ADMIN_PATHS[access.kind]);
  const locale = await getRequestLocale();
  return (
    <SignInFrame locale={locale}>
      <SetupFlow locale={locale} email={access.seller.email} />
    </SignInFrame>
  );
}
