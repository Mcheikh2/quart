import type { Metadata } from 'next';
import Link from 'next/link';
import { t, type Locale, type MessageKey } from '@quart/shared';
import { getDb } from '@/server/db/client';
import { previewInvite } from '@/server/invites';
import { getRequestLocale } from '@/server/locale';
import { acceptInviteAction } from '../../actions';
import { bold } from '../../fields';
import { InviteForm } from './InviteForm';
import s from '../../auth.module.css';

/** The link holds a secret: keep it out of search indexes and Referer headers. */
export async function generateMetadata(): Promise<Metadata> {
  return {
    title: t(await getRequestLocale(), 'auth.invite.title'),
    referrer: 'no-referrer',
    robots: { index: false, follow: false },
  };
}

/** "2 novembre" / "2 November", with a no-break space so the day never wraps from the month. */
function longDate(at: Date, timeZone: string, locale: Locale): string {
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', timeZone })
    .format(at)
    .replace(/\s/g, ' ');
}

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

export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const locale = await getRequestLocale();
  const invite = await previewInvite(await getDb(), token, new Date());

  if (invite.state === 'valid') {
    const lede = t(locale, 'auth.invite.lede', { inviter: '{inviter}', company: '{company}' });
    return (
      <>
        <h1 className={s.title}>{t(locale, 'auth.invite.title')}</h1>
        <p className={s.lede}>
          {bold(lede, { inviter: invite.inviterName, company: invite.companyName })}
        </p>
        <div className={s.ros}>
          <div className={s.ro}>
            <span>{t(locale, 'auth.invite.email')}</span>
            <b>{invite.email}</b>
          </div>
          <div className={s.ro}>
            <span>{t(locale, 'auth.invite.role')}</span>
            <b>{t(locale, `role.${invite.role}` as MessageKey)}</b>
          </div>
        </div>
        <InviteForm
          locale={locale}
          company={invite.companyName}
          action={acceptInviteAction.bind(null, token)}
        />
        <p className={s.trust}>{t(locale, 'auth.invite.trust')}</p>
      </>
    );
  }

  if (invite.state === 'expired') {
    const ledeTemplate = t(locale, 'auth.invite.expiredLede', { company: '{company}' });
    return (
      <>
        <h1 className={s.title}>{t(locale, 'auth.invite.expiredTitle')}</h1>
        <p className={`${s.lede} ${s.ledeCompact}`}>
          {bold(ledeTemplate, { company: invite.companyName })}
        </p>
        <p className={s.gone}>
          {t(locale, 'auth.invite.expiredOn', {
            date: longDate(invite.expiresAt, invite.timezone, locale),
          })}
        </p>
        <p className={s.goneNote}>{t(locale, 'auth.invite.askNew', { inviter: invite.inviterName })}</p>
        <div className={s.altLoose}>
          <LoginLine locale={locale} />
        </div>
      </>
    );
  }

  if (invite.state === 'used') {
    const ledeTemplate = t(locale, 'auth.invite.usedLede', { company: '{company}' });
    return (
      <>
        <h1 className={s.title}>{t(locale, 'auth.invite.usedTitle')}</h1>
        <p className={`${s.lede} ${s.ledeCompact}`}>
          {bold(ledeTemplate, { company: invite.companyName })}
        </p>
        <p className={s.gone}>{t(locale, 'auth.invite.usedNote')}</p>
        <div className={s.altLoose}>
          <LoginLine locale={locale} />
        </div>
      </>
    );
  }

  return (
    <>
      <h1 className={s.title}>{t(locale, 'auth.invite.missingTitle')}</h1>
      <p className={s.gone}>{t(locale, 'auth.invite.missingNote')}</p>
      <div className={s.altLoose}>
        <LoginLine locale={locale} />
      </div>
    </>
  );
}
