import { t, type Locale, type MessageKey } from '@quart/shared';
import s from './today.module.css';

/** Each mark of the time card, drawn as it is there (a-today.png). */
const KEYS: ReadonlyArray<readonly [key: string, label: MessageKey]> = [
  ['work', 'legend.work'],
  ['idle', 'legend.idle'],
  ['manual', 'legend.manual'],
  ['shot', 'legend.screenshot'],
  ['now', 'legend.now'],
];

/** What the marks mean: work, idle (hatched), manual time (dashed), a screenshot, now. */
export function Legend({ locale }: { locale: Locale }) {
  return (
    <ul className={s.legend} aria-label={t(locale, 'legend.label')}>
      {KEYS.map(([key, label]) => (
        <li key={key}>
          <i className={s.key} data-key={key} aria-hidden="true" />
          {t(locale, label)}
        </li>
      ))}
    </ul>
  );
}
