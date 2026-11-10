import type { Metadata } from 'next';
import Link from 'next/link';
import { t, type Locale, type MessageKey } from '@quart/shared';
import { Sheet } from '@/components/Sheet';
import { getDb } from '@/server/db/client';
import { previewInvite } from '@/server/invites';
import { getRequestLocale } from '@/server/locale';
import { acceptInviteAction } from '../../actions';
import { Problem, bold } from '../../fields';
import { InviteForm } from './InviteForm';
import s from '../../auth.module.css';

/** The link holds a secret: keep it out of search indexes and Referer headers. */
export async function generateMetadata(): Promise<Metadata> {
  return {
    title: t(await getRequestLocale(), 'auth.invite.title'),
    referrer: 'same-origin',
    robots: { index: false, follow: false },
  };
}

/** "2 novembre" / "2 November", with a no-break space so the day never wraps from the month. */
function longDate(at: Date, timeZone: string, locale: Locale): string {
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', timeZone })
    .format(at)
    .replace(/\s/g, ' ');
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

export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const locale = await getRequestLocale();
  const invite = await previewInvite(await getDb(), token, new Date());

  if (invite.state === 'valid') {
    const lede = t(locale, 'auth.invite.lede', { inviter: '{inviter}', company: '{company}' });
    return (
      <Sheet as="div" className={s.sheet}>
        <h1 className={s.title}>{t(locale, 'auth.invite.title')}</h1>
        <p className={s.lede}>{bold(lede, { inviter: invite.inviterName, company: invite.companyName })}</p>
        <dl className={s.facts}>
          <div>
            <dt>{t(locale, 'auth.invite.email')}</dt>
            <dd>{invite.email}</dd>
          </div>
          <div>
            <dt>{t(locale, 'auth.invite.role')}</dt>
            <dd>{t(locale, `role.${invite.role}` as MessageKey)}</dd>
          </div>
        </dl>
        <InviteForm locale={locale} company={invite.companyName} action={acceptInviteAction.bind(null, token)} />
        <p className={s.fine}>{t(locale, 'auth.invite.trust')}</p>
      </Sheet>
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
