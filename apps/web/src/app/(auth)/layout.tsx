import Link from 'next/link';
import { getRequestLocale } from '@/server/locale';
import { LangSwitch } from './LangSwitch';
import s from './auth.module.css';

export default async function AuthLayout({ children }: { children: React.ReactNode }) {
  const locale = await getRequestLocale();
  return (
    <div className={s.shell}>
      <header className={s.top}>
        <Link className={s.logo} href="/">
          Quart
        </Link>
        <span className={s.sp} />
        <LangSwitch locale={locale} />
      </header>
      <main className={s.col}>{children}</main>
    </div>
  );
}
