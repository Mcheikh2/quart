import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { t } from '@quart/shared';
import { getAdmin } from '@/server/admin/require-admin';
import { getRequestLocale } from '@/server/locale';

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'admin.verify.title') };
}

/**
 * The code step. Since Plan 3C the code is checked by Clerk: Plan 3C Task 4 brings this page back
 * on Clerk's custom flow, with the approved screens (`VerifyForm`). Until then a signed-in seller
 * goes to /admin and anyone else to the login.
 */
export default async function AdminVerifyPage() {
  redirect((await getAdmin()) ? '/admin' : '/admin/login');
}
