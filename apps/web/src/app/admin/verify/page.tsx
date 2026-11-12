import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { t } from '@quart/shared';
import { Sheet } from '@/components/Sheet';
import { cx } from '@/components/cx';
import { ADMIN_PATHS, getAdminAccess } from '@/server/admin/require-admin';
import { getRequestLocale } from '@/server/locale';
import auth from '../../(auth)/auth.module.css';
import { SignInFrame } from '../SignInFrame';
import a from '../admin.module.css';
import { VerifyForm } from './VerifyForm';

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'admin.verify.title') };
}

/**
 * The code step every 12 hours (`VerifyForm`): only for a seller with the authenticator whose
 * session's second factor is missing or older than 12 hours. Anyone else goes where the session
 * stands.
 */
export default async function AdminVerifyPage() {
  const access = await getAdminAccess();
  if (access.kind !== 'verify') redirect(ADMIN_PATHS[access.kind]);
  const locale = await getRequestLocale();
  return (
    <SignInFrame locale={locale}>
      <Sheet as="div" className={cx(auth.sheet, a.narrow)}>
        <VerifyForm locale={locale} email={access.seller.email} />
      </Sheet>
    </SignInFrame>
  );
}
