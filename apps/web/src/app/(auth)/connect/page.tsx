import type { Metadata } from 'next';
import { eq } from 'drizzle-orm';
import { t } from '@quart/shared';
import { Sheet } from '@/components/Sheet';
import { getDb } from '@/server/db/client';
import { users } from '@/server/db/schema';
import { getRequestLocale } from '@/server/locale';
import { logoutToConnectAction } from '../actions';
import { Problem } from '../fields';
import { SignOutLine } from '../flow-ui';
import { ConnectForm } from './ConnectForm';
import { connectPath, readConnectRequest } from './request';
import { connectViewer } from './viewer';
import s from '../auth.module.css';

type Search = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export async function generateMetadata({ searchParams }: Search): Promise<Metadata> {
  const valid = readConnectRequest(await searchParams) !== null;
  return {
    title: t(await getRequestLocale(), valid ? 'auth.connect.title' : 'auth.connect.invalidTitle'),
    referrer: 'same-origin',
    robots: { index: false, follow: false },
  };
}

/**
 * "Connecter cet ordinateur ?": the desktop app opens this page in the person's browser to sign in
 * (the Rust desktop's design §4). It shows the computer and the account, and connects nothing until
 * Connect is clicked: a link to this page, sent to someone, does nothing by itself.
 */
export default async function ConnectPage({ searchParams }: Search) {
  const request = readConnectRequest(await searchParams);
  const locale = await getRequestLocale();
  if (!request) {
    return (
      <Sheet as="div" className={s.sheet}>
        <h1 className={s.title}>{t(locale, 'auth.connect.invalidTitle')}</h1>
        <p className={s.lede}>{t(locale, 'auth.connect.invalidLede')}</p>
      </Sheet>
    );
  }

  const viewer = await connectViewer(request);
  const [user] = await (await getDb()).select({ email: users.email }).from(users).where(eq(users.id, viewer.userId));
  const path = connectPath(request);
  return (
    <>
      <Sheet as="div" className={s.sheet}>
        <h1 className={s.title}>{t(locale, 'auth.connect.title')}</h1>
        <p className={s.lede}>{t(locale, 'auth.connect.lede')}</p>
        <dl className={s.facts}>
          <div>
            <dt>{t(locale, 'auth.connect.device')}</dt>
            <dd>{request.device}</dd>
          </div>
          <div>
            <dt>{t(locale, 'auth.connect.account')}</dt>
            <dd>
              {viewer.name}
              <span>{user?.email}</span>
            </dd>
          </div>
        </dl>
        <div className={s.notice}>
          <Problem icon="key" tone="neutral">
            {t(locale, 'auth.connect.warn')}
          </Problem>
        </div>
        <ConnectForm key={viewer.userId} locale={locale} request={request} account={viewer.userId} />
      </Sheet>
      <SignOutLine
        question={t(locale, 'auth.finish.notYours')}
        label={t(locale, 'auth.finish.logout')}
        to={path}
        action={logoutToConnectAction.bind(null, path)}
      />
    </>
  );
}
