import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { t } from '@quart/shared';
import { Sheet } from '@/components/Sheet';
import { cx } from '@/components/cx';
import { adminChallengeFromToken } from '@/server/admin/auth';
import { adminTime } from '@/server/admin/clock';
import { adminCookieToken, getAdmin } from '@/server/admin/session';
import { getDb } from '@/server/db/client';
import { getRequestLocale } from '@/server/locale';
import auth from '../../(auth)/auth.module.css';
import { SignInFrame } from '../SignInFrame';
import a from '../admin.module.css';
import { VerifyForm } from './VerifyForm';

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'admin.verify.title') };
}

/** Every later sign-in's second step: only for a seller past the password, with an authenticator. */
export default async function AdminVerifyPage() {
  if (await getAdmin()) redirect('/admin');
  const token = await adminCookieToken();
  const challenge = token ? await adminChallengeFromToken(await getDb(), token, new Date()) : null;
  if (!challenge) redirect('/admin/login');
  if (challenge.next === 'setup') redirect('/admin/setup');
  const locale = await getRequestLocale();
  return (
    <SignInFrame locale={locale}>
      <Sheet as="div" className={cx(auth.sheet, a.narrow)}>
        <VerifyForm locale={locale} email={challenge.email} expires={adminTime(challenge.expiresAt, locale)} />
      </Sheet>
    </SignInFrame>
  );
}
