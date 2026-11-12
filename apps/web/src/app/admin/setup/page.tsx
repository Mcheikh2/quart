import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import QRCode from 'qrcode';
import { t } from '@quart/shared';
import { tokens } from '@quart/ui-tokens';
import { adminChallengeFromToken, adminSetupStart } from '@/server/admin/auth';
import { adminCookieToken, getAdmin } from '@/server/admin/session';
import { getDb } from '@/server/db/client';
import { getRequestLocale } from '@/server/locale';
import { SignInFrame } from '../SignInFrame';
import { SetupFlow } from './SetupFlow';

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'admin.setup.title') };
}

/**
 * The first sign-in's second step: only for a seller past the password with no authenticator yet.
 * A signed-in seller lands here once more, right after confirming (setting the session cookie
 * re-renders the page): the flow then keeps its recovery codes on screen.
 */
export default async function AdminSetupPage() {
  const locale = await getRequestLocale();
  if (await getAdmin()) {
    return (
      <SignInFrame locale={locale}>
        <SetupFlow locale={locale} setup={null} />
      </SignInFrame>
    );
  }

  const token = await adminCookieToken();
  const db = await getDb();
  const now = new Date();
  const challenge = token ? await adminChallengeFromToken(db, token, now) : null;
  if (!token || !challenge) redirect('/admin/login');
  if (challenge.next === 'verify') redirect('/admin/verify');

  const { secret, otpauthUrl } = await adminSetupStart(db, token, now);
  const qr = await QRCode.toDataURL(otpauthUrl, {
    errorCorrectionLevel: 'M',
    margin: 0,
    width: 320,
    color: { dark: tokens.color.ink, light: tokens.color.paper },
  });
  return (
    <SignInFrame locale={locale}>
      <SetupFlow locale={locale} setup={{ qr, secret }} />
    </SignInFrame>
  );
}
