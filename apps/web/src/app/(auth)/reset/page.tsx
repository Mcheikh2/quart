import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { t } from '@quart/shared';
import { Sheet } from '@/components/Sheet';
import { clerkHome, currentClerkAccount } from '@/server/auth/clerk-home';
import { getRequestLocale } from '@/server/locale';
import { ResetForm } from './ResetForm';
import s from '../auth.module.css';

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'auth.reset.title') };
}

/** "Nouveau mot de passe": the reset code and the new password, after "Mot de passe oublié". */
export default async function ResetPage() {
  const account = await currentClerkAccount();
  if (account) redirect(clerkHome(account.resolved));
  const locale = await getRequestLocale();
  return (
    <Sheet as="div" className={s.sheet}>
      <ResetForm locale={locale} />
    </Sheet>
  );
}
