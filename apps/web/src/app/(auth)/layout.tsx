import Link from 'next/link';
import { Wordmark } from '@/components/Wordmark';
import { getRequestLocale } from '@/server/locale';
import { LangSwitch } from './LangSwitch';
import s from './auth.module.css';

/**
 * Sign-up, log-in and invitation, as one family with the seller's sign-in
 * (docs/design/admin-screens.html, "signin"): on frost, the wordmark, then the page's 400 px
 * sheet and the line under it, then FR / EN.
 */
export default async function AuthLayout({ children }: { children: React.ReactNode }) {
  const locale = await getRequestLocale();
  return (
    <div className={s.page}>
      <Link className={s.brand} href="/">
        <Wordmark height={28} />
      </Link>
      <main className={s.main}>{children}</main>
      <LangSwitch locale={locale} className={s.lang} />
    </div>
  );
}
