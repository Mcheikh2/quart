import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { t } from '@quart/shared';
import { getAdmin } from '@/server/admin/require-admin';
import { getRequestLocale } from '@/server/locale';

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'admin.setup.title') };
}

/**
 * The authenticator's setup. Since Plan 3C the TOTP secret and the backup codes are Clerk's: Plan
 * 3C Task 4 brings this page back on Clerk's custom flow, with the approved screens (`SetupFlow`).
 * Until then a signed-in seller goes to /admin and anyone else to the login.
 */
export default async function AdminSetupPage() {
  redirect((await getAdmin()) ? '/admin' : '/admin/login');
}
