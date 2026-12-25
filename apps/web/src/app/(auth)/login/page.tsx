import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { t } from '@quart/shared';
import { Sheet } from '@/components/Sheet';
import { clerkHome, currentClerkAccount } from '@/server/auth/clerk-home';
import { sellerContactEmail } from '@/server/env';
import { getRequestLocale } from '@/server/locale';
import { Problem } from '../fields';
import { nextAfterLogin } from '../connect/request';
import { LogoutButton } from '../flow-ui';
import { LoginForm } from './LoginForm';
import s from '../auth.module.css';

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'auth.login.title') };
}

/**
 * The log-in (Clerk's custom flow, in `LoginForm`). Someone already signed in to Clerk goes to
 * their place (`clerkHome`), except a deactivated member, who is told so here and can sign out.
 * `next` is the desktop app's page (`/connect`), where the log-in then goes on: no other address
 * is accepted.
 */
export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ email?: string | string[]; next?: string | string[] }>;
}) {
  const { email, next: asked } = await searchParams;
  const next = nextAfterLogin(asked);
  const account = await currentClerkAccount();
  if (account && account.resolved.kind !== 'deactivated') redirect(next ?? clerkHome(account.resolved));
  const locale = await getRequestLocale();

  if (account) {
    return (
      <Sheet as="div" className={s.sheet}>
        <h1 className={s.title}>{t(locale, 'auth.login.title')}</h1>
        <div className={s.notice}>
          <Problem icon="lock">{t(locale, 'auth.deactivated')}</Problem>
        </div>
        <LogoutButton className={s.inlineLink} formClassName={s.fineRule}>
          {t(locale, 'shell.logout')}
        </LogoutButton>
      </Sheet>
    );
  }

  return (
    <>
      <Sheet as="div" className={s.sheet}>
        <LoginForm locale={locale} contact={sellerContactEmail()} initialEmail={typeof email === 'string' ? email : ''} next={next ?? undefined} />
      </Sheet>
      <p className={s.alt}>
        {t(locale, 'auth.login.newHere')}{' '}
        <Link className={s.link} href="/signup">
          {t(locale, 'auth.login.signupLink')}
        </Link>
      </p>
    </>
  );
}
