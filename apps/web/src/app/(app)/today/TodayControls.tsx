'use client';

/**
 * Today's controls (a-today.png). Beside the date: the range (Day; Week and Month come later) and
 * the day steps, which are links to `?day=` (dayNav). Above the time card: the team and name
 * filters, which only hide rows already on the page (TodayFilter.tsx).
 */
import Link from 'next/link';
import { t, type Locale } from '@quart/shared';
import { Button, buttonClass } from '@/components/Button';
import { cx } from '@/components/cx';
import { Field } from '@/components/Field';
import { Icon, type IconName } from '@/components/Icon';
import { Segmented } from '@/components/Segmented';
import { Select } from '@/components/Select';
import { useTodayFilter } from './TodayFilter';
import s from './today.module.css';

export function DayControls({
  locale,
  prevHref,
  nextHref,
  todayHref,
  isToday = false,
}: {
  locale: Locale;
  /** The previous and next days' boards, or null past either end of what the board shows. */
  prevHref: string | null;
  nextHref: string | null;
  todayHref: string;
  isToday?: boolean;
}) {
  const soon = t(locale, 'range.soon');
  return (
    <div className={s.dayControls}>
      <Segmented
        label={t(locale, 'range.label')}
        name="range"
        value="day"
        items={[
          { value: 'day', label: t(locale, 'range.day') },
          { value: 'week', label: t(locale, 'range.week'), disabled: true, hint: soon },
          { value: 'month', label: t(locale, 'range.month'), disabled: true, hint: soon },
        ]}
      />
      <div className={s.step} role="group" aria-label={t(locale, 'today.dayNav.label')}>
        <Step href={prevHref} icon="chevron-left" label={t(locale, 'today.dayNav.prev')} />
        <Link
          className={buttonClass('secondary')}
          href={todayHref}
          aria-current={isToday ? 'page' : undefined}
        >
          {t(locale, 'today.dayNav.today')}
        </Link>
        <Step href={nextHref} icon="chevron-right" label={t(locale, 'today.dayNav.next')} />
      </div>
    </div>
  );
}

/** A day step: a square link, or a disabled button at the end of the days the board shows. */
function Step({ href, icon, label }: { href: string | null; icon: IconName; label: string }) {
  if (href === null) return <Button icon={icon} aria-label={label} disabled />;
  return (
    <Link className={cx(buttonClass('secondary'), s.stepSquare)} href={href} aria-label={label}>
      <Icon name={icon} />
    </Link>
  );
}

/**
 * The team select (when the rows have teams) and the name filter. Escape in the name box clears
 * it.
 */
export function FilterControls({ locale }: { locale: Locale }) {
  const { team, query, setTeam, setQuery, teams } = useTodayFilter();
  const name = t(locale, 'today.filter.name');
  return (
    <div className={s.filters}>
      {teams.length > 0 && (
        <Select
          className={s.filterBox}
          aria-label={t(locale, 'today.filter.team')}
          options={[
            { value: '', label: t(locale, 'today.filter.allTeams') },
            ...teams.map((n) => ({ value: n, label: n })),
          ]}
          value={team ?? ''}
          onChange={(e) => setTeam(e.target.value === '' ? null : e.target.value)}
        />
      )}
      <Field
        className={s.filterBox}
        label={name}
        labelHidden
        icon="search"
        type="text"
        placeholder={name}
        autoComplete="off"
        spellCheck={false}
        enterKeyHint="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && query !== '') {
            e.preventDefault();
            setQuery('');
          }
        }}
      />
    </div>
  );
}
