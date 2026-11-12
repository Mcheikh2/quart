import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { t } from '@quart/shared';
import { Sheet } from '@/components/Sheet';
import { clerkHome, currentClerkAccount } from '@/server/auth/clerk-home';
import { getDb } from '@/server/db/client';
import { previewInvite } from '@/server/invites';
import { getRequestLocale } from '@/server/locale';
import { VerifyEmailForm, type VerifyInvite } from './VerifyEmailForm';
import s from '../auth.module.css';

/** After an invitation the link's token rides along: keep it out of indexes and Referer headers. */
export async function generateMetadata(): Promise<Metadata> {
  return {
    title: t(await getRequestLocale(), 'auth.verify.title'),
    referrer: 'same-origin',
    robots: { index: false, follow: false },
  };
}

/**
 * The email code after a sign-up (`/verify-email`), or after an invitation's sign-up
 * (`/verify-email?invite=<token>`, the button then naming the company). Someone already signed in
 * goes to their place.
 */
export default async function VerifyEmailPage({ searchParams }: { searchParams: Promise<{ invite?: string | string[] }> }) {
  const account = await currentClerkAccount();
  if (account) redirect(clerkHome(account.resolved));
  const locale = await getRequestLocale();

  const { invite: token } = await searchParams;
  let invite: VerifyInvite | undefined;
  if (typeof token === 'string' && token) {
    const preview = await previewInvite(await getDb(), token, new Date());
    if (preview.state !== 'valid') redirect(`/invite/${encodeURIComponent(token)}`);
    invite = { token, company: preview.companyName, email: preview.email };
  }

  return (
    <Sheet as="div" className={s.sheet}>
      <VerifyEmailForm locale={locale} invite={invite} />
    </Sheet>
  );
}
