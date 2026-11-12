import type { Metadata } from 'next';
import Link from 'next/link';
import { t, type Locale } from '@quart/shared';
import { Sheet } from '@/components/Sheet';
import { currentClerkAccount } from '@/server/auth/clerk-home';
import { signupOwnerNameFrom } from '@/server/auth/clerk-types';
import { clerkUser } from '@/server/auth/clerk-users';
import { normalizeEmail } from '@/server/auth/sessions';
import { getDb } from '@/server/db/client';
import { previewInvite } from '@/server/invites';
import { getRequestLocale } from '@/server/locale';
import { acceptInviteAction } from '../../actions';
import { Problem, bold } from '../../fields';
import { SignOutLine } from '../../flow-ui';
import { InviteAcceptForm, InviteForm } from './InviteForm';
import { InviteSheet } from './InviteSheet';
import { longDate } from './long-date';
import s from '../../auth.module.css';

/** The link holds a secret: keep it out of search indexes and Referer headers. */
export async function generateMetadata(): Promise<Metadata> {
  return {
    title: t(await getRequestLocale(), 'auth.invite.title'),
    referrer: 'same-origin',
    robots: { index: false, follow: false },
  };
}

/** Under the sheet: the way to the log-in page. */
function LoginLine({ locale }: { locale: Locale }) {
  return (
    <p className={s.alt}>
      {t(locale, 'auth.signup.haveAccount')}{' '}
      <Link className={s.link} href="/login">
        {t(locale, 'auth.signup.loginLink')}
      </Link>
    </p>
  );
}

/**
 * An invitation link (spec §5.1). Valid and signed out: the sign-up for the invited address
 * (`InviteForm`, then the email code). Signed in to Clerk with no Quart user: join, if the
 * account's VERIFIED address is the invited one; another address, or an account that already
 * belongs to a company, is told so (and can sign out). Expired, used and unknown links as before.
 */
export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const locale = await getRequestLocale();
  const now = new Date();
  const invite = await previewInvite(await getDb(), token, now);

  if (invite.state === 'valid') {
    const sheet = (children: React.ReactNode) => (
      <InviteSheet locale={locale} inviter={invite.inviterName} company={invite.companyName} email={invite.email} role={invite.role}>
        {children}
      </InviteSheet>
    );
    const account = await currentClerkAccount(now);
    if (!account) {
      return (
        <>
          {sheet(<InviteForm locale={locale} company={invite.companyName} token={token} email={invite.email} />)}
          <LoginLine locale={locale} />
        </>
      );
    }

    const info = account.resolved.kind === 'no_user' ? await clerkUser(account.clerkUserId, now) : null;
    const matches = Boolean(info?.emailVerified && info.primaryEmail && normalizeEmail(info.primaryEmail) === invite.email);
    const problem =
      account.resolved.kind !== 'no_user'
        ? t(locale, 'auth.error.alreadyMember')
        : !info?.emailVerified
          ? t(locale, 'auth.error.emailUnverified')
          : !matches
            ? t(locale, 'auth.error.inviteWrongEmail', { email: invite.email })
            : null;
    return (
      <>
        {sheet(
          problem ? (
            <div className={s.notice}>
              <Problem>{problem}</Problem>
            </div>
          ) : (
            <InviteAcceptForm
              locale={locale}
              company={invite.companyName}
              name={signupOwnerNameFrom(info?.unsafeMetadata) ?? info?.name ?? ''}
              action={acceptInviteAction.bind(null, token)}
            />
          ),
        )}
        <SignOutLine question={t(locale, 'auth.invite.otherAccount')} label={t(locale, 'auth.finish.logout')} />
      </>
    );
  }

  if (invite.state === 'expired') {
    const ledeTemplate = t(locale, 'auth.invite.expiredLede', { company: '{company}' });
    return (
      <>
        <Sheet as="div" className={s.sheet}>
          <h1 className={s.title}>{t(locale, 'auth.invite.expiredTitle')}</h1>
          <p className={s.lede}>{bold(ledeTemplate, { company: invite.companyName })}</p>
          <div className={s.notice}>
            <Problem>
              {t(locale, 'auth.invite.expiredOn', { date: longDate(invite.expiresAt, invite.timezone, locale) })}
            </Problem>
          </div>
          <p className={s.after}>{t(locale, 'auth.invite.askNew', { inviter: invite.inviterName })}</p>
        </Sheet>
        <LoginLine locale={locale} />
      </>
    );
  }

  if (invite.state === 'used') {
    const ledeTemplate = t(locale, 'auth.invite.usedLede', { company: '{company}' });
    return (
      <>
        <Sheet as="div" className={s.sheet}>
          <h1 className={s.title}>{t(locale, 'auth.invite.usedTitle')}</h1>
          <p className={s.lede}>{bold(ledeTemplate, { company: invite.companyName })}</p>
          <div className={s.notice}>
            <Problem>{t(locale, 'auth.invite.usedNote')}</Problem>
          </div>
        </Sheet>
        <LoginLine locale={locale} />
      </>
    );
  }

  return (
    <>
      <Sheet as="div" className={s.sheet}>
        <h1 className={s.title}>{t(locale, 'auth.invite.missingTitle')}</h1>
        <div className={s.notice}>
          <Problem>{t(locale, 'auth.invite.missingNote')}</Problem>
        </div>
      </Sheet>
      <LoginLine locale={locale} />
    </>
  );
}
