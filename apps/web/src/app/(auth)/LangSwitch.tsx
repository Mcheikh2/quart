import type { Locale } from '@quart/shared';
import { cx } from '@/components/cx';
import s from './LangSwitch.module.css';

/**
 * FR / EN, in the top bar and under the sign-in sheets: the current language in graphite on a
 * cobalt underline. A plain form post to /api/locale, so it works without JS.
 */
export function LangSwitch({ locale, className }: { locale: Locale; className?: string }) {
  return (
    <form className={cx(s.lang, className)} action="/api/locale" method="post">
      <button className={s.opt} type="submit" name="locale" value="fr" aria-pressed={locale === 'fr'}>
        FR
      </button>
      <button className={s.opt} type="submit" name="locale" value="en" aria-pressed={locale === 'en'}>
        EN
      </button>
    </form>
  );
}
