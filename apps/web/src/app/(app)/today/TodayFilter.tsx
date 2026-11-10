'use client';

/**
 * The Today filters' state, in the browser: a team and a name, kept while the page refreshes
 * itself and never sent anywhere (not in the address either). The server draws every row; the
 * rows the filters leave out are hidden here, the status counts and the day's totals under the
 * date count the rows that are left, and the result is read out (FilterStatus).
 */
import { createContext, useContext, useMemo, useState, type LiHTMLAttributes, type ReactNode } from 'react';
import { t, type Locale, type MessageKey } from '@quart/shared';
import { Icon } from '@/components/Icon';
import { PERSON_PILL } from '@/components/StatusPill';
import type { BoardRow } from '@/server/board';
import { BOARD_STATUSES, type BoardStatus } from '@/server/board-rules';
import { plural } from '../plural';
import { rich } from './rich';
import { daySummary, filterRows, statusCounts, teamNames } from './view';
import s from './today.module.css';

interface TodayFilter {
  /** The team filtered on, if it is still one of the rows' teams. */
  team: string | null;
  query: string;
  setTeam: (team: string | null) => void;
  setQuery: (query: string) => void;
  /** The team filter's choices: the rows' teams, A to Z. */
  teams: string[];
  /** Every row on the board, and the ones the filters keep, in board order. */
  rows: BoardRow[];
  shown: BoardRow[];
  visible: ReadonlySet<string>;
}

const FilterContext = createContext<TodayFilter | null>(null);

export function useTodayFilter(): TodayFilter {
  const filter = useContext(FilterContext);
  if (!filter) throw new Error('useTodayFilter outside TodayFilterProvider');
  return filter;
}

/**
 * Holds the filters for everything inside it. `rows` are the board's rows; only their names,
 * teams, statuses, hours and activity are read, so the page may pass them without their segments.
 */
export function TodayFilterProvider({
  rows,
  locale,
  children,
}: {
  rows: BoardRow[];
  locale: Locale;
  children: ReactNode;
}) {
  const [picked, setTeam] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const teams = useMemo(() => teamNames(rows, locale), [rows, locale]);
  // A team gone from the board after a refresh (renamed, or emptied) filters nothing any more.
  const team = picked !== null && teams.includes(picked) ? picked : null;
  const value = useMemo(() => {
    const shown = filterRows(rows, { team, query });
    return {
      team,
      query,
      setTeam,
      setQuery,
      teams,
      rows,
      shown,
      visible: new Set(shown.map((r) => r.membershipId)),
    };
  }, [rows, teams, team, query]);
  return <FilterContext.Provider value={value}>{children}</FilterContext.Provider>;
}

/** A row of the time card, drawn by the server; hidden while the filters leave it out. */
export function FilteredRow({
  rowId,
  children,
  ...li
}: LiHTMLAttributes<HTMLLIElement> & { rowId: string; children: ReactNode }) {
  const filter = useContext(FilterContext);
  const shown = filter ? filter.visible.has(rowId) : true;
  return (
    <li {...li} data-row={rowId} hidden={!shown}>
      {children}
    </li>
  );
}

/**
 * The filters' result, read out politely as it changes (WCAG 4.1.3). Always in the page, so it is
 * announced. While a filter is set, "2 personnes sur 10" for screen readers (sighted people see
 * the rows go); when it leaves nobody, a visible line says so. Nothing with no filter set. The
 * counts and totals above the card stay out of it: the page refreshes itself every 45 s, and
 * their ticking hours must not be read out.
 */
export function FilterStatus({ locale }: { locale: Locale }) {
  const { rows, shown, team, query } = useTodayFilter();
  const filtering = team !== null || query.trim() !== '';
  let message: ReactNode = null;
  if (rows.length > 0 && shown.length === 0) {
    message = <p>{t(locale, 'today.filter.none')}</p>;
  } else if (filtering) {
    message = (
      <span className={s.srOnly}>
        {plural(locale, shown.length, 'today.filter.shown.one', 'today.filter.shown.many', {
          total: rows.length,
        })}
      </span>
    );
  }
  return (
    <div role="status" className={s.filterStatus}>
      {message}
    </div>
  );
}

const COUNT_KEYS: Record<BoardStatus, MessageKey> = {
  working: 'today.counts.working',
  stopped: 'today.counts.stopped',
  late: 'today.counts.late',
  not_started: 'today.counts.notStarted',
  off: 'today.counts.off',
};

/**
 * The line under the date (a-today.png): each status with its shape and its count, zero counts
 * left out, then the time tracked and the average activity of the rows the filters keep.
 */
export function StatusSummary({ locale }: { locale: Locale }) {
  const { shown } = useTodayFilter();
  const counts = statusCounts(shown);
  const listed = BOARD_STATUSES.filter((status) => counts[status] > 0);
  const totals = daySummary(locale, shown);
  const hours = <b className={s.num}>{totals.hours}</b>;
  return (
    <div className={s.sum} data-summary>
      {listed.length > 0 && (
        <ul className={s.counts} aria-label={t(locale, 'today.counts.label')}>
          {listed.map((status) => (
            <li key={status}>
              <Icon name={PERSON_PILL[status].icon} />
              {rich(t(locale, COUNT_KEYS[status]), { count: <b className={s.num}>{counts[status]}</b> })}
            </li>
          ))}
        </ul>
      )}
      <p className={s.totals}>
        {totals.activity === null
          ? rich(t(locale, 'today.tracked'), { hours })
          : rich(t(locale, 'today.trackedActivity'), {
              hours,
              activity: <b className={s.num}>{totals.activity}</b>,
            })}
      </p>
    </div>
  );
}
