import type { Locale } from '@quart/shared';
import s from './auth.module.css';

/** FR / EN in the top bar. A plain form post to /api/locale, so it works without JS. */
export function LangSwitch({ locale }: { locale: Locale }) {
  return (
    <form className={s.lang} action="/api/locale" method="post">
      <button className={s.langBtn} type="submit" name="locale" value="fr" aria-pressed={locale === 'fr'}>
        FR
      </button>
      {' / '}
      <button className={s.langBtn} type="submit" name="locale" value="en" aria-pressed={locale === 'en'}>
        EN
      </button>
    </form>
  );
}
