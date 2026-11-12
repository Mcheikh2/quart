import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { t } from '@quart/shared';
import { Sheet } from '@/components/Sheet';
import { clerkHome, currentClerkAccount } from '@/server/auth/clerk-home';
import { signupOwnerNameFrom } from '@/server/auth/clerk-types';
import { clerkUser } from '@/server/auth/clerk-users';
import { getDb } from '@/server/db/client';
import { previewInviteById } from '@/server/invites';
import { getRequestLocale } from '@/server/locale';
import { acceptPendingInviteAction } from '../actions';
import { Problem } from '../fields';
import { SignOutLine } from '../flow-ui';
import { InviteAcceptForm } from '../invite/[token]/InviteForm';
import { InviteSheet } from '../invite/[token]/InviteSheet';
import { FinishForm } from './FinishForm';
import s from '../auth.module.css';

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'auth.finish.title') };
}

/**
 * Where a Clerk account with no Quart user lands (spec §5.1): an interrupted
 * sign-up, or an account made for an invitation that expired. A pending, unexpired invitation for
 * its verified address opens here instead ("Rejoindre {company}"); otherwise "Terminer la création
 * de votre entreprise", prefilled from the sign-up's draft when there is one. Anyone else goes to
 * their own place (`clerkHome`): a customer to Today, a deactivated member to the log-in's message.
 */
export default async function FinishPage() {
  const now = new Date();
  const account = await currentClerkAccount(now);
  if (!account) redirect('/login');
  if (account.resolved.kind !== 'no_user') redirect(clerkHome(account.resolved));
  const locale = await getRequestLocale();
  const info = await clerkUser(account.clerkUserId, now);
  const ownerName = signupOwnerNameFrom(info?.unsafeMetadata) ?? info?.name ?? '';
  const signOut = <SignOutLine question={t(locale, 'auth.finish.notYours')} label={t(locale, 'auth.finish.logout')} />;

  const { pendingInvite, signupDraft } = account.resolved;
  if (pendingInvite) {
    const invite = await previewInviteById(await getDb(), pendingInvite, now);
    if (invite.state === 'valid') {
      return (
        <>
          <InviteSheet locale={locale} inviter={invite.inviterName} company={invite.companyName} email={invite.email} role={invite.role}>
            <InviteAcceptForm locale={locale} company={invite.companyName} name={ownerName} action={acceptPendingInviteAction} />
          </InviteSheet>
          {signOut}
        </>
      );
    }
  }

  return (
    <>
      <Sheet as="div" className={s.sheet}>
        <h1 className={s.title}>{t(locale, 'auth.finish.title')}</h1>
        <p className={s.lede}>{t(locale, signupDraft ? 'auth.finish.ledeDraft' : 'auth.finish.ledeEmpty')}</p>
        {signupDraft ? null : (
          <div className={s.notice}>
            <Problem icon="users" tone="neutral">
              {t(locale, 'auth.finish.noteEmpty')}
            </Problem>
          </div>
        )}
        <FinishForm
          locale={locale}
          email={info?.primaryEmail ?? ''}
          draft={
            signupDraft
              ? { companyName: signupDraft.companyName, ownerName, timezone: signupDraft.timezone, locale: signupDraft.locale }
              : ownerName
                ? { companyName: '', ownerName, timezone: null, locale: null }
                : null
          }
          nowIso={now.toISOString()}
        />
      </Sheet>
      {signOut}
    </>
  );
}
